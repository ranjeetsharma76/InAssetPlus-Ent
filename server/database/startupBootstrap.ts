/**
 * Provider-Aware Startup, Installation Lifecycle & Readiness Coordinator (Phase 4C + Phase 5A)
 *
 * Enforces the deterministic startup dependency order:
 *   1. Secret Management / Vault initialization (strictly fail-closed; NEVER modifies locked vault)
 *   2. Database runtime configuration resolution (zero database open)
 *   3. Pre-bootstrap durable installation lifecycle check (`installation-state.json`):
 *      - If durable metadata indicates a previously provisioned SQLite installation whose DB
 *        file is now missing, FAILS CLOSED into `RECOVERY_REQUIRED_MISSING_DB` BEFORE opening
 *        SQLite (preventing silent creation of an empty database or unrestricted reprovisioning).
 *   4. Active provider activation & versioned non-destructive migrations
 *      - When `mssql` is selected: NEVER imports `server/db.ts` or `server/itamEamSchema.ts`
 *        and NEVER opens or creates a SQLite file.
 *   5. Provider-neutral idempotent baseline reference seeding (15+ char initial admin policy,
 *      replay-protected, optional starter org via `INDOZUKI_SEED_STARTER_ORG=true`).
 *   6. Post-bootstrap durable installation lifecycle reconciliation (detects wiped DB,
 *      locked vault, interrupted setup, disposable dev, new unprovisioned, or provisioned).
 *   7. Business API readiness gate: blocks ALL ordinary `/api/*` business endpoints with
 *      HTTP 503 until startup is `READY`, provider is `READY`, AND lifecycle is `PROVISIONED`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { NextFunction, Request, Response } from 'express';
import {
  configureDefaultSecretManagementService,
  getSecretManagementService,
  initializeSecretManagementService,
} from '../secrets/secretManagementService.ts';
import {
  DB_DIR,
  DB_PATH,
  ensureDataDirectories,
  resolveRuntimeStoragePaths,
  RuntimeStorageValidationResult,
  validateRuntimeDataDirectory,
} from './paths.ts';
import {
  getInterruptedRestoreMarker,
  InterruptedRestoreMarker,
  isInterruptedRestoreRecoveryPath,
} from '../services/backupRestoreService.ts';
import { BootstrapSeedSummary, seedRequiredBaselineData } from './providerBootstrap.ts';
import {
  getActiveDialect,
  getLastProviderInitError,
  getProviderStatus,
  getSqliteProvider,
  initializeDatabaseProviderRegistry,
  MssqlProviderFactory,
  resolveConfiguredDialect,
} from './providerRegistry.ts';
import {
  DatabaseDialect,
  DatabaseProviderUnavailableError,
  MssqlConnectionConfig,
  ProviderLifecycleState,
} from './types.ts';
import {
  evaluatePreBootstrapLifecycle,
  isBusinessApiAllowedForState,
  reconcilePostBootstrapLifecycle,
  resolveEnvironmentMode,
  resolveInstallationStatePath,
  writeInstallationStateAtomic,
  readInstallationState,
  createInitialInstallationRecord,
} from '../provisioning/installationLifecycle.ts';
import {
  bindProvisioningRuntimeContext,
  resetProvisioningServiceForTests,
} from '../provisioning/provisioningService.ts';
import { evaluateDatabaseSchemaCompatibility } from '../provisioning/prerequisiteChecks.ts';
import {
  EnterpriseAuthProviderId,
  InitialAdminProvisioningMethod,
  InstallationEnvironmentMode,
  InstallationLifecycleRecord,
  InstallationLifecycleState,
  InstallationOrigin,
} from '../provisioning/types.ts';

export type StartupBootstrapState =
  | 'UNINITIALIZED'
  | 'INITIALIZING'
  | 'READY'
  | 'DEGRADED_MSSQL_UNAVAILABLE'
  | 'RECOVERY_REQUIRED'
  | 'FAILED';

export type InstallationMode =
  | 'EXISTING_PROVISIONED'
  | 'FRESH_PROVISIONED'
  | 'PROVISIONING_REQUIRED'
  | 'RECOVERY_REQUIRED'
  | 'UNAVAILABLE';

export interface StartupBootstrapReport {
  state: StartupBootstrapState;
  installationMode: InstallationMode;
  installationLifecycleState: InstallationLifecycleState;
  installationOrigin: InstallationOrigin;
  environmentMode: InstallationEnvironmentMode;
  businessApiReady: boolean;
  dialect: DatabaseDialect;
  providerStatus: ProviderLifecycleState;
  legacySqliteUpgradeExecuted: boolean;
  seedSummary: BootstrapSeedSummary | null;
  initialAdminProvisioningRequired: boolean;
  organizationSetupRequired: boolean;
  vaultState: string;
  vaultRecoveryRequired: boolean;
  vaultStoredSecretCount: number;
  enabledAuthProviders: EnterpriseAuthProviderId[];
  operatorCleanupAdvisory: string | null;
  interruptedRestore: InterruptedRestoreMarker | null;
  storageHealth?: {
    ready: boolean;
    configuredViaEnv: boolean;
    sanitizedPathDisplay: string;
    classification: RuntimeStorageValidationResult['classification']['classification'];
    isEphemeral: boolean;
    freeBytes: number | null;
    warnings: string[];
    errors: string[];
  };
  error: string | null;
  startedAt: string;
  completedAt: string | null;
}

export interface BootstrapApplicationOptions {
  configPath?: string;
  sqliteDbPath?: string;
  installationStatePath?: string;
  profileOverride?: MssqlConnectionConfig | null;
  mssqlProviderFactory?: MssqlProviderFactory;
  skipSecretInit?: boolean;
  skipMigrations?: boolean;
  skipBootstrapSeed?: boolean;
  initialAdminUsername?: string;
  initialAdminDisplayName?: string;
  initialAdminPassword?: string;
  initialAdminPasswordFile?: string;
  seedStarterOrganization?: boolean;
  allowDisposableDevInstall?: boolean;
  /**
   * Optional vault status override strictly for isolated tests (avoids touching operational vault).
   */
  vaultStatusOverride?: { vaultState: string; storedSecretsCount: number };
  /**
   * When true, a locked secret vault blocks startup even on SQLite with 0 secrets.
   * Defaults to true in production (`NODE_ENV === 'production'`).
   */
  requireHealthyVault?: boolean;
  /**
   * Optional external keystore directory (strictly outside data/) for host-level installation anchor checks.
   */
  keystoreDir?: string;
  /**
   * Explicit host authorization allowing a brand-new production installation when the runtime data
   * directory is empty/missing (also controlled by INASSET_ALLOW_NEW_PRODUCTION_INSTALL=true).
   */
  allowNewProductionInstall?: boolean;
  /**
   * Indicates that Stage 1 of this exact authorized first-time production boot just initialized
   * the Secret Vault (computed automatically when skipSecretInit is false).
   */
  vaultProvisionedFreshThisBoot?: boolean;
  /**
   * When false, suppresses dynamic legacy SQLite `initDatabase()` upgrade even if
   * a pre-migration SQLite file is encountered.
   */
  allowLegacySqliteUpgrade?: boolean;
}

