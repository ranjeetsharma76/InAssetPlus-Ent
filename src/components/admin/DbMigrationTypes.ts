export type DatabaseDialect = 'sqlite' | 'mssql';
export type DocumentStorageMode = 'filesystem' | 'mssql_blob';
export type MssqlAuthMode = 'sql' | 'windows' | 'azure_ad_token';
export type MigrationExecutionMode = 'mssql' | 'dry_run_verify';

export type MigrationPathwayId =
  | 'SQLITE_TO_MSSQL'
  | 'SQLITE_TO_SQLITE_RELOCATE'
  | 'MSSQL_TO_SQLITE';

export type EnterpriseMigrationJobState =
  | 'DRAFT'
  | 'VALIDATING'
  | 'READY'
  | 'DRY_RUN'
  | 'CHECKPOINT_CREATED'
  | 'MIGRATING'
  | 'RECONCILING'
  | 'CUTOVER_READY'
  | 'CUTOVER_IN_PROGRESS'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'RECOVERY_REQUIRED';

export type TableMigrationTreatment =
  | 'MIGRATE_DATA'
  | 'EXCLUDED_TRANSIENT_SESSION'
  | 'EXCLUDED_TRANSIENT_SECURITY'
  | 'EXCLUDED_TRANSIENT_LOCK'
  | 'MANAGED_SCHEMA_LEDGER';

export interface SanitizedMssqlProfile {
  server: string;
  port: number;
  database: string;
  instanceName?: string;
  authMode: MssqlAuthMode;
  username?: string;
  hasPassword: boolean;
  domain?: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
  connectionTimeoutMs: number;
  requestTimeoutMs: number;
  savedAt?: string;
  lastTestedAt?: string;
  lastTestSuccess?: boolean;
  lastServerVersion?: string;
}

export interface MssqlConnectionTestResult {
  success: boolean;
  latencyMs: number;
  serverVersion?: string;
  edition?: string;
  currentLogin?: string;
  databaseExists: boolean;
  canCreateDatabase: boolean;
  canCreateTables: boolean;
  error?: string;
  errorCode?: string;
}

export interface AppliedMigrationRecord {
  version: string;
  provider: DatabaseDialect;
  name: string;
  checksum_sha256: string;
  applied_at: string;
  execution_ms: number;
  applied_by: string;
}

export interface CutoverAuditEntry {
  id: string;
  action: 'CUTOVER_TO_MSSQL' | 'CUTOVER_TO_SQLITE' | 'ROLLBACK_TO_SQLITE';
  fromProvider: DatabaseDialect;
  toProvider: DatabaseDialect;
  databaseName: string;
  jobId?: string;
  actorUsername?: string;
  timestamp: string;
  notes?: string;
}

export interface SupportedMigrationPathway {
  pathwayId: MigrationPathwayId;
  label: string;
  sourceDialect: DatabaseDialect;
  destinationDialect: DatabaseDialect;
  supported: boolean;
  runtimeAvailability: 'AVAILABLE' | 'REQUIRES_LIVE_MSSQL';
  requiresMaintenanceWindow: boolean;
  zeroDowntimeSupported: boolean;
  description: string;
  notes: string[];
}

export interface TableMigrationPolicyEntry {
  tableName: string;
  treatment: TableMigrationTreatment;
  reason: string;
  recreatedEmptyOnTarget: boolean;
}

