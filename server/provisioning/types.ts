/**
 * Wave 3 + Phase 5A — Enterprise Installation Lifecycle, Prerequisite Checks,
 * Secure Setup Wizard & Recovery Console Types
 *
 * Defines:
 *  - The four agreed authentication providers (Local Authentication active; IIS Windows Auth,
 *    Microsoft Entra ID OIDC, and AD FS OIDC explicitly flagged Pending Wave 4).
 *  - Explicit installation lifecycle states covering authorized new installation, in-progress
 *    stage tracking, database/secret/admin/organization setup stages, completed installation,
 *    interrupted installation, missing DB, unavailable DB, locked vault, incompatible schema,
 *    and active recovery.
 *  - Durable resumable wizard progress, prerequisite check contracts, and recovery console DTOs.
 */

import { DatabaseDialect } from '../database/types.ts';
import type { AppearanceMode, EnterprisePaletteId } from '../../shared/enterpriseTheme.ts';

export type EnterpriseAuthProviderId =
  | 'IIS_WINDOWS_AUTH'
  | 'MICROSOFT_ENTRA_OIDC'
  | 'ADFS_OIDC'
  | 'LOCAL_AUTH';

export interface EnterpriseAuthProviderDescriptor {
  id: EnterpriseAuthProviderId;
  displayName: string;
  protocol: 'WINDOWS_INTEGRATED' | 'OIDC' | 'LOCAL_SCRYPT';
  description: string;
  enterpriseRecommended: boolean;
  /** True only for providers usable right now; external IdPs are scheduled for Wave 4. */
  implementedInCurrentWave: boolean;
  availabilityNote: string;
}

export const ENTERPRISE_AUTH_PROVIDERS: readonly EnterpriseAuthProviderDescriptor[] = [
  {
    id: 'LOCAL_AUTH',
    displayName: 'Local Authentication',
    protocol: 'LOCAL_SCRYPT',
    description: 'Application-managed local credentials protected with salted scrypt password hashing, lockout policies, and protected emergency admin recovery.',
    enterpriseRecommended: false,
    implementedInCurrentWave: true,
    availabilityNote: 'Available now (required during initial setup to guarantee administrator access and prevent lockout).',
  },
  {
    id: 'IIS_WINDOWS_AUTH',
    displayName: 'IIS Windows Authentication',
    protocol: 'WINDOWS_INTEGRATED',
    description: 'Integrated Windows / Kerberos / NTLM authentication behind an authenticated Windows Server IIS reverse proxy.',
    enterpriseRecommended: true,
    implementedInCurrentWave: true,
    availabilityNote: 'Implemented in Wave 4. Configure trusted proxy secret and map Windows identities in Administration after first login (requires Windows Server IIS host for live domain auth).',
  },
  {
    id: 'MICROSOFT_ENTRA_OIDC',
    displayName: 'Microsoft Entra ID (OIDC)',
    protocol: 'OIDC',
    description: 'Cloud enterprise single sign-on with Microsoft Entra ID via OpenID Connect Authorization Code Flow + PKCE.',
    enterpriseRecommended: true,
    implementedInCurrentWave: true,
    availabilityNote: 'Implemented in Wave 4. Configure Tenant ID, Client ID, Vault Client Secret, and verify live sign-in in Administration after first login.',
  },
  {
    id: 'ADFS_OIDC',
    displayName: 'AD FS (OIDC)',
    protocol: 'OIDC',
    description: 'On-premises Active Directory Federation Services via OpenID Connect Authorization Code Flow over trusted HTTPS.',
    enterpriseRecommended: true,
    implementedInCurrentWave: true,
    availabilityNote: 'Implemented in Wave 4. Configure trusted AD FS HTTPS federation URL, Application Group Client ID, and verify live sign-in in Administration after first login.',
  },
] as const;

export const VALID_AUTH_PROVIDER_IDS = new Set<EnterpriseAuthProviderId>(
  ENTERPRISE_AUTH_PROVIDERS.map((p) => p.id)
);

export const IMPLEMENTED_AUTH_PROVIDER_IDS = new Set<EnterpriseAuthProviderId>(
  ENTERPRISE_AUTH_PROVIDERS.filter((p) => p.implementedInCurrentWave).map((p) => p.id)
);