let startupState: StartupBootstrapState = 'UNINITIALIZED';
let startupError: string | null = null;
let lastStartupReport: StartupBootstrapReport | null = null;
let inFlightBootstrap: Promise<StartupBootstrapReport> | null = null;
let activeInstallationStatePath: string | null = null;
let activeDataDirPath: string | null = null;
let lastBootstrapOptions: BootstrapApplicationOptions | undefined;
const businessReadyListeners = new Set<() => void>();

export function getActiveDataDir(): string {
  return activeDataDirPath || DB_DIR;
}

export function getStartupState(): StartupBootstrapState {
  return startupState;
}

export function isStartupReady(): boolean {
  return startupState === 'READY' && getProviderStatus() === 'READY';
}

export function getInstallationLifecycleState(): InstallationLifecycleState {
  return lastStartupReport?.installationLifecycleState ?? 'NEW_UNPROVISIONED';
}

/**
 * Returns true ONLY when database startup is READY, provider is READY,
 * installation lifecycle has completed provisioning (`PROVISIONED`), AND
 * no interrupted point-in-time restore marker is pending reconciliation.
 * Ordinary business API endpoints and background schedulers MUST gate on this.
 */
export function isBusinessApiReady(): boolean {
  return (
    isStartupReady() &&
    Boolean(lastStartupReport?.businessApiReady) &&
    !lastStartupReport?.interruptedRestore &&
    isBusinessApiAllowedForState(getInstallationLifecycleState())
  );
}

export function getStartupError(): string | null {
  return startupError;
}

export function getLastStartupReport(): StartupBootstrapReport | null {
  return lastStartupReport;
}

export function getActiveInstallationStatePath(): string | null {
  return activeInstallationStatePath;
}

/**
 * Called immediately after an Administrator reconciles an interrupted restore
 * (rollback or complete-forward) and `.restore-in-progress.json` has been cleared.
 */
export function completeInterruptedRestoreStartupTransition(): void {
  if (!lastStartupReport) return;
  const remainingMarker = getInterruptedRestoreMarker(getActiveDataDir());
  if (remainingMarker) return;

  const isProv = getProviderStatus() === 'READY';
  const targetLifecycle: InstallationLifecycleState =
    lastStartupReport.installationLifecycleState === 'RECOVERY_IN_PROGRESS'
      ? 'PROVISIONED'
      : lastStartupReport.installationLifecycleState;

  const canServe = isProv && isBusinessApiAllowedForState(targetLifecycle);
  if (canServe) {
    startupState = 'READY';
    startupError = null;
  }

  lastStartupReport = {
    ...lastStartupReport,
    state: startupState,
    installationLifecycleState: targetLifecycle,
    installationMode: canServe ? 'EXISTING_PROVISIONED' : lastStartupReport.installationMode,
    businessApiReady: canServe,
    interruptedRestore: null,
    error: canServe ? null : lastStartupReport.error,
  };

  if (canServe) {
    notifyBusinessReadyListeners();
  }
}

export function registerBusinessReadyListener(listener: () => void): () => void {
  businessReadyListeners.add(listener);
  return () => {
    businessReadyListeners.delete(listener);
  };
}

function notifyBusinessReadyListeners(): void {
  if (!isBusinessApiReady()) return;
  for (const listener of businessReadyListeners) {
    try {
      listener();
    } catch (err) {
      console.error('[Startup] Business-ready listener error:', err);
    }
  }
}

/**
 * Resets cached startup coordinator state (strictly for isolated test suites).
 */
export function resetStartupStateForTests(): void {
  startupState = 'UNINITIALIZED';
  startupError = null;
  lastStartupReport = null;
  inFlightBootstrap = null;
  activeInstallationStatePath = null;
  activeDataDirPath = null;
  lastBootstrapOptions = undefined;
  configureDefaultSecretManagementService(null);
  resetProvisioningServiceForTests();
}

