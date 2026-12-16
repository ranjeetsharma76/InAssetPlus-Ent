/**
 * Wave 3 (3A–3E) + Phase 5A — Secure Host-Authorized Setup, Configuration & Recovery Service
 *
 * Enforces strict separation between first-run setup authorization and recovery
 * authorization, short-lived single-use bootstrap credentials, restricted setup/recovery
 * sessions, concurrent initialization locking, resumable wizard progress, installation-time
 * database & secret protection configuration, initial Global Administrator + Organization
 * provisioning, and host-authorized Recovery Console operations.
 *
 * Security Guarantees:
 *  - Setup credentials (`INDOZUKI_SETUP_BOOTSTRAP_TOKEN` / `_FILE` or host-issued) and
 *    Recovery credentials (`INDOZUKI_RECOVERY_AUTH_TOKEN` / `_FILE` or host-issued) use
 *    separate env vars/files, separate domain-separated SHA-256 digests, separate session
 *    scopes (`setup` vs `recovery`), and separate allowed lifecycle states.
 *  - Credentials are short-lived (default 15 min, bounded max 60 min) and single-use:
 *    once redeemed, their domain-separated SHA-256 digest is recorded durably in
 *    `installation-state.json` so replay is impossible even across server restarts.
 *  - Restricted sessions (`prov_setup_*` / `prov_recov_*`) are NEVER persisted to
 *    `user_sessions` and NEVER authenticate ordinary business API requests.
 *  - Database configuration NEVER silently overwrites an existing database and NEVER
 *    silently falls back from Microsoft SQL Server to SQLite.
 *  - Recovery Console reuses Wave 1 `backupRestoreService.ts` and `secretManagementService.ts`
 *    directly — zero second restore engine and zero silent key regeneration.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  getSanitizedMssqlProfile,
  readRuntimeConfig,
  RUNTIME_CONFIG_PATH,
  saveEncryptedMssqlProfile,
  writeRuntimeConfig,
} from '../database/cryptoConfig.ts';
import { ensureMssqlDatabaseExists, testMssqlConnection } from '../database/mssqlProvider.ts';
import { getEditionProfile } from '../../shared/editionProfile.ts';
import type { Readable } from 'node:stream';
import {
  BACKUPS_DIR,
  DB_DIR,
  DB_PATH,
  DOCS_DIR,
  resolveRuntimeStoragePaths,
  validateRuntimeDataDirectory,
} from '../database/paths.ts';
import {
  readHostSecretFile,
  seedRequiredBaselineData,
  seedStarterOrganizationInTx,
  StarterOrganizationInput,
  validateInitialAdminPassword,
} from '../database/providerBootstrap.ts';
import {
  getActiveDb,
  getActiveDialect,
  getLastProviderInitError,
  getProviderStatus,
  initializeDatabaseProviderRegistry,
} from '../database/providerRegistry.ts';
import { DatabaseDialect, MssqlConnectionConfig } from '../database/types.ts';
import { hashPassword } from '../middleware/authMiddleware.ts';
import { clearAuthorizationCache } from '../rbac/authorizationEngine.ts';
import { assignRoleToUserInTx, seedEnterpriseRbacInTx } from '../rbac/rbacSeedAndMigration.ts';
import {
  getSecretManagementService,
  validateBackupPassphrase,
} from '../secrets/secretManagementService.ts';
import {
  calculateFileSha256Raw,
  calculateFileSha256Async,
  deleteStagedUpload,
  executeSafePointInTimeRestore,
  getInterruptedRestoreMarker,
  getMaxBackupUncompressedBytes,
  getMaxBackupUploadBytes,
  getRecoveryLayerSeparationSummary,
  inspectAndPreviewBackupArchive,
  InterruptedRestoreMarker,
  promoteStagedUploadToBackupsDir,
  receiveStreamedBackupUpload,
  recoverInterruptedRestore,
  resolveConfinedPath,
  resolveStagedUpload,
  verifyBackupArchiveDeep,
} from '../services/backupRestoreService.ts';
import {
  isValidAppearanceMode,
  isValidEnterprisePaletteId,
} from '../../shared/enterpriseTheme.ts';
import {
  detectAndMarkInterruptedMigrations,
  readDurableCutoverState,
} from '../migration/migrationJobStore.ts';
import {
  CutoverRecoveryResolutionAction,
  resolveInterruptedCutoverRecovery,
} from '../migration/enterpriseCutover.ts';
import {
  appendRecoveryAuditEntry,
  createInitialInstallationRecord,
  hasConsumedCredentialDigest,
  isBusinessApiAllowedForState,
  isRecoveryAuthorizationAllowedForState,
  isSetupAuthorizationAllowedForState,
  normalizeEnabledAuthProviders,
  persistExternalHostInstallationAnchor,
  readInstallationState,
  recordConsumedCredential,
  resolveEnvironmentMode,
  writeInstallationStateAtomic,
} from './installationLifecycle.ts';
import {
  evaluateDatabaseSchemaCompatibility,
  evaluateInstallationPrerequisites,
} from './prerequisiteChecks.ts';
import {
  ENTERPRISE_AUTH_PROVIDERS,
  EnterpriseAuthProviderId,
  IMPLEMENTED_AUTH_PROVIDER_IDS,
  InstallationLifecycleRecord,
  InstallationLifecycleState,
  InstallationWizardProgress,
  IssuedHostCredential,
  ProvisioningCredentialScope,
  ProvisioningSessionRecord,
  ProvisioningStatusSnapshot,
  ReadinessDimensions,
  RecoveryActionType,
  VALID_AUTH_PROVIDER_IDS,
} from './types.ts';

const MIN_BOOTSTRAP_CREDENTIAL_LENGTH = 24;
const DEFAULT_CREDENTIAL_TTL_SECONDS = 900; // 15 minutes
const MAX_CREDENTIAL_TTL_SECONDS = 3600; // 60 minutes
const DEFAULT_SESSION_TTL_SECONDS = 900; // 15 minutes

export class ProvisioningError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ProvisioningError';
    this.status = status;
    this.code = code;
  }
}

interface HostIssuedCredentialEntry {
  credentialId: string;
  scope: ProvisioningCredentialScope;
  digestSha256: string;
  issuedAtMs: number;
  expiresAtMs: number;
  actorLabel: string;
  consumed: boolean;
}

export interface ProvisioningRuntimeContext {
  statePath: string;
  dataDir?: string;
  sqliteDbPath?: string;
  configPath?: string;
  keystoreDir?: string;
  getStartupState: () => string;
  getEffectiveLifecycleState?: () => InstallationLifecycleState | null;
  getEffectiveLifecycleReason?: () => string | null;
  getVaultInfo: () => { vaultState: string; secretCount: number };
  getInterruptedRestore?: () => InterruptedRestoreMarker | null;
  onLifecycleUpdated: (record: InstallationLifecycleRecord) => void;
  rebootstrapForRecoveryReattach: (overrideParams?: {
    sqliteDbPath?: string;
    configPath?: string;
    profileOverride?: MssqlConnectionConfig | null;
  }) => Promise<{
    ready: boolean;
    userCount: number;
    companyCount: number;
    error: string | null;
  }>;
}

const hostIssuedCredentials = new Map<string, HostIssuedCredentialEntry>();
const activeSessions = new Map<string, ProvisioningSessionRecord>();
const processBootTimestampMs = Date.now();
let setupMutationInFlight = false;
let runtimeContext: ProvisioningRuntimeContext | null = null;

export function bindProvisioningRuntimeContext(ctx: ProvisioningRuntimeContext): void {
  runtimeContext = ctx;
}

export function resetProvisioningServiceForTests(): void {
  hostIssuedCredentials.clear();
  activeSessions.clear();
  setupMutationInFlight = false;
  runtimeContext = null;
}

export function computeScopedCredentialDigest(
  scope: ProvisioningCredentialScope,
  rawToken: string
): string {
  return crypto
    .createHash('sha256')
    .update(`inasset-phase5a-v1|${scope}|${rawToken.trim()}`)
    .digest('hex');
}

function computeSessionTokenHash(rawSessionToken: string): string {
  return crypto
    .createHash('sha256')
    .update(`inasset-phase5a-session-v1|${rawSessionToken}`)
    .digest('hex');
}

function timingSafeHexEquals(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  try {
    const a = Buffer.from(aHex, 'hex');
    const b = Buffer.from(bHex, 'hex');
    if (a.length === 0 || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function resolveBoundedTtlSeconds(raw?: number | string | null, fallback = DEFAULT_CREDENTIAL_TTL_SECONDS): number {
  const n = typeof raw === 'number' ? raw : raw ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(Math.floor(n), 1), MAX_CREDENTIAL_TTL_SECONDS);
}

function requireRuntimeContext(): ProvisioningRuntimeContext {
  if (!runtimeContext) {
    throw new ProvisioningError(
      503,
      'PROVISIONING_UNINITIALIZED',
      'Application startup has not initialized the provisioning coordinator yet.'
    );
  }
  return runtimeContext;
}

function resolveActiveDataDir(ctx: ProvisioningRuntimeContext): string {
  if (ctx.dataDir) return path.resolve(ctx.dataDir);
  if (ctx.sqliteDbPath) return path.dirname(path.resolve(ctx.sqliteDbPath));
  return path.resolve(DB_DIR);
}

function resolveActiveSqlitePath(ctx: ProvisioningRuntimeContext): string {
  return path.resolve(ctx.sqliteDbPath || DB_PATH);
}

function resolveActiveConfigPath(ctx: ProvisioningRuntimeContext): string {
  return path.resolve(ctx.configPath || RUNTIME_CONFIG_PATH);
}

function resolveActiveBackupsDir(ctx: ProvisioningRuntimeContext): string {
  const dataDir = resolveActiveDataDir(ctx);
  if (dataDir === path.resolve(DB_DIR)) {
    return path.resolve(BACKUPS_DIR);
  }
  return path.join(dataDir, path.basename(BACKUPS_DIR));
}

function resolveActiveDocsDir(ctx: ProvisioningRuntimeContext): string {
  const dataDir = resolveActiveDataDir(ctx);
  if (dataDir === path.resolve(DB_DIR)) {
    return path.resolve(DOCS_DIR);
  }
  return path.join(dataDir, path.basename(DOCS_DIR));
}

function loadOrInitLifecycleRecord(ctx: ProvisioningRuntimeContext): InstallationLifecycleRecord {
  const existing = readInstallationState(ctx.statePath);
  if (existing) return existing;
  const base = createInitialInstallationRecord({
    dialect: getActiveDialect(),
    environmentMode: resolveEnvironmentMode(),
  });
  const effectiveState = ctx.getEffectiveLifecycleState?.();
  if (effectiveState && effectiveState !== base.state) {
    return {
      ...base,
      state: effectiveState,
      hasCompletedProvisioning:
        effectiveState === 'RECOVERY_REQUIRED_MISSING_DB' ||
        effectiveState === 'RECOVERY_REQUIRED_VAULT_LOCKED' ||
        effectiveState === 'RECOVERY_REQUIRED_PROVIDER_UNAVAILABLE' ||
        effectiveState === 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA' ||
        effectiveState === 'RECOVERY_IN_PROGRESS'
          ? true
          : base.hasCompletedProvisioning,
      lastStateReason: ctx.getEffectiveLifecycleReason?.() || base.lastStateReason,
    };
  }
  return base;
}

function buildDefaultWizardProgress(record: InstallationLifecycleRecord): InstallationWizardProgress {
  return {
    currentStep: record.wizardProgress?.currentStep ?? 1,
    completedSteps: Array.isArray(record.wizardProgress?.completedSteps)
      ? record.wizardProgress.completedSteps
      : [],
    databaseConfigured: Boolean(record.wizardProgress?.databaseConfigured),
    databaseDialectSelected: record.wizardProgress?.databaseDialectSelected || record.databaseDialect || 'sqlite',
    secretProtectionVerified: Boolean(record.wizardProgress?.secretProtectionVerified),
    adminStepDraftUsername: record.wizardProgress?.adminStepDraftUsername ?? null,
    organizationConfigured: Boolean(record.wizardProgress?.organizationConfigured),
    authConfigured: Boolean(record.wizardProgress?.authConfigured),
    appearanceConfigured: Boolean(record.wizardProgress?.appearanceConfigured),
    selectedPaletteId: record.wizardProgress?.selectedPaletteId,
    selectedAppearanceMode: record.wizardProgress?.selectedAppearanceMode,
    installationProfile:
      record.wizardProgress?.installationProfile ||
      (record.environmentMode === 'DISPOSABLE_DEVELOPMENT' ? 'DEMONSTRATION' : 'PRODUCTION'),
    updatedAt: record.wizardProgress?.updatedAt || new Date().toISOString(),
  };
}

/**
 * Issues a short-lived, single-use host-authorized Setup OR Recovery credential.
 * Intended strictly for trusted host CLI / operator tooling or isolated automated tests.
 * Raw token is returned ONCE; only its domain-separated SHA-256 digest is retained in memory.
 */
export function issueHostBootstrapCredential(params: {
  scope: ProvisioningCredentialScope;
  ttlSeconds?: number;
  actorLabel?: string;
}): IssuedHostCredential {
  const ttlSeconds = resolveBoundedTtlSeconds(params.ttlSeconds, DEFAULT_CREDENTIAL_TTL_SECONDS);
  const nowMs = Date.now();
  const expiresAtMs = nowMs + ttlSeconds * 1000;
  const prefix = params.scope === 'setup' ? 'hst_setup_' : 'hst_recov_';
  const rawToken = `${prefix}${crypto.randomBytes(24).toString('hex')}`;
  const credentialId = `cred_${crypto.randomUUID().slice(0, 10)}`;
  const digestSha256 = computeScopedCredentialDigest(params.scope, rawToken);
  const actorLabel = (params.actorLabel || 'host:operator').trim();

  hostIssuedCredentials.set(digestSha256, {
    credentialId,
    scope: params.scope,
    digestSha256,
    issuedAtMs: nowMs,
    expiresAtMs,
    actorLabel,
    consumed: false,
  });

  return {
    scope: params.scope,
    credentialId,
    token: rawToken,
    issuedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    ttlSeconds,
    actorLabel,
  };
}

