/**
 * Frontend Type Definitions & Category Templates for
 * Admin → Security → Secret Management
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

export type SecretCategory = 'database' | 'smtp' | 'api_key' | 'ldap_ad' | 'custom';

export interface ProtectorMetadataSnapshot {
  type: ProtectorType;
  displayName: string;
  platform: string;
  productionGrade: boolean;
  storageLocationLabel: string;
  scopeDescription: string;
  dpapiScope?: 'CurrentUser' | 'LocalMachine';
  dpapiBackend?: 'native_crypt32' | 'powershell_protected_data';
  aclEnforced?: boolean;
  portableWrappedRmk?: boolean;
  prerequisiteMissing?: boolean;
  prerequisiteInstructions?: string;
  keyVaultUri?: string;
  keyVaultKeyName?: string;
  keyVaultKeyVersion?: string;
}

export interface LegacyMigrationRecord {
  status: 'NOT_APPLICABLE' | 'PENDING' | 'MIGRATED_AND_VERIFIED' | 'LEGACY_KEYFILE_RETIRED' | 'FAILED';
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

export interface SecretManagementStatusResponse {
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
    serviceAccountChangeProcedure?: string;
    serverReplacementProcedure?: string;
  };
  auditChainValid: boolean;
  auditEventCount: number;
  activeDatabaseProvider: 'sqlite' | 'mssql';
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

export interface KeyringVersionItem {
  dekVersion: number;
  rmkVersion: number;
  rmkFingerprint: string;
  algorithm: string;
  status: 'ACTIVE' | 'RETIRED';
  createdAt: string;
  rotatedAt?: string;
  secretCount: number;
}

export interface KeyringMetadataResponse {
  activeRmkVersion: number;
  activeRmkFingerprint: string | null;
  activeDekVersion: number;
  keys: KeyringVersionItem[];
}

export interface SelfTestResponse {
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

export interface RecoveryValidationResponse {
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

export interface KeyAuditEventItem {
  id: string;
  timestamp: string;
  action: string;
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

export interface CategoryFieldSpec {
  key: string;
  label: string;
  placeholder: string;
  type?: 'text' | 'number' | 'password';
  sensitive?: boolean;
}

export interface SecretCategoryConfig {
  id: SecretCategory;
  label: string;
  shortLabel: string;
  defaultIdPrefix: string;
  description: string;
  fields: CategoryFieldSpec[];
}

export const SECRET_CATEGORIES: SecretCategoryConfig[] = [
  {
    id: 'database',
    label: 'Database Profiles',
    shortLabel: 'Database',
    defaultIdPrefix: 'db.',
    description: 'SQL Server & external database connection credentials.',
    fields: [
      { key: 'server', label: 'Server / Hostname', placeholder: 'sql-prod-01.corp.local' },
      { key: 'port', label: 'Port', placeholder: '1433', type: 'number' },
      { key: 'database', label: 'Database Name', placeholder: 'InAssetProd' },
      { key: 'username', label: 'Username / Login', placeholder: 'inasset_svc' },
      { key: 'password', label: 'Database Password', placeholder: 'Write-only encrypted password', type: 'password', sensitive: true },
    ],
  },
  {
    id: 'smtp',
    label: 'SMTP & Email Relay',
    shortLabel: 'SMTP',
    defaultIdPrefix: 'smtp.',
    description: 'Outbound alert, warranty, and close-approval mail servers.',
    fields: [
      { key: 'host', label: 'SMTP Host', placeholder: 'smtp.office365.com' },
      { key: 'port', label: 'Port', placeholder: '587', type: 'number' },
      { key: 'fromAddress', label: 'Sender Address', placeholder: 'inasset-alerts@company.com' },
      { key: 'username', label: 'SMTP Username', placeholder: 'svc-smtp@company.com' },
      { key: 'password', label: 'SMTP Password / App Token', placeholder: 'Write-only encrypted credential', type: 'password', sensitive: true },
    ],
  },
  {
    id: 'api_key',
    label: 'API Keys & Integrations',
    shortLabel: 'API Keys',
    defaultIdPrefix: 'api.',
    description: 'ERP, procurement, CMDB, webhook, and third-party API secrets.',
    fields: [
      { key: 'provider', label: 'Integration / Vendor', placeholder: 'SAP S/4HANA / ServiceNow / Webhook' },
      { key: 'endpointUrl', label: 'Base Endpoint URL', placeholder: 'https://api.erp.corp.local/v1' },
      { key: 'clientId', label: 'Client ID / Header Name', placeholder: 'X-API-Key or OAuth Client ID' },
      { key: 'apiKey', label: 'API Key / Bearer Token', placeholder: 'Write-only encrypted API key', type: 'password', sensitive: true },
      { key: 'clientSecret', label: 'Client / Webhook Signing Secret', placeholder: 'Optional write-only secret', type: 'password', sensitive: true },
    ],
  },
  {
    id: 'ldap_ad',
    label: 'Active Directory & LDAP',
    shortLabel: 'AD / LDAP',
    defaultIdPrefix: 'ldap.',
    description: 'Corporate Active Directory / LDAPS directory bind credentials.',
    fields: [
      { key: 'serverUrl', label: 'LDAPS / AD Server URL', placeholder: 'ldaps://dc01.corp.local:636' },
      { key: 'domain', label: 'AD Domain', placeholder: 'CORP.LOCAL' },
      { key: 'baseDn', label: 'Search Base DN', placeholder: 'DC=corp,DC=local' },
      { key: 'bindDn', label: 'Service Bind DN', placeholder: 'CN=svc-inasset,OU=ServiceAccounts,DC=corp,DC=local' },
      { key: 'bindPassword', label: 'Bind Account Password', placeholder: 'Write-only encrypted bind password', type: 'password', sensitive: true },
    ],
  },
  {
    id: 'custom',
    label: 'Custom Application Secrets',
    shortLabel: 'Custom',
    defaultIdPrefix: 'app.',
    description: 'General sensitive application tokens, signing keys, and config.',
    fields: [
      { key: 'scope', label: 'Environment / Module Scope', placeholder: 'production / finance-export' },
      { key: 'owner', label: 'Custodian / Owner', placeholder: 'IT Security Team' },
      { key: 'secretValue', label: 'Primary Secret Value', placeholder: 'Write-only encrypted value', type: 'password', sensitive: true },
      { key: 'secondaryValue', label: 'Secondary Secret / Salt (Optional)', placeholder: 'Optional secondary secret', type: 'password', sensitive: true },
    ],
  },
];

export function getCategoryConfig(category: SecretCategory): SecretCategoryConfig {
  return SECRET_CATEGORIES.find((c) => c.id === category) || SECRET_CATEGORIES[4];
}

export function formatTimestampCompact(iso?: string | null): string {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function evaluatePassphraseStrength(passphrase: string): {
  score: number;
  label: string;
  valid: boolean;
  hint: string;
} {
  if (!passphrase) {
    return { score: 0, label: 'Not entered', valid: false, hint: 'Minimum 14 characters with 3 character types.' };
  }
  let classes = 0;
  if (/[a-z]/.test(passphrase)) classes++;
  if (/[A-Z]/.test(passphrase)) classes++;
  if (/[0-9]/.test(passphrase)) classes++;
  if (/[^a-zA-Z0-9]/.test(passphrase)) classes++;

  const lenOk = passphrase.length >= 14;
  const valid = lenOk && classes >= 3;

  if (!lenOk) {
    return {
      score: 1,
      label: 'Too short',
      valid: false,
      hint: `Add ${14 - passphrase.length} more character(s) (minimum 14 required).`,
    };
  }
  if (classes < 3) {
    return {
      score: 2,
      label: 'Weak variety',
      valid: false,
      hint: 'Include at least 3 of: uppercase, lowercase, digits, symbols.',
    };
  }
  if (passphrase.length >= 20 && classes === 4) {
    return { score: 4, label: 'Enterprise strong', valid: true, hint: 'Ready for offline disaster recovery storage.' };
  }
  return { score: 3, label: 'Strong', valid: true, hint: 'Meets recovery encryption requirements.' };
}