function resolveVaultSnapshot(options?: BootstrapApplicationOptions): {
  vaultState: string;
  secretCount: number;
} {
  if (options?.vaultStatusOverride) {
    return {
      vaultState: options.vaultStatusOverride.vaultState,
      secretCount: options.vaultStatusOverride.storedSecretsCount,
    };
  }
  if (options?.skipSecretInit) {
    return { vaultState: 'HEALTHY', secretCount: 0 };
  }
  try {
    const status = getSecretManagementService().getStatus();
    return {
      vaultState: status.vaultState,
      secretCount: status.totalSecrets,
    };
  } catch {
    return { vaultState: 'UNINITIALIZED', secretCount: 0 };
  }
}

function mapLifecycleToInstallationMode(
  lifecycleState: InstallationLifecycleState,
  existingUsersBefore: number
): InstallationMode {
  switch (lifecycleState) {
    case 'PROVISIONED':
      return existingUsersBefore > 0 ? 'EXISTING_PROVISIONED' : 'FRESH_PROVISIONED';
    case 'NEW_UNPROVISIONED':
    case 'DEV_DISPOSABLE_UNPROVISIONED':
    case 'SETUP_IN_PROGRESS':
    case 'DB_CONFIG_REQUIRED':
    case 'SECRET_PROTECTION_REQUIRED':
    case 'ADMIN_PROVISIONING_REQUIRED':
    case 'ORGANIZATION_SETUP_REQUIRED':
    case 'INTERRUPTED_INSTALLATION':
      return 'PROVISIONING_REQUIRED';
    case 'RECOVERY_REQUIRED_MISSING_DB':
    case 'RECOVERY_REQUIRED_VAULT_LOCKED':
    case 'RECOVERY_REQUIRED_PROVIDER_UNAVAILABLE':
    case 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA':
    case 'RECOVERY_IN_PROGRESS':
      return 'RECOVERY_REQUIRED';
    default:
      return 'UNAVAILABLE';
  }
}

function isIncompatibleSchemaErrorMessage(message: string | null | undefined): boolean {
  if (!message) return false;
  return /checksum mismatch|incompatible schema|unrecognized.*migration|newer.*migration|schema_migrations.*corrupt/i.test(
    message
  );
}

function syncReportWithLifecycleRecord(record: InstallationLifecycleRecord): void {
  if (!lastStartupReport) return;
  const remainingMarker = getInterruptedRestoreMarker(getActiveDataDir());
  const isProv = isBusinessApiAllowedForState(record.state);
  const canServeBusiness =
    isProv &&
    !remainingMarker &&
    getProviderStatus() === 'READY' &&
    (startupState === 'READY' || startupState === 'RECOVERY_REQUIRED' || startupState === 'DEGRADED_MSSQL_UNAVAILABLE');

  if (canServeBusiness && (startupState === 'RECOVERY_REQUIRED' || startupState === 'DEGRADED_MSSQL_UNAVAILABLE')) {
    startupState = 'READY';
    startupError = null;
  } else if (
    record.state === 'RECOVERY_REQUIRED_MISSING_DB' ||
    record.state === 'RECOVERY_REQUIRED_VAULT_LOCKED' ||
    record.state === 'RECOVERY_REQUIRED_PROVIDER_UNAVAILABLE' ||
    record.state === 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA' ||
    record.state === 'RECOVERY_IN_PROGRESS'
  ) {
    if (startupState === 'READY') {
      startupState = 'RECOVERY_REQUIRED';
    }
  }

  lastStartupReport = {
    ...lastStartupReport,
    state: startupState,
    installationLifecycleState: record.state,
    installationOrigin: record.installationOrigin,
    environmentMode: record.environmentMode,
    installationMode: mapLifecycleToInstallationMode(
      record.state,
      record.installationOrigin === 'LEGACY_ADOPTED' ? 1 : 0
    ),
    dialect: record.databaseDialect,
    providerStatus: getProviderStatus(),
    businessApiReady: canServeBusiness,
    initialAdminProvisioningRequired: !record.initialAdminProvisioned,
    organizationSetupRequired: !record.organizationProvisioned,
    enabledAuthProviders: record.enabledAuthProviders,
    operatorCleanupAdvisory: record.operatorCleanupAdvisory,
    interruptedRestore: remainingMarker,
    error: canServeBusiness ? null : lastStartupReport.error,
  };

  if (canServeBusiness) {
    notifyBusinessReadyListeners();
  }
}