export type InstallationLifecycleState =
  | 'NEW_UNPROVISIONED'
  | 'DEV_DISPOSABLE_UNPROVISIONED'
  | 'SETUP_IN_PROGRESS'
  | 'DB_CONFIG_REQUIRED'
  | 'SECRET_PROTECTION_REQUIRED'
  | 'ADMIN_PROVISIONING_REQUIRED'
  | 'ORGANIZATION_SETUP_REQUIRED'
  | 'INTERRUPTED_INSTALLATION'
  | 'PROVISIONED'
  | 'RECOVERY_REQUIRED_MISSING_DB'
  | 'RECOVERY_REQUIRED_VAULT_LOCKED'
  | 'RECOVERY_REQUIRED_PROVIDER_UNAVAILABLE'
  | 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA'
  | 'RECOVERY_IN_PROGRESS';

export type InstallationEnvironmentMode =
  | 'PRODUCTION'
  | 'STANDARD'
  | 'DISPOSABLE_DEVELOPMENT';

export type InstallationOrigin =
  | 'UNSET'
  | 'HOST_BOOTSTRAP'
  | 'SETUP_SESSION'
  | 'LEGACY_ADOPTED'
  | 'DISPOSABLE_DEV';

export type ProvisioningCredentialScope = 'setup' | 'recovery';

export type InitialAdminProvisioningMethod =
  | 'NONE'
  | 'ENV_VAR'
  | 'SECRET_FILE'
  | 'SETUP_SESSION'
  | 'LEGACY_ADOPTED';

export interface ConsumedCredentialRecord {
  scope: ProvisioningCredentialScope | 'initial_admin_bootstrap';
  digestSha256: string;
  consumedAt: string;
  actor: string;
  source: 'HOST_ISSUED' | 'ENV_VAR' | 'SECRET_FILE';
}

export interface RecoveryAuditEntry {
  id: string;
  timestamp: string;
  action:
    | 'RECOVERY_SESSION_STARTED'
    | 'VERIFY_AND_REATTACH_DATABASE'
    | 'RESUME_INTERRUPTED_SETUP'
    | 'AUTHORIZE_FRESH_REPROVISION'
    | 'ABORT_RECOVERY'
    | 'MISSING_DB_DETECTED'
    | 'VAULT_LOCKED_DETECTED'
    | 'INCOMPATIBLE_SCHEMA_DETECTED'
    | 'INTERRUPTED_SETUP_DETECTED'
    | 'RECOVERY_DATABASE_RECONNECTED'
    | 'RECOVERY_BACKUP_RESTORED'
    | 'RECOVERY_INTERRUPTED_RESTORE_RECONCILED'
    | 'RECOVERY_VAULT_KEY_RESTORED'
    | 'RECOVERY_INTERRUPTED_MIGRATION_RESOLVED';
  actor: string;
  fromState: InstallationLifecycleState;
  toState: InstallationLifecycleState;
  reason: string;
}

/**
 * Durable, non-sensitive progress record for the resumable 8-step Installation Wizard.
 * NEVER stores passwords, tokens, connection secrets, or raw encryption keys.
 */
export interface InstallationWizardProgress {
  currentStep: number;
  completedSteps: number[];
  databaseConfigured: boolean;
  databaseDialectSelected: DatabaseDialect;
  secretProtectionVerified: boolean;
  adminStepDraftUsername?: string | null;
  organizationConfigured: boolean;
  authConfigured: boolean;
  appearanceConfigured: boolean;
  selectedPaletteId?: EnterprisePaletteId;
  selectedAppearanceMode?: AppearanceMode;
  installationProfile?: 'PRODUCTION' | 'DEMONSTRATION';
  updatedAt: string;
}

