/**
 * INDOZUKI Enterprise Secret Management Service — Core Type Definitions
 * Tableau-inspired two-level key hierarchy (RMK + DEK) with platform-independent protectors.
 */

export type ProtectorType =
  | 'azure_key_vault'
  | 'windows_dpapi'
  | 'orchestrator_secret_file'
  | 'linux_systemd_creds'
  | 'linux_kernel_keyring'
  | 'env_injected_master_key'
  | 'linux_os_keystore'
  | 'unconfigured_production';

export type DpapiScope = 'CurrentUser' | 'LocalMachine';

export type DpapiBackend = 'native_crypt32' | 'powershell_protected_data';

export type VaultHealthState =
  | 'HEALTHY'
  | 'UNINITIALIZED'
  | 'LOCKED_RECOVERY_REQUIRED'
  | 'DEGRADED';

export type ProvisioningStatus =
  | 'AUTO_PROVISIONED'
  | 'RECOVERED_FROM_BACKUP'
  | 'MIGRATED_FROM_LEGACY'
  | 'LOCKED_KEY_MISMATCH'
  | 'PREREQUISITE_REQUIRED'
  | 'NOT_PROVISIONED';

export type RecoveryReadiness =
  | 'READY'
  | 'BACKUP_RECOMMENDED'
  | 'BACKUP_STALE'
  | 'RECOVERY_REQUIRED';

export type SecretCategory =
  | 'database'
  | 'smtp'
  | 'api_key'
  | 'ldap_ad'
  | 'custom';

export interface AesGcmEnvelope {
  algorithm: 'aes-256-gcm';
  iv: string; // base64 (12 bytes)
  authTag: string; // base64 (16 bytes)
  ciphertext: string; // base64
  aad: string; // UTF-8 authenticated associated data
}

export interface DekKeyRecord {
  dekVersion: number;
  rmkVersion: number;
  rmkFingerprint: string;
  algorithm: 'aes-256-gcm';
  status: 'ACTIVE' | 'RETIRED';
  wrappedDek: AesGcmEnvelope;
  createdAt: string;
  rotatedAt?: string;
}

export interface ProtectorMetadataSnapshot {
  type: ProtectorType;
  displayName: string;
  platform: string;
  productionGrade: boolean;
  storageLocationLabel: string;
  scopeDescription: string;
  dpapiScope?: DpapiScope;
  dpapiBackend?: DpapiBackend;
  aclEnforced?: boolean;
  portableWrappedRmk?: boolean;
  prerequisiteMissing?: boolean;
  prerequisiteInstructions?: string;
  sealedRef?: string;
  keyVaultUri?: string;
  keyVaultKeyName?: string;
  keyVaultKeyVersion?: string;
  sealedMeta?: Record<string, unknown>;
}

export type LegacyMigrationState =
  | 'NOT_APPLICABLE'
  | 'PENDING'
  | 'MIGRATED_AND_VERIFIED'
  | 'LEGACY_KEYFILE_RETIRED'
  | 'FAILED';

export interface LegacyMigrationRecord {
  status: LegacyMigrationState;
  detectedAt?: string;
  migratedAt?: string;
  verifiedAt?: string;
  legacyBackupPath?: string;
  legacyKeyfilePresent: boolean;
  legacyEnvVarPresent: boolean;
  legacyKeyfileRetiredAt?: string;
  migratedSecretIds: string[];
  errorMessage?: string;
}

export interface KeyringManifest {
  schemaVersion: 2;
  vaultId: string;
  activeRmkVersion: number;
  activeRmkFingerprint: string;
  activeDekVersion: number;
  provisioningStatus: ProvisioningStatus;
  provisionedAt: string;
  lastRotatedAt?: string;
  lastRmkRotatedAt?: string;
  lastBackupAt?: string;
  lastBackupRmkVersion?: number;
  lastBackupDekVersion?: number;
  lastBackupFingerprint?: string;
  lastRecoveryValidatedAt?: string;
  lastSelfTestAt?: string;
  lastSelfTestPassed?: boolean;
  protector: ProtectorMetadataSnapshot;
  canaryEnvelope: AesGcmEnvelope;
  keys: DekKeyRecord[];
  legacyMigration: LegacyMigrationRecord;
}

