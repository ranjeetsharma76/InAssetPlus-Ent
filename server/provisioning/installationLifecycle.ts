/**
 * Phase 5A — Durable Installation Lifecycle State Machine & Persistence Guard
 *
 * Persists installation lifecycle metadata (`installation-state.json`) atomically with
 * restrictive file permissions (`0o600`), completely outside the operational database so
 * database loss or container recreation can NEVER silently masquerade as a brand-new
 * enterprise installation.
 *
 * Key Guarantees:
 *  - Missing SQLite file after a previously completed installation enters
 *    `RECOVERY_REQUIRED_MISSING_DB` BEFORE opening SQLite (preventing auto-creation of an
 *    empty database or unauthorized first-run reprovisioning).
 *  - Wiped/replaced database (0 users despite `hasCompletedProvisioning === true`) enters
 *    `RECOVERY_REQUIRED_MISSING_DB` and blocks automatic reprovisioning.
 *  - Interrupted setup (`SETUP_IN_PROGRESS` left behind after crash/restart) transitions to
 *    `INTERRUPTED_INSTALLATION` and requires explicit recovery/resume.
 *  - Locked Secret Vault enters `RECOVERY_REQUIRED_VAULT_LOCKED` (fail-closed) whenever
 *    encryption keys are required or secrets exist, without modifying vault artifacts.
 *  - Consumed single-use setup/recovery/bootstrap credential digests are persisted durably
 *    (domain-separated SHA-256 only, zero plaintext) to prevent replay across restarts.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DB_DIR, DB_PATH, INSTALLATION_STATE_PATH } from '../database/paths.ts';
import { RUNTIME_CONFIG_PATH } from '../database/cryptoConfig.ts';
import { DatabaseDialect } from '../database/types.ts';
import {
  ConsumedCredentialRecord,
  EnterpriseAuthProviderId,
  InitialAdminProvisioningMethod,
  InstallationEnvironmentMode,
  InstallationLifecycleRecord,
  InstallationLifecycleState,
  InstallationOrigin,
  RecoveryAuditEntry,
  VALID_AUTH_PROVIDER_IDS,
} from './types.ts';

const MAX_CONSUMED_CREDENTIALS = 200;
const MAX_RECOVERY_HISTORY = 100;

export function resolveEnvironmentMode(options?: {
  allowDisposableDevInstall?: boolean;
}): InstallationEnvironmentMode {
  if (process.env.NODE_ENV === 'production') {
    return 'PRODUCTION';
  }
  const disposableAllowed =
    options?.allowDisposableDevInstall !== undefined
      ? Boolean(options.allowDisposableDevInstall)
      : process.env.INDOZUKI_DEV_DISPOSABLE_INSTALL === 'true';
  return disposableAllowed ? 'DISPOSABLE_DEVELOPMENT' : 'STANDARD';
}

/**
 * Resolves the durable `installation-state.json` path without side effects.
 * - Default runtime: `INSTALLATION_STATE_PATH` (`INASSET_DATA_DIR/installation-state.json`).
 * - Explicit override (`options.installationStatePath`): uses that exact path.
 * - Isolated test paths (`options.sqliteDbPath` or `options.configPath` outside `DB_DIR`):
 *   co-locates a dedicated sidecar state file inside the isolated test directory so tests
 *   never read or touch operational `data/installation-state.json`.
 */
export function resolveInstallationStatePath(options?: {
  installationStatePath?: string;
  configPath?: string;
  sqliteDbPath?: string;
  dialect?: DatabaseDialect;
}): string {
  if (options?.installationStatePath) {
    return path.resolve(options.installationStatePath);
  }
  const defaultDbResolved = path.resolve(DB_PATH);
  const defaultCfgResolved = path.resolve(RUNTIME_CONFIG_PATH);

  if (options?.dialect === 'mssql' && options?.configPath) {
    const resolvedCfg = path.resolve(options.configPath);
    if (resolvedCfg !== defaultCfgResolved) {
      return `${resolvedCfg}.install-state.json`;
    }
  }

  if (options?.sqliteDbPath) {
    const resolvedDb = path.resolve(options.sqliteDbPath);
    if (resolvedDb !== defaultDbResolved) {
      return `${resolvedDb}.install-state.json`;
    }
  }

  if (options?.configPath) {
    const resolvedCfg = path.resolve(options.configPath);
    if (resolvedCfg !== defaultCfgResolved) {
      return `${resolvedCfg}.install-state.json`;
    }
  }

  return path.resolve(INSTALLATION_STATE_PATH || path.join(DB_DIR, 'installation-state.json'));
}

