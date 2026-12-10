/**
 * AssetPlus Enterprise Edition — Wave 5A Database Migration Centre Canonical Types
 *
 * Defines the validated 13-state durable migration job lifecycle, supported migration
 * pathways, explicit runtime/security table exclusion policies, three-layer migration
 * tracking (Database, Attachments, Encrypted Configuration), deterministic reconciliation
 * structures, and durable cutover/rollback/recovery state.
 */

import type { DatabaseDialect, DocumentStorageMode, MssqlAuthMode } from '../database/types.ts';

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

export const VALID_MIGRATION_STATES: ReadonlySet<EnterpriseMigrationJobState> = new Set([
  'DRAFT',
  'VALIDATING',
  'READY',
  'DRY_RUN',
  'CHECKPOINT_CREATED',
  'MIGRATING',
  'RECONCILING',
  'CUTOVER_READY',
  'CUTOVER_IN_PROGRESS',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'RECOVERY_REQUIRED',
]);

/**
 * Validated state transition matrix preventing illegal jumps (e.g. DRAFT -> COMPLETED
 * or MIGRATING -> CUTOVER_IN_PROGRESS without RECONCILING -> CUTOVER_READY).
 */
export const ALLOWED_MIGRATION_STATE_TRANSITIONS: Record<
  EnterpriseMigrationJobState,
  readonly EnterpriseMigrationJobState[]
> = {
  DRAFT: ['VALIDATING', 'CANCELLED'],
  VALIDATING: ['READY', 'DRAFT', 'FAILED', 'CANCELLED'],
  READY: ['VALIDATING', 'DRY_RUN', 'CHECKPOINT_CREATED', 'CANCELLED', 'FAILED'],
  DRY_RUN: ['READY', 'CHECKPOINT_CREATED', 'FAILED', 'CANCELLED'],
  CHECKPOINT_CREATED: ['MIGRATING', 'READY', 'CANCELLED', 'FAILED', 'RECOVERY_REQUIRED'],
  MIGRATING: ['RECONCILING', 'FAILED', 'CANCELLED', 'RECOVERY_REQUIRED'],
  RECONCILING: ['CUTOVER_READY', 'FAILED', 'CANCELLED', 'RECOVERY_REQUIRED'],
  CUTOVER_READY: ['RECONCILING', 'CUTOVER_IN_PROGRESS', 'CANCELLED', 'RECOVERY_REQUIRED'],
  CUTOVER_IN_PROGRESS: ['COMPLETED', 'FAILED', 'RECOVERY_REQUIRED'],
  COMPLETED: ['RECOVERY_REQUIRED'],
  FAILED: ['VALIDATING', 'READY', 'CHECKPOINT_CREATED', 'MIGRATING', 'RECONCILING', 'CANCELLED', 'RECOVERY_REQUIRED'],
  CANCELLED: [],
  RECOVERY_REQUIRED: ['READY', 'CHECKPOINT_CREATED', 'MIGRATING', 'CUTOVER_READY', 'COMPLETED', 'CANCELLED', 'FAILED'],
};

export function assertValidMigrationTransition(
  from: EnterpriseMigrationJobState,
  to: EnterpriseMigrationJobState
): void {
  if (from === to) return;
  const allowed = ALLOWED_MIGRATION_STATE_TRANSITIONS[from] || [];
  if (!allowed.includes(to)) {
    throw new Error(
      `Invalid migration job state transition from "${from}" to "${to}". Allowed next states: ${
        allowed.length > 0 ? allowed.join(', ') : '(terminal state)'
      }.`
    );
  }
}

export type MigrationPathwayId =
  | 'SQLITE_TO_MSSQL'
  | 'MSSQL_TO_SQLITE'
  | 'SQLITE_TO_SQLITE_RELOCATE';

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

export type TableMigrationTreatment =
  | 'MIGRATE_DATA'
  | 'EXCLUDED_TRANSIENT_SESSION'
  | 'EXCLUDED_TRANSIENT_SECURITY'
  | 'EXCLUDED_TRANSIENT_LOCK'
  | 'MANAGED_SCHEMA_LEDGER';

export interface TableMigrationPolicyEntry {
  tableName: string;
  treatment: TableMigrationTreatment;
  reason: string;
  recreatedEmptyOnTarget: boolean;
}

/**
 * Explicit migration treatment for every excluded runtime/transient security table.
 * Ephemeral in-memory artifacts (exchange tickets, setup sessions, recovery sessions,
 * IIS HMAC replay caches) are never persisted in the database and are naturally cleared on cutover.
 */