export interface DurableCutoverState {
  phase: 'IDLE' | 'CUTOVER_IN_PROGRESS' | 'COMPLETED' | 'ROLLED_BACK' | 'RECOVERY_REQUIRED';
  jobId: string | null;
  pathway: MigrationPathwayId | null;
  sourceDialect: DatabaseDialect | null;
  sourceLocation: string | null;
  destinationDialect: DatabaseDialect | null;
  destinationLocation: string | null;
  documentStorageMode: DocumentStorageMode;
  targetDocumentsDir?: string | null;
  recoveryCheckpointId?: string | null;
  recoveryCheckpointPath?: string | null;
  reconciledSourceSnapshotSha256?: string | null;
  reconciledDestinationFingerprint?: string | null;
  maintenanceModeActive?: boolean;
  maintenanceReason?: string | null;
  destinationWritesEnabled?: boolean;
  destinationWritesEnabledAt?: string | null;
  previousActiveSqlitePath?: string | null;
  previousDocumentStorageMode?: DocumentStorageMode | null;
  previousTargetDocumentsDir?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  updatedAt: string;
  actorUsername?: string | null;
  actorUserId?: number | null;
  postCutoverWritesDetected?: boolean;
  error?: string | null;
  recoveryHistory: Array<{
    at: string;
    action: string;
    actor: string;
    outcome: string;
    reason?: string;
  }>;
}

export interface EnterpriseAssessmentFinding {
  id: string;
  severity: 'INFO' | 'AUTO_TRANSLATED' | 'WARNING' | 'BLOCKING';
  category: string;
  objectName: string;
  summary: string;
  detail: string;
}

export interface EnterpriseAssessmentReport {
  assessedAt: string;
  pathway: MigrationPathwayId;
  overallStatus: 'READY' | 'READY_WITH_WARNINGS' | 'BLOCKED';
  canProceedToDryRun: boolean;
  canProceedToMigration: boolean;
  maintenanceWindowRequired: boolean;
  source: {
    dialect: DatabaseDialect;
    location: string;
    integrityOk: boolean;
    integrityMessages: string[];
    schemaVersion: string | null;
    appliedMigrationsCount: number;
    fkViolationsCount: number;
    fileSizeBytes: number;
    availableDiskBytes: number | null;
    readableWritable: boolean;
  };
  destination: {
    dialect: DatabaseDialect;
    location: string;
    reachable: boolean;
    exists: boolean;
    populatedRowCount: number | null;
    schemaVersion: string | null;
    permissionsSufficient: boolean;
    safetyChecksPassed: boolean;
    safetyBlocks: string[];
  };
  inventory: {
    discoveredTables: number;
    migratedTablesCount: number;
    excludedRuntimeTables: TableMigrationPolicyEntry[];
    ephemeralArtifactsExcluded: string[];
    totalPersistentRows: number;
    estimatedDatabaseBytes: number;
    estimatedAttachmentBytes: number;
    estimatedTotalTransferBytes: number;
    estimatedBatchesAtBatchSize: number;
    batchSize: number;
  };
  dataQuality: {
    foreignKeyViolationsCount: number;
    duplicateBusinessIdentifiers: Array<{
      tableName: string;
      columnName: string;
      duplicateCount: number;
      sampleValues: string[];
    }>;
    missingRequiredValues: Array<{
      tableName: string;
      columnName: string;
      nullOrEmptyCount: number;
    }>;
    incompatibleRecordsCount: number;
  };
  attachments: {
    totalRecords: number;
    presentOnDisk: number;
    missingOnDisk: number;
    orphanedFilesOnDisk: number;
    checksumMatched: number;
    checksumMismatched: number;
    totalBytes: number;
  };
  vaultReadiness: {
    vaultState: string;
    healthy: boolean;
    requiredSecretsAccessible: boolean;
    checkedSecretIds: string[];
    missingSecretIds: string[];
  };
  findings: EnterpriseAssessmentFinding[];
  tableBreakdown: Array<{
    tableName: string;
    loadOrder: number;
    treatment: TableMigrationTreatment;
    rowCount: number;
    columnCount: number;
    foreignKeyCount: number;
    indexCount: number;
    primaryKeyColumns: string[];
    hasBinaryColumns: boolean;
    hasDecimalColumns: boolean;
  }>;
}

export interface MonetaryMetricComparison {
  metric: string;
  tableName: string;
  sourceMinorUnits: string;
  targetMinorUnits: string;
  sourceFormatted: string;
  targetFormatted: string;
  matched: boolean;
}