interface ResolvedEnvCredential {
  source: 'ENV_VAR' | 'SECRET_FILE';
  digestSha256: string;
  expiresAtMs: number;
  envVarName: string;
  fileEnvVarName: string;
}

function resolveEnvConfiguredCredential(
  scope: ProvisioningCredentialScope
): ResolvedEnvCredential | null {
  const envVarName =
    scope === 'setup' ? 'INDOZUKI_SETUP_BOOTSTRAP_TOKEN' : 'INDOZUKI_RECOVERY_AUTH_TOKEN';
  const fileEnvVarName =
    scope === 'setup'
      ? 'INDOZUKI_SETUP_BOOTSTRAP_TOKEN_FILE'
      : 'INDOZUKI_RECOVERY_AUTH_TOKEN_FILE';
  const expiresEnvName =
    scope === 'setup'
      ? 'INDOZUKI_SETUP_TOKEN_EXPIRES_AT'
      : 'INDOZUKI_RECOVERY_TOKEN_EXPIRES_AT';
  const ttlEnvName =
    scope === 'setup'
      ? 'INDOZUKI_SETUP_TOKEN_TTL_SECONDS'
      : 'INDOZUKI_RECOVERY_TOKEN_TTL_SECONDS';

  let rawValue: string | null = null;
  let source: 'ENV_VAR' | 'SECRET_FILE' = 'ENV_VAR';

  const filePath = process.env[fileEnvVarName];
  if (typeof filePath === 'string' && filePath.trim().length > 0) {
    rawValue = readHostSecretFile(filePath, fileEnvVarName);
    source = 'SECRET_FILE';
  } else {
    const envVal = process.env[envVarName];
    if (typeof envVal === 'string' && envVal.trim().length > 0) {
      rawValue = envVal.trim();
      source = 'ENV_VAR';
    }
  }

  if (!rawValue) return null;
  if (rawValue.length < MIN_BOOTSTRAP_CREDENTIAL_LENGTH) {
    throw new ProvisioningError(
      500,
      'INVALID_HOST_CREDENTIAL_POLICY',
      `Host-configured ${scope} credential must be at least ${MIN_BOOTSTRAP_CREDENTIAL_LENGTH} characters long.`
    );
  }

  const explicitExpires = process.env[expiresEnvName]?.trim();
  let expiresAtMs: number;
  if (explicitExpires) {
    const parsed = Date.parse(explicitExpires);
    if (Number.isNaN(parsed)) {
      throw new ProvisioningError(
        500,
        'INVALID_HOST_CREDENTIAL_EXPIRY',
        `Host-configured ${expiresEnvName} is not a valid ISO-8601 timestamp.`
      );
    }
    expiresAtMs = parsed;
  } else {
    const ttlSeconds = resolveBoundedTtlSeconds(
      process.env[ttlEnvName],
      DEFAULT_CREDENTIAL_TTL_SECONDS
    );
    expiresAtMs = processBootTimestampMs + ttlSeconds * 1000;
  }

  return {
    source,
    digestSha256: computeScopedCredentialDigest(scope, rawValue),
    expiresAtMs,
    envVarName,
    fileEnvVarName,
  };
}

function purgeExpiredSessions(): void {
  const now = Date.now();
  for (const [key, sess] of activeSessions.entries()) {
    if (sess.revokedAt || Date.parse(sess.expiresAt) <= now) {
      activeSessions.delete(key);
    }
  }
}

export function getActiveProvisioningSessionCount(scope?: ProvisioningCredentialScope): number {
  purgeExpiredSessions();
  let count = 0;
  for (const sess of activeSessions.values()) {
    if (!scope || sess.scope === scope) count++;
  }
  return count;
}

/**
 * Exchanges a short-lived, single-use host-authorized Setup OR Recovery credential for a
 * restricted short-lived session token bound strictly to that scope.
 */
export function startProvisioningSession(params: {
  scope: ProvisioningCredentialScope;
  credential: string;
  ipAddress: string;
  sessionTtlSeconds?: number;
}): {
  sessionToken: string;
  sessionId: string;
  scope: ProvisioningCredentialScope;
  expiresAt: string;
  lifecycleState: InstallationLifecycleRecord['state'];
  operatorCleanupAdvisory: string | null;
} {
  purgeExpiredSessions();
  const ctx = requireRuntimeContext();
  const rawCredential = typeof params.credential === 'string' ? params.credential.trim() : '';

  if (!rawCredential || rawCredential.length < MIN_BOOTSTRAP_CREDENTIAL_LENGTH) {
    throw new ProvisioningError(
      401,
      'INVALID_BOOTSTRAP_CREDENTIAL',
      `A valid host-authorized ${params.scope} credential is required.`
    );
  }

  let record = loadOrInitLifecycleRecord(ctx);
  const interruptedRestorePending = Boolean(ctx.getInterruptedRestore?.());
  const migrationCutoverRecoveryPending =
    readDurableCutoverState().phase === 'RECOVERY_REQUIRED';

  // Enforce strict lifecycle gating BEFORE validating credentials
  if (params.scope === 'setup') {
    if (
      !isSetupAuthorizationAllowedForState(record.state) ||
      interruptedRestorePending ||
      migrationCutoverRecoveryPending
    ) {
      throw new ProvisioningError(
        409,
        'SETUP_NOT_ALLOWED_IN_CURRENT_STATE',
        migrationCutoverRecoveryPending
          ? 'An interrupted database migration cutover requires Recovery Console resolution before setup.'
          : interruptedRestorePending
          ? 'An interrupted point-in-time restore is pending reconciliation. Use host-authorized recovery instead of first-run setup.'
          : record.state === 'PROVISIONED'
          ? 'Installation is already provisioned. First-run setup authorization is permanently locked.'
          : record.state === 'SETUP_IN_PROGRESS'
          ? 'A setup session is already active. Complete or revoke the active setup session first.'
          : `First-run setup is blocked in lifecycle state '${record.state}'. Separate host-authorized recovery is required.`
      );
    }
    if (getActiveProvisioningSessionCount('setup') > 0) {
      throw new ProvisioningError(
        409,
        'SETUP_SESSION_ALREADY_ACTIVE',
        'An active setup session is already in progress.'
      );
    }
  } else {
    const recoveryAllowed =
      isRecoveryAuthorizationAllowedForState(record.state) ||
      interruptedRestorePending ||
      migrationCutoverRecoveryPending;
    if (!recoveryAllowed) {
      throw new ProvisioningError(
        409,
        'RECOVERY_NOT_ALLOWED_IN_CURRENT_STATE',
        `Recovery authorization is not permitted in lifecycle state '${record.state}'.`
      );
    }
    if (getActiveProvisioningSessionCount('recovery') > 0) {
      throw new ProvisioningError(
        409,
        'RECOVERY_SESSION_ALREADY_ACTIVE',
        'An active recovery session is already in progress.'
      );
    }
  }

  // Domain-separated digest guarantees a setup token can NEVER validate against recovery & vice versa
  const suppliedDigest = computeScopedCredentialDigest(params.scope, rawCredential);
  const oppositeScope: ProvisioningCredentialScope =
    params.scope === 'setup' ? 'recovery' : 'setup';
  const oppositeDigest = computeScopedCredentialDigest(oppositeScope, rawCredential);

  if (hostIssuedCredentials.has(oppositeDigest)) {
    throw new ProvisioningError(
      403,
      'CREDENTIAL_SCOPE_MISMATCH',
      `A ${oppositeScope} credential cannot be used to authorize ${params.scope} operations.`
    );
  }
  const oppositeEnv = resolveEnvConfiguredCredential(oppositeScope);
  if (oppositeEnv && timingSafeHexEquals(oppositeDigest, oppositeEnv.digestSha256)) {
    throw new ProvisioningError(
      403,
      'CREDENTIAL_SCOPE_MISMATCH',
      `A ${oppositeScope} credential cannot be used to authorize ${params.scope} operations.`
    );
  }

  // Replay check against durable consumed-credential ledger (survives process restarts)
  if (hasConsumedCredentialDigest(record, params.scope, suppliedDigest)) {
    throw new ProvisioningError(
      401,
      'CREDENTIAL_ALREADY_USED',
      `This single-use ${params.scope} credential has already been redeemed and cannot be replayed.`
    );
  }

  const nowMs = Date.now();
  let matchedSource: 'HOST_ISSUED' | 'ENV_VAR' | 'SECRET_FILE' | null = null;
  let actorLabel = 'host:operator';
  let cleanupAdvisory: string | null = null;

  const issued = hostIssuedCredentials.get(suppliedDigest);
  if (issued && issued.scope === params.scope) {
    if (issued.consumed) {
      throw new ProvisioningError(
        401,
        'CREDENTIAL_ALREADY_USED',
        `This single-use ${params.scope} credential has already been redeemed and cannot be replayed.`
      );
    }
    if (nowMs > issued.expiresAtMs) {
      hostIssuedCredentials.delete(suppliedDigest);
      throw new ProvisioningError(
        401,
        'CREDENTIAL_EXPIRED',
        `This ${params.scope} credential has expired. Issue a fresh short-lived host credential.`
      );
    }
    issued.consumed = true;
    hostIssuedCredentials.delete(suppliedDigest);
    matchedSource = 'HOST_ISSUED';
    actorLabel = issued.actorLabel;
  }

  if (!matchedSource) {
    const envCred = resolveEnvConfiguredCredential(params.scope);
    if (envCred && timingSafeHexEquals(suppliedDigest, envCred.digestSha256)) {
      if (nowMs > envCred.expiresAtMs) {
        throw new ProvisioningError(
          401,
          'CREDENTIAL_EXPIRED',
          `The host-configured ${params.scope} credential has expired. Provision a fresh short-lived credential.`
        );
      }
      matchedSource = envCred.source;
      actorLabel = envCred.source === 'SECRET_FILE' ? 'host:secret_file' : 'host:env_var';
      if (envCred.source === 'ENV_VAR') {
        delete process.env[envCred.envVarName];
        cleanupAdvisory = `Consumed ${envCred.envVarName} and cleared it from process memory. Remove the persistent environment secret from host/orchestrator configuration.`;
      } else {
        cleanupAdvisory = `Consumed ${envCred.fileEnvVarName}. The host/orchestrator operator must remove or unmount the persistent secret file.`;
      }
    }
  }

  if (!matchedSource) {
    throw new ProvisioningError(
      401,
      'INVALID_BOOTSTRAP_CREDENTIAL',
      `Invalid or unrecognized ${params.scope} authorization credential.`
    );
  }

  record = recordConsumedCredential(ctx.statePath, record, {
    scope: params.scope,
    digestSha256: suppliedDigest,
    actor: actorLabel,
    source: matchedSource,
  });

  const nowIso = new Date(nowMs).toISOString();
  const sessionTtl = resolveBoundedTtlSeconds(params.sessionTtlSeconds, DEFAULT_SESSION_TTL_SECONDS);
  const expiresAtIso = new Date(nowMs + sessionTtl * 1000).toISOString();

  if (params.scope === 'setup') {
    record = {
      ...record,
      state: 'SETUP_IN_PROGRESS',
      setupStartedAt: record.setupStartedAt || nowIso,
      wizardProgress: buildDefaultWizardProgress(record),
      lastStateTransitionAt: nowIso,
      lastStateReason: `Host-authorized setup session initiated by ${actorLabel}.`,
      operatorCleanupAdvisory: cleanupAdvisory ?? record.operatorCleanupAdvisory,
    };
  } else {
    const previousState = record.state;
    record = appendRecoveryAuditEntry(
      {
        ...record,
        state: 'RECOVERY_IN_PROGRESS',
        preRecoveryState: previousState,
        lastStateTransitionAt: nowIso,
        lastStateReason: `Host-authorized recovery session initiated by ${actorLabel} from state '${previousState}'.`,
        operatorCleanupAdvisory: cleanupAdvisory ?? record.operatorCleanupAdvisory,
      },
      {
        action: 'RECOVERY_SESSION_STARTED',
        actor: actorLabel,
        fromState: previousState,
        toState: 'RECOVERY_IN_PROGRESS',
        reason: `Single-use recovery authorization redeemed (${matchedSource}).`,
      }
    );
  }

  writeInstallationStateAtomic(record, ctx.statePath);
  ctx.onLifecycleUpdated(record);

  const sessionPrefix = params.scope === 'setup' ? 'prov_setup_' : 'prov_recov_';
  const sessionToken = `${sessionPrefix}${crypto.randomBytes(24).toString('hex')}`;
  const sessionId = `psess_${crypto.randomUUID().slice(0, 12)}`;
  const tokenHashSha256 = computeSessionTokenHash(sessionToken);

  activeSessions.set(tokenHashSha256, {
    sessionId,
    scope: params.scope,
    tokenHashSha256,
    actorLabel,
    issuedAt: nowIso,
    expiresAt: expiresAtIso,
    lastUsedAt: nowIso,
    ipAddress: params.ipAddress,
    credentialSource: matchedSource,
    revokedAt: null,
  });

  return {
    sessionToken,
    sessionId,
    scope: params.scope,
    expiresAt: expiresAtIso,
    lifecycleState: record.state,
    operatorCleanupAdvisory: cleanupAdvisory,
  };
}