async function runBootstrapInternal(
  options?: BootstrapApplicationOptions
): Promise<StartupBootstrapReport> {
  const startedAt = new Date().toISOString();
  startupState = 'INITIALIZING';
  startupError = null;
  lastBootstrapOptions = options;

  let resolvedDialect: DatabaseDialect = 'sqlite';
  let legacySqliteUpgradeExecuted = false;
  let seedSummary: BootstrapSeedSummary | null = null;
  const environmentMode = resolveEnvironmentMode({
    allowDisposableDevInstall: options?.allowDisposableDevInstall,
  });

  try {
    // Resolve storage paths dynamically via centralized INASSET_DATA_DIR BEFORE Stage 1
    // so custom/isolated data directories isolate DB, vault, attachments, and backups cleanly.
    const runtimePaths = resolveRuntimeStoragePaths();
    const targetSqlitePath = options?.sqliteDbPath
      ? path.resolve(options.sqliteDbPath)
      : runtimePaths.sqliteDbPath;
    const markerDataDir = options?.sqliteDbPath
      ? path.dirname(path.resolve(options.sqliteDbPath))
      : runtimePaths.dataDir;
    activeDataDirPath = markerDataDir;

    // Stage 0: Validate configured runtime data directory (NEVER silently fall back to an alternate path!)
    const storageValidation = validateRuntimeDataDirectory({
      dataDir: markerDataDir,
      createIfMissing: true,
      explicitEnvConfigured: !options?.sqliteDbPath && runtimePaths.configuredViaEnv,
    });
    const storageHealthSummary = {
      ready: storageValidation.ready,
      configuredViaEnv: storageValidation.configuredViaEnv,
      sanitizedPathDisplay: storageValidation.sanitizedPathDisplay,
      classification: storageValidation.classification.classification,
      isEphemeral: storageValidation.classification.isEphemeral,
      freeBytes: storageValidation.diskSpace.freeBytes,
      warnings: storageValidation.warnings,
      errors: storageValidation.errors,
    };

    if (!storageValidation.ready) {
      startupState = 'RECOVERY_REQUIRED';
      startupError = `Configured persistent runtime storage directory is unavailable or unwritable (${storageValidation.sanitizedPathDisplay}): ${storageValidation.errors.join(' ')} Startup halted fail-closed without falling back to an alternate database or temporary directory.`;
      const report: StartupBootstrapReport = {
        state: 'RECOVERY_REQUIRED',
        installationMode: 'RECOVERY_REQUIRED',
        installationLifecycleState: 'RECOVERY_REQUIRED_PROVIDER_UNAVAILABLE',
        installationOrigin: 'UNSET',
        environmentMode,
        businessApiReady: false,
        dialect: resolveConfiguredDialect(options?.configPath),
        providerStatus: getProviderStatus(),
        legacySqliteUpgradeExecuted: false,
        seedSummary: null,
        initialAdminProvisioningRequired: false,
        organizationSetupRequired: false,
        vaultState: 'UNINITIALIZED',
        vaultRecoveryRequired: false,
        vaultStoredSecretCount: 0,
        enabledAuthProviders: ['LOCAL_AUTH'],
        operatorCleanupAdvisory: null,
        interruptedRestore: null,
        storageHealth: storageHealthSummary,
        error: startupError,
        startedAt,
        completedAt: new Date().toISOString(),
      };
      lastStartupReport = report;
      return report;
    }

    // Stage 1: Secret Management / Vault Initialization (strictly fail-closed, never alters locked vault)
    if (!options?.skipSecretInit) {
      if (
        options?.keystoreDir ||
        path.resolve(markerDataDir) !== path.resolve(DB_DIR)
      ) {
        configureDefaultSecretManagementService({
          dataDir: markerDataDir,
          keystoreDir: options?.keystoreDir,
        });
      }
      await initializeSecretManagementService();
    }
    const vaultSnap = resolveVaultSnapshot(options);
    const requireHealthyVault =
      options?.requireHealthyVault !== undefined
        ? Boolean(options.requireHealthyVault)
        : process.env.NODE_ENV === 'production';

    // Stage 2: Resolve Database Runtime Configuration WITHOUT opening any DB
    resolvedDialect = resolveConfiguredDialect(options?.configPath);
    const interruptedRestore = getInterruptedRestoreMarker(markerDataDir);
    const statePath = resolveInstallationStatePath({
      installationStatePath: options?.installationStatePath,
      configPath: options?.configPath,
      sqliteDbPath: options?.sqliteDbPath,
      dialect: resolvedDialect,
    });
    activeInstallationStatePath = statePath;

    // Bind provisioning coordinator runtime context so /api/provisioning/* works even in recovery states
    bindProvisioningRuntimeContext({
      statePath,
      dataDir: markerDataDir,
      sqliteDbPath: targetSqlitePath,
      configPath: options?.configPath,
      keystoreDir: options?.keystoreDir,
      getStartupState: () => startupState,
      getEffectiveLifecycleState: () => lastStartupReport?.installationLifecycleState ?? null,
      getEffectiveLifecycleReason: () => startupError,
      getVaultInfo: () => resolveVaultSnapshot(lastBootstrapOptions),
      getInterruptedRestore: () =>
        lastStartupReport?.interruptedRestore ?? getInterruptedRestoreMarker(markerDataDir),
      onLifecycleUpdated: (updatedRecord) => {
        syncReportWithLifecycleRecord(updatedRecord);
      },
      rebootstrapForRecoveryReattach: async (overrideParams) => {
        const effectiveSqlitePath = overrideParams?.sqliteDbPath || options?.sqliteDbPath || targetSqlitePath;
        const effectiveConfigPath = overrideParams?.configPath || options?.configPath;
        const effectiveDialect = resolveConfiguredDialect(effectiveConfigPath);
        if (effectiveDialect === 'sqlite' && !fs.existsSync(effectiveSqlitePath)) {
          return {
            ready: false,
            userCount: 0,
            companyCount: 0,
            error: 'SQLite database file is still missing at the configured path.',
          };
        }
        const prov = await initializeDatabaseProviderRegistry({
          configPath: effectiveConfigPath,
          sqliteDbPath: effectiveSqlitePath,
          profileOverride: overrideParams?.profileOverride ?? options?.profileOverride,
          mssqlProviderFactory: options?.mssqlProviderFactory,
          skipMigrations: options?.skipMigrations,
        });
        if (!prov) {
          return {
            ready: false,
            userCount: 0,
            companyCount: 0,
            error:
              getLastProviderInitError() ||
              'Database provider could not be activated during recovery verification.',
          };
        }
        const userRow = await prov.queryOne<{ count: number }>(
          'SELECT COUNT(*) AS count FROM users'
        );
        const companyRow = await prov.queryOne<{ count: number }>(
          'SELECT COUNT(*) AS count FROM companies'
        );
        const userCount = Number(userRow?.count ?? 0);
        const companyCount = Number(companyRow?.count ?? 0);
        if (userCount === 0) {
          return {
            ready: false,
            userCount: 0,
            companyCount,
            error:
              'Attached database contains zero user accounts. Restore a valid provisioned backup or authorize fresh reprovisioning.',
          };
        }
        startupState = 'READY';
        startupError = null;
        return { ready: true, userCount, companyCount, error: null };
      },
    });

    // Stage 2B: Pre-bootstrap durable lifecycle check (BEFORE opening SQLite!)
    // Prevents silent empty-DB creation when a previously provisioned SQLite DB or entire dataDir is missing.
    let vaultProvisionedFreshThisBoot = Boolean(options?.vaultProvisionedFreshThisBoot);
    if (!options?.skipSecretInit && !vaultProvisionedFreshThisBoot) {
      try {
        vaultProvisionedFreshThisBoot = getSecretManagementService().wasProvisionedFreshInCurrentProcess();
      } catch {
        vaultProvisionedFreshThisBoot = false;
      }
    }
    const preCheck = evaluatePreBootstrapLifecycle({
      statePath,
      dialect: resolvedDialect,
      targetSqlitePath,
      keystoreDir: options?.keystoreDir,
      allowNewProductionInstall: options?.allowNewProductionInstall,
      vaultProvisionedFreshThisBoot,
    });

    if (!preCheck.canOpenDatabase && preCheck.blockingState) {
      startupState = 'RECOVERY_REQUIRED';
      startupError =
        preCheck.blockingReason ||
        'Previously provisioned database storage is missing. Recovery authorization is required.';
      const rec = preCheck.existingRecord;
      const report: StartupBootstrapReport = {
        state: startupState,
        installationMode: 'RECOVERY_REQUIRED',
        installationLifecycleState: preCheck.blockingState,
        installationOrigin: rec?.installationOrigin ?? 'UNSET',
        environmentMode: rec?.environmentMode ?? environmentMode,
        businessApiReady: false,
        dialect: resolvedDialect,
        providerStatus: getProviderStatus(),
        legacySqliteUpgradeExecuted: false,
        seedSummary: null,
        initialAdminProvisioningRequired: false,
        organizationSetupRequired: false,
        vaultState: vaultSnap.vaultState,
        vaultRecoveryRequired: vaultSnap.vaultState === 'LOCKED_RECOVERY_REQUIRED',
        vaultStoredSecretCount: vaultSnap.secretCount,
        enabledAuthProviders: rec?.enabledAuthProviders ?? ['LOCAL_AUTH'],
        operatorCleanupAdvisory: rec?.operatorCleanupAdvisory ?? null,
        interruptedRestore,
        error: startupError,
        startedAt,
        completedAt: new Date().toISOString(),
      };
      lastStartupReport = report;
      return report;
    }

    // Stage 3: Provider-specific preparation & versioned migrations
    if (resolvedDialect === 'sqlite') {
      ensureDataDirectories(markerDataDir);

      // Check whether an existing pre-migration legacy SQLite database needs legacy column upgrades.
      const fileExistedBeforeOpen = fs.existsSync(targetSqlitePath);
      const isDefaultPath = path.resolve(targetSqlitePath) === path.resolve(DB_PATH);
      if (
        fileExistedBeforeOpen &&
        isDefaultPath &&
        options?.allowLegacySqliteUpgrade !== false
      ) {
        const sqliteProv = getSqliteProvider(targetSqlitePath);
        const hasCompanies = await sqliteProv.tableExists('companies');
        const hasMigrationsTable = await sqliteProv.tableExists('schema_migrations');
        if (hasCompanies && !hasMigrationsTable) {
          const [{ initDatabase }, { initItamEamSchema }] = await Promise.all([
            import('../db.ts'),
            import('../itamEamSchema.ts'),
          ]);
          initDatabase();
          initItamEamSchema();
          legacySqliteUpgradeExecuted = true;
        }
      }
    }

    const activeProvider = await initializeDatabaseProviderRegistry({
      configPath: options?.configPath,
      sqliteDbPath: options?.sqliteDbPath,
      profileOverride: options?.profileOverride,
      mssqlProviderFactory: options?.mssqlProviderFactory,
      skipMigrations: options?.skipMigrations,
    });

    if (!activeProvider) {
      // Fail-closed provider unavailable or incompatible schema state (never falls back to SQLite)
      const providerErr = getLastProviderInitError();
      const isVaultLocked = vaultSnap.vaultState === 'LOCKED_RECOVERY_REQUIRED';
      const isSchemaIncompatible = isIncompatibleSchemaErrorMessage(providerErr);
      const failureLifecycleState: InstallationLifecycleState = isVaultLocked
        ? 'RECOVERY_REQUIRED_VAULT_LOCKED'
        : isSchemaIncompatible
        ? 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA'
        : 'RECOVERY_REQUIRED_PROVIDER_UNAVAILABLE';

      const baseRec =
        preCheck.existingRecord ||
        readInstallationState(statePath) ||
        createInitialInstallationRecord({
          dialect: resolvedDialect,
          environmentMode,
          databaseTargetHint: null,
          vaultRequiredForStartup: true,
        });
      const persistedFailure: InstallationLifecycleRecord = {
        ...baseRec,
        state: failureLifecycleState,
        databaseDialect: resolvedDialect,
        lastBootAt: new Date().toISOString(),
        lastStateTransitionAt: new Date().toISOString(),
        lastStateReason:
          providerErr ||
          'Configured database provider is unavailable.',
      };
      writeInstallationStateAtomic(persistedFailure, statePath);

      startupState = isSchemaIncompatible ? 'RECOVERY_REQUIRED' : 'DEGRADED_MSSQL_UNAVAILABLE';
      startupError =
        providerErr ||
        'Configured database provider is unavailable.';
      const report: StartupBootstrapReport = {
        state: startupState,
        installationMode: isSchemaIncompatible ? 'RECOVERY_REQUIRED' : 'UNAVAILABLE',
        installationLifecycleState: failureLifecycleState,
        installationOrigin: persistedFailure.installationOrigin,
        environmentMode: persistedFailure.environmentMode,
        businessApiReady: false,
        dialect: resolvedDialect,
        providerStatus: getProviderStatus(),
        legacySqliteUpgradeExecuted: false,
        seedSummary: null,
        initialAdminProvisioningRequired: false,
        organizationSetupRequired: false,
        vaultState: vaultSnap.vaultState,
        vaultRecoveryRequired: isVaultLocked,
        vaultStoredSecretCount: vaultSnap.secretCount,
        enabledAuthProviders: persistedFailure.enabledAuthProviders,
        operatorCleanupAdvisory: persistedFailure.operatorCleanupAdvisory,
        interruptedRestore,
        error: startupError,
        startedAt,
        completedAt: new Date().toISOString(),
      };
      lastStartupReport = report;
      return report;
    }

    // Stage 3b: Verify database schema compatibility (detects unrecognized/newer migrations or tampered checksums)
    const schemaCompat = await evaluateDatabaseSchemaCompatibility(activeProvider);
    if (!schemaCompat.compatible) {
      const baseRec =
        preCheck.existingRecord ||
        readInstallationState(statePath) ||
        createInitialInstallationRecord({
          dialect: activeProvider.dialect,
          environmentMode,
          databaseTargetHint: activeProvider.dialect === 'sqlite' ? path.resolve(targetSqlitePath) : null,
          vaultRequiredForStartup: true,
        });
      const persistedIncompatible: InstallationLifecycleRecord = {
        ...baseRec,
        state: 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA',
        databaseDialect: activeProvider.dialect,
        lastBootAt: new Date().toISOString(),
        lastStateTransitionAt: new Date().toISOString(),
        lastStateReason: schemaCompat.detail,
      };
      writeInstallationStateAtomic(persistedIncompatible, statePath);

      startupState = 'RECOVERY_REQUIRED';
      startupError = schemaCompat.detail;
      const report: StartupBootstrapReport = {
        state: 'RECOVERY_REQUIRED',
        installationMode: 'RECOVERY_REQUIRED',
        installationLifecycleState: 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA',
        installationOrigin: persistedIncompatible.installationOrigin,
        environmentMode: persistedIncompatible.environmentMode,
        businessApiReady: false,
        dialect: activeProvider.dialect,
        providerStatus: getProviderStatus(),
        legacySqliteUpgradeExecuted,
        seedSummary: null,
        initialAdminProvisioningRequired: false,
        organizationSetupRequired: false,
        vaultState: vaultSnap.vaultState,
        vaultRecoveryRequired: vaultSnap.vaultState === 'LOCKED_RECOVERY_REQUIRED',
        vaultStoredSecretCount: vaultSnap.secretCount,
        enabledAuthProviders: persistedIncompatible.enabledAuthProviders,
        operatorCleanupAdvisory: persistedIncompatible.operatorCleanupAdvisory,
        interruptedRestore,
        error: startupError,
        startedAt,
        completedAt: new Date().toISOString(),
      };
      lastStartupReport = report;
      return report;
    }

    // Stage 4: Provider-neutral idempotent baseline seeding
    const blockAutoAdmin = Boolean(
      preCheck.existingRecord?.hasCompletedProvisioning ||
        preCheck.existingRecord?.state === 'INTERRUPTED_INSTALLATION' ||
        preCheck.existingRecord?.state === 'RECOVERY_REQUIRED_MISSING_DB' ||
        preCheck.existingRecord?.state === 'RECOVERY_REQUIRED_VAULT_LOCKED' ||
        preCheck.existingRecord?.state === 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA'
    );
    const consumedBootstrapDigests = (preCheck.existingRecord?.consumedCredentials || [])
      .filter((c) => c.scope === 'initial_admin_bootstrap')
      .map((c) => c.digestSha256);

    if (!options?.skipBootstrapSeed) {
      seedSummary = await seedRequiredBaselineData(activeProvider, {
        initialAdminUsername: options?.initialAdminUsername,
        initialAdminDisplayName: options?.initialAdminDisplayName,
        initialAdminPassword: options?.initialAdminPassword,
        initialAdminPasswordFile: options?.initialAdminPasswordFile,
        seedStarterOrganization: options?.seedStarterOrganization,
        blockAutoAdminProvisioning: blockAutoAdmin,
        consumedBootstrapDigests,
      });
    }

    // Stage 5: Post-bootstrap durable installation lifecycle reconciliation
    const existingUserCount =
      seedSummary !== null
        ? seedSummary.existingUserCount
        : Number((await activeProvider.queryOne<{ count: number }>('SELECT COUNT(*) AS count FROM users'))?.count ?? 0);
    const existingCompanyCount =
      seedSummary !== null
        ? seedSummary.existingCompanyCount
        : Number((await activeProvider.queryOne<{ count: number }>('SELECT COUNT(*) AS count FROM companies'))?.count ?? 0);

    const provisioningMethod: InitialAdminProvisioningMethod =
      seedSummary?.credentialSource === 'ENV_VAR'
        ? 'ENV_VAR'
        : seedSummary?.credentialSource === 'SECRET_FILE'
        ? 'SECRET_FILE'
        : seedSummary?.seededInitialAdmin
        ? 'ENV_VAR'
        : 'NONE';

    const reconciled = reconcilePostBootstrapLifecycle({
      statePath,
      existingRecord: preCheck.existingRecord,
      dialect: activeProvider.dialect,
      databaseTargetHint: activeProvider.dialect === 'sqlite' ? path.resolve(targetSqlitePath) : null,
      environmentMode,
      existingUserCount,
      existingCompanyCount,
      seededInitialAdmin: Boolean(seedSummary?.seededInitialAdmin),
      seededAdminUsername: seedSummary?.seededAdminUsername ?? null,
      initialAdminProvisioningMethod: provisioningMethod,
      operatorCleanupAdvisory: seedSummary?.operatorCleanupAdvisory ?? null,
      bootstrapCredentialDigestSha256: seedSummary?.bootstrapCredentialDigestSha256 ?? null,
      bootstrapCredentialSource:
        seedSummary?.credentialSource === 'ENV_VAR' ||
        seedSummary?.credentialSource === 'SECRET_FILE'
          ? seedSummary.credentialSource
          : null,
      vaultState: vaultSnap.vaultState,
      vaultStoredSecretCount: vaultSnap.secretCount,
      requireHealthyVault,
      keystoreDir: options?.keystoreDir,
    });

    const hasInterruptedRestoreMarker = Boolean(interruptedRestore);
    const effectiveLifecycleState: InstallationLifecycleState = hasInterruptedRestoreMarker
      ? 'RECOVERY_IN_PROGRESS'
      : reconciled.state;

    const isRecoveryState =
      hasInterruptedRestoreMarker ||
      effectiveLifecycleState === 'RECOVERY_REQUIRED_MISSING_DB' ||
      effectiveLifecycleState === 'RECOVERY_REQUIRED_VAULT_LOCKED' ||
      effectiveLifecycleState === 'RECOVERY_REQUIRED_PROVIDER_UNAVAILABLE' ||
      effectiveLifecycleState === 'RECOVERY_IN_PROGRESS';

    const businessApiReady =
      !isRecoveryState &&
      getProviderStatus() === 'READY' &&
      isBusinessApiAllowedForState(effectiveLifecycleState);

    startupState = isRecoveryState ? 'RECOVERY_REQUIRED' : 'READY';
    startupError = hasInterruptedRestoreMarker
      ? `Interrupted point-in-time restore detected on startup (backup "${interruptedRestore!.backupFilename}", phase ${interruptedRestore!.phase}). Business APIs and background schedulers are paused until an Administrator reconciles recovery.`
      : isRecoveryState
      ? reconciled.lastStateReason
      : null;

    const initialAdminProvisioningRequired = !reconciled.initialAdminProvisioned;
    const organizationSetupRequired =
      seedSummary !== null
        ? Boolean(seedSummary.organizationSetupRequired)
        : !reconciled.organizationProvisioned;

    const installationMode = mapLifecycleToInstallationMode(
      effectiveLifecycleState,
      existingUserCount
    );

    const report: StartupBootstrapReport = {
      state: startupState,
      installationMode,
      installationLifecycleState: effectiveLifecycleState,
      installationOrigin: reconciled.installationOrigin,
      environmentMode: reconciled.environmentMode,
      businessApiReady,
      dialect: activeProvider.dialect,
      providerStatus: getProviderStatus(),
      legacySqliteUpgradeExecuted,
      seedSummary,
      initialAdminProvisioningRequired,
      organizationSetupRequired,
      vaultState: vaultSnap.vaultState,
      vaultRecoveryRequired: vaultSnap.vaultState === 'LOCKED_RECOVERY_REQUIRED',
      vaultStoredSecretCount: vaultSnap.secretCount,
      enabledAuthProviders: reconciled.enabledAuthProviders,
      operatorCleanupAdvisory: reconciled.operatorCleanupAdvisory,
      interruptedRestore,
      storageHealth: storageHealthSummary,
      error: startupError,
      startedAt,
      completedAt: new Date().toISOString(),
    };
    lastStartupReport = report;
    if (businessApiReady) {
      notifyBusinessReadyListeners();
    }
    return report;
  } catch (err: any) {
    const errMsg = err?.message || 'Database startup bootstrap failed.';
    const isSchemaIncompatible = isIncompatibleSchemaErrorMessage(errMsg);
    startupState = isSchemaIncompatible ? 'RECOVERY_REQUIRED' : 'FAILED';
    startupError = errMsg;
    const vaultSnap = resolveVaultSnapshot(options);
    const failureLifecycle: InstallationLifecycleState = isSchemaIncompatible
      ? 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA'
      : 'RECOVERY_REQUIRED_PROVIDER_UNAVAILABLE';

    if (isSchemaIncompatible && activeInstallationStatePath) {
      const existingRec =
        readInstallationState(activeInstallationStatePath) ||
        createInitialInstallationRecord({
          dialect: resolvedDialect,
          environmentMode,
        });
      const updatedRec: InstallationLifecycleRecord = {
        ...existingRec,
        state: 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA',
        lastBootAt: new Date().toISOString(),
        lastStateTransitionAt: new Date().toISOString(),
        lastStateReason: errMsg,
      };
      writeInstallationStateAtomic(updatedRec, activeInstallationStatePath);
    }

    const report: StartupBootstrapReport = {
      state: startupState,
      installationMode: isSchemaIncompatible ? 'RECOVERY_REQUIRED' : 'UNAVAILABLE',
      installationLifecycleState: failureLifecycle,
      installationOrigin: 'UNSET',
      environmentMode,
      businessApiReady: false,
      dialect: resolvedDialect,
      providerStatus: getProviderStatus(),
      legacySqliteUpgradeExecuted,
      seedSummary,
      initialAdminProvisioningRequired: false,
      organizationSetupRequired: false,
      vaultState: vaultSnap.vaultState,
      vaultRecoveryRequired: vaultSnap.vaultState === 'LOCKED_RECOVERY_REQUIRED',
      vaultStoredSecretCount: vaultSnap.secretCount,
      enabledAuthProviders: ['LOCAL_AUTH'],
      operatorCleanupAdvisory: null,
      interruptedRestore: getInterruptedRestoreMarker(getActiveDataDir()),
      error: startupError,
      startedAt,
      completedAt: new Date().toISOString(),
    };
    lastStartupReport = report;
    if (isSchemaIncompatible) {
      return report;
    }
    throw err;
  }
}