export interface TableDigestReconciliation {
  tableName: string;
  treatment: TableMigrationTreatment;
  sourceRowCount: number;
  targetRowCount: number;
  rowCountMatch: boolean;
  sourceCanonicalDigest: string;
  targetCanonicalDigest: string;
  digestMatch: boolean;
  sourcePkMin: string | number | null;
  targetPkMin: string | number | null;
  sourcePkMax: string | number | null;
  targetPkMax: string | number | null;
  pkBoundsMatch: boolean;
  passed: boolean;
  discrepancyReason?: string;
}

export interface EnterpriseReconciliationReport {
  reconciledAt: string;
  pathway: MigrationPathwayId;
  passed: boolean;
  summary: {
    tablesCompared: number;
    tablesMatched: number;
    tablesMismatched: number;
    expectedExcludedTablesCount: number;
    expectedExcludedSourceRows: number;
    unexpectedDiscrepanciesCount: number;
    totalPersistentSourceRows: number;
    totalPersistentTargetRows: number;
    fkIntegritySourceViolations: number;
    fkIntegrityTargetViolations: number;
  };
  organizationalIntegrity: {
    companiesMatch: boolean;
    sourceCompanies: number;
    targetCompanies: number;
    sitesMatch: boolean;
    sourceSites: number;
    targetSites: number;
    companySiteRelationsMatch: boolean;
    assetsByCompanyDomainMatch: boolean;
    assetsByCompanyDomainSource: Record<string, number>;
    assetsByCompanyDomainTarget: Record<string, number>;
  };
  financialIntegrity: {
    passed: boolean;
    profilesByBookMatch: boolean;
    profilesByBookSource: Record<string, number>;
    profilesByBookTarget: Record<string, number>;
    monetaryComparisons: MonetaryMetricComparison[];
    glDebitCreditBalancedOnTarget: boolean;
    sourceGlDebitFormatted: string;
    sourceGlCreditFormatted: string;
    targetGlDebitFormatted: string;
    targetGlCreditFormatted: string;
    postingBatchesSource: number;
    postingBatchesTarget: number;
    financialClosesSource: number;
    financialClosesTarget: number;
    disposalBookEntriesSource: number;
    disposalBookEntriesTarget: number;
    financialAdjustmentsSource: number;
    financialAdjustmentsTarget: number;
  };
  securityAndIdentityIntegrity: {
    passed: boolean;
    usersCountMatch: boolean;
    sourceUsers: number;
    targetUsers: number;
    passwordHashesPreserved: boolean;
    rbacRolesMatch: boolean;
    rbacPermissionsMatch: boolean;
    rbacAssignmentsMatch: boolean;
    externalIdentityMappingsMatch: boolean;
    sourceExternalIdentities: number;
    targetExternalIdentities: number;
    activeSessionsExcludedOnTarget: boolean;
    targetSessionsCount: number;
    transientOidcExcludedOnTarget: boolean;
    targetOidcTxCount: number;
  };
  documentIntegrity: {
    passed: boolean;
    documentsChecked: number;
    documentsVerified: number;
    documentsMissingPhysical: number;
    documentsOrphaned: number;
    documentsMismatched: number;
  };
  expectedExclusions: Array<{
    tableName: string;
    treatment: TableMigrationTreatment;
    sourceRowCount: number;
    targetRowCount: number;
    reason: string;
  }>;
  unexpectedDiscrepancies: string[];
  tableResults: TableDigestReconciliation[];
  notes: string[];
}

export interface BatchTableCheckpoint {
  tableName: string;
  loadOrder: number;
  treatment: TableMigrationTreatment;
  totalRows: number;
  rowsTransferred: number;
  batchesCompleted: number;
  lastPrimaryKey: string | number | null;
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'SKIPPED_BY_POLICY' | 'FAILED';
  startedAt?: string;
  completedAt?: string;
  error?: string;
}