export function verifyProvisioningSession(
  rawSessionToken: string | null | undefined,
  requiredScope: ProvisioningCredentialScope
): ProvisioningSessionRecord {
  purgeExpiredSessions();
  if (!rawSessionToken || !rawSessionToken.trim()) {
    throw new ProvisioningError(
      401,
      'PROVISIONING_SESSION_REQUIRED',
      `An active restricted ${requiredScope} session token is required.`
    );
  }
  const tokenHash = computeSessionTokenHash(rawSessionToken.trim());
  const session = activeSessions.get(tokenHash);
  if (!session || session.revokedAt) {
    throw new ProvisioningError(
      401,
      'INVALID_PROVISIONING_SESSION',
      `Restricted ${requiredScope} session is invalid, expired, or has been revoked.`
    );
  }
  if (Date.parse(session.expiresAt) <= Date.now()) {
    activeSessions.delete(tokenHash);
    throw new ProvisioningError(
      401,
      'PROVISIONING_SESSION_EXPIRED',
      `Restricted ${requiredScope} session has expired.`
    );
  }
  if (session.scope !== requiredScope) {
    throw new ProvisioningError(
      403,
      'PROVISIONING_SESSION_SCOPE_MISMATCH',
      `A '${session.scope}' session cannot be used for '${requiredScope}' operations.`
    );
  }
  session.lastUsedAt = new Date().toISOString();
  return session;
}

export function revokeProvisioningSession(rawSessionToken: string | null | undefined): boolean {
  if (!rawSessionToken || !rawSessionToken.trim()) return false;
  const tokenHash = computeSessionTokenHash(rawSessionToken.trim());
  const session = activeSessions.get(tokenHash);
  if (!session) return false;
  session.revokedAt = new Date().toISOString();
  activeSessions.delete(tokenHash);

  if (runtimeContext) {
    const record = readInstallationState(runtimeContext.statePath);
    if (record) {
      const nowIso = new Date().toISOString();
      if (session.scope === 'setup' && record.state === 'SETUP_IN_PROGRESS') {
        const next: InstallationLifecycleRecord = {
          ...record,
          state: 'INTERRUPTED_INSTALLATION',
          lastStateTransitionAt: nowIso,
          lastStateReason: 'Setup session terminated before provisioning completed.',
        };
        writeInstallationStateAtomic(next, runtimeContext.statePath);
        runtimeContext.onLifecycleUpdated(next);
      } else if (session.scope === 'recovery' && record.state === 'RECOVERY_IN_PROGRESS') {
        const next: InstallationLifecycleRecord = {
          ...record,
          state: record.preRecoveryState || 'RECOVERY_REQUIRED_MISSING_DB',
          preRecoveryState: null,
          lastStateTransitionAt: nowIso,
          lastStateReason: 'Recovery session ended before recovery completed.',
        };
        writeInstallationStateAtomic(next, runtimeContext.statePath);
        runtimeContext.onLifecycleUpdated(next);
      }
    }
  }
  return true;
}

// ============================================================================
// WAVE 3A / 3B — SETUP PREREQUISITES, RESUMABLE STATE, DATABASE & SECRETS
// ============================================================================

export async function getSetupPrerequisitesWithSession(sessionToken: string) {
  verifyProvisioningSession(sessionToken, 'setup');
  const ctx = requireRuntimeContext();
  return evaluateInstallationPrerequisites({
    dataDir: resolveActiveDataDir(ctx),
    sqliteDbPath: resolveActiveSqlitePath(ctx),
  });
}

export function getSetupStateWithSession(sessionToken: string) {
  const session = verifyProvisioningSession(sessionToken, 'setup');
  const ctx = requireRuntimeContext();
  const record = loadOrInitLifecycleRecord(ctx);
  const configPath = resolveActiveConfigPath(ctx);
  const sqlitePath = resolveActiveSqlitePath(ctx);
  const runtimeCfg = readRuntimeConfig(configPath);
  const sanitizedMssql = getSanitizedMssqlProfile(configPath);
  const secretOverview = getSetupSecretProtectionStatusWithSession(sessionToken);

  return {
    sessionId: session.sessionId,
    actorLabel: session.actorLabel,
    expiresAt: session.expiresAt,
    installationId: record.installationId,
    lifecycleState: record.state,
    environmentMode: record.environmentMode,
    wizardProgress: buildDefaultWizardProgress(record),
    database: {
      activeDialect: getActiveDialect(),
      configuredProvider: runtimeCfg.activeProvider,
      providerStatus: getProviderStatus(),
      sqlitePathDisplay: path.basename(sqlitePath),
      sqliteExists: fs.existsSync(sqlitePath),
      mssqlProfile: sanitizedMssql,
      documentStorageMode: runtimeCfg.documentStorageMode,
    },
    secretProtection: secretOverview,
    enabledAuthProviders: record.enabledAuthProviders,
    supportedAuthProviders: ENTERPRISE_AUTH_PROVIDERS,
  };
}

export function saveSetupProgressWithSession(
  sessionToken: string,
  patch: Partial<InstallationWizardProgress>
): InstallationWizardProgress {
  verifyProvisioningSession(sessionToken, 'setup');
  const ctx = requireRuntimeContext();
  const record = loadOrInitLifecycleRecord(ctx);
  const prev = buildDefaultWizardProgress(record);

  const clampedStep =
    typeof patch.currentStep === 'number' && Number.isInteger(patch.currentStep)
      ? Math.min(Math.max(patch.currentStep, 1), 8)
      : prev.currentStep;

  const completedSteps = Array.isArray(patch.completedSteps)
    ? Array.from(
        new Set(
          patch.completedSteps
            .map((s) => Number(s))
            .filter((s) => Number.isInteger(s) && s >= 1 && s <= 8)
        )
      ).sort((a, b) => a - b)
    : prev.completedSteps;

  const nextProgress: InstallationWizardProgress = {
    ...prev,
    currentStep: clampedStep,
    completedSteps,
    databaseConfigured:
      typeof patch.databaseConfigured === 'boolean' ? patch.databaseConfigured : prev.databaseConfigured,
    databaseDialectSelected:
      patch.databaseDialectSelected === 'mssql' || patch.databaseDialectSelected === 'sqlite'
        ? patch.databaseDialectSelected
        : prev.databaseDialectSelected,
    secretProtectionVerified:
      typeof patch.secretProtectionVerified === 'boolean'
        ? patch.secretProtectionVerified
        : prev.secretProtectionVerified,
    adminStepDraftUsername:
      typeof patch.adminStepDraftUsername === 'string'
        ? patch.adminStepDraftUsername.trim().toLowerCase().slice(0, 64)
        : prev.adminStepDraftUsername,
    organizationConfigured:
      typeof patch.organizationConfigured === 'boolean'
        ? patch.organizationConfigured
        : prev.organizationConfigured,
    authConfigured:
      typeof patch.authConfigured === 'boolean' ? patch.authConfigured : prev.authConfigured,
    appearanceConfigured:
      typeof patch.appearanceConfigured === 'boolean'
        ? patch.appearanceConfigured
        : prev.appearanceConfigured,
    selectedPaletteId: isValidEnterprisePaletteId(patch.selectedPaletteId)
      ? patch.selectedPaletteId
      : prev.selectedPaletteId,
    selectedAppearanceMode: isValidAppearanceMode(patch.selectedAppearanceMode)
      ? patch.selectedAppearanceMode
      : prev.selectedAppearanceMode,
    installationProfile:
      patch.installationProfile === 'DEMONSTRATION' || patch.installationProfile === 'PRODUCTION'
        ? patch.installationProfile
        : prev.installationProfile,
    updatedAt: new Date().toISOString(),
  };

  const updated: InstallationLifecycleRecord = {
    ...record,
    wizardProgress: nextProgress,
  };
  writeInstallationStateAtomic(updated, ctx.statePath);
  ctx.onLifecycleUpdated(updated);
  return nextProgress;
}

export interface SetupDatabaseInput {
  dialect: DatabaseDialect;
  /** Optional relative SQLite filename inside active dataDir (never escapes dataDir) */
  sqliteFilename?: string;
  /** MSSQL target server & options */
  mssql?: {
    server: string;
    port?: number;
    instanceName?: string;
    database: string;
    authMode: 'sql' | 'ntlm' | 'windows' | 'azure_ad_token';
    /** Application runtime database account */
    username?: string;
    password?: string;
    domain?: string;
    encrypt?: boolean;
    trustServerCertificate?: boolean;
    createDatabaseIfMissing?: boolean;
    /** Optional temporary privileged setup credentials (used ONLY during setup DB creation, NEVER stored) */
    setupCredentials?: {
      username?: string;
      password?: string;
      domain?: string;
      authMode?: 'sql' | 'ntlm';
    } | null;
  };
}

function normalizeAndValidateMssqlInput(
  raw: NonNullable<SetupDatabaseInput['mssql']>
): {
  runtimeConfig: MssqlConnectionConfig;
  setupConfig: MssqlConnectionConfig | null;
} {
  const server = String(raw.server || '').trim();
  const database = String(raw.database || '').trim();
  if (!server) {
    throw new ProvisioningError(400, 'INVALID_MSSQL_SERVER', 'Microsoft SQL Server host or server name is required.');
  }
  if (!database || !/^[A-Za-z0-9_$-]{1,128}$/.test(database)) {
    throw new ProvisioningError(
      400,
      'INVALID_MSSQL_DATABASE',
      'A valid SQL Server database name (alphanumeric, underscore, hyphen, or $) is required.'
    );
  }
  const rawAuthMode = String(raw.authMode || 'sql').trim().toLowerCase();
  // Never invent unsupported native Windows Integrated SSPI/Kerberos authentication on non-SSPI driver
  if (rawAuthMode === 'windows' && !String(raw.domain || '').trim()) {
    throw new ProvisioningError(
      400,
      'UNSUPPORTED_MSSQL_AUTH_MODE',
      'Native Windows Integrated SSPI authentication is not supported directly by the pure-JS Tedious SQL Server driver. Use SQL Server Authentication (sql) or Domain NTLM credentials (ntlm with domain, username, and password).'
    );
  }
  const effectiveAuthMode: MssqlConnectionConfig['authMode'] =
    rawAuthMode === 'ntlm' || rawAuthMode === 'windows'
      ? 'windows'
      : rawAuthMode === 'azure_ad_token'
      ? 'azure_ad_token'
      : 'sql';

  const username = String(raw.username || '').trim();
  const password = String(raw.password || '');
  const domain = String(raw.domain || '').trim() || undefined;
  if (effectiveAuthMode === 'sql' && (!username || !password)) {
    throw new ProvisioningError(
      400,
      'MISSING_MSSQL_RUNTIME_CREDENTIALS',
      'SQL Server runtime username and password are required.'
    );
  }
  if (effectiveAuthMode === 'windows' && (!domain || !username || !password)) {
    throw new ProvisioningError(
      400,
      'MISSING_MSSQL_NTLM_CREDENTIALS',
      'NTLM authentication requires domain, username, and password.'
    );
  }

  const portNum = Number(raw.port ?? 1433);
  if (!raw.instanceName && (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535)) {
    throw new ProvisioningError(400, 'INVALID_MSSQL_PORT', 'SQL Server TCP port must be between 1 and 65535.');
  }

  const runtimeConfig: MssqlConnectionConfig = {
    server,
    port: raw.instanceName ? 1433 : portNum,
    instanceName: raw.instanceName ? String(raw.instanceName).trim() : undefined,
    database,
    authMode: effectiveAuthMode,
    username,
    password,
    domain,
    encrypt: raw.encrypt !== false,
    trustServerCertificate: Boolean(raw.trustServerCertificate),
    connectionTimeoutMs: 15000,
    requestTimeoutMs: 60000,
  };

  let setupConfig: MssqlConnectionConfig | null = null;
  if (raw.setupCredentials && raw.setupCredentials.username && raw.setupCredentials.password) {
    const setupMode = raw.setupCredentials.authMode === 'ntlm' ? 'windows' : 'sql';
    setupConfig = {
      ...runtimeConfig,
      authMode: setupMode,
      username: String(raw.setupCredentials.username).trim(),
      password: String(raw.setupCredentials.password),
      domain: raw.setupCredentials.domain ? String(raw.setupCredentials.domain).trim() : domain,
    };
  }

  return { runtimeConfig, setupConfig };
}

function inspectExistingSqliteFileReadOnly(sqlitePath: string): {
  exists: boolean;
  sizeBytes: number;
  hasUsersTable: boolean;
  userCount: number;
  hasSchemaMigrations: boolean;
  appliedMigrationsCount: number;
  integrityOk: boolean | null;
  warning: string | null;
} {
  if (!fs.existsSync(sqlitePath)) {
    return {
      exists: false,
      sizeBytes: 0,
      hasUsersTable: false,
      userCount: 0,
      hasSchemaMigrations: false,
      appliedMigrationsCount: 0,
      integrityOk: null,
      warning: null,
    };
  }
  const stat = fs.statSync(sqlitePath);
  if (stat.size === 0) {
    return {
      exists: true,
      sizeBytes: 0,
      hasUsersTable: false,
      userCount: 0,
      hasSchemaMigrations: false,
      appliedMigrationsCount: 0,
      integrityOk: true,
      warning: 'An empty SQLite file already exists at the target path; initial migrations will initialize it non-destructively.',
    };
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(sqlitePath, { readOnly: true });
    const integrity = db.prepare('PRAGMA integrity_check;').all() as Array<Record<string, any>>;
    const integrityOk =
      integrity.length === 1 && String(Object.values(integrity[0] || {})[0] || '').toLowerCase() === 'ok';
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tableSet = new Set(tables.map((t) => t.name));
    const hasUsersTable = tableSet.has('users');
    const hasSchemaMigrations = tableSet.has('schema_migrations');
    const userCount = hasUsersTable
      ? Number((db.prepare('SELECT COUNT(*) AS count FROM users').get() as any)?.count ?? 0)
      : 0;
    const appliedMigrationsCount = hasSchemaMigrations
      ? Number((db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get() as any)?.count ?? 0)
      : 0;

    return {
      exists: true,
      sizeBytes: stat.size,
      hasUsersTable,
      userCount,
      hasSchemaMigrations,
      appliedMigrationsCount,
      integrityOk,
      warning:
        userCount > 0
          ? `Existing database already contains ${userCount} user account(s). AssetPlus will NEVER overwrite an existing database.`
          : null,
    };
  } catch (err: any) {
    return {
      exists: true,
      sizeBytes: stat.size,
      hasUsersTable: false,
      userCount: 0,
      hasSchemaMigrations: false,
      appliedMigrationsCount: 0,
      integrityOk: false,
      warning: err?.message || 'Existing file at target path could not be opened as a valid SQLite database.',
    };
  } finally {
    db?.close();
  }
}

