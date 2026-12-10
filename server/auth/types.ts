/**
 * AssetPlus Enterprise Edition — Wave 4 Centralized Enterprise Authentication Types
 *
 * Defines the strict 4-provider model:
 *  1. LOCAL_AUTH            — Salted scrypt local authentication + protected emergency admin recovery
 *  2. IIS_WINDOWS_AUTH      — Trusted IIS reverse-proxy Integrated Windows Authentication
 *  3. MICROSOFT_ENTRA_OIDC  — Microsoft Entra ID OpenID Connect (Authorization Code + PKCE)
 *  4. ADFS_OIDC             — On-premises AD FS OpenID Connect (Authorization Code + PKCE)
 */

import type { EnterpriseAuthProviderId } from '../provisioning/types.ts';

export type { EnterpriseAuthProviderId };

export type ExternalAuthProviderId = Exclude<EnterpriseAuthProviderId, 'LOCAL_AUTH'>;

export type OidcAuthProviderId = 'MICROSOFT_ENTRA_OIDC' | 'ADFS_OIDC';

export type AuthProviderConfigStatus =
  | 'DISABLED'
  | 'CONFIGURED'
  | 'VALIDATED'
  | 'CONNECTION_TESTED'
  | 'LIVE_VERIFIED'
  | 'UNAVAILABLE'
  | 'INFRASTRUCTURE_BLOCKED';

export interface LocalAuthProviderConfig {
  allowEmergencyAdminLogin: boolean;
  /** Never auto-fallback from failed external IdP to local auth (always false). */
  autoFallbackOnExternalFailure: false;
}

export interface IisWindowsAuthProviderConfig {
  /** Header forwarded strictly by trusted IIS reverse proxy (default: x-iis-logon-user). */
  identityHeaderName: string;
  /** Header carrying the shared trusted-proxy channel token or HMAC signature. */
  proxyTokenHeaderName: string;
  /** Optional header carrying request timestamp for HMAC anti-replay verification. */
  proxyTimestampHeaderName: string;
  /** Verification mode: shared_secret (timing-safe token) or hmac_sha256 (recommended). */
  proxyAuthMode: 'shared_secret' | 'hmac_sha256';
  /** Allowlist of trusted proxy source IPs (loopback default: 127.0.0.1, ::1, ::ffff:127.0.0.1). */
  trustedProxyIps: string[];
  /** Accept IIS named pipe transport (\\.\pipe\...) as trusted host channel. */
  allowNamedPipeChannel: boolean;
  /** Optional allowlist of AD NetBIOS / FQDN domains (empty = any domain-qualified identity). */
  allowedDomains: string[];
  /** Require DOMAIN\username or user@domain.tld format (rejects bare local usernames). */
  requireDomainQualification: boolean;
  /** Place authenticated unmapped Windows identities into pending-access review queue. */
  recordUnmappedAsPending: boolean;
}

export interface EntraOidcProviderConfig {
  /** Explicitly authorized Azure AD / Microsoft Entra organizational Tenant ID (GUID). */
  tenantId: string;
  /** Optional list of additional explicitly authorized organizational Tenant IDs (GUIDs). */
  allowedTenantIds: string[];
  /** Application (client) ID from Microsoft Entra App Registration. */
  clientId: string;
  /** Trusted OIDC issuer URL (defaults to https://login.microsoftonline.com/{tenantId}/v2.0). */
  issuerUrl: string;
  /** Explicit OIDC discovery endpoint URL (defaults to {issuerUrl}/.well-known/openid-configuration). */
  discoveryUrl: string;
  /** Registered callback URI (e.g. https://host/api/auth/oidc/MICROSOFT_ENTRA_OIDC/callback). */
  redirectUri: string;
  /** Requested OIDC scopes (default: openid profile email). */
  scopes: string[];
  /** Require PKCE (S256) on Authorization Code Flow (default: true). */
  pkceEnabled: boolean;
  /** Confidential client uses Vault-stored client secret; public client relies on PKCE only. */
  clientAuthMethod: 'client_secret_post' | 'client_secret_basic' | 'none';
  /** Support RP-initiated provider logout redirect when end_session_endpoint is available. */
  enableProviderLogout: boolean;
  /** Post-logout redirect URI registered in Entra ID. */
  postLogoutRedirectUri: string;
  /** Place authenticated unmapped Entra identities into pending-access review queue. */
  recordUnmappedAsPending: boolean;
  /** External directory group-to-role mapping is DISABLED by default. */
  enableGroupRoleMapping: boolean;
}