export interface RecoveryCheckpointRecord {
  checkpointId: string;
  createdAt: string;
  createdBy: string;
  sourceDialect: DatabaseDialect;
  sourcePathOrName: string;
  snapshotFilePath: string;
  snapshotSha256: string;
  snapshotSizeBytes: number;
  verifiedIntegrityOk: boolean;
  verifiedFkViolations: number;
  docsDir?: string;
  documentsSnapshotCount: number;
  vaultKeyVersionSummary: string;
}

export interface EnterpriseMigrationJob {
  jobId: string;
  pathway: MigrationPathwayId;
  state: EnterpriseMigrationJobState;
  isDryRunOnly: boolean;
  batchSize: number;
  initiatedBy: string;
  initiatedByUserId?: number;
  source: {
    dialect: DatabaseDialect;
    sqlitePath?: string;
    docsDir?: string;
    mssqlSummary?: {
      server: string;
      port: number;
      database: string;
      instanceName?: string;
      authMode: MssqlAuthMode;
      username?: string;
      encrypt: boolean;
      trustServerCertificate: boolean;
    };
  };
  destination: {
    dialect: DatabaseDialect;
    sqlitePath?: string;
    documentStorageMode: DocumentStorageMode;
    targetDocumentsDir?: string;
    mssqlSummary?: {
      server: string;
      port: number;
      database: string;
      instanceName?: string;
      authMode: MssqlAuthMode;
      username?: string;
      encrypt: boolean;
      trustServerCertificate: boolean;
    };
    autoCreateDatabase: boolean;
    explicitOverwriteApproved: boolean;
    crossHostKeyTransferAcknowledged: boolean;
  };
  milestones: {
    configurationSavedAt?: string;
    connectionVerifiedAt?: string;
    assessmentCompletedAt?: string;
    dryRunCompletedAt?: string;
    checkpointCreatedAt?: string;
    dataTransferCompletedAt?: string;
    reconciliationPassedAt?: string;
    cutoverAuthorizedAt?: string;
    cutoverAuthorizedBy?: string;
    migrationCompletedAt?: string;
  };
  layers: {
    databaseLayer: {
      status: 'PENDING' | 'IN_PROGRESS' | 'VERIFIED' | 'FAILED';
      tablesTotal: number;
      tablesCompleted: number;
      excludedRuntimeTables: string[];
      rowsExpected: number;
      rowsTransferred: number;
      schemaVersion: string | null;
      notes?: string;
    };
    attachmentLayer: {
      status: 'PENDING' | 'IN_PROGRESS' | 'VERIFIED' | 'INCONSISTENT' | 'FAILED';
      storageMode: DocumentStorageMode;
      totalRecords: number;
      transferredCount: number;
      verifiedChecksumCount: number;
      missingSourceFiles: number;
      orphanedFilesDetected: number;
      mismatchedChecksums: number;
      targetLocation: string;
    };
    encryptedConfigLayer: {
      status: 'PENDING' | 'VERIFIED' | 'BLOCKED' | 'KEY_TRANSFER_REQUIRED';
      vaultState: string;
      activeRmkVersion: number;
      activeDekVersion: number;
      requiredSecretIdsChecked: string[];
      missingOrUnreadableSecrets: string[];
      crossHostDeployment: boolean;
      keyRegenerationAttempted: false;
      notes?: string;
    };
  };
  recoveryCheckpoint?: RecoveryCheckpointRecord;
  assessment?: EnterpriseAssessmentReport;
  dryRunSummary?: {
    completedAt: string;
    stagingLocation?: string;
    activeOperationalDbUntouched: true;
    tablesSimulated: number;
    rowsValidated: number;
    incompatibleRowsDetected: number;
    passed: boolean;
    notes: string[];
  };
  tableCheckpoints: BatchTableCheckpoint[];
  reconciliation?: EnterpriseReconciliationReport;
  totalPersistentTables: number;
  completedPersistentTables: number;
  totalPersistentRows: number;
  transferredRows: number;
  resumedCount: number;
  cancelRequested: boolean;
  error?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  stateHistory: Array<{
    from: EnterpriseMigrationJobState | null;
    to: EnterpriseMigrationJobState;
    at: string;
    actor: string;
    reason?: string;
  }>;
  logs: Array<{
    timestamp: string;
    level: 'INFO' | 'WARN' | 'ERROR' | 'SUCCESS';
    state: EnterpriseMigrationJobState;
    message: string;
  }>;
}