export async function testSetupDatabaseConnectionWithSession(
  sessionToken: string,
  input: SetupDatabaseInput
) {
  verifyProvisioningSession(sessionToken, 'setup');
  const ctx = requireRuntimeContext();

  if (input.dialect === 'sqlite') {
    const dataDir = resolveActiveDataDir(ctx);
    const defaultSqlite = resolveActiveSqlitePath(ctx);
    const targetPath = input.sqliteFilename?.trim()
      ? resolveConfinedPath(dataDir, path.join(dataDir, path.basename(input.sqliteFilename.trim())), 'SQLite database path')
      : defaultSqlite;

    const parentDir = path.dirname(targetPath);
    let writable = false;
    try {
      if (fs.existsSync(parentDir)) {
        fs.accessSync(parentDir, fs.constants.R_OK | fs.constants.W_OK);
        writable = true;
      } else {
        fs.accessSync(path.dirname(parentDir), fs.constants.R_OK | fs.constants.W_OK);
        writable = true;
      }
    } catch {
      writable = false;
    }

    const inspection = inspectExistingSqliteFileReadOnly(targetPath);
    const blockedByExistingUsers = inspection.exists && inspection.userCount > 0;
    const blockedByCorruption = inspection.exists && inspection.integrityOk === false;

    return {
      success: writable && !blockedByExistingUsers && !blockedByCorruption,
      dialect: 'sqlite' as const,
      targetFilename: path.basename(targetPath),
      directoryWritable: writable,
      existingDatabase: inspection,
      overwritesExistingData: false,
      message: blockedByExistingUsers
        ? `Target SQLite file already contains ${inspection.userCount} user account(s). Overwriting existing data is blocked; choose a clean path or use Recovery Console.`
        : blockedByCorruption
        ? 'Target SQLite file failed integrity validation and will not be overwritten.'
        : !writable
        ? 'Configured data directory is not writable by the service account.'
        : inspection.exists
        ? 'Existing empty/unprovisioned SQLite file verified and ready for non-destructive setup.'
        : 'SQLite storage path is writable and ready for clean initialization.',
    };
  }

  if (input.dialect === 'mssql') {
    if (!input.mssql) {
      throw new ProvisioningError(400, 'MISSING_MSSQL_CONFIG', 'Microsoft SQL Server configuration payload is required.');
    }
    const { runtimeConfig, setupConfig } = normalizeAndValidateMssqlInput(input.mssql);
    const runtimeTest = await testMssqlConnection(runtimeConfig);
    let setupTest = null;
    if (setupConfig) {
      setupTest = await testMssqlConnection(setupConfig);
    }

    const effectiveSuccess =
      runtimeTest.success || Boolean(setupTest?.success && input.mssql.createDatabaseIfMissing);

    return {
      success: effectiveSuccess,
      dialect: 'mssql' as const,
      fallbackToSqlite: false,
      runtimeConnection: runtimeTest,
      setupConnection: setupTest,
      message: runtimeTest.success
        ? runtimeTest.databaseExists
          ? `Connected to Microsoft SQL Server (${runtimeTest.serverVersion || 'SQL Server'}). Target database "${runtimeConfig.database}" exists.`
          : `Connected to Microsoft SQL Server (${runtimeTest.serverVersion || 'SQL Server'}). Target database "${runtimeConfig.database}" does not exist yet${runtimeTest.canCreateDatabase ? ' and can be created.' : '; privileged setup credentials or pre-creation required.'}`
        : setupTest?.success
        ? `Temporary setup account connected to SQL Server; target database "${runtimeConfig.database}" can be created before switching to the runtime account.`
        : runtimeTest.error || 'Unable to connect to Microsoft SQL Server. No silent fallback to SQLite will occur.',
    };
  }

  throw new ProvisioningError(400, 'UNSUPPORTED_DIALECT', `Unsupported database dialect '${String(input.dialect)}'.`);
}