export function normalizeEnabledAuthProviders(
  providers?: EnterpriseAuthProviderId[] | string[] | null
): EnterpriseAuthProviderId[] {
  if (!Array.isArray(providers) || providers.length === 0) {
    return ['LOCAL_AUTH'];
  }
  const clean: EnterpriseAuthProviderId[] = [];
  for (const raw of providers) {
    const candidate = String(raw || '').trim().toUpperCase() as EnterpriseAuthProviderId;
    if (VALID_AUTH_PROVIDER_IDS.has(candidate) && !clean.includes(candidate)) {
      clean.push(candidate);
    }
  }
  return clean.length > 0 ? clean : ['LOCAL_AUTH'];
}

export function readInstallationState(
  statePath: string = INSTALLATION_STATE_PATH
): InstallationLifecycleRecord | null {
  try {
    if (!fs.existsSync(statePath)) return null;
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<InstallationLifecycleRecord>;
    if (!parsed || parsed.schemaVersion !== 1 || !parsed.installationId || !parsed.state) {
      return null;
    }
    return {
      schemaVersion: 1,
      installationId: String(parsed.installationId),
      state: parsed.state,
      environmentMode: parsed.environmentMode || 'STANDARD',
      installationOrigin: parsed.installationOrigin || 'UNSET',
      hasCompletedProvisioning: Boolean(parsed.hasCompletedProvisioning),
      initialAdminProvisioned: Boolean(parsed.initialAdminProvisioned),
      initialAdminUsername: parsed.initialAdminUsername ?? null,
      initialAdminProvisionedAt: parsed.initialAdminProvisionedAt ?? null,
      initialAdminProvisioningMethod: parsed.initialAdminProvisioningMethod || 'NONE',
      organizationProvisioned: Boolean(parsed.organizationProvisioned),
      databaseDialect: parsed.databaseDialect === 'mssql' ? 'mssql' : 'sqlite',
      databaseTargetHint: parsed.databaseTargetHint ?? null,
      enabledAuthProviders: normalizeEnabledAuthProviders(parsed.enabledAuthProviders),
      vaultRequiredForStartup: Boolean(parsed.vaultRequiredForStartup),
      preRecoveryState: parsed.preRecoveryState ?? null,
      setupStartedAt: parsed.setupStartedAt ?? null,
      provisionedAt: parsed.provisionedAt ?? null,
      lastBootAt: parsed.lastBootAt || new Date().toISOString(),
      lastStateTransitionAt: parsed.lastStateTransitionAt || new Date().toISOString(),
      lastStateReason: parsed.lastStateReason || 'Loaded persisted installation lifecycle state.',
      operatorCleanupAdvisory: parsed.operatorCleanupAdvisory ?? null,
      wizardProgress: parsed.wizardProgress ?? null,
      consumedCredentials: Array.isArray(parsed.consumedCredentials) ? parsed.consumedCredentials : [],
      recoveryHistory: Array.isArray(parsed.recoveryHistory) ? parsed.recoveryHistory : [],
    };
  } catch {
    return null;
  }
}