export interface OutOfBandMigrationAuditEvent {
  eventId: string;
  timestamp: string;
  jobId: string | null;
  pathway: MigrationPathwayId | null;
  action: string;
  actorUserId: number | null;
  actorUsername: string | null;
  fromState: string | null;
  toState: string | null;
  sourceSummary: string | null;
  destinationSummary: string | null;
  reauthorized: boolean;
  outcome: 'SUCCESS' | 'DENIED' | 'FAILED';
  details?: Record<string, unknown>;
}

export interface EnterpriseControlSummary {
  supportedPathways: SupportedMigrationPathway[];
  excludedRuntimeTables: TableMigrationPolicyEntry[];
  ephemeralArtifactsExcluded: string[];
  authorizedSqliteRoots: string[];
  activeLock: {
    lockId: string;
    jobId: string;
    pathway: MigrationPathwayId;
    operation: string;
    acquiredAt: string;
  } | null;
  cutoverState: DurableCutoverState;
  interruptedJobIds: string[];
  enterpriseJobsCount: number;
  recentEnterpriseJobs: EnterpriseMigrationJob[];
  batchGates: {
    batch1FoundationAndAssessmentEnabled: boolean;
    batch2CheckpointedExecutionEnabled: boolean;
    batch2ReconciliationEnabled: boolean;
    batch3EnterpriseCutoverEnabled: boolean;
  };
}

export interface RecentJobSummary {
  jobId: string;
  mode: MigrationExecutionMode;
  targetDatabaseName: string;
  targetServer?: string;
  documentStorageMode: DocumentStorageMode;
  status: string;
  progressPercent: number;
  totalTables: number;
  totalRows: number;
  transferredRows: number;
  createdAt: string;
  completedAt?: string;
  resumedCount: number;
  reconciliationPassed: boolean | null;
  error?: string;
}

export interface DbMigrationStatusResponse {
  activeProvider: DatabaseDialect;
  activeHealth: {
    dialect: DatabaseDialect;
    connected: boolean;
    version: string;
    databaseName: string;
    latencyMs: number;
    tableCount: number;
    error?: string;
  };
  lastProviderInitError: string | null;
  documentStorageMode: DocumentStorageMode;
  sourceSqlite: {
    path: string;
    docsDir: string;
    fileSizeBytes: number;
    integrityCheckOk: boolean;
    foreignKeyViolationsCount: number;
    tableCount: number;
    totalRows: number;
    totalForeignKeys: number;
    totalIndexes: number;
    documents: {
      total: number;
      presentOnDisk: number;
      missingOnDisk: number;
      totalBytes: number;
    };
  };
  mssqlProfile: SanitizedMssqlProfile | null;
  encryptionKeyStatus: {
    source: 'env' | 'local_keyfile' | 'secret_management_service';
    envVarName: string;
    productionRecommended: boolean;
    managedHierarchy?: boolean;
    vaultState?: string;
    protectorDisplayName?: string;
    activeRmkVersion?: number;
    activeDekVersion?: number;
  };
  appliedMigrations: AppliedMigrationRecord[];
  cutoverHistory: CutoverAuditEntry[];
  lastSuccessfulJobId: string | null;
  lastCutoverAt: string | null;
  lastRollbackAt: string | null;
  recentJobs: RecentJobSummary[];
  enterprise?: EnterpriseControlSummary;
}

export interface CompatibilityFinding {
  id: string;
  severity: 'COMPATIBLE' | 'AUTO_TRANSLATED' | 'WARNING' | 'BLOCKING';
  category: string;
  objectName: string;
  summary: string;
  detail: string;
  sourceExpression?: string;
  targetExpression?: string;
}