export async function configureSetupDatabaseWithSession(
  sessionToken: string,
  input: SetupDatabaseInput
) {
  const session = verifyProvisioningSession(sessionToken, 'setup');
  const ctx = requireRuntimeContext();
  const record = loadOrInitLifecycleRecord(ctx);
  if (record.hasCompletedProvisioning) {
    throw new ProvisioningError(409, 'ALREADY_PROVISIONED', 'Database configuration cannot be modified through first-run setup after provisioning completes.');
  }

  const configPath = resolveActiveConfigPath(ctx);

  if (input.dialect === 'sqlite') {
    const dataDir = resolveActiveDataDir(ctx);
    const defaultSqlite = resolveActiveSqlitePath(ctx);
    const targetPath = input.sqliteFilename?.trim()
      ? resolveConfinedPath(dataDir, path.join(dataDir, path.basename(input.sqliteFilename.trim())), 'SQLite database path')
      : defaultSqlite;

    const inspection = inspectExistingSqliteFileReadOnly(targetPath);
    if (inspection.exists && inspection.userCount > 0) {
      throw new ProvisioningError(
        409,
        'EXISTING_DATABASE_PROTECTED',
        `Refusing to overwrite existing SQLite database containing ${inspection.userCount} user account(s).`
      );
    }
    if (inspection.exists && inspection.integrityOk === false) {
      throw new ProvisioningError(
        409,
        'CORRUPT_EXISTING_DATABASE',
        'Existing file at target SQLite path is corrupt or unreadable and will not be overwritten.'
      );
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const currentCfg = readRuntimeConfig(configPath);
    writeRuntimeConfig(
      {
        ...currentCfg,
        activeProvider: 'sqlite',
        documentStorageMode: 'filesystem',
      },
      configPath
    );

    const provider = await initializeDatabaseProviderRegistry({
      configPath,
      sqliteDbPath: targetPath,
    });
    if (!provider) {
      throw new ProvisioningError(
        500,
        'SQLITE_INIT_FAILED',
        getLastProviderInitError() || 'Failed to initialize SQLite database provider.'
      );
    }
    await seedRequiredBaselineData(provider, { seedStarterOrganization: false });
    const schemaCompat = await evaluateDatabaseSchemaCompatibility();

    const prevProg = buildDefaultWizardProgress(record);
    const nextProgress: InstallationWizardProgress = {
      ...prevProg,
      currentStep: Math.max(prevProg.currentStep, 4),
      completedSteps: Array.from(new Set([...prevProg.completedSteps, 3])).sort((a, b) => a - b),
      databaseConfigured: true,
      databaseDialectSelected: 'sqlite',
      updatedAt: new Date().toISOString(),
    };
    const updated: InstallationLifecycleRecord = {
      ...record,
      databaseDialect: 'sqlite',
      databaseTargetHint: targetPath,
      wizardProgress: nextProgress,
      lastStateReason: `SQLite storage configured and migrated during setup by ${session.actorLabel}.`,
    };
    writeInstallationStateAtomic(updated, ctx.statePath);
    ctx.onLifecycleUpdated(updated);

    return {
      success: true,
      dialect: 'sqlite' as const,
      schemaCompatibility: schemaCompat,
      wizardProgress: nextProgress,
      message: 'SQLite database configured and versioned migrations verified without overwriting existing data.',
    };
  }

  if (input.dialect === 'mssql') {
    if (!input.mssql) {
      throw new ProvisioningError(400, 'MISSING_MSSQL_CONFIG', 'Microsoft SQL Server configuration payload is required.');
    }
    const { runtimeConfig, setupConfig } = normalizeAndValidateMssqlInput(input.mssql);

    // 1. If authorized to create missing database, use temporary setup credentials (or runtime creds) and discard setup creds immediately.
    if (input.mssql.createDatabaseIfMissing) {
      const creationCfg = setupConfig || runtimeConfig;
      try {
        await ensureMssqlDatabaseExists(creationCfg);
      } catch (err: any) {
        throw new ProvisioningError(
          400,
          'MSSQL_DATABASE_CREATION_FAILED',
          err?.message || 'Failed to create target Microsoft SQL Server database. No fallback to SQLite occurred.'
        );
      }
    }

    // 2. Verify runtime account connectivity BEFORE saving encrypted profile (fail-closed, zero SQLite fallback)
    const testRes = await testMssqlConnection(runtimeConfig);
    if (!testRes.success) {
      throw new ProvisioningError(
        400,
        'MSSQL_CONNECTION_FAILED',
        testRes.error || 'Runtime Microsoft SQL Server connection failed. Configuration was not activated and no SQLite fallback occurred.'
      );
    }

    // 3. Persist ONLY runtime credentials strictly inside Secret Vault / encrypted config (never temporary setup credentials!)
    const sanitized = saveEncryptedMssqlProfile(
      runtimeConfig,
      {
        testedAt: new Date().toISOString(),
        success: true,
        serverVersion: testRes.serverVersion,
      },
      configPath,
      session.actorLabel
    );

    const currentCfg = readRuntimeConfig(configPath);
    writeRuntimeConfig(
      {
        ...currentCfg,
        activeProvider: 'mssql',
      },
      configPath
    );

    const provider = await initializeDatabaseProviderRegistry({
      configPath,
      profileOverride: runtimeConfig,
    });
    if (!provider) {
      throw new ProvisioningError(
        503,
        'MSSQL_ACTIVATION_FAILED',
        getLastProviderInitError() || 'Failed to activate Microsoft SQL Server provider and apply migrations.'
      );
    }
    await seedRequiredBaselineData(provider, { seedStarterOrganization: false });
    const schemaCompat = await evaluateDatabaseSchemaCompatibility();

    const prevProg = buildDefaultWizardProgress(record);
    const nextProgress: InstallationWizardProgress = {
      ...prevProg,
      currentStep: Math.max(prevProg.currentStep, 4),
      completedSteps: Array.from(new Set([...prevProg.completedSteps, 3])).sort((a, b) => a - b),
      databaseConfigured: true,
      databaseDialectSelected: 'mssql',
      updatedAt: new Date().toISOString(),
    };
    const updated: InstallationLifecycleRecord = {
      ...record,
      databaseDialect: 'mssql',
      databaseTargetHint: `${runtimeConfig.server}/${runtimeConfig.database}`,
      vaultRequiredForStartup: true,
      wizardProgress: nextProgress,
      lastStateReason: `Microsoft SQL Server configured and migrated during setup by ${session.actorLabel}.`,
    };
    writeInstallationStateAtomic(updated, ctx.statePath);
    ctx.onLifecycleUpdated(updated);

    return {
      success: true,
      dialect: 'mssql' as const,
      sanitizedProfile: sanitized,
      schemaCompatibility: schemaCompat,
      wizardProgress: nextProgress,
      message: 'Microsoft SQL Server runtime profile stored in encrypted Secret Vault and schema migrations verified.',
    };
  }

  throw new ProvisioningError(400, 'UNSUPPORTED_DIALECT', `Unsupported database dialect '${String(input.dialect)}'.`);
}

export function getSetupSecretProtectionStatusWithSession(sessionToken: string) {
  verifyProvisioningSession(sessionToken, 'setup');
  const envMode = resolveEnvironmentMode();
  let status: ReturnType<ReturnType<typeof getSecretManagementService>['getStatus']> | null = null;
  try {
    status = getSecretManagementService().getStatus();
  } catch {
    status = null;
  }

  const productionGrade = Boolean(status?.protector?.productionGrade);
  return {
    vaultState: status?.vaultState || 'UNINITIALIZED',
    vaultId: status?.vaultId || null,
    activeRmkVersion: status?.activeRmkVersion ?? 0,
    activeDekVersion: status?.activeDekVersion ?? 0,
    totalSecrets: status?.totalSecrets ?? 0,
    protector: status?.protector || {
      type: 'UNINITIALIZED',
      displayName: 'Uninitialized',
      productionGrade: false,
      healthy: false,
    },
    isDevelopmentOnlyProtector: !productionGrade,
    nonProductionWarning: !productionGrade
      ? 'Current key protector is a development-only local seal. Do NOT use development-only custody for production deployments; configure Windows DPAPI, Azure Key Vault, or an externally mounted OS/HSM keystore.'
      : null,
    productionBlockingIssue:
      envMode === 'PRODUCTION' && !productionGrade
        ? 'Production environment requires a production-grade key protector (Windows DPAPI, Azure Key Vault, or External OS Keystore).'
        : null,
    supportedEnterpriseProtectors: [
      {
        id: 'windows_dpapi',
        name: 'Windows DPAPI (Service Identity)',
        productionGrade: true,
        guidance: 'Recommended for Windows Server / IIS deployments using a dedicated gMSA or domain service account.',
      },
      {
        id: 'azure_key_vault',
        name: 'Azure Key Vault (Managed Identity / Service Principal)',
        productionGrade: true,
        guidance: 'Recommended for cloud and hybrid deployments with centralized HSM-backed key wrapping.',
      },
      {
        id: 'external_keystore',
        name: 'External / OS Keystore (Mounted Secret Volume)',
        productionGrade: true,
        guidance: 'Recommended for Linux containers and Kubernetes using externally mounted 0600 key material outside data/.',
      },
      {
        id: 'dev_local',
        name: 'Development-Only Local Seal (Non-Production)',
        productionGrade: false,
        guidance: 'Permitted exclusively for local development and evaluation environments.',
      },
    ],
  };
}

export async function exportSetupProtectedKeyBackupWithSession(
  sessionToken: string,
  passphrase: string
) {
  const session = verifyProvisioningSession(sessionToken, 'setup');
  const ctx = requireRuntimeContext();
  const check = validateBackupPassphrase(passphrase);
  if (!check.valid) {
    throw new ProvisioningError(400, 'WEAK_RECOVERY_PASSPHRASE', check.error || 'Invalid key backup passphrase.');
  }
  const svc = getSecretManagementService();
  if (!svc.isUnlocked()) {
    throw new ProvisioningError(
      409,
      'VAULT_NOT_UNLOCKED',
      'Secret Vault is not unlocked; Protected Key Backup export cannot proceed.'
    );
  }
  const bundle = await svc.exportProtectedBackup(passphrase, session.actorLabel);

  const record = loadOrInitLifecycleRecord(ctx);
  const prevProg = buildDefaultWizardProgress(record);
  const nextProgress: InstallationWizardProgress = {
    ...prevProg,
    secretProtectionVerified: true,
    completedSteps: Array.from(new Set([...prevProg.completedSteps, 4])).sort((a, b) => a - b),
    updatedAt: new Date().toISOString(),
  };
  const updated: InstallationLifecycleRecord = {
    ...record,
    wizardProgress: nextProgress,
  };
  writeInstallationStateAtomic(updated, ctx.statePath);
  ctx.onLifecycleUpdated(updated);

  return {
    bundle,
    filename: `AssetPlus_ProtectedKeyBackup_${new Date().toISOString().slice(0, 10)}.json`,
    wizardProgress: nextProgress,
  };
}

export function confirmSetupSecretProtectionWithSession(sessionToken: string) {
  verifyProvisioningSession(sessionToken, 'setup');
  const ctx = requireRuntimeContext();
  const overview = getSetupSecretProtectionStatusWithSession(sessionToken);
  if (overview.vaultState === 'LOCKED_RECOVERY_REQUIRED') {
    throw new ProvisioningError(
      409,
      'VAULT_LOCKED',
      'Secret Vault is locked. Restore encryption key custody via the Enterprise Recovery Console before continuing.'
    );
  }
  if (overview.productionBlockingIssue) {
    throw new ProvisioningError(409, 'PRODUCTION_KEY_PROTECTOR_REQUIRED', overview.productionBlockingIssue);
  }

  const record = loadOrInitLifecycleRecord(ctx);
  const prevProg = buildDefaultWizardProgress(record);
  const nextProgress: InstallationWizardProgress = {
    ...prevProg,
    currentStep: Math.max(prevProg.currentStep, 5),
    completedSteps: Array.from(new Set([...prevProg.completedSteps, 4])).sort((a, b) => a - b),
    secretProtectionVerified: true,
    updatedAt: new Date().toISOString(),
  };
  const updated: InstallationLifecycleRecord = {
    ...record,
    wizardProgress: nextProgress,
  };
  writeInstallationStateAtomic(updated, ctx.statePath);
  ctx.onLifecycleUpdated(updated);

  return {
    confirmed: true,
    secretProtection: overview,
    wizardProgress: nextProgress,
  };
}

// ============================================================================
// WAVE 3C — INITIAL GLOBAL ADMINISTRATOR, ORGANIZATION & RBAC PROVISIONING
// ============================================================================

export async function completeSetupWithSession(params: {
  sessionToken: string;
  adminUsername?: string;
  adminDisplayName?: string;
  adminEmail?: string;
  adminPassword: string;
  adminPasswordConfirm?: string;
  enabledAuthProviders?: string[];
  installationProfile?: 'PRODUCTION' | 'DEMONSTRATION';
  seedStarterOrganization?: boolean;
  company?: StarterOrganizationInput;
}): Promise<{
  installationId: string;
  lifecycleState: InstallationLifecycleRecord['state'];
  adminUsername: string;
  organizationProvisioned: boolean;
  enabledAuthProviders: EnterpriseAuthProviderId[];
  installationProfile: 'PRODUCTION' | 'DEMONSTRATION';
  provisionedAt: string;
}> {
  const session = verifyProvisioningSession(params.sessionToken, 'setup');
  const ctx = requireRuntimeContext();

  if (setupMutationInFlight) {
    throw new ProvisioningError(
      409,
      'SETUP_CONCURRENT_CONFLICT',
      'Another provisioning completion operation is already executing.'
    );
  }
  setupMutationInFlight = true;

  try {
    const record = loadOrInitLifecycleRecord(ctx);
    if (record.state !== 'SETUP_IN_PROGRESS') {
      throw new ProvisioningError(
        409,
        'SETUP_STATE_INVALID',
        `Cannot complete setup from lifecycle state '${record.state}'.`
      );
    }
    if (record.hasCompletedProvisioning) {
      throw new ProvisioningError(
        409,
        'ALREADY_PROVISIONED',
        'Installation has already completed provisioning.'
      );
    }

    // Validate auth providers strictly against the 4 agreed providers AND prevent admin lockout
    let enabledProviders: EnterpriseAuthProviderId[] = ['LOCAL_AUTH'];
    if (params.enabledAuthProviders !== undefined) {
      if (!Array.isArray(params.enabledAuthProviders) || params.enabledAuthProviders.length === 0) {
        throw new ProvisioningError(
          400,
          'INVALID_AUTH_PROVIDERS',
          'At least one supported authentication provider must be selected.'
        );
      }
      const validated: EnterpriseAuthProviderId[] = [];
      for (const raw of params.enabledAuthProviders) {
        const candidate = String(raw || '').trim().toUpperCase() as EnterpriseAuthProviderId;
        if (!VALID_AUTH_PROVIDER_IDS.has(candidate)) {
          throw new ProvisioningError(
            400,
            'UNSUPPORTED_AUTH_PROVIDER',
            `Unsupported authentication provider '${String(raw)}'. Allowed providers: ${Array.from(VALID_AUTH_PROVIDER_IDS).join(', ')}.`
          );
        }
        if (!validated.includes(candidate)) validated.push(candidate);
      }
      if (!validated.includes('LOCAL_AUTH')) {
        throw new ProvisioningError(
          400,
          'ADMIN_LOCKOUT_PREVENTED',
          'Local Authentication (LOCAL_AUTH) must remain enabled during initial installation to prevent administrator lockout. Configure and live-verify external identity providers (IIS Windows Auth, Microsoft Entra ID, AD FS) in Administration before disabling Local Authentication.'
        );
      }
      enabledProviders = validated;
    }

    // Validate password confirmation if supplied
    if (
      params.adminPasswordConfirm !== undefined &&
      params.adminPassword !== params.adminPasswordConfirm
    ) {
      throw new ProvisioningError(
        400,
        'PASSWORD_CONFIRMATION_MISMATCH',
        'Administrator password and confirmation password do not match.'
      );
    }

    // Validate initial admin password (15+ char policy, non-predictable)
    try {
      validateInitialAdminPassword(params.adminPassword);
    } catch (err: any) {
      throw new ProvisioningError(400, 'WEAK_ADMIN_PASSWORD', err?.message || 'Invalid administrator password.');
    }

    const adminUsername = (params.adminUsername || 'admin').trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,64}$/.test(adminUsername)) {
      throw new ProvisioningError(
        400,
        'INVALID_ADMIN_USERNAME',
        'Administrator username must be 3–64 lowercase alphanumeric, dot, underscore, or hyphen characters.'
      );
    }

    const adminEmail =
      typeof params.adminEmail === 'string' && params.adminEmail.trim()
        ? params.adminEmail.trim().toLowerCase()
        : null;
    if (adminEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) {
      throw new ProvisioningError(400, 'INVALID_ADMIN_EMAIL', 'Administrator email address is not valid.');
    }

    const adminDisplayName = (params.adminDisplayName || 'Administrator (System & Security)').trim();
    const installationProfile: 'PRODUCTION' | 'DEMONSTRATION' =
      params.installationProfile === 'DEMONSTRATION' ? 'DEMONSTRATION' : 'PRODUCTION';

    // Validate optional appearance selections before committing
    if (params.company?.appearance) {
      if (
        params.company.appearance.defaultPalette &&
        !isValidEnterprisePaletteId(params.company.appearance.defaultPalette)
      ) {
        throw new ProvisioningError(400, 'INVALID_PALETTE', 'Selected default appearance palette is invalid.');
      }
      if (
        params.company.appearance.defaultMode &&
        !isValidAppearanceMode(params.company.appearance.defaultMode)
      ) {
        throw new ProvisioningError(400, 'INVALID_APPEARANCE_MODE', 'Selected default appearance mode is invalid.');
      }
    }

    const activeDb = getActiveDb();
    const nowIso = new Date().toISOString();
    const passHash = hashPassword(params.adminPassword);

    let organizationProvisioned = false;

    await activeDb.withTransaction(async (tx) => {
      const userCountRow = await tx.queryOne<{ count: number }>(
        'SELECT COUNT(*) AS count FROM users'
      );
      if (Number(userCountRow?.count ?? 0) > 0) {
        throw new ProvisioningError(
          409,
          'ADMIN_ALREADY_EXISTS',
          'An administrator or user account already exists in the database. Refusing unauthorized administrator creation.'
        );
      }

      let primaryCompanyId: number | null = null;
      const existingCompany = await tx.queryOne<{ id: number }>(
        'SELECT id FROM companies ORDER BY id ASC LIMIT 1'
      );
      if (existingCompany) {
        primaryCompanyId = Number(existingCompany.id);
        organizationProvisioned = true;
      } else if (params.seedStarterOrganization || params.company?.name) {
        const orgSeed = await seedStarterOrganizationInTx(tx, nowIso, params.company);
        primaryCompanyId = orgSeed.primaryCompanyId;
        organizationProvisioned = primaryCompanyId !== null;
      } else if (params.company?.appearance) {
        // Persist chosen organization appearance defaults even if company creation is deferred
        try {
          const existingOrgApp = await tx.queryOne<{ id: number }>(
            'SELECT id FROM organization_appearance_settings WHERE id = 1'
          );
          if (existingOrgApp) {
            await tx.execute(
              `UPDATE organization_appearance_settings
               SET organization_name = ?, default_palette = ?, default_mode = ?, updated_at = ?
               WHERE id = 1`,
              [
                params.company.organizationName?.trim() || null,
                params.company.appearance.defaultPalette || 'midnight_enterprise',
                params.company.appearance.defaultMode || 'light',
                nowIso,
              ]
            );
          } else {
            await tx.execute(
              `INSERT INTO organization_appearance_settings (
                id, organization_name, default_palette, default_mode, allow_user_theme_override,
                created_at, updated_at
              ) VALUES (1, ?, ?, ?, 1, ?, ?)`,
              [
                params.company.organizationName?.trim() || null,
                params.company.appearance.defaultPalette || 'midnight_enterprise',
                params.company.appearance.defaultMode || 'light',
                nowIso,
                nowIso,
              ]
            );
          }
        } catch {
          // Ignore if migration table not present in isolated minimal test
        }
      }

      const adminUserId = await tx.executeInsert(
        `INSERT INTO users (
          company_id, employee_id, username, display_name, email, password_hash, role_code,
          is_active, failed_login_count, auth_provider, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          primaryCompanyId,
          null,
          adminUsername,
          adminDisplayName,
          adminEmail,
          passHash,
          'Administrator',
          1,
          0,
          'LOCAL',
          nowIso,
          nowIso,
        ]
      );
      await seedEnterpriseRbacInTx(tx, nowIso);
      await assignRoleToUserInTx(tx, {
        userId: Number(adminUserId),
        roleCode: 'GLOBAL_ADMIN',
        scopeType: 'GLOBAL',
        companyId: null,
        siteId: null,
        reason: `Initial Global Administrator provisioned via setup session (${session.actorLabel})`,
        nowIso,
      });
      try {
        await tx.execute('UPDATE users SET is_emergency_admin = 1 WHERE id = ?', [
          Number(adminUserId),
        ]);
      } catch {
        // Ignore on pre-2026.11.011 schemas
      }
    });

    try {
      const { ensureAuthProviderConfigsSeeded } = await import('../auth/authProviderService.ts');
      await ensureAuthProviderConfigsSeeded(activeDb);
    } catch {
      // Non-fatal if pre-2026.11.011 schema
    }

    clearAuthorizationCache();

    const nextRecord: InstallationLifecycleRecord = {
      ...record,
      state: 'PROVISIONED',
      installationOrigin:
        record.environmentMode === 'DISPOSABLE_DEVELOPMENT'
          ? 'DISPOSABLE_DEV'
          : 'SETUP_SESSION',
      hasCompletedProvisioning: true,
      initialAdminProvisioned: true,
      initialAdminUsername: adminUsername,
      initialAdminProvisionedAt: nowIso,
      initialAdminProvisioningMethod: 'SETUP_SESSION',
      organizationProvisioned,
      enabledAuthProviders: normalizeEnabledAuthProviders(enabledProviders),
      provisionedAt: nowIso,
      setupStartedAt: null,
      preRecoveryState: null,
      wizardProgress: null,
      lastStateTransitionAt: nowIso,
      lastStateReason: `Initial provisioning (${installationProfile}) completed via host-authorized setup session (${session.actorLabel}).`,
    };

    writeInstallationStateAtomic(nextRecord, ctx.statePath);
    if (
      nextRecord.environmentMode === 'PRODUCTION' ||
      ctx.keystoreDir ||
      process.env.INDOZUKI_HOST_ANCHOR_PATH ||
      process.env.INDOZUKI_KEYSTORE_DIR
    ) {
      persistExternalHostInstallationAnchor({
        dataDir: resolveActiveDataDir(ctx),
        keystoreDir: ctx.keystoreDir,
        record: nextRecord,
      });
    }
    ctx.onLifecycleUpdated(nextRecord);

    // Revoke the single-use setup session immediately on completion
    const tokenHash = computeSessionTokenHash(params.sessionToken.trim());
    activeSessions.delete(tokenHash);

    return {
      installationId: nextRecord.installationId,
      lifecycleState: nextRecord.state,
      adminUsername,
      organizationProvisioned,
      enabledAuthProviders: nextRecord.enabledAuthProviders,
      installationProfile,
      provisionedAt: nowIso,
    };
  } finally {
    setupMutationInFlight = false;
  }
}

// ============================================================================
// WAVE 3E — ENTERPRISE RECOVERY CONSOLE SERVICES (STRICTLY RECOVERY SESSION)
// ============================================================================

export async function getRecoveryDiagnosticsWithSession(sessionToken: string) {
  const session = verifyProvisioningSession(sessionToken, 'recovery');
  const ctx = requireRuntimeContext();
  const record = loadOrInitLifecycleRecord(ctx);
  const vaultInfo = ctx.getVaultInfo();
  const dataDir = resolveActiveDataDir(ctx);
  const sqlitePath = resolveActiveSqlitePath(ctx);
  const configPath = resolveActiveConfigPath(ctx);
  const backupsDir = resolveActiveBackupsDir(ctx);
  const interruptedRestore =
    ctx.getInterruptedRestore?.() ?? getInterruptedRestoreMarker(dataDir);
  const schemaCompatibility = await evaluateDatabaseSchemaCompatibility();
  const recoveryLayers = getRecoveryLayerSeparationSummary(dataDir);
  const sanitizedMssql = getSanitizedMssqlProfile(configPath);

  let backupCount = 0;
  try {
    if (fs.existsSync(backupsDir)) {
      backupCount = fs
        .readdirSync(backupsDir)
        .filter((f) => f.endsWith('.inasset-backup') || f.endsWith('.inasset-db')).length;
    }
  } catch {
    backupCount = 0;
  }

  let protectorDisplayName = 'Unknown';
  try {
    protectorDisplayName = getSecretManagementService().getStatus().protector.displayName;
  } catch {
    protectorDisplayName = 'Unavailable';
  }

  const { interruptedJobs: interruptedMigrationJobs, cutoverState: migrationCutoverState } =
    detectAndMarkInterruptedMigrations();

  const runtimePaths = resolveRuntimeStoragePaths(dataDir);
  const storageValidation = validateRuntimeDataDirectory({
    dataDir: runtimePaths.dataDir,
    createIfMissing: false,
    explicitEnvConfigured: runtimePaths.configuredViaEnv,
  });

  return {
    sessionId: session.sessionId,
    actorLabel: session.actorLabel,
    installationId: record.installationId,
    lifecycleState: record.state,
    preRecoveryState: record.preRecoveryState,
    environmentMode: record.environmentMode,
    databaseDialect: record.databaseDialect,
    databaseTargetExists:
      record.databaseDialect === 'sqlite'
        ? fs.existsSync(record.databaseTargetHint || sqlitePath)
        : null,
    mssqlProfileSummary: sanitizedMssql,
    providerStatus: getProviderStatus(),
    providerError: getLastProviderInitError(),
    schemaCompatibility,
    interruptedRestore,
    migrationCutoverState,
    interruptedMigrationJobIds: interruptedMigrationJobs.map((j) => j.jobId),
    availableBackupCount: backupCount,
    recoveryLayers,
    storageHealth: {
      sanitizedStoragePath: storageValidation.sanitizedPathDisplay,
      configuredViaEnv: runtimePaths.configuredViaEnv,
      classification: storageValidation.classification.classification,
      isEphemeral: storageValidation.classification.isEphemeral,
      filesystemType: storageValidation.classification.filesystemType,
      explanation: storageValidation.classification.explanation,
      ready: storageValidation.ready,
      writable: storageValidation.writable,
      diskSpace: storageValidation.diskSpace,
      warnings: storageValidation.warnings,
      errors: storageValidation.errors,
    },
    uploadLimits: {
      maxUploadMb: Math.round(getMaxBackupUploadBytes() / (1024 * 1024)),
      maxUncompressedMb: Math.round(getMaxBackupUncompressedBytes() / (1024 * 1024)),
    },
    hasCompletedProvisioning: record.hasCompletedProvisioning,
    initialAdminProvisioned: record.initialAdminProvisioned,
    vaultState: vaultInfo.vaultState,
    vaultStoredSecretCount: vaultInfo.secretCount,
    vaultProtectorName: protectorDisplayName,
    vaultRecoveryRequired: vaultInfo.vaultState === 'LOCKED_RECOVERY_REQUIRED',
    vaultNote:
      vaultInfo.vaultState === 'LOCKED_RECOVERY_REQUIRED'
        ? 'Encrypted vault artifacts are preserved fail-closed. Restore from a Protected Key Backup below to recover encryption custody without regenerating keys.'
        : null,
    recentRecoveryHistory: record.recoveryHistory.slice(0, 20),
  };
}

export function listRecoveryBackupsWithSession(sessionToken: string) {
  verifyProvisioningSession(sessionToken, 'recovery');
  const ctx = requireRuntimeContext();
  const backupsDir = resolveActiveBackupsDir(ctx);
  if (!fs.existsSync(backupsDir)) {
    return { backups: [] };
  }
  const entries = fs
    .readdirSync(backupsDir)
    .filter((name) => name.endsWith('.inasset-backup') || name.endsWith('.inasset-db'))
    .map((filename) => {
      const fullPath = resolveConfinedPath(backupsDir, path.join(backupsDir, filename), 'Recovery backup path');
      const stat = fs.statSync(fullPath);
      return {
        filename,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        format: filename.endsWith('.inasset-backup') ? 'full_bundle' : 'sqlite_snapshot',
        sha256: calculateFileSha256Raw(fullPath),
      };
    })
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));

  return { backups: entries };
}

export async function validateRecoveryBackupWithSession(sessionToken: string, filename: string) {
  verifyProvisioningSession(sessionToken, 'recovery');
  const ctx = requireRuntimeContext();
  const safeName = path.basename(String(filename || '').trim());
  if (!safeName || (!safeName.endsWith('.inasset-backup') && !safeName.endsWith('.inasset-db'))) {
    throw new ProvisioningError(
      400,
      'INVALID_BACKUP_FILENAME',
      'Specify a valid .inasset-backup or .inasset-db archive filename.'
    );
  }
  const backupsDir = resolveActiveBackupsDir(ctx);
  const fullPath = resolveConfinedPath(backupsDir, path.join(backupsDir, safeName), 'Recovery backup validation path');
  if (!fs.existsSync(fullPath)) {
    throw new ProvisioningError(404, 'BACKUP_NOT_FOUND', `Backup file "${safeName}" was not found in the backups directory.`);
  }
  const actualHash = await calculateFileSha256Async(fullPath);
  const docsDirName = path.basename(resolveActiveDocsDir(ctx));
  const verification = await verifyBackupArchiveDeep(fullPath, actualHash, docsDirName);
  const liveDb =
    getProviderStatus() === 'READY' && getActiveDialect() === 'sqlite' ? getActiveDb() : null;
  let detailedPreview = null;
  try {
    detailedPreview = await inspectAndPreviewBackupArchive({
      archivePath: fullPath,
      expectedSha256: actualHash,
      docsDirName,
      displayName: safeName,
      sourceOrigin: 'SERVER_BACKUP',
      liveDb,
    });
  } catch {
    // Preserve deep verification details even when preview fails
  }

  return {
    filename: safeName,
    ...verification,
    detailedPreview,
    restorePreview: {
      canRestore:
        verification.verified &&
        verification.dbIntegrityOk &&
        verification.foreignKeyViolations === 0 &&
        (detailedPreview ? detailedPreview.readyToRestore : true),
      format: verification.format,
      includesDocuments: verification.includesDocuments,
      documentFilesCount: verification.stagedDocumentFilesCount,
      willInvalidateAllUserSessions: true,
      willCreatePreRestoreSafetyBackup: fs.existsSync(resolveActiveSqlitePath(ctx)),
    },
  };
}

/**
 * Wave 6K: Bounded streamed upload of an external backup archive (.inasset-backup / .inasset-db)
 * inside a host-authorized Recovery Console session (works even when operational DB is missing).
 */
export async function stageRecoveryUploadedBackupWithSession(params: {
  sessionToken: string;
  stream: Readable;
  originalFilename: string;
}) {
  const session = verifyProvisioningSession(params.sessionToken, 'recovery');
  const ctx = requireRuntimeContext();
  const record = loadOrInitLifecycleRecord(ctx);
  if (record.state !== 'RECOVERY_IN_PROGRESS') {
    throw new ProvisioningError(409, 'RECOVERY_STATE_INVALID', 'Active RECOVERY_IN_PROGRESS session required.');
  }
  const dataDir = resolveActiveDataDir(ctx);
  const docsDirName = path.basename(resolveActiveDocsDir(ctx));
  const stagedMeta = await receiveStreamedBackupUpload({
    stream: params.stream,
    dataDir,
    originalFilename: params.originalFilename,
    uploadedBy: session.actorLabel,
    channel: 'RECOVERY_CONSOLE',
  });

  try {
    const liveDb =
      getProviderStatus() === 'READY' && getActiveDialect() === 'sqlite' ? getActiveDb() : null;
    const preview = await inspectAndPreviewBackupArchive({
      archivePath: stagedMeta.storedFilePath,
      expectedSha256: stagedMeta.sha256,
      docsDirName,
      displayName: stagedMeta.originalDisplayName,
      sourceOrigin: 'RECOVERY_UPLOAD',
      uploadId: stagedMeta.uploadId,
      liveDb,
    });

    if (!preview.readyToRestore) {
      deleteStagedUpload(dataDir, stagedMeta.uploadId);
      throw new ProvisioningError(
        400,
        'UPLOADED_BACKUP_INVALID',
        preview.blockingErrors[0] || 'Uploaded recovery backup archive failed validation and cannot be restored.'
      );
    }

    return {
      success: true,
      uploadId: stagedMeta.uploadId,
      expiresAt: stagedMeta.expiresAt,
      preview,
    };
  } catch (err) {
    deleteStagedUpload(dataDir, stagedMeta.uploadId);
    throw err;
  }
}

export function cancelRecoveryUploadedBackupWithSession(sessionToken: string, uploadId: string): boolean {
  verifyProvisioningSession(sessionToken, 'recovery');
  const ctx = requireRuntimeContext();
  return deleteStagedUpload(resolveActiveDataDir(ctx), uploadId);
}

export async function executeRecoveryRestoreUploadedWithSession(
  sessionToken: string,
  params: {
    uploadId: string;
    confirmRestore?: string;
    reason?: string;
  }
) {
  verifyProvisioningSession(sessionToken, 'recovery');
  const ctx = requireRuntimeContext();
  const record = loadOrInitLifecycleRecord(ctx);
  if (record.state !== 'RECOVERY_IN_PROGRESS') {
    throw new ProvisioningError(409, 'RECOVERY_STATE_INVALID', 'Active RECOVERY_IN_PROGRESS session required.');
  }
  if (params.confirmRestore !== 'CONFIRM_RECOVERY_RESTORE') {
    throw new ProvisioningError(
      400,
      'RESTORE_CONFIRMATION_REQUIRED',
      'Explicit confirmation string confirmRestore="CONFIRM_RECOVERY_RESTORE" is required.'
    );
  }
  const reason = String(params.reason || '').trim();
  if (reason.length < 10) {
    throw new ProvisioningError(
      400,
      'RECOVERY_REASON_REQUIRED',
      'A descriptive operational reason (at least 10 characters) is required for recovery restoration.'
    );
  }
  const uploadId = String(params.uploadId || '').trim();
  if (!uploadId) {
    throw new ProvisioningError(400, 'UPLOAD_ID_REQUIRED', 'A valid staged uploadId is required.');
  }

  const dataDir = resolveActiveDataDir(ctx);
  const backupsDir = resolveActiveBackupsDir(ctx);
  const docsDirName = path.basename(resolveActiveDocsDir(ctx));
  const stagedMeta = resolveStagedUpload(dataDir, uploadId, 'RECOVERY_CONSOLE');

  // Re-validate immediately before promotion
  const liveDb =
    getProviderStatus() === 'READY' && getActiveDialect() === 'sqlite' ? getActiveDb() : null;
  const preview = await inspectAndPreviewBackupArchive({
    archivePath: stagedMeta.storedFilePath,
    expectedSha256: stagedMeta.sha256,
    docsDirName,
    displayName: stagedMeta.originalDisplayName,
    sourceOrigin: 'RECOVERY_UPLOAD',
    uploadId,
    liveDb,
  });
  if (!preview.readyToRestore) {
    deleteStagedUpload(dataDir, uploadId);
    throw new ProvisioningError(
      400,
      'UPLOADED_BACKUP_INVALID',
      preview.blockingErrors[0] || 'Uploaded recovery backup failed final verification.'
    );
  }

  const promoted = promoteStagedUploadToBackupsDir({
    dataDir,
    backupsDir,
    uploadId,
    expectedChannel: 'RECOVERY_CONSOLE',
    prefix: 'RecoveryUpload',
  });

  // Delegate directly to the unified Recovery restore flow -> Wave 1 executeSafePointInTimeRestore
  return executeRecoveryRestoreWithSession(sessionToken, {
    mode: 'BACKUP_FILE',
    filename: promoted.filename,
    confirmRestore: params.confirmRestore,
    reason,
  });
}

export async function reconnectRecoveryDatabaseWithSession(
  sessionToken: string,
  input: {
    dialect?: DatabaseDialect;
    mssql?: SetupDatabaseInput['mssql'];
    reason?: string;
  }
) {
  const session = verifyProvisioningSession(sessionToken, 'recovery');
  const ctx = requireRuntimeContext();
  const record = loadOrInitLifecycleRecord(ctx);
  if (record.state !== 'RECOVERY_IN_PROGRESS') {
    throw new ProvisioningError(409, 'RECOVERY_STATE_INVALID', 'Active RECOVERY_IN_PROGRESS session required.');
  }

  const configPath = resolveActiveConfigPath(ctx);
  const dialect = input.dialect || record.databaseDialect;
  let profileOverride: MssqlConnectionConfig | null = null;

  if (dialect === 'mssql' && input.mssql) {
    const { runtimeConfig } = normalizeAndValidateMssqlInput(input.mssql);
    const testRes = await testMssqlConnection(runtimeConfig);
    if (!testRes.success) {
      throw new ProvisioningError(
        400,
        'MSSQL_RECONNECT_FAILED',
        testRes.error || 'Unable to connect to Microsoft SQL Server during recovery.'
      );
    }
    saveEncryptedMssqlProfile(
      runtimeConfig,
      { testedAt: new Date().toISOString(), success: true, serverVersion: testRes.serverVersion },
      configPath,
      session.actorLabel
    );
    const currentCfg = readRuntimeConfig(configPath);
    writeRuntimeConfig({ ...currentCfg, activeProvider: 'mssql' }, configPath);
    profileOverride = runtimeConfig;
  }

  const reattach = await ctx.rebootstrapForRecoveryReattach({
    configPath,
    profileOverride,
  });
  if (!reattach.ready || reattach.userCount === 0) {
    throw new ProvisioningError(
      409,
      'DATABASE_RECONNECT_VERIFICATION_FAILED',
      reattach.error || 'Database could not be verified with an existing provisioned user directory.'
    );
  }

  const nowIso = new Date().toISOString();
  const reason = (input.reason || '').trim() || `Database reconnected and verified (${reattach.userCount} users) via Recovery Console.`;
  const next = appendRecoveryAuditEntry(
    {
      ...record,
      state: 'PROVISIONED',
      databaseDialect: dialect,
      hasCompletedProvisioning: true,
      initialAdminProvisioned: true,
      organizationProvisioned: record.organizationProvisioned || reattach.companyCount > 0,
      preRecoveryState: null,
      lastStateTransitionAt: nowIso,
      lastStateReason: reason,
    },
    {
      action: 'RECOVERY_DATABASE_RECONNECTED',
      actor: session.actorLabel,
      fromState: 'RECOVERY_IN_PROGRESS',
      toState: 'PROVISIONED',
      reason,
    }
  );
  writeInstallationStateAtomic(next, ctx.statePath);
  ctx.onLifecycleUpdated(next);
  activeSessions.delete(computeSessionTokenHash(sessionToken.trim()));

  return {
    success: true,
    lifecycleState: next.state,
    businessApiReady: true,
    userCount: reattach.userCount,
    companyCount: reattach.companyCount,
    message: 'Database reconnected and verified. Business API access is now restored.',
  };
}

export async function executeRecoveryRestoreWithSession(
  sessionToken: string,
  params: {
    mode: 'BACKUP_FILE' | 'INTERRUPTED_ROLLBACK' | 'INTERRUPTED_COMPLETE_FORWARD';
    filename?: string;
    confirmRestore?: string;
    reason?: string;
  }
) {
  const session = verifyProvisioningSession(sessionToken, 'recovery');
  const ctx = requireRuntimeContext();
  const record = loadOrInitLifecycleRecord(ctx);
  if (record.state !== 'RECOVERY_IN_PROGRESS') {
    throw new ProvisioningError(409, 'RECOVERY_STATE_INVALID', 'Active RECOVERY_IN_PROGRESS session required.');
  }

  if (params.confirmRestore !== 'CONFIRM_RECOVERY_RESTORE') {
    throw new ProvisioningError(
      400,
      'RESTORE_CONFIRMATION_REQUIRED',
      'Explicit confirmation string confirmRestore="CONFIRM_RECOVERY_RESTORE" is required.'
    );
  }
  const reason = String(params.reason || '').trim();
  if (reason.length < 10) {
    throw new ProvisioningError(
      400,
      'RECOVERY_REASON_REQUIRED',
      'A descriptive operational reason (at least 10 characters) is required for recovery restoration.'
    );
  }

  const dataDir = resolveActiveDataDir(ctx);
  const backupsDir = resolveActiveBackupsDir(ctx);
  const docsDir = resolveActiveDocsDir(ctx);
  const sqlitePath = resolveActiveSqlitePath(ctx);
  const nowIso = new Date().toISOString();

  // Case 1: Reconcile interrupted point-in-time restore reusing Wave 1 recoverInterruptedRestore directly
  if (params.mode === 'INTERRUPTED_ROLLBACK' || params.mode === 'INTERRUPTED_COMPLETE_FORWARD') {
    const marker = ctx.getInterruptedRestore?.() ?? getInterruptedRestoreMarker(dataDir);
    if (!marker) {
      throw new ProvisioningError(404, 'NO_INTERRUPTED_RESTORE', 'No interrupted restore marker is pending reconciliation.');
    }
    const action = params.mode === 'INTERRUPTED_ROLLBACK' ? 'ROLLBACK' : 'COMPLETE_FORWARD';
    const activeDb = getActiveDb();
    const recResult = await recoverInterruptedRestore({
      action,
      activeDb,
      dataDir,
      backupsDir,
      docsDir,
      actorUserId: 1,
    });

    const reattach = await ctx.rebootstrapForRecoveryReattach();
    if (!reattach.ready) {
      throw new ProvisioningError(
        500,
        'POST_RECONCILE_VERIFY_FAILED',
        reattach.error || 'Database failed post-reconciliation verification.'
      );
    }

    const next = appendRecoveryAuditEntry(
      {
        ...record,
        state: 'PROVISIONED',
        hasCompletedProvisioning: true,
        initialAdminProvisioned: true,
        organizationProvisioned: record.organizationProvisioned || reattach.companyCount > 0,
        preRecoveryState: null,
        lastStateTransitionAt: nowIso,
        lastStateReason: `Interrupted restore reconciled (${action}) via Recovery Console: ${reason}`,
      },
      {
        action: 'RECOVERY_INTERRUPTED_RESTORE_RECONCILED',
        actor: session.actorLabel,
        fromState: 'RECOVERY_IN_PROGRESS',
        toState: 'PROVISIONED',
        reason: `${action}: ${reason}`,
      }
    );
    writeInstallationStateAtomic(next, ctx.statePath);
    ctx.onLifecycleUpdated(next);
    activeSessions.delete(computeSessionTokenHash(sessionToken.trim()));

    return {
      success: true,
      mode: params.mode,
      lifecycleState: next.state,
      businessApiReady: true,
      details: recResult,
      message: recResult.message,
    };
  }

  // Case 2: Restore validated backup file via Wave 1 unified `executeSafePointInTimeRestore` engine
  const safeName = path.basename(String(params.filename || '').trim());
  if (!safeName || (!safeName.endsWith('.inasset-backup') && !safeName.endsWith('.inasset-db'))) {
    throw new ProvisioningError(400, 'INVALID_BACKUP_FILENAME', 'A valid backup filename is required.');
  }
  const safeBackupPath = resolveConfinedPath(backupsDir, path.join(backupsDir, safeName), 'Recovery restore archive');
  if (!fs.existsSync(safeBackupPath)) {
    throw new ProvisioningError(404, 'BACKUP_NOT_FOUND', `Backup file "${safeName}" was not found.`);
  }
  const actualHash = await calculateFileSha256Async(safeBackupPath);
  const deepCheck = await verifyBackupArchiveDeep(safeBackupPath, actualHash, path.basename(docsDir));
  if (!deepCheck.verified || !deepCheck.dbIntegrityOk || deepCheck.foreignKeyViolations !== 0) {
    throw new ProvisioningError(
      400,
      'BACKUP_VERIFICATION_FAILED',
      deepCheck.error || 'Selected backup archive failed deep integrity verification and cannot be restored.'
    );
  }

  // Ensure an active SQLite provider exists for Wave 1 executeSafePointInTimeRestore (even when original DB file was deleted!)
  fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
  const provider =
    getProviderStatus() === 'READY' && getActiveDialect() === 'sqlite'
      ? getActiveDb()
      : await initializeDatabaseProviderRegistry({
          configPath: resolveActiveConfigPath(ctx),
          sqliteDbPath: sqlitePath,
        });
  if (!provider) {
    throw new ProvisioningError(
      500,
      'RESTORE_PROVIDER_UNAVAILABLE',
      getLastProviderInitError() || 'Unable to initialize SQLite provider for recovery restoration.'
    );
  }

  const restoreResult = await executeSafePointInTimeRestore({
    activeDb: provider,
    backupRecord: {
      id: 0,
      filename: safeName,
      file_path: safeBackupPath,
      sha256_hash: actualHash,
      includes_documents: deepCheck.includesDocuments ? 1 : 0,
    },
    actorUserId: 1,
    backupsDir,
    docsDir,
  });

  clearAuthorizationCache();
  const reattach = await ctx.rebootstrapForRecoveryReattach();
  if (!reattach.ready || reattach.userCount === 0) {
    throw new ProvisioningError(
      409,
      'RESTORED_DB_UNPROVISIONED',
      reattach.error || 'Restored database contains zero provisioned user accounts.'
    );
  }

  const next = appendRecoveryAuditEntry(
    {
      ...record,
      state: 'PROVISIONED',
      hasCompletedProvisioning: true,
      initialAdminProvisioned: true,
      organizationProvisioned: record.organizationProvisioned || reattach.companyCount > 0,
      preRecoveryState: null,
      lastStateTransitionAt: nowIso,
      lastStateReason: `Restored backup "${safeName}" via Recovery Console (${session.actorLabel}): ${reason}`,
    },
    {
      action: 'RECOVERY_BACKUP_RESTORED',
      actor: session.actorLabel,
      fromState: 'RECOVERY_IN_PROGRESS',
      toState: 'PROVISIONED',
      reason: `Restored ${safeName}: ${reason}`,
    }
  );
  writeInstallationStateAtomic(next, ctx.statePath);
  ctx.onLifecycleUpdated(next);
  activeSessions.delete(computeSessionTokenHash(sessionToken.trim()));

  return {
    success: true,
    mode: params.mode,
    lifecycleState: next.state,
    businessApiReady: true,
    details: restoreResult,
    message: `Backup "${safeName}" verified and restored cleanly. All prior sessions were invalidated; sign in with a restored user account.`,
  };
}

export async function restoreRecoveryVaultKeyBackupWithSession(
  sessionToken: string,
  params: {
    bundle: any;
    passphrase: string;
    reason?: string;
  }
) {
  const session = verifyProvisioningSession(sessionToken, 'recovery');
  const ctx = requireRuntimeContext();
  const record = loadOrInitLifecycleRecord(ctx);
  if (record.state !== 'RECOVERY_IN_PROGRESS') {
    throw new ProvisioningError(409, 'RECOVERY_STATE_INVALID', 'Active RECOVERY_IN_PROGRESS session required.');
  }
  if (!params.bundle || typeof params.bundle !== 'object') {
    throw new ProvisioningError(400, 'INVALID_KEY_BUNDLE', 'A valid Protected Key Backup JSON bundle is required.');
  }
  if (!params.passphrase || !params.passphrase.trim()) {
    throw new ProvisioningError(400, 'PASSPHRASE_REQUIRED', 'Recovery bundle passphrase is required.');
  }

  const svc = getSecretManagementService();
  let vaultRestoreResult;
  try {
    vaultRestoreResult = await svc.restoreFromRecoveryBundle(
      params.bundle,
      params.passphrase,
      session.actorLabel
    );
  } catch (err: any) {
    throw new ProvisioningError(
      400,
      'VAULT_KEY_RESTORE_FAILED',
      err?.message || 'Protected Key Backup verification or restoration failed.'
    );
  }

  const nowIso = new Date().toISOString();
  const reason = (params.reason || '').trim() || 'Restored Secret Vault key custody from Protected Key Backup.';
  const reattach = await ctx.rebootstrapForRecoveryReattach();
  const targetState = reattach.ready && reattach.userCount > 0 ? 'PROVISIONED' : 'RECOVERY_IN_PROGRESS';

  const next = appendRecoveryAuditEntry(
    {
      ...record,
      state: targetState,
      preRecoveryState: targetState === 'PROVISIONED' ? null : record.preRecoveryState,
      lastStateTransitionAt: nowIso,
      lastStateReason:
        targetState === 'PROVISIONED'
          ? `Secret Vault recovered (RMK v${vaultRestoreResult.rmkVersion}, DEK v${vaultRestoreResult.activeDekVersion}) and database verified.`
          : `Secret Vault recovered (RMK v${vaultRestoreResult.rmkVersion}); database re-attachment still pending.`,
    },
    {
      action: 'RECOVERY_VAULT_KEY_RESTORED',
      actor: session.actorLabel,
      fromState: 'RECOVERY_IN_PROGRESS',
      toState: targetState,
      reason,
    }
  );
  writeInstallationStateAtomic(next, ctx.statePath);
  ctx.onLifecycleUpdated(next);

  if (targetState === 'PROVISIONED') {
    activeSessions.delete(computeSessionTokenHash(sessionToken.trim()));
  }

  return {
    success: true,
    vaultRestore: vaultRestoreResult,
    lifecycleState: next.state,
    businessApiReady: targetState === 'PROVISIONED',
    message:
      targetState === 'PROVISIONED'
        ? 'Secret Vault key custody recovered and database verified. Business API access is restored.'
        : 'Secret Vault key custody recovered. Complete database verification or backup restoration to resume normal operation.',
  };
}

/**
 * Executes an explicit recovery action under a validated restricted `recovery` session.
 * Never directly creates an administrator account or modifies locked vault files.
 */
export async function executeRecoveryActionWithSession(params: {
  sessionToken: string;
  action: RecoveryActionType;
  reason?: string;
  confirmReprovision?: string;
  migrationResolution?: CutoverRecoveryResolutionAction;
  enableDestinationWrites?: boolean;
}): Promise<{
  action: RecoveryActionType;
  previousState: InstallationLifecycleRecord['state'];
  lifecycleState: InstallationLifecycleRecord['state'];
  businessApiReady: boolean;
  message: string;
}> {
  const session = verifyProvisioningSession(params.sessionToken, 'recovery');
  const ctx = requireRuntimeContext();
  const record = loadOrInitLifecycleRecord(ctx);

  if (record.state !== 'RECOVERY_IN_PROGRESS') {
    throw new ProvisioningError(
      409,
      'RECOVERY_STATE_INVALID',
      `Recovery actions require active RECOVERY_IN_PROGRESS state (current: '${record.state}').`
    );
  }

  const preRecovery = record.preRecoveryState || 'RECOVERY_REQUIRED_MISSING_DB';
  const nowIso = new Date().toISOString();
  const reason = (params.reason || '').trim();

  if (params.action === 'ABORT_RECOVERY') {
    const next = appendRecoveryAuditEntry(
      {
        ...record,
        state: preRecovery,
        preRecoveryState: null,
        lastStateTransitionAt: nowIso,
        lastStateReason: reason || `Recovery aborted by ${session.actorLabel}; returned to ${preRecovery}.`,
      },
      {
        action: 'ABORT_RECOVERY',
        actor: session.actorLabel,
        fromState: 'RECOVERY_IN_PROGRESS',
        toState: preRecovery,
        reason: reason || 'Operator aborted recovery session.',
      }
    );
    writeInstallationStateAtomic(next, ctx.statePath);
    ctx.onLifecycleUpdated(next);
    activeSessions.delete(computeSessionTokenHash(params.sessionToken.trim()));
    return {
      action: params.action,
      previousState: 'RECOVERY_IN_PROGRESS',
      lifecycleState: next.state,
      businessApiReady: false,
      message: `Recovery aborted; installation returned to ${next.state}.`,
    };
  }

  if (params.action === 'RESUME_INTERRUPTED_SETUP') {
    if (preRecovery !== 'INTERRUPTED_INSTALLATION') {
      throw new ProvisioningError(
        409,
        'RECOVERY_ACTION_NOT_APPLICABLE',
        `RESUME_INTERRUPTED_SETUP is only permitted when recovering from INTERRUPTED_INSTALLATION (pre-recovery state was '${preRecovery}').`
      );
    }
    const targetState =
      record.environmentMode === 'DISPOSABLE_DEVELOPMENT'
        ? 'DEV_DISPOSABLE_UNPROVISIONED'
        : 'NEW_UNPROVISIONED';
    const next = appendRecoveryAuditEntry(
      {
        ...record,
        state: targetState,
        preRecoveryState: null,
        setupStartedAt: null,
        lastStateTransitionAt: nowIso,
        lastStateReason:
          reason ||
          `Interrupted setup cleared by ${session.actorLabel}; a separate host-authorized setup credential is required to complete first-run setup.`,
      },
      {
        action: 'RESUME_INTERRUPTED_SETUP',
        actor: session.actorLabel,
        fromState: 'RECOVERY_IN_PROGRESS',
        toState: targetState,
        reason: reason || 'Authorized clearing interrupted installation state to resume setup.',
      }
    );
    writeInstallationStateAtomic(next, ctx.statePath);
    ctx.onLifecycleUpdated(next);
    activeSessions.delete(computeSessionTokenHash(params.sessionToken.trim()));
    return {
      action: params.action,
      previousState: 'RECOVERY_IN_PROGRESS',
      lifecycleState: next.state,
      businessApiReady: false,
      message:
        'Interrupted installation state cleared. Issue a separate host-authorized setup credential to complete setup.',
    };
  }

  if (params.action === 'VERIFY_AND_REATTACH_DATABASE') {
    const reattach = await ctx.rebootstrapForRecoveryReattach();
    if (!reattach.ready || reattach.userCount === 0) {
      throw new ProvisioningError(
        409,
        'DATABASE_REATTACH_VERIFICATION_FAILED',
        reattach.error ||
          'Restored database could not be verified with an existing provisioned Administrator account. Restore a valid backup or authorize fresh reprovisioning explicitly.'
      );
    }

    const next = appendRecoveryAuditEntry(
      {
        ...record,
        state: 'PROVISIONED',
        hasCompletedProvisioning: true,
        initialAdminProvisioned: true,
        organizationProvisioned: record.organizationProvisioned || reattach.companyCount > 0,
        preRecoveryState: null,
        lastStateTransitionAt: nowIso,
        lastStateReason:
          reason ||
          `Restored database verified (${reattach.userCount} user account(s)) and reattached by ${session.actorLabel}.`,
      },
      {
        action: 'VERIFY_AND_REATTACH_DATABASE',
        actor: session.actorLabel,
        fromState: 'RECOVERY_IN_PROGRESS',
        toState: 'PROVISIONED',
        reason:
          reason || `Verified restored database (${reattach.userCount} users) and reattached.`,
      }
    );
    writeInstallationStateAtomic(next, ctx.statePath);
    ctx.onLifecycleUpdated(next);
    activeSessions.delete(computeSessionTokenHash(params.sessionToken.trim()));
    return {
      action: params.action,
      previousState: 'RECOVERY_IN_PROGRESS',
      lifecycleState: next.state,
      businessApiReady: true,
      message: 'Restored database verified and reattached. Business API access is now open.',
    };
  }

  if (params.action === 'AUTHORIZE_FRESH_REPROVISION') {
    if (params.confirmReprovision !== 'AUTHORIZE_FRESH_REPROVISION') {
      throw new ProvisioningError(
        400,
        'REPROVISION_CONFIRMATION_REQUIRED',
        'Explicit confirmation string confirmReprovision="AUTHORIZE_FRESH_REPROVISION" is required.'
      );
    }
    if (reason.length < 10) {
      throw new ProvisioningError(
        400,
        'RECOVERY_REASON_REQUIRED',
        'A descriptive operational reason (at least 10 characters) is required to authorize fresh reprovisioning.'
      );
    }
    if (preRecovery === 'RECOVERY_REQUIRED_VAULT_LOCKED') {
      throw new ProvisioningError(
        409,
        'VAULT_RECOVERY_SEPARATE',
        'Locked secret vault recovery must be handled through Protected Key Backup restoration; fresh database reprovisioning cannot unlock or modify locked vault artifacts.'
      );
    }

    const targetState =
      record.environmentMode === 'DISPOSABLE_DEVELOPMENT'
        ? 'DEV_DISPOSABLE_UNPROVISIONED'
        : 'NEW_UNPROVISIONED';

    const next = appendRecoveryAuditEntry(
      {
        ...record,
        state: targetState,
        hasCompletedProvisioning: false,
        initialAdminProvisioned: false,
        initialAdminUsername: null,
        initialAdminProvisionedAt: null,
        initialAdminProvisioningMethod: 'NONE',
        organizationProvisioned: false,
        provisionedAt: null,
        setupStartedAt: null,
        preRecoveryState: null,
        wizardProgress: null,
        lastStateTransitionAt: nowIso,
        lastStateReason: `Host-authorized fresh reprovisioning approved by ${session.actorLabel}: ${reason}`,
      },
      {
        action: 'AUTHORIZE_FRESH_REPROVISION',
        actor: session.actorLabel,
        fromState: 'RECOVERY_IN_PROGRESS',
        toState: targetState,
        reason,
      }
    );
    writeInstallationStateAtomic(next, ctx.statePath);
    ctx.onLifecycleUpdated(next);
    activeSessions.delete(computeSessionTokenHash(params.sessionToken.trim()));

    return {
      action: params.action,
      previousState: 'RECOVERY_IN_PROGRESS',
      lifecycleState: next.state,
      businessApiReady: false,
      message:
        'Fresh reprovisioning authorized and audited. Restart or re-initialize the database and redeem a separate host-authorized setup credential to provision the new installation.',
    };
  }

  if (params.action === 'RESOLVE_INTERRUPTED_MIGRATION_CUTOVER') {
    const resolution = params.migrationResolution;
    if (resolution !== 'ROLLBACK_TO_SOURCE' && resolution !== 'COMPLETE_TO_DESTINATION') {
      throw new ProvisioningError(
        400,
        'MIGRATION_RESOLUTION_REQUIRED',
        'Specify migrationResolution as "ROLLBACK_TO_SOURCE" or "COMPLETE_TO_DESTINATION".'
      );
    }
    if (reason.length < 10) {
      throw new ProvisioningError(
        400,
        'RECOVERY_REASON_REQUIRED',
        'A descriptive operational recovery reason (at least 10 characters) is required.'
      );
    }

    const resolved = await resolveInterruptedCutoverRecovery({
      resolution,
      actorUsername: session.actorLabel,
      reason,
      authorizedViaRecoveryConsole: true,
      enableDestinationWrites: Boolean(params.enableDestinationWrites),
      runtimeConfigPath: resolveActiveConfigPath(ctx),
    });

    const reattach = await ctx.rebootstrapForRecoveryReattach();
    const targetState =
      reattach.ready && reattach.userCount > 0 ? 'PROVISIONED' : 'RECOVERY_IN_PROGRESS';

    const next = appendRecoveryAuditEntry(
      {
        ...record,
        state: targetState,
        preRecoveryState: targetState === 'PROVISIONED' ? null : record.preRecoveryState,
        databaseDialect: resolved.activeDialect === 'mssql' ? 'mssql' : 'sqlite',
        lastStateTransitionAt: nowIso,
        lastStateReason: `Interrupted database migration cutover resolved via ${resolution} by ${session.actorLabel}: ${reason}`,
      },
      {
        action: 'RECOVERY_INTERRUPTED_MIGRATION_RESOLVED',
        actor: session.actorLabel,
        fromState: 'RECOVERY_IN_PROGRESS',
        toState: targetState,
        reason: `${resolution}: ${reason}`,
      }
    );
    writeInstallationStateAtomic(next, ctx.statePath);
    ctx.onLifecycleUpdated(next);
    if (targetState === 'PROVISIONED') {
      activeSessions.delete(computeSessionTokenHash(params.sessionToken.trim()));
    }
    return {
      action: params.action,
      previousState: 'RECOVERY_IN_PROGRESS',
      lifecycleState: next.state,
      businessApiReady: targetState === 'PROVISIONED',
      message:
        resolution === 'ROLLBACK_TO_SOURCE'
          ? 'Interrupted database migration cutover rolled back cleanly to the preserved original source database.'
          : 'Interrupted database migration cutover verified and completed forward to the destination database.',
    };
  }

  throw new ProvisioningError(400, 'UNSUPPORTED_RECOVERY_ACTION', `Unknown recovery action '${String(params.action)}'.`);
}

/**
 * Builds a strictly non-sensitive provisioning status snapshot for `/api/provisioning/status`.
 */
export function getProvisioningStatusSnapshot(): ProvisioningStatusSnapshot {
  const ctx = runtimeContext;
  const record = ctx ? readInstallationState(ctx.statePath) : null;
  const vaultInfo = ctx
    ? ctx.getVaultInfo()
    : (() => {
        try {
          const st = getSecretManagementService().getStatus();
          return { vaultState: st.vaultState, secretCount: st.totalSecrets };
        } catch {
          return { vaultState: 'UNINITIALIZED', secretCount: 0 };
        }
      })();

  const interruptedRestorePending = Boolean(ctx?.getInterruptedRestore?.());
  const interruptedMigrationCutoverPending =
    readDurableCutoverState().phase === 'RECOVERY_REQUIRED';
  const lifecycleState =
    interruptedRestorePending || interruptedMigrationCutoverPending
      ? 'RECOVERY_IN_PROGRESS'
      : record?.state ?? ctx?.getEffectiveLifecycleState?.() ?? 'NEW_UNPROVISIONED';
  const startupState = ctx ? ctx.getStartupState() : 'UNINITIALIZED';
  const providerStatus = getProviderStatus();
  const businessApiReady =
    startupState === 'READY' &&
    providerStatus === 'READY' &&
    !interruptedRestorePending &&
    !interruptedMigrationCutoverPending &&
    isBusinessApiAllowedForState(lifecycleState);

  const recoveryRequired =
    interruptedRestorePending ||
    interruptedMigrationCutoverPending ||
    lifecycleState === 'RECOVERY_REQUIRED_MISSING_DB' ||
    lifecycleState === 'RECOVERY_REQUIRED_VAULT_LOCKED' ||
    lifecycleState === 'RECOVERY_REQUIRED_PROVIDER_UNAVAILABLE' ||
    lifecycleState === 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA' ||
    lifecycleState === 'RECOVERY_IN_PROGRESS';

  const readiness: ReadinessDimensions = {
    databaseConnected: providerStatus === 'READY',
    schemaCompatible:
      providerStatus === 'READY' && lifecycleState !== 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA',
    installationCompleted: Boolean(record?.hasCompletedProvisioning) && lifecycleState === 'PROVISIONED',
    authenticationReady:
      Boolean(record?.initialAdminProvisioned) &&
      (record?.enabledAuthProviders ?? ['LOCAL_AUTH']).some((p) => IMPLEMENTED_AUTH_PROVIDER_IDS.has(p)),
    vaultReady: vaultInfo.vaultState !== 'LOCKED_RECOVERY_REQUIRED',
    recoveryRequired,
    businessAppReady: businessApiReady,
  };

  const edition = getEditionProfile();

  return {
    installationId: record?.installationId ?? null,
    editionId: edition.id,
    editionName: edition.name,
    lifecycleState,
    environmentMode: record?.environmentMode ?? resolveEnvironmentMode(),
    installationOrigin: record?.installationOrigin ?? 'UNSET',
    businessApiReady,
    startupState,
    providerStatus,
    activeDialect: getActiveDialect(),
    hasCompletedProvisioning: Boolean(record?.hasCompletedProvisioning),
    initialAdminProvisioned: Boolean(record?.initialAdminProvisioned),
    organizationProvisioned: Boolean(record?.organizationProvisioned),
    vaultState: vaultInfo.vaultState,
    vaultRecoveryRequired: vaultInfo.vaultState === 'LOCKED_RECOVERY_REQUIRED',
    vaultStoredSecretCount: vaultInfo.secretCount,
    setupAuthorizationAllowed:
      !interruptedRestorePending &&
      !interruptedMigrationCutoverPending &&
      isSetupAuthorizationAllowedForState(lifecycleState),
    recoveryAuthorizationAllowed:
      interruptedRestorePending ||
      interruptedMigrationCutoverPending ||
      isRecoveryAuthorizationAllowedForState(lifecycleState),
    interruptedRestorePending,
    interruptedMigrationCutoverPending,
    enabledAuthProviders: record?.enabledAuthProviders ?? ['LOCAL_AUTH'],
    supportedAuthProviders: ENTERPRISE_AUTH_PROVIDERS,
    operatorCleanupAdvisory: record?.operatorCleanupAdvisory ?? null,
    lastStateReason: record?.lastStateReason ?? null,
    readiness,
  };
}