export interface InstallationLifecycleRecord {
  schemaVersion: 1;
  installationId: string;
  state: InstallationLifecycleState;
  environmentMode: InstallationEnvironmentMode;
  installationOrigin: InstallationOrigin;
  hasCompletedProvisioning: boolean;
  initialAdminProvisioned: boolean;
  initialAdminUsername: string | null;
  initialAdminProvisionedAt: string | null;
  initialAdminProvisioningMethod: InitialAdminProvisioningMethod;
  organizationProvisioned: boolean;
  databaseDialect: DatabaseDialect;
  databaseTargetHint: string | null;
  enabledAuthProviders: EnterpriseAuthProviderId[];
  vaultRequiredForStartup: boolean;
  preRecoveryState: InstallationLifecycleState | null;
  setupStartedAt: string | null;
  provisionedAt: string | null;
  lastBootAt: string;
  lastStateTransitionAt: string;
  lastStateReason: string;
  operatorCleanupAdvisory: string | null;
  wizardProgress?: InstallationWizardProgress | null;
  consumedCredentials: ConsumedCredentialRecord[];
  recoveryHistory: RecoveryAuditEntry[];
}

export interface ProvisioningSessionRecord {
  sessionId: string;
  scope: ProvisioningCredentialScope;
  tokenHashSha256: string;
  actorLabel: string;
  issuedAt: string;
  expiresAt: string;
  lastUsedAt: string;
  ipAddress: string;
  credentialSource: 'HOST_ISSUED' | 'ENV_VAR' | 'SECRET_FILE';
  revokedAt: string | null;
}

export interface IssuedHostCredential {
  scope: ProvisioningCredentialScope;
  credentialId: string;
  /** Raw secret returned ONCE to the trusted host caller; never persisted in plaintext. */
  token: string;
  issuedAt: string;
  expiresAt: string;
  ttlSeconds: number;
  actorLabel: string;
}

export type PrerequisiteSeverity = 'PASS' | 'WARN' | 'FAIL';

export interface PrerequisiteCheckItem {
  id: string;
  category:
    | 'RUNTIME'
    | 'DATABASE'
    | 'STORAGE'
    | 'PERMISSIONS'
    | 'CONFIGURATION'
    | 'SECRET_PROTECTION'
    | 'MIGRATIONS'
    | 'PRODUCTION_READINESS';
  label: string;
  status: PrerequisiteSeverity;
  blocking: boolean;
  summary: string;
  remediation?: string | null;
}

export interface InstallationPrerequisiteReport {
  checkedAt: string;
  overallReady: boolean;
  blockingFailures: number;
  warnings: number;
  environmentMode: InstallationEnvironmentMode;
  checks: PrerequisiteCheckItem[];
}

export interface ReadinessDimensions {
  databaseConnected: boolean;
  schemaCompatible: boolean;
  installationCompleted: boolean;
  authenticationReady: boolean;
  vaultReady: boolean;
  recoveryRequired: boolean;
  businessAppReady: boolean;
}

export interface ProvisioningStatusSnapshot {
  installationId: string | null;
  editionId?: string;
  editionName?: string;
  lifecycleState: InstallationLifecycleState;
  environmentMode: InstallationEnvironmentMode;
  installationOrigin: InstallationOrigin;
  businessApiReady: boolean;
  startupState: string;
  providerStatus: string;
  activeDialect: DatabaseDialect;
  hasCompletedProvisioning: boolean;
  initialAdminProvisioned: boolean;
  organizationProvisioned: boolean;
  vaultState: string;
  vaultRecoveryRequired: boolean;
  vaultStoredSecretCount: number;
  setupAuthorizationAllowed: boolean;
  recoveryAuthorizationAllowed: boolean;
  interruptedRestorePending: boolean;
  interruptedMigrationCutoverPending?: boolean;
  enabledAuthProviders: EnterpriseAuthProviderId[];
  supportedAuthProviders: readonly EnterpriseAuthProviderDescriptor[];
  operatorCleanupAdvisory: string | null;
  lastStateReason: string | null;
  readiness: ReadinessDimensions;
}

export type RecoveryActionType =
  | 'VERIFY_AND_REATTACH_DATABASE'
  | 'RESUME_INTERRUPTED_SETUP'
  | 'AUTHORIZE_FRESH_REPROVISION'
  | 'RESOLVE_INTERRUPTED_MIGRATION_CUTOVER'
  | 'ABORT_RECOVERY';