export interface ReadinessAssessmentReport {
  assessedAt: string;
  overallStatus: 'READY' | 'READY_WITH_TRANSLATIONS' | 'BLOCKED';
  canStartLiveMigration: boolean;
  canStartDryRunVerification: boolean;
  summary: {
    sourceFileSizeBytes: number;
    sqliteVersion: string;
    totalTables: number;
    totalRows: number;
    totalForeignKeys: number;
    totalIndexes: number;
    selfReferencingTablesCount: number;
    cyclicTablesCount: number;
    viewsCount: number;
    triggersCount: number;
    documentsTotal: number;
    documentsPresentOnDisk: number;
    documentsMissingOnDisk: number;
    documentsBytes: number;
    estimatedBatchesAt1000: number;
    blockingCount: number;
    warningCount: number;
    autoTranslatedCount: number;
  };
  sourceIntegrity: {
    quickCheckOk: boolean;
    messages: string[];
    foreignKeyViolationsCount: number;
  };
  targetConnection?: MssqlConnectionTestResult & { configured: boolean };
  findings: CompatibilityFinding[];
  tableSummary: Array<{
    loadOrder: number;
    tableName: string;
    rowCount: number;
    columnCount: number;
    foreignKeyCount: number;
    indexCount: number;
    isSingleIntegerIdentity: boolean;
    hasSelfReference: boolean;
    inDependencyCycle: boolean;
    pkColumns: string[];
    pkMin: number | string | null;
    pkMax: number | string | null;
    financialSums: Record<string, number>;
  }>;
  ddlPreviewLength: number;
}

/**
 * Pure deterministic Wave 5F UI action availability calculator.
 * Ensures unsafe or premature actions are disabled in the Database Migration Centre
 * strictly according to backend lifecycle state, RBAC entitlement, and cutover/recovery phase.
 */
export interface MigrationActionAvailability {
  canCreateJob: boolean;
  canAssess: boolean;
  canRunDryRun: boolean;
  canCreateCheckpoint: boolean;
  canExecuteTransfer: boolean;
  canResumeTransfer: boolean;
  canCancelJob: boolean;
  canReconcile: boolean;
  canExecuteCutover: boolean;
  canEnableDestinationWrites: boolean;
  canExecuteSafeRollback: boolean;
  requiresPostWriteRollbackOverride: boolean;
  canResolveRecovery: boolean;
  canDownloadReport: boolean;
  cutoverBlockedReason: string | null;
}

export function resolveEnterpriseDestinationIdentity(job: EnterpriseMigrationJob | null): string {
  if (!job) return '';
  if (job.destination.dialect === 'mssql') {
    return job.destination.mssqlSummary?.database || '';
  }
  const p = job.destination.sqlitePath || '';
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || p;
}