export interface AdfsOidcProviderConfig {
  /** Trusted federation server base URL (e.g. https://adfs.corp.example.com/adfs). */
  federationServerUrl: string;
  /** Trusted OIDC issuer URL (usually matches federationServerUrl). */
  issuerUrl: string;
  /** Explicit OIDC metadata discovery URL (defaults to {federationServerUrl}/.well-known/openid-configuration). */
  discoveryUrl: string;
  /** Application Group Client ID registered in AD FS. */
  clientId: string;
  /** Registered callback URI (e.g. https://host/api/auth/oidc/ADFS_OIDC/callback). */
  redirectUri: string;
  /** Requested OIDC scopes (default: openid profile email). */
  scopes: string[];
  /** Enable PKCE (S256) — supported on AD FS 2019/2022; optional for AD FS 2016 compatibility. */
  pkceEnabled: boolean;
  /** Confidential client uses Vault-stored client secret; native/public client uses none. */
  clientAuthMethod: 'client_secret_post' | 'client_secret_basic' | 'none';
  /** Optional claim name containing immutable AD user identifier (default: sub, fallback upn/objectguid). */
  subjectClaim: 'sub' | 'objectguid' | 'upn';
  /** Support RP-initiated provider logout redirect when end_session_endpoint is available. */
  enableProviderLogout: boolean;
  /** Post-logout redirect URI registered in AD FS. */
  postLogoutRedirectUri: string;
  /** Place authenticated unmapped AD FS identities into pending-access review queue. */
  recordUnmappedAsPending: boolean;
  /** External directory group-to-role mapping is DISABLED by default. */
  enableGroupRoleMapping: boolean;
}

export type AnyAuthProviderConfig =
  | LocalAuthProviderConfig
  | IisWindowsAuthProviderConfig
  | EntraOidcProviderConfig
  | AdfsOidcProviderConfig;

export interface SanitizedAuthProviderRecord {
  providerId: EnterpriseAuthProviderId;
  displayName: string;
  protocol: 'LOCAL_SCRYPT' | 'WINDOWS_INTEGRATED' | 'OIDC';
  enabled: boolean;
  isDefault: boolean;
  configStatus: AuthProviderConfigStatus;
  config: AnyAuthProviderConfig;
  secretRefId: string | null;
  hasSecretConfigured: boolean;
  lastValidatedAt: string | null;
  lastTestedAt: string | null;
  lastLiveVerifiedAt: string | null;
  lastDiagnosticStatus: string | null;
  lastDiagnosticMessage: string | null;
  updatedAt: string;
  updatedByUserId: number | null;
  linkedIdentityCount: number;
  infrastructureNote: string | null;
}

export interface PublicAuthProviderOption {
  providerId: EnterpriseAuthProviderId;
  displayName: string;
  protocol: 'LOCAL_SCRYPT' | 'WINDOWS_INTEGRATED' | 'OIDC';
  isDefault: boolean;
  configStatus: AuthProviderConfigStatus;
  availableForSignIn: boolean;
  availabilityMessage: string | null;
}

export interface ExternalIdentityRecord {
  id: number;
  userId: number;
  username?: string;
  userDisplayName?: string;
  userEmail?: string | null;
  userIsActive?: boolean;
  providerId: ExternalAuthProviderId;
  issuerOrTenant: string;
  externalSubject: string;
  externalUsername: string | null;
  externalEmail: string | null;
  displayName: string | null;
  status: 'ACTIVE' | 'REVOKED';
  linkedAt: string;
  linkedByUserId: number | null;
  revokedAt: string | null;
  revokedByUserId: number | null;
  lastLoginAt: string | null;
  metadata: Record<string, unknown>;
}

export interface PendingExternalIdentityRecord {
  id: number;
  providerId: ExternalAuthProviderId;
  issuerOrTenant: string;
  externalSubject: string;
  externalUsername: string | null;
  externalEmail: string | null;
  displayName: string | null;
  status: 'PENDING' | 'APPROVED' | 'DENIED';
  firstSeenAt: string;
  lastSeenAt: string;
  attemptCount: number;
  reviewedAt: string | null;
  reviewedByUserId: number | null;
  linkedUserId: number | null;
  reviewNotes: string | null;
}

export interface VerifiedExternalClaims {
  providerId: ExternalAuthProviderId;
  issuerOrTenant: string;
  externalSubject: string;
  externalUsername?: string | null;
  externalEmail?: string | null;
  displayName?: string | null;
  rawMetadata?: Record<string, unknown>;
}

export interface AuthValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}