export function writeInstallationStateAtomic(
  record: InstallationLifecycleRecord,
  statePath: string = INSTALLATION_STATE_PATH
): void {
  const dir = path.dirname(statePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const normalized: InstallationLifecycleRecord = {
    ...record,
    consumedCredentials: record.consumedCredentials.slice(0, MAX_CONSUMED_CREDENTIALS),
    recoveryHistory: record.recoveryHistory.slice(0, MAX_RECOVERY_HISTORY),
  };
  const tmpPath = `${statePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(normalized, null, 2), { mode: 0o600 });
  fs.renameSync(tmpPath, statePath);
  try {
    fs.chmodSync(statePath, 0o600);
  } catch {
    // Ignore on Windows NTFS
  }
}

export function createInitialInstallationRecord(params: {
  dialect: DatabaseDialect;
  environmentMode: InstallationEnvironmentMode;
  databaseTargetHint?: string | null;
  vaultRequiredForStartup?: boolean;
}): InstallationLifecycleRecord {
  const now = new Date().toISOString();
  const initialState: InstallationLifecycleState =
    params.environmentMode === 'DISPOSABLE_DEVELOPMENT'
      ? 'DEV_DISPOSABLE_UNPROVISIONED'
      : 'NEW_UNPROVISIONED';

  return {
    schemaVersion: 1,
    installationId: `inst_${crypto.randomUUID().slice(0, 12)}`,
    state: initialState,
    environmentMode: params.environmentMode,
    installationOrigin:
      params.environmentMode === 'DISPOSABLE_DEVELOPMENT' ? 'DISPOSABLE_DEV' : 'UNSET',
    hasCompletedProvisioning: false,
    initialAdminProvisioned: false,
    initialAdminUsername: null,
    initialAdminProvisionedAt: null,
    initialAdminProvisioningMethod: 'NONE',
    organizationProvisioned: false,
    databaseDialect: params.dialect,
    databaseTargetHint: params.databaseTargetHint ?? null,
    enabledAuthProviders: ['LOCAL_AUTH'],
    vaultRequiredForStartup: Boolean(params.vaultRequiredForStartup),
    preRecoveryState: null,
    setupStartedAt: null,
    provisionedAt: null,
    lastBootAt: now,
    lastStateTransitionAt: now,
    lastStateReason:
      initialState === 'DEV_DISPOSABLE_UNPROVISIONED'
        ? 'Explicitly authorized disposable development installation awaiting initial provisioning.'
        : 'Genuinely new installation awaiting host-authorized first-run provisioning.',
    operatorCleanupAdvisory: null,
    wizardProgress: null,
    consumedCredentials: [],
    recoveryHistory: [],
  };
}

export function appendRecoveryAuditEntry(
  record: InstallationLifecycleRecord,
  entry: Omit<RecoveryAuditEntry, 'id' | 'timestamp'>
): InstallationLifecycleRecord {
  const now = new Date().toISOString();
  const nextEntry: RecoveryAuditEntry = {
    id: `rec_${crypto.randomUUID().slice(0, 10)}`,
    timestamp: now,
    ...entry,
  };
  return {
    ...record,
    recoveryHistory: [nextEntry, ...record.recoveryHistory].slice(0, MAX_RECOVERY_HISTORY),
  };
}

export function hasConsumedCredentialDigest(
  record: InstallationLifecycleRecord | null,
  scope: ConsumedCredentialRecord['scope'],
  digestSha256: string
): boolean {
  if (!record) return false;
  return record.consumedCredentials.some(
    (c) => c.scope === scope && c.digestSha256 === digestSha256
  );
}

export function recordConsumedCredential(
  statePath: string,
  record: InstallationLifecycleRecord,
  entry: Omit<ConsumedCredentialRecord, 'consumedAt'>
): InstallationLifecycleRecord {
  const now = new Date().toISOString();
  if (hasConsumedCredentialDigest(record, entry.scope, entry.digestSha256)) {
    return record;
  }
  const updated: InstallationLifecycleRecord = {
    ...record,
    consumedCredentials: [
      { ...entry, consumedAt: now },
      ...record.consumedCredentials,
    ].slice(0, MAX_CONSUMED_CREDENTIALS),
  };
  writeInstallationStateAtomic(updated, statePath);
  return updated;
}

export function isBusinessApiAllowedForState(state: InstallationLifecycleState): boolean {
  return state === 'PROVISIONED';
}

export function isSetupAuthorizationAllowedForState(state: InstallationLifecycleState): boolean {
  return (
    state === 'NEW_UNPROVISIONED' ||
    state === 'DEV_DISPOSABLE_UNPROVISIONED' ||
    state === 'DB_CONFIG_REQUIRED' ||
    state === 'SECRET_PROTECTION_REQUIRED' ||
    state === 'ADMIN_PROVISIONING_REQUIRED' ||
    state === 'ORGANIZATION_SETUP_REQUIRED' ||
    state === 'INTERRUPTED_INSTALLATION'
  );
}

export function isRecoveryAuthorizationAllowedForState(state: InstallationLifecycleState): boolean {
  return (
    state === 'RECOVERY_REQUIRED_MISSING_DB' ||
    state === 'RECOVERY_REQUIRED_VAULT_LOCKED' ||
    state === 'RECOVERY_REQUIRED_PROVIDER_UNAVAILABLE' ||
    state === 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA' ||
    state === 'INTERRUPTED_INSTALLATION'
  );
}

export interface PreBootstrapEvaluationResult {
  canOpenDatabase: boolean;
  blockingState: InstallationLifecycleState | null;
  blockingReason: string | null;
  existingRecord: InstallationLifecycleRecord | null;
}

const HOST_ANCHOR_FILENAME = 'host-installation-anchor.json';

function isPathInsideDir(candidatePath: string, parentDir: string): boolean {
  const normCandidate = path.resolve(candidatePath);
  const normParent = path.resolve(parentDir);
  return normCandidate === normParent || normCandidate.startsWith(`${normParent}${path.sep}`);
}

/**
 * Inspects host/keystore locations strictly OUTSIDE the runtime `data/` directory for
 * independent evidence that a production installation previously existed on this host.
 */
export function detectExternalHostInstallationEvidence(params: {
  dataDir: string;
  keystoreDir?: string;
}): string | null {
  const resolvedDataDir = path.resolve(params.dataDir);
  const explicitAnchorPath = process.env.INDOZUKI_HOST_ANCHOR_PATH?.trim();
  if (explicitAnchorPath) {
    const resolvedAnchor = path.resolve(explicitAnchorPath);
    if (!isPathInsideDir(resolvedAnchor, resolvedDataDir) && fs.existsSync(resolvedAnchor)) {
      return `external host installation anchor (${path.basename(resolvedAnchor)}) exists outside data directory`;
    }
  }

  const candidateDirs = new Set<string>();
  const explicitKeystore = params.keystoreDir?.trim() || process.env.INDOZUKI_KEYSTORE_DIR?.trim();
  if (explicitKeystore) {
    candidateDirs.add(path.resolve(explicitKeystore));
  } else {
    const parentDir = path.dirname(resolvedDataDir);
    if (path.resolve(parentDir) !== path.resolve(os.tmpdir())) {
      candidateDirs.add(path.resolve(parentDir, '.indozuki-keystore'));
    }
  }

  for (const dir of candidateDirs) {
    if (isPathInsideDir(dir, resolvedDataDir)) continue;
    if (!fs.existsSync(dir)) continue;
    try {
      const entries = fs.readdirSync(dir);
      if (entries.includes(HOST_ANCHOR_FILENAME)) {
        return `external host installation anchor found in "${dir}"`;
      }
      const sealedKey = entries.find(
        (name) =>
          /^rmk-v\d+\.(sealed\.json|cred|dpapi|bin)$/i.test(name) ||
          name === '.dev-seal.key'
      );
      if (sealedKey) {
        return `existing sealed encryption key artifact (${sealedKey}) found in external keystore "${dir}"`;
      }
    } catch {
      // Ignore unreadable external directory
    }
  }

  return null;
}

/**
 * Persists a lightweight, non-sensitive installation anchor strictly OUTSIDE `data/`
 * (in the external keystore or `INDOZUKI_HOST_ANCHOR_PATH`) once provisioning completes,
 * so complete runtime `data/` loss can be detected independently of `data/installation-state.json`.
 */
export function persistExternalHostInstallationAnchor(params: {
  dataDir: string;
  keystoreDir?: string;
  record: InstallationLifecycleRecord;
}): void {
  const resolvedDataDir = path.resolve(params.dataDir);
  const explicitAnchorPath = process.env.INDOZUKI_HOST_ANCHOR_PATH?.trim();
  const explicitKeystore = params.keystoreDir?.trim() || process.env.INDOZUKI_KEYSTORE_DIR?.trim();

  let targetAnchorPath: string | null = null;
  if (explicitAnchorPath) {
    const resolved = path.resolve(explicitAnchorPath);
    if (!isPathInsideDir(resolved, resolvedDataDir)) {
      targetAnchorPath = resolved;
    }
  } else if (explicitKeystore) {
    const resolvedDir = path.resolve(explicitKeystore);
    if (!isPathInsideDir(resolvedDir, resolvedDataDir)) {
      targetAnchorPath = path.join(resolvedDir, HOST_ANCHOR_FILENAME);
    }
  }

  if (!targetAnchorPath) return;

  try {
    const parent = path.dirname(targetAnchorPath);
    if (!fs.existsSync(parent)) {
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    const payload = {
      schemaVersion: 1,
      installationId: params.record.installationId,
      environmentMode: params.record.environmentMode,
      databaseDialect: params.record.databaseDialect,
      provisionedAt: params.record.provisionedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${targetAnchorPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, targetAnchorPath);
    try {
      fs.chmodSync(targetAnchorPath, 0o600);
    } catch {
      // Ignore on Windows NTFS
    }
  } catch {
    // Non-fatal if host keystore path is read-only
  }
}

/**
 * Evaluates durable installation lifecycle metadata BEFORE opening SQLite or creating files.
 * Guarantees that a missing SQLite database file on a previously provisioned installation,
 * or complete loss of the runtime `data/` directory in production, NEVER silently initializes
 * a fresh database or unlocks unrestricted first-run provisioning.
 */
export function evaluatePreBootstrapLifecycle(params: {
  statePath: string;
  dialect: DatabaseDialect;
  targetSqlitePath: string;
  keystoreDir?: string;
  allowNewProductionInstall?: boolean;
  vaultProvisionedFreshThisBoot?: boolean;
  persistMutations?: boolean;
}): PreBootstrapEvaluationResult {
  const existing = readInstallationState(params.statePath);
  if (!existing) {
    // Production safeguard: if installation-state.json is absent AND the SQLite DB file is missing,
    // fail closed on (a) sibling operational artifacts inside dataDir, (b) independent external
    // host/keystore installation evidence outside dataDir, OR (c) complete runtime data-directory
    // loss when explicit host authorization for a brand-new production installation is absent.
    if (
      process.env.NODE_ENV === 'production' &&
      params.dialect === 'sqlite' &&
      !fs.existsSync(params.targetSqlitePath)
    ) {
      const dataDir = path.dirname(path.resolve(params.targetSqlitePath));
      const dataDirExists = fs.existsSync(dataDir);
      const hasVaultManifest = dataDirExists && fs.existsSync(path.join(dataDir, 'secrets-keyring.manifest.json'));
      const hasVaultFile = dataDirExists && fs.existsSync(path.join(dataDir, 'secrets-vault.enc.json'));
      const hasSecretsAudit = dataDirExists && fs.existsSync(path.join(dataDir, 'secrets-audit.json'));
      const backupsDir = path.join(dataDir, 'backups');
      const hasBackupFiles =
        dataDirExists &&
        fs.existsSync(backupsDir) &&
        fs.readdirSync(backupsDir).some((f) => f.endsWith('.inasset-db') || f.endsWith('.inasset-backup'));

      const externalEvidence = detectExternalHostInstallationEvidence({
        dataDir,
        keystoreDir: params.keystoreDir,
      });

      const authorizedNewProductionInstall =
        params.allowNewProductionInstall === true ||
        process.env.INASSET_ALLOW_NEW_PRODUCTION_INSTALL === 'true';

      // If Stage 1 of THIS authorized brand-new production boot just created the empty vault files,
      // do not misclassify those newly minted Stage 1 files as a missing-DB incident.
      const ignoreStage1FreshVaultFiles =
        authorizedNewProductionInstall && Boolean(params.vaultProvisionedFreshThisBoot);

      const hasPriorEvidence =
        (!ignoreStage1FreshVaultFiles && (hasVaultManifest || hasVaultFile || hasSecretsAudit)) ||
        hasBackupFiles ||
        Boolean(externalEvidence);

      if (hasPriorEvidence || !authorizedNewProductionInstall) {
        const now = new Date().toISOString();
        const reason = externalEvidence
          ? `Production safeguard: SQLite database and installation state are missing, while independent host evidence exists (${externalEvidence}). Automatic database recreation and administrator reprovisioning are blocked even if new-install flags are set; restore from backup or initiate host-authorized recovery.`
          : hasPriorEvidence
          ? 'Production safeguard: SQLite database file is missing while operational vault or backup artifacts exist in the data directory. Automatic database creation and administrator reprovisioning are blocked; restore from backup or initiate host-authorized recovery.'
          : 'Production safeguard: Runtime data directory or SQLite database is missing and no installation state exists (possible complete runtime data-directory loss or unmounted storage volume). Automatic database creation and administrator reprovisioning are blocked; restore the data volume/backup or explicitly authorize a brand-new production installation via INASSET_ALLOW_NEW_PRODUCTION_INSTALL=true.';

        const guardRecord = appendRecoveryAuditEntry(
          {
            ...createInitialInstallationRecord({
              dialect: params.dialect,
              environmentMode: 'PRODUCTION',
              databaseTargetHint: path.resolve(params.targetSqlitePath),
              vaultRequiredForStartup: true,
            }),
            state: 'RECOVERY_REQUIRED_MISSING_DB',
            hasCompletedProvisioning: true,
            lastBootAt: now,
            lastStateTransitionAt: now,
            lastStateReason: reason,
          },
          {
            action: 'MISSING_DB_DETECTED',
            actor: 'system:startup',
            fromState: 'PROVISIONED',
            toState: 'RECOVERY_REQUIRED_MISSING_DB',
            reason,
          }
        );
        // Only persist state when the data directory already exists AND sibling evidence triggered the guard;
        // do NOT create a brand-new empty dataDir or state file when failing closed on full data-dir loss.
        if (params.persistMutations !== false && dataDirExists && hasPriorEvidence && !externalEvidence) {
          writeInstallationStateAtomic(guardRecord, params.statePath);
        }
        return {
          canOpenDatabase: false,
          blockingState: 'RECOVERY_REQUIRED_MISSING_DB',
          blockingReason: reason,
          existingRecord: guardRecord,
        };
      }
    }

    return {
      canOpenDatabase: true,
      blockingState: null,
      blockingReason: null,
      existingRecord: null,
    };
  }

  const now = new Date().toISOString();

  // 1. If a previous process died mid-setup, mark as INTERRUPTED_INSTALLATION durably
  if (existing.state === 'SETUP_IN_PROGRESS') {
    const interrupted = appendRecoveryAuditEntry(
      {
        ...existing,
        state: 'INTERRUPTED_INSTALLATION',
        lastBootAt: now,
        lastStateTransitionAt: now,
        lastStateReason:
          'Previous installation setup did not complete cleanly before process restart. Explicit host-authorized recovery or setup resumption is required.',
      },
      {
        action: 'INTERRUPTED_SETUP_DETECTED',
        actor: 'system:startup',
        fromState: 'SETUP_IN_PROGRESS',
        toState: 'INTERRUPTED_INSTALLATION',
        reason: 'Server restarted while installation setup was still in progress.',
      }
    );
    if (params.persistMutations !== false) {
      writeInstallationStateAtomic(interrupted, params.statePath);
    }
    return {
      canOpenDatabase: true,
      blockingState: null,
      blockingReason: null,
      existingRecord: interrupted,
    };
  }

  // 2. If a previous recovery session did not complete before restart, revert to its underlying recovery state
  if (existing.state === 'RECOVERY_IN_PROGRESS') {
    const revertedState = existing.preRecoveryState || 'RECOVERY_REQUIRED_MISSING_DB';
    const reverted: InstallationLifecycleRecord = {
      ...existing,
      state: revertedState,
      preRecoveryState: null,
      lastBootAt: now,
      lastStateTransitionAt: now,
      lastStateReason:
        'Previous recovery session ended before completion. Re-authorize recovery to continue.',
    };
    if (params.persistMutations !== false) {
      writeInstallationStateAtomic(reverted, params.statePath);
    }
    return evaluatePreBootstrapLifecycle({
      ...params,
      persistMutations: params.persistMutations,
    });
  }

  // 3. CRITICAL: Previously provisioned SQLite installation whose database file is missing!
  //    MUST fail closed into RECOVERY_REQUIRED_MISSING_DB BEFORE opening SQLite (which would auto-create an empty DB).
  if (
    params.dialect === 'sqlite' &&
    (existing.hasCompletedProvisioning || existing.state === 'RECOVERY_REQUIRED_MISSING_DB') &&
    !fs.existsSync(params.targetSqlitePath)
  ) {
    const reason =
      'Durable installation metadata indicates this installation was previously provisioned, but the configured SQLite database file is missing. Automatic database creation and reprovisioning are blocked; restore the database backup or initiate host-authorized recovery.';
    const updated =
      existing.state === 'RECOVERY_REQUIRED_MISSING_DB'
        ? { ...existing, lastBootAt: now, lastStateReason: reason }
        : appendRecoveryAuditEntry(
            {
              ...existing,
              state: 'RECOVERY_REQUIRED_MISSING_DB',
              lastBootAt: now,
              lastStateTransitionAt: now,
              lastStateReason: reason,
            },
            {
              action: 'MISSING_DB_DETECTED',
              actor: 'system:startup',
              fromState: existing.state,
              toState: 'RECOVERY_REQUIRED_MISSING_DB',
              reason,
            }
          );
    if (params.persistMutations !== false) {
      writeInstallationStateAtomic(updated, params.statePath);
    }
    return {
      canOpenDatabase: false,
      blockingState: 'RECOVERY_REQUIRED_MISSING_DB',
      blockingReason: reason,
      existingRecord: updated,
    };
  }

  return {
    canOpenDatabase: true,
    blockingState: null,
    blockingReason: null,
    existingRecord: existing,
  };
}

/**
 * Reconciles durable installation lifecycle metadata AFTER database activation & bootstrap seeding.
 */
export function reconcilePostBootstrapLifecycle(params: {
  statePath: string;
  existingRecord: InstallationLifecycleRecord | null;
  dialect: DatabaseDialect;
  databaseTargetHint: string | null;
  environmentMode: InstallationEnvironmentMode;
  existingUserCount: number;
  existingCompanyCount: number;
  seededInitialAdmin: boolean;
  seededAdminUsername: string | null;
  initialAdminProvisioningMethod: InitialAdminProvisioningMethod;
  operatorCleanupAdvisory: string | null;
  bootstrapCredentialDigestSha256?: string | null;
  bootstrapCredentialSource?: 'ENV_VAR' | 'SECRET_FILE' | null;
  vaultState: string;
  vaultStoredSecretCount: number;
  requireHealthyVault: boolean;
  keystoreDir?: string;
  persistState?: boolean;
}): InstallationLifecycleRecord {
  const now = new Date().toISOString();
  let record =
    params.existingRecord ||
    createInitialInstallationRecord({
      dialect: params.dialect,
      environmentMode: params.environmentMode,
      databaseTargetHint: params.databaseTargetHint,
      vaultRequiredForStartup: params.requireHealthyVault,
    });

  record = {
    ...record,
    environmentMode: params.environmentMode,
    databaseDialect: params.dialect,
    databaseTargetHint: params.databaseTargetHint ?? record.databaseTargetHint,
    lastBootAt: now,
    operatorCleanupAdvisory: params.operatorCleanupAdvisory ?? record.operatorCleanupAdvisory,
  };

  if (params.bootstrapCredentialDigestSha256 && params.bootstrapCredentialSource) {
    if (
      !hasConsumedCredentialDigest(
        record,
        'initial_admin_bootstrap',
        params.bootstrapCredentialDigestSha256
      )
    ) {
      record = {
        ...record,
        consumedCredentials: [
          {
            scope: 'initial_admin_bootstrap' as const,
            digestSha256: params.bootstrapCredentialDigestSha256,
            consumedAt: now,
            actor: 'system:host_bootstrap',
            source: params.bootstrapCredentialSource,
          },
          ...record.consumedCredentials,
        ].slice(0, MAX_CONSUMED_CREDENTIALS),
      };
    }
  }

  // Case 1: Existing installation previously completed provisioning, yet users table is now empty!
  // (e.g., container recreated an empty DB file at the same path or DB was wiped externally)
  if (
    record.hasCompletedProvisioning &&
    record.initialAdminProvisioned &&
    params.existingUserCount === 0 &&
    !params.seededInitialAdmin
  ) {
    const reason =
      'Durable installation metadata indicates this installation was previously provisioned with an Administrator, but the connected database contains zero user accounts. Refusing automatic reprovisioning; restore from backup or initiate host-authorized recovery.';
    if (record.state !== 'RECOVERY_REQUIRED_MISSING_DB') {
      record = appendRecoveryAuditEntry(
        {
          ...record,
          state: 'RECOVERY_REQUIRED_MISSING_DB',
          lastStateTransitionAt: now,
          lastStateReason: reason,
        },
        {
          action: 'MISSING_DB_DETECTED',
          actor: 'system:startup',
          fromState: record.state,
          toState: 'RECOVERY_REQUIRED_MISSING_DB',
          reason,
        }
      );
    } else {
      record = { ...record, lastStateReason: reason };
    }
    if (params.persistState !== false) {
      writeInstallationStateAtomic(record, params.statePath);
    }
    return record;
  }

  // Case 2: Locked Secret Vault when vault is required or holds encrypted secrets
  const vaultLockedBlocking =
    params.vaultState === 'LOCKED_RECOVERY_REQUIRED' &&
    (params.dialect === 'mssql' ||
      params.vaultStoredSecretCount > 0 ||
      params.requireHealthyVault ||
      record.vaultRequiredForStartup);

  if (vaultLockedBlocking) {
    const reason =
      'Secret Vault is in Locked Recovery Mode because its key protector or key material is unavailable. Fail-closed protection is active; restore from a Protected Key Backup or initiate host-authorized recovery.';
    if (record.state !== 'RECOVERY_REQUIRED_VAULT_LOCKED') {
      record = appendRecoveryAuditEntry(
        {
          ...record,
          state: 'RECOVERY_REQUIRED_VAULT_LOCKED',
          lastStateTransitionAt: now,
          lastStateReason: reason,
        },
        {
          action: 'VAULT_LOCKED_DETECTED',
          actor: 'system:startup',
          fromState: record.state,
          toState: 'RECOVERY_REQUIRED_VAULT_LOCKED',
          reason,
        }
      );
    } else {
      record = { ...record, lastStateReason: reason };
    }
    if (params.persistState !== false) {
      writeInstallationStateAtomic(record, params.statePath);
    }
    return record;
  }

  // Case 3: Interrupted setup stays in INTERRUPTED_INSTALLATION until explicitly resumed/recovered
  if (record.state === 'INTERRUPTED_INSTALLATION' && params.existingUserCount === 0 && !params.seededInitialAdmin) {
    if (params.persistState !== false) {
      writeInstallationStateAtomic(record, params.statePath);
    }
    return record;
  }

  // Case 4: Provisioned (either already had users before boot, or just seeded initial admin cleanly)
  const totalUsersAfterSeed = params.existingUserCount + (params.seededInitialAdmin ? 1 : 0);
  if (totalUsersAfterSeed > 0) {
    const adoptedLegacy = !record.hasCompletedProvisioning && params.existingUserCount > 0;
    const origin: InstallationOrigin = record.hasCompletedProvisioning
      ? record.installationOrigin
      : adoptedLegacy
      ? 'LEGACY_ADOPTED'
      : params.environmentMode === 'DISPOSABLE_DEVELOPMENT'
      ? 'DISPOSABLE_DEV'
      : 'HOST_BOOTSTRAP';

    const method: InitialAdminProvisioningMethod = record.initialAdminProvisioned
      ? record.initialAdminProvisioningMethod
      : adoptedLegacy
      ? 'LEGACY_ADOPTED'
      : params.initialAdminProvisioningMethod;

    record = {
      ...record,
      state: 'PROVISIONED',
      installationOrigin: origin,
      hasCompletedProvisioning: true,
      initialAdminProvisioned: true,
      initialAdminUsername:
        record.initialAdminUsername || params.seededAdminUsername || 'admin',
      initialAdminProvisionedAt: record.initialAdminProvisionedAt || now,
      initialAdminProvisioningMethod: method,
      organizationProvisioned:
        record.organizationProvisioned || params.existingCompanyCount > 0,
      provisionedAt: record.provisionedAt || now,
      setupStartedAt: null,
      preRecoveryState: null,
      lastStateTransitionAt:
        record.state === 'PROVISIONED' ? record.lastStateTransitionAt : now,
      lastStateReason: adoptedLegacy
        ? 'Existing provisioned installation detected from populated user directory and recorded durably.'
        : params.seededInitialAdmin
        ? 'Initial Administrator provisioned securely via host-supplied credential.'
        : 'Existing provisioned installation verified on startup.',
    };

    if (params.persistState !== false) {
      writeInstallationStateAtomic(record, params.statePath);
      if (params.environmentMode === 'PRODUCTION' || params.keystoreDir || process.env.INDOZUKI_HOST_ANCHOR_PATH) {
        persistExternalHostInstallationAnchor({
          dataDir: path.dirname(path.resolve(params.statePath)),
          keystoreDir: params.keystoreDir,
          record,
        });
      }
    }
    return record;
  }

  // Case 5: Genuinely new or disposable development unprovisioned installation
  const unprovisionedState: InstallationLifecycleState =
    params.environmentMode === 'DISPOSABLE_DEVELOPMENT'
      ? 'DEV_DISPOSABLE_UNPROVISIONED'
      : 'NEW_UNPROVISIONED';

  record = {
    ...record,
    state: unprovisionedState,
    hasCompletedProvisioning: false,
    initialAdminProvisioned: false,
    organizationProvisioned: params.existingCompanyCount > 0,
    lastStateTransitionAt:
      record.state === unprovisionedState ? record.lastStateTransitionAt : now,
    lastStateReason:
      unprovisionedState === 'DEV_DISPOSABLE_UNPROVISIONED'
        ? 'Disposable development database initialized without an Administrator. Supply host bootstrap credentials or initiate host-authorized setup.'
        : 'New installation awaiting host-authorized first-run provisioning. Ordinary business API access is blocked until setup completes.',
  };

  if (params.persistState !== false) {
    writeInstallationStateAtomic(record, params.statePath);
  }
  return record;
}