export function computeMigrationActionAvailability(
  job: EnterpriseMigrationJob | null,
  cutoverState: DurableCutoverState | null | undefined,
  isGlobalAdmin: boolean
): MigrationActionAvailability {
  if (!isGlobalAdmin) {
    return {
      canCreateJob: false,
      canAssess: false,
      canRunDryRun: false,
      canCreateCheckpoint: false,
      canExecuteTransfer: false,
      canResumeTransfer: false,
      canCancelJob: false,
      canReconcile: false,
      canExecuteCutover: false,
      canEnableDestinationWrites: false,
      canExecuteSafeRollback: false,
      requiresPostWriteRollbackOverride: false,
      canResolveRecovery: false,
      canDownloadReport: false,
      cutoverBlockedReason: 'Global Administrator role is required.',
    };
  }

  const phase = cutoverState?.phase || 'IDLE';
  const recoveryBlocking = phase === 'RECOVERY_REQUIRED' || phase === 'CUTOVER_IN_PROGRESS';
  const state = job?.state || null;

  const canCreateJob = !recoveryBlocking;
  const canAssess = Boolean(job && !recoveryBlocking && ['DRAFT', 'FAILED', 'READY'].includes(job.state));
  const canRunDryRun = Boolean(
    job &&
      !recoveryBlocking &&
      job.state === 'READY' &&
      job.assessment?.canProceedToDryRun
  );
  const canCreateCheckpoint = Boolean(
    job &&
      !recoveryBlocking &&
      !job.isDryRunOnly &&
      job.state === 'READY' &&
      job.assessment?.canProceedToMigration
  );
  const canExecuteTransfer = Boolean(
    job &&
      !recoveryBlocking &&
      !job.isDryRunOnly &&
      job.state === 'CHECKPOINT_CREATED' &&
      job.recoveryCheckpoint?.verifiedIntegrityOk
  );
  const canResumeTransfer = Boolean(
    job &&
      !recoveryBlocking &&
      !job.isDryRunOnly &&
      ['FAILED', 'RECOVERY_REQUIRED'].includes(job.state) &&
      Boolean(job.recoveryCheckpoint?.verifiedIntegrityOk)
  );
  const canCancelJob = Boolean(
    job &&
      [
        'DRAFT',
        'VALIDATING',
        'READY',
        'DRY_RUN',
        'CHECKPOINT_CREATED',
        'MIGRATING',
        'RECONCILING',
        'CUTOVER_READY',
        'FAILED',
      ].includes(job.state)
  );
  const canReconcile = Boolean(
    job &&
      !recoveryBlocking &&
      ['RECONCILING', 'CUTOVER_READY', 'FAILED'].includes(job.state) &&
      Boolean(job.recoveryCheckpoint)
  );

  let cutoverBlockedReason: string | null = null;
  if (recoveryBlocking) {
    cutoverBlockedReason =
      phase === 'RECOVERY_REQUIRED'
        ? 'Resolve interrupted cutover recovery first.'
        : 'Another cutover operation is currently in progress.';
  } else if (!job) {
    cutoverBlockedReason = 'Select a migration job.';
  } else if (job.isDryRunOnly) {
    cutoverBlockedReason = 'Dry-run-only jobs cannot trigger production cutover.';
  } else if (state !== 'CUTOVER_READY') {
    cutoverBlockedReason = `Job must reach CUTOVER_READY (current: ${state}).`;
  } else if (!job.recoveryCheckpoint?.verifiedIntegrityOk) {
    cutoverBlockedReason = 'A verified recovery checkpoint is required.';
  } else if (!job.reconciliation?.passed) {
    cutoverBlockedReason = 'Deterministic reconciliation must pass with zero unexpected discrepancies.';
  } else if (!job.reconciliation.documentIntegrity.passed) {
    cutoverBlockedReason = 'Attachment SHA-256 verification must pass.';
  }

  const canExecuteCutover = cutoverBlockedReason === null;
  const canEnableDestinationWrites =
    phase === 'COMPLETED' && !Boolean(cutoverState?.destinationWritesEnabled);
  const requiresPostWriteRollbackOverride =
    phase === 'COMPLETED' &&
    (Boolean(cutoverState?.destinationWritesEnabled) ||
      Boolean(cutoverState?.postCutoverWritesDetected));
  const canExecuteSafeRollback = phase === 'COMPLETED' && !requiresPostWriteRollbackOverride;
  const canResolveRecovery = phase === 'RECOVERY_REQUIRED';
  const canDownloadReport = Boolean(job);

  return {
    canCreateJob,
    canAssess,
    canRunDryRun,
    canCreateCheckpoint,
    canExecuteTransfer,
    canResumeTransfer,
    canCancelJob,
    canReconcile,
    canExecuteCutover,
    canEnableDestinationWrites,
    canExecuteSafeRollback,
    requiresPostWriteRollbackOverride,
    canResolveRecovery,
    canDownloadReport,
    cutoverBlockedReason,
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function formatDateTimeShort(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