/**
 * Concurrency-safe startup entry point.
 * Concurrent invocations share a single in-flight initialization promise rather than racing.
 */
export async function bootstrapApplicationDatabase(
  options?: BootstrapApplicationOptions
): Promise<StartupBootstrapReport> {
  if (inFlightBootstrap) {
    return inFlightBootstrap;
  }
  const promise = runBootstrapInternal(options).finally(() => {
    inFlightBootstrap = null;
  });
  inFlightBootstrap = promise;
  return promise;
}

/**
 * Express readiness gate mounted early on `/api` before auth & domain routes.
 * - Always allows `/health` and `/provisioning/*` (strictly scoped by setup/recovery guards).
 * - Blocks ALL ordinary business API requests (including `/api/auth/login`, `/api/assets`,
 *   `/api/master/*`, `/api/financials/*`, etc.) with HTTP 503 until startup is `READY`,
 *   provider is `READY`, AND installation lifecycle has completed provisioning (`PROVISIONED`).
 */
export function createStartupReadinessMiddleware() {
  return (req: Request, res: Response, next: NextFunction) => {
    if (
      req.path === '/health' ||
      req.path === '/provisioning' ||
      req.path.startsWith('/provisioning/')
    ) {
      return next();
    }

    // When an interrupted point-in-time restore was detected on startup, allow Administrator
    // authentication and dedicated restore recovery reconciliation endpoints ONLY.
    if (lastStartupReport?.interruptedRestore && isInterruptedRestoreRecoveryPath(req.path)) {
      return next();
    }

    if (isBusinessApiReady()) {
      return next();
    }

    const state = getStartupState();
    const lifecycleState = getInstallationLifecycleState();
    const dialect = getActiveDialect();
    const providerStatus = getProviderStatus();

    let code = 'DATABASE_STARTUP_FAILED';
    if (lastStartupReport?.interruptedRestore) {
      code = 'INTERRUPTED_RESTORE_RECOVERY_REQUIRED';
    } else if (state === 'INITIALIZING' || state === 'UNINITIALIZED') {
      code = 'DATABASE_INITIALIZING';
    } else if (state === 'DEGRADED_MSSQL_UNAVAILABLE') {
      code =
        lifecycleState === 'RECOVERY_REQUIRED_VAULT_LOCKED'
          ? 'RECOVERY_REQUIRED_VAULT_LOCKED'
          : 'DB_PROVIDER_UNAVAILABLE';
    } else if (
      lifecycleState === 'NEW_UNPROVISIONED' ||
      lifecycleState === 'DEV_DISPOSABLE_UNPROVISIONED' ||
      lifecycleState === 'SETUP_IN_PROGRESS' ||
      lifecycleState === 'DB_CONFIG_REQUIRED' ||
      lifecycleState === 'SECRET_PROTECTION_REQUIRED' ||
      lifecycleState === 'ADMIN_PROVISIONING_REQUIRED' ||
      lifecycleState === 'ORGANIZATION_SETUP_REQUIRED'
    ) {
      code = 'PROVISIONING_REQUIRED';
    } else if (lifecycleState === 'INTERRUPTED_INSTALLATION') {
      code = 'INTERRUPTED_INSTALLATION';
    } else if (lifecycleState === 'RECOVERY_REQUIRED_MISSING_DB') {
      code = 'RECOVERY_REQUIRED_MISSING_DB';
    } else if (lifecycleState === 'RECOVERY_REQUIRED_VAULT_LOCKED') {
      code = 'RECOVERY_REQUIRED_VAULT_LOCKED';
    } else if (lifecycleState === 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA') {
      code = 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA';
    } else if (lifecycleState === 'RECOVERY_IN_PROGRESS') {
      code = 'RECOVERY_IN_PROGRESS';
    } else if (lifecycleState === 'RECOVERY_REQUIRED_PROVIDER_UNAVAILABLE') {
      code = 'DB_PROVIDER_UNAVAILABLE';
    }

    const message =
      getStartupError() ||
      getLastProviderInitError() ||
      (code === 'DATABASE_INITIALIZING'
        ? 'Application database startup is still in progress. Retry shortly.'
        : code === 'PROVISIONING_REQUIRED'
        ? 'Initial enterprise provisioning has not completed. Ordinary business API access is blocked until host-authorized setup finishes.'
        : code === 'INTERRUPTED_INSTALLATION'
        ? 'Previous installation setup was interrupted. Host-authorized recovery or setup resumption is required.'
        : code === 'RECOVERY_REQUIRED_MISSING_DB'
        ? 'Previously provisioned database storage is missing or empty. Host-authorized recovery is required.'
        : code === 'RECOVERY_REQUIRED_VAULT_LOCKED'
        ? 'Secret Vault is locked due to unavailable encryption key material. Recovery is required.'
        : code === 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA'
        ? 'Connected database schema is incompatible with this application version. Host-authorized recovery inspection is required.'
        : code === 'RECOVERY_IN_PROGRESS'
        ? 'Host-authorized recovery is in progress. Ordinary business API access remains blocked until recovery completes.'
        : 'Database provider is unavailable. Business requests are blocked until database connectivity is restored.');

    return res.status(503).json({
      error: message,
      code,
      startupState: state,
      installationLifecycleState: lifecycleState,
      providerStatus,
      activeDialect: dialect,
    });
  };
}

export { DatabaseProviderUnavailableError };