export const EXCLUDED_RUNTIME_TABLE_POLICIES: readonly TableMigrationPolicyEntry[] = [
  {
    tableName: 'user_sessions',
    treatment: 'EXCLUDED_TRANSIENT_SESSION',
    reason:
      'Active application sessions are never migrated across database providers and are invalidated during cutover to prevent replay or stale authorization.',
    recreatedEmptyOnTarget: true,
  },
  {
    tableName: 'auth_oidc_transactions',
    treatment: 'EXCLUDED_TRANSIENT_SECURITY',
    reason:
      'Single-use OIDC state, nonce, and PKCE verifier records are transient login artifacts and must not be migrated or reactivated.',
    recreatedEmptyOnTarget: true,
  },
  {
    tableName: 'schema_migration_locks',
    treatment: 'EXCLUDED_TRANSIENT_LOCK',
    reason:
      'Process-bound schema migration leases are ephemeral runtime locks and must remain empty on the destination.',
    recreatedEmptyOnTarget: true,
  },
  {
    tableName: 'schema_migrations',
    treatment: 'MANAGED_SCHEMA_LEDGER',
    reason:
      'Schema migration ledger is recorded deterministically by the migration engine with destination dialect checksums.',
    recreatedEmptyOnTarget: true,
  },
];

export const EPHEMERAL_IN_MEMORY_EXCLUDED_ARTIFACTS: readonly string[] = [
  'OIDC single-use exchange tickets (in-memory 60s TTL store)',
  'Host-authorized Installation Wizard setup sessions (in-memory/host-scoped)',
  'Host-authorized Recovery Console sessions (in-memory/host-scoped)',
  'IIS Windows Authentication HMAC single-use replay cache (in-memory TTL cache)',
  'In-memory RBAC authorization cache (explicitly cleared on cutover)',
];

export function getTableMigrationTreatment(tableName: string): TableMigrationPolicyEntry | null {
  const lower = tableName.toLowerCase();
  return EXCLUDED_RUNTIME_TABLE_POLICIES.find((p) => p.tableName === lower) || null;
}

export interface SourceEndpointConfig {
  dialect: DatabaseDialect;
  sqlitePath?: string;
  docsDir?: string;
  mssqlProfileRef?: string; // Vault secret ID (never plaintext password)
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
}

export interface DestinationEndpointConfig {
  dialect: DatabaseDialect;
  sqlitePath?: string;
  documentStorageMode: DocumentStorageMode;
  targetDocumentsDir?: string;
  mssqlProfileRef?: string; // Vault secret ID (never plaintext password)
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
}

export interface MigrationMilestoneFlags {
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

export interface ThreeLayerMigrationStatus {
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

export interface EnterpriseAssessmentFinding {
  id: string;
  severity: 'INFO' | 'AUTO_TRANSLATED' | 'WARNING' | 'BLOCKING';
  category:
    | 'SOURCE_INTEGRITY'
    | 'SCHEMA_VERSION'
    | 'DATA_TYPE'
    | 'FOREIGN_KEY'
    | 'DUPLICATE_IDENTIFIER'
    | 'REQUIRED_VALUE'
    | 'ATTACHMENTS'
    | 'DESTINATION_SAFETY'
    | 'PERMISSIONS'
    | 'SECURITY_VAULT'
    | 'RUNTIME_EXCLUSION';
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
  sourceMinorUnits: string; // BigInt string (exact scaled decimal, 4dp = *10000)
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

export interface MigrationJobLogEntry {
  timestamp: string;
  level: 'INFO' | 'WARN' | 'ERROR' | 'SUCCESS';
  state: EnterpriseMigrationJobState;
  message: string;
}

export interface StateTransitionHistoryEntry {
  from: EnterpriseMigrationJobState | null;
  to: EnterpriseMigrationJobState;
  at: string;
  actor: string;
  reason?: string;
}

export interface EnterpriseMigrationJob {
  jobId: string;
  pathway: MigrationPathwayId;
  state: EnterpriseMigrationJobState;
  isDryRunOnly: boolean;
  batchSize: number;
  initiatedBy: string;
  initiatedByUserId?: number;
  source: SourceEndpointConfig;
  destination: DestinationEndpointConfig;
  milestones: MigrationMilestoneFlags;
  layers: ThreeLayerMigrationStatus;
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
  stateHistory: StateTransitionHistoryEntry[];
  logs: MigrationJobLogEntry[];
}

export interface DestinationWriteFingerprint {
  capturedAt: string;
  maxAuditLogId: number;
  assetsCount: number;
  disposalsCount: number;
  financialClosesCount: number;
  usersCount: number;
}

export class MigrationGateError extends Error {
  statusCode: number;
  gateCode: string;

  constructor(message: string, statusCode = 409, gateCode = 'MIGRATION_SAFEGUARD_BLOCKED') {
    super(message);
    this.name = 'MigrationGateError';
    this.statusCode = statusCode;
    this.gateCode = gateCode;
  }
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
  destinationWriteBaseline?: DestinationWriteFingerprint | null;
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

export interface MigrationAuditEventInput {
  jobId?: string | null;
  pathway?: MigrationPathwayId | null;
  action: string;
  actorUserId?: number | null;
  actorUsername?: string | null;
  fromState?: string | null;
  toState?: string | null;
  sourceSummary?: string | null;
  destinationSummary?: string | null;
  reauthorized?: boolean;
  outcome?: 'SUCCESS' | 'DENIED' | 'FAILED';
  details?: Record<string, unknown>;
}