export interface EncryptedSecretRecord {
  id: string;
  name: string;
  category: SecretCategory;
  description?: string;
  dekVersion: number;
  rmkVersion: number;
  secretVersion: number;
  /** Strictly non-sensitive metadata safe for Admin UI display (host, port, username, endpoint, etc.) */
  metadata: Record<string, string | number | boolean | null | undefined>;
  /** Names of encrypted sensitive fields inside the ciphertext payload (values NEVER stored here) */
  sensitiveFieldNames: string[];
  envelope: AesGcmEnvelope;
  createdAt: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface SecretVaultFile {
  schemaVersion: 2;
  vaultId: string;
  updatedAt: string;
  entries: Record<string, EncryptedSecretRecord>;
}

export interface SanitizedSecretSummary {
  id: string;
  name: string;
  category: SecretCategory;
  description?: string;
  dekVersion: number;
  rmkVersion: number;
  secretVersion: number;
  metadata: Record<string, string | number | boolean | null | undefined>;
  sensitiveFieldNames: string[];
  hasSensitiveValues: boolean;
  isSystemManaged: boolean;
  createdAt: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface DecryptedSecretPayload {
  id: string;
  name: string;
  category: SecretCategory;
  description?: string;
  metadata: Record<string, string | number | boolean | null | undefined>;
  sensitiveValues: Record<string, string>;
  dekVersion: number;
  secretVersion: number;
}

export interface ProtectedRecoveryBundle {
  format: 'INDOZUKI_KEY_RECOVERY_BUNDLE';
  bundleVersion: 1;
  vaultId: string;
  createdAt: string;
  createdBy: string;
  sourceHostname: string;
  sourcePlatform: string;
  sourceProtectorType: ProtectorType;
  rmkVersion: number;
  rmkFingerprint: string;
  activeDekVersion: number;
  dekCount: number;
  kdf: {
    algorithm: 'scrypt';
    salt: string; // base64 (32 bytes)
    N: number;
    r: number;
    p: number;
    keyLength: 32;
  };
  envelope: AesGcmEnvelope;
  integritySha256: string;
}

export interface RecoveryValidationResult {
  valid: boolean;
  integrityVerified: boolean;
  passphraseVerified: boolean;
  fingerprintVerified: boolean;
  matchesLiveVaultId: boolean;
  matchesLiveRmkFingerprint: boolean;
  bundleRmkVersion: number;
  bundleActiveDekVersion: number;
  bundleDekCount: number;
  bundleCreatedAt: string;
  sourcePlatform: string;
  sourceProtectorType: ProtectorType;
  warnings: string[];
  error?: string;
}

export type KeyAuditAction =
  | 'AUTO_PROVISION'
  | 'STARTUP_UNLOCK'
  | 'VAULT_LOCKED_KEY_MISMATCH'
  | 'PROTECTOR_PREREQUISITE_BLOCKED'
  | 'VAULT_REINITIALIZED_EMPTY'
  | 'CACHE_REFRESH'
  | 'SELF_TEST'
  | 'SECRET_UPSERT'
  | 'SECRET_DELETE'
  | 'DEK_ROTATION'
  | 'RMK_ROTATION_REWRAP'
  | 'BACKUP_EXPORT'
  | 'BACKUP_VALIDATE'
  | 'RECOVERY_RESTORE'
  | 'LEGACY_MIGRATION'
  | 'LEGACY_KEYFILE_RETIRE';

export interface KeyAuditEvent {
  id: string;
  timestamp: string;
  action: KeyAuditAction;
  actor: string;
  outcome: 'SUCCESS' | 'FAILED' | 'BLOCKED';
  protectorType?: ProtectorType;
  rmkVersion?: number;
  dekVersion?: number;
  secretId?: string;
  details: string;
  prevHash: string;
  entryHash: string;
}

export interface SelfTestResult {
  passed: boolean;
  testedAt: string;
  rmkUnsealOk: boolean;
  dekUnwrapOk: boolean;
  canaryDecryptOk: boolean;
  roundTripEncryptDecryptOk: boolean;
  aadTamperRejectionOk: boolean;
  secretsVerifiedCount: number;
  secretsFailedCount: number;
  error?: string;
}

export interface SecretManagementStatus {
  vaultId: string | null;
  vaultState: VaultHealthState;
  provisioningStatus: ProvisioningStatus;
  lockedReason?: string;
  activeRmkVersion: number;
  activeDekVersion: number;
  activeRmkFingerprint: string | null;
  totalDekVersions: number;
  provisionedAt?: string;
  lastRotationAt?: string;
  lastRmkRotationAt?: string;
  lastBackupAt?: string;
  lastRecoveryValidatedAt?: string;
  lastSelfTestAt?: string;
  encryptionHealth: 'HEALTHY' | 'WARNING' | 'CRITICAL';
  recoveryReadiness: RecoveryReadiness;
  recoveryReadinessReason: string;
  protector: ProtectorMetadataSnapshot;
  totalSecrets: number;
  secretCountsByCategory: Record<SecretCategory, number>;
  legacyMigration: LegacyMigrationRecord;
  dpapiGuidance: {
    activePlatform: string;
    recommendedWindowsIdentity: string;
    currentUserScopeSummary: string;
    localMachineScopeSummary: string;
    migrationRequirement: string;
    serviceAccountChangeProcedure: string;
    serverReplacementProcedure: string;
  };
}

export interface IMasterKeyProtector {
  readonly type: ProtectorType;
  readonly displayName: string;
  readonly platform: string;
  readonly productionGrade: boolean;
  readonly storageLocationLabel: string;
  readonly scopeDescription: string;
  readonly dpapiScope?: DpapiScope;
  readonly portableWrappedRmk?: boolean;
  readonly prerequisiteMissing?: boolean;
  sealRmk(
    rmkBytes: Buffer,
    rmkVersion: number
  ): Promise<{ sealedRef: string; metadata: Record<string, unknown> }>;
  unsealRmk(sealedRef: string, metadata?: Record<string, unknown>): Promise<Buffer>;
  hasSealedMaterial(sealedRef?: string, metadata?: Record<string, unknown>): Promise<boolean>;
  invalidateCache?(): void;
  describe(): ProtectorMetadataSnapshot;
}
