/**
 * AssetPlus Enterprise Edition — Wave 4 Centralized Authentication Provider Service
 *
 * Manages the exact four supported enterprise authentication providers:
 *  1. LOCAL_AUTH
 *  2. IIS_WINDOWS_AUTH
 *  3. MICROSOFT_ENTRA_OIDC
 *  4. ADFS_OIDC
 *
 * Security invariants enforced:
 *  - Secrets (OIDC client secrets, IIS trusted-proxy shared secrets) are NEVER stored in
 *    `auth_provider_configs.config_json` and NEVER returned in configuration APIs. They are
 *    encrypted exclusively through the existing Enterprise Secret Vault.
 *  - Saving configuration NEVER marks an external provider as LIVE_VERIFIED or CONNECTION_TESTED.
 *  - Disabling Local Authentication is blocked unless a verified external provider has at least
 *    one linked active Global Administrator AND protected local emergency admin recovery remains
 *    viable (or another verified Global Admin sign-in path is guaranteed).
 *  - Disabling any provider immediately revokes active sessions issued by that provider.
 *  - External identity failure NEVER triggers automatic fallback to Local Authentication.
 */

import type { IDatabaseProvider } from '../database/types.ts';
import { getSecretManagementService } from '../secrets/secretManagementService.ts';
import { HttpError } from '../authHelpers.ts';
import { classifyPasswordHashFormat } from '../middleware/authMiddleware.ts';
import { revokeSessionsForAuthProvider } from './sessionService.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import type {
  AdfsOidcProviderConfig,
  AnyAuthProviderConfig,
  AuthProviderConfigStatus,
  AuthValidationResult,
  EnterpriseAuthProviderId,
  EntraOidcProviderConfig,
  IisWindowsAuthProviderConfig,
  LocalAuthProviderConfig,
  PublicAuthProviderOption,
  SanitizedAuthProviderRecord,
} from './types.ts';

export const SUPPORTED_PROVIDER_ORDER: readonly EnterpriseAuthProviderId[] = [
  'LOCAL_AUTH',
  'IIS_WINDOWS_AUTH',
  'MICROSOFT_ENTRA_OIDC',
  'ADFS_OIDC',
] as const;

export const PROVIDER_SECRET_REF_MAP: Record<EnterpriseAuthProviderId, string | null> = {
  LOCAL_AUTH: null,
  IIS_WINDOWS_AUTH: 'auth.iis.proxy_secret',
  MICROSOFT_ENTRA_OIDC: 'auth.entra.client_secret',
  ADFS_OIDC: 'auth.adfs.client_secret',
};

const PROVIDER_META: Record<
  EnterpriseAuthProviderId,
  { displayName: string; protocol: 'LOCAL_SCRYPT' | 'WINDOWS_INTEGRATED' | 'OIDC' }
> = {
  LOCAL_AUTH: { displayName: 'Local Authentication', protocol: 'LOCAL_SCRYPT' },
  IIS_WINDOWS_AUTH: { displayName: 'IIS Windows Authentication', protocol: 'WINDOWS_INTEGRATED' },
  MICROSOFT_ENTRA_OIDC: { displayName: 'Microsoft Entra ID (OIDC)', protocol: 'OIDC' },
  ADFS_OIDC: { displayName: 'AD FS (OIDC)', protocol: 'OIDC' },
};

const GUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function getDefaultAppBaseUrl(requestOrigin?: string | null): string {
  const envUrl = String(process.env.APP_URL || process.env.PUBLIC_APP_URL || '').trim();
  if (envUrl) {
    return envUrl.replace(/\/+$/, '');
  }
  if (requestOrigin && /^https?:\/\//i.test(requestOrigin)) {
    return requestOrigin.replace(/\/+$/, '');
  }
  return 'https://localhost:3000';
}

export function getDefaultRedirectUri(
  providerId: 'MICROSOFT_ENTRA_OIDC' | 'ADFS_OIDC',
  requestOrigin?: string | null
): string {
  return `${getDefaultAppBaseUrl(requestOrigin)}/api/auth/oidc/${providerId}/callback`;
}

export function getDefaultConfigForProvider(
  providerId: EnterpriseAuthProviderId,
  requestOrigin?: string | null
): AnyAuthProviderConfig {
  switch (providerId) {
    case 'LOCAL_AUTH':
      return {
        allowEmergencyAdminLogin: true,
        autoFallbackOnExternalFailure: false,
      } satisfies LocalAuthProviderConfig;

    case 'IIS_WINDOWS_AUTH':
      return {
        identityHeaderName: 'x-iis-logon-user',
        proxyTokenHeaderName: 'x-assetplus-iis-proxy-token',
        proxyTimestampHeaderName: 'x-assetplus-iis-proxy-ts',
        proxyAuthMode: 'hmac_sha256',
        trustedProxyIps: ['127.0.0.1', '::1', '::ffff:127.0.0.1'],
        allowNamedPipeChannel: true,
        allowedDomains: [],
        requireDomainQualification: true,
        recordUnmappedAsPending: true,
      } satisfies IisWindowsAuthProviderConfig;

    case 'MICROSOFT_ENTRA_OIDC':
      return {
        tenantId: '',
        allowedTenantIds: [],
        clientId: '',
        issuerUrl: '',
        discoveryUrl: '',
        redirectUri: getDefaultRedirectUri('MICROSOFT_ENTRA_OIDC', requestOrigin),
        scopes: ['openid', 'profile', 'email'],
        pkceEnabled: true,
        clientAuthMethod: 'client_secret_post',
        enableProviderLogout: true,
        postLogoutRedirectUri: getDefaultAppBaseUrl(requestOrigin),
        recordUnmappedAsPending: true,
        enableGroupRoleMapping: false,
      } satisfies EntraOidcProviderConfig;

    case 'ADFS_OIDC':
      return {
        federationServerUrl: '',
        issuerUrl: '',
        discoveryUrl: '',
        clientId: '',
        redirectUri: getDefaultRedirectUri('ADFS_OIDC', requestOrigin),
        scopes: ['openid', 'profile', 'email'],
        pkceEnabled: true,
        clientAuthMethod: 'client_secret_post',
        subjectClaim: 'sub',
        enableProviderLogout: true,
        postLogoutRedirectUri: getDefaultAppBaseUrl(requestOrigin),
        recordUnmappedAsPending: true,
        enableGroupRoleMapping: false,
      } satisfies AdfsOidcProviderConfig;
  }
}

export function isSupportedProviderId(value: string): value is EnterpriseAuthProviderId {
  return (SUPPORTED_PROVIDER_ORDER as readonly string[]).includes(value);
}

/**
 * Ensures all 4 canonical provider rows exist in `auth_provider_configs` (idempotent).
 * Preserves existing LOCAL_AUTH as enabled + LIVE_VERIFIED by default without resetting anything.
 */
export async function ensureAuthProviderConfigsSeeded(db: IDatabaseProvider): Promise<void> {
  const nowIso = new Date().toISOString();
  const existingRows = await db.queryAll<{ provider_id: string }>(
    'SELECT provider_id FROM auth_provider_configs'
  );
  const existingSet = new Set(existingRows.map((r) => r.provider_id));

  for (const providerId of SUPPORTED_PROVIDER_ORDER) {
    if (existingSet.has(providerId)) continue;
    const isLocal = providerId === 'LOCAL_AUTH';
    const meta = PROVIDER_META[providerId];
    const defaultCfg = getDefaultConfigForProvider(providerId);
    const initialStatus: AuthProviderConfigStatus = isLocal
      ? 'LIVE_VERIFIED'
      : providerId === 'IIS_WINDOWS_AUTH' && process.platform !== 'win32'
      ? 'INFRASTRUCTURE_BLOCKED'
      : 'DISABLED';
    const initialDiag = isLocal
      ? 'Local salted scrypt authentication is active and verified.'
      : providerId === 'IIS_WINDOWS_AUTH' && process.platform !== 'win32'
      ? 'IIS Windows Authentication requires a Windows Server / IIS reverse-proxy host.'
      : 'Provider not yet configured.';

    await db.execute(
      `INSERT INTO auth_provider_configs (
         provider_id, display_name, enabled, is_default, config_status, config_json,
         secret_ref_id, last_validated_at, last_tested_at, last_live_verified_at,
         last_diagnostic_status, last_diagnostic_message, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        providerId,
        meta.displayName,
        isLocal ? 1 : 0,
        isLocal ? 1 : 0,
        initialStatus,
        JSON.stringify(defaultCfg),
        PROVIDER_SECRET_REF_MAP[providerId],
        isLocal ? nowIso : null,
        isLocal ? nowIso : null,
        isLocal ? nowIso : null,
        isLocal ? 'OK' : 'UNCONFIGURED',
        initialDiag,
        nowIso,
        nowIso,
      ]
    );
  }
}

export function validateProviderConfiguration(
  providerId: EnterpriseAuthProviderId,
  config: AnyAuthProviderConfig,
  options?: { hasSecretConfigured?: boolean }
): AuthValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (providerId === 'LOCAL_AUTH') {
    const c = config as LocalAuthProviderConfig;
    if (c.autoFallbackOnExternalFailure) {
      errors.push('Automatic fallback to Local Authentication on external IdP failure is prohibited.');
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  if (providerId === 'IIS_WINDOWS_AUTH') {
    const c = config as IisWindowsAuthProviderConfig;
    const headerName = String(c.identityHeaderName || '').trim().toLowerCase();
    if (!headerName || !/^[a-z0-9_-]{3,64}$/.test(headerName)) {
      errors.push('Valid trusted identity header name is required (e.g. x-iis-logon-user).');
    }
    const tokenHeader = String(c.proxyTokenHeaderName || '').trim().toLowerCase();
    if (!tokenHeader || !/^[a-z0-9_-]{3,64}$/.test(tokenHeader)) {
      errors.push('Valid trusted proxy authentication header name is required.');
    }
    if (c.proxyAuthMode !== 'shared_secret' && c.proxyAuthMode !== 'hmac_sha256') {
      errors.push('Proxy authentication mode must be shared_secret or hmac_sha256.');
    }
    if (!c.allowNamedPipeChannel && (!Array.isArray(c.trustedProxyIps) || c.trustedProxyIps.length === 0)) {
      errors.push('At least one trusted proxy IP address or IIS named-pipe channel must be configured.');
    }
    if (c.proxyAuthMode === 'shared_secret' && Array.isArray(c.trustedProxyIps)) {
      const loopbackSet = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
      const nonLoopback = c.trustedProxyIps.filter(
        (ip) => ip && !loopbackSet.has(String(ip).trim().toLowerCase())
      );
      if (nonLoopback.length > 0) {
        errors.push(
          `Shared-secret-only IIS proxy mode is restricted to local loopback/named-pipe transport. Switch to hmac_sha256 mode to trust non-loopback proxy IP(s): ${nonLoopback.join(', ')}.`
        );
      }
    }
    if (!options?.hasSecretConfigured) {
      errors.push(
        'A trusted IIS proxy shared secret must be saved in the Secret Vault to prevent spoofed identity headers.'
      );
    }
    if (!c.requireDomainQualification) {
      warnings.push('Requiring domain-qualified usernames (DOMAIN\\user or user@domain) is strongly recommended.');
    }
    if (process.platform !== 'win32') {
      warnings.push(
        'Current host OS is non-Windows (' +
          process.platform +
          '). Live IIS Windows Authentication requires Windows Server with IIS reverse-proxy deployment.'
      );
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  if (providerId === 'MICROSOFT_ENTRA_OIDC') {
    const c = config as EntraOidcProviderConfig;
    const tenantId = String(c.tenantId || '').trim();
    if (!tenantId) {
      errors.push('Microsoft Entra organizational Tenant ID (GUID) is required.');
    } else if (
      tenantId.toLowerCase() === 'common' ||
      tenantId.toLowerCase() === 'consumers' ||
      tenantId.toLowerCase() === 'organizations'
    ) {
      errors.push(
        'Generic multi-tenant endpoints (common/consumers/organizations) are rejected by default. Configure an explicit organizational Tenant ID GUID.'
      );
    } else if (!GUID_REGEX.test(tenantId)) {
      errors.push('Tenant ID must be a valid organizational UUID/GUID.');
    }

    if (Array.isArray(c.allowedTenantIds)) {
      for (const tid of c.allowedTenantIds) {
        if (tid && !GUID_REGEX.test(String(tid).trim())) {
          errors.push(`Invalid allowed tenant ID '${tid}'. Must be a valid GUID.`);
        }
      }
    }

    if (!String(c.clientId || '').trim()) {
      errors.push('Microsoft Entra Application (Client) ID is required.');
    }
    if (!String(c.redirectUri || '').trim() || !/^https?:\/\//i.test(c.redirectUri)) {
      errors.push('A valid Redirect URI is required.');
    }
    if (
      (c.clientAuthMethod === 'client_secret_post' || c.clientAuthMethod === 'client_secret_basic') &&
      !options?.hasSecretConfigured
    ) {
      errors.push('Client secret is required in the Secret Vault for confidential client authentication.');
    }
    if (!c.pkceEnabled) {
      warnings.push('PKCE (S256) is recommended for all Microsoft Entra ID Authorization Code flows.');
    }
    if (c.enableGroupRoleMapping) {
      warnings.push('Directory group-to-role mapping is active; ensure explicit RBAC delegation ceilings are reviewed.');
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  if (providerId === 'ADFS_OIDC') {
    const c = config as AdfsOidcProviderConfig;
    const fedUrl = String(c.federationServerUrl || '').trim();
    if (!fedUrl) {
      errors.push('Trusted AD FS Federation Server HTTPS URL is required (e.g. https://adfs.corp.example.com/adfs).');
    } else {
      try {
        const parsed = new URL(fedUrl);
        if (parsed.protocol !== 'https:') {
          errors.push('AD FS Federation Server URL must use HTTPS with valid TLS certificates.');
        }
      } catch {
        errors.push('AD FS Federation Server URL is not a valid URL.');
      }
    }

    if (!String(c.clientId || '').trim()) {
      errors.push('AD FS Application Group Client ID is required.');
    }
    if (!String(c.redirectUri || '').trim() || !/^https?:\/\//i.test(c.redirectUri)) {
      errors.push('A valid Redirect URI is required.');
    }
    if (
      (c.clientAuthMethod === 'client_secret_post' || c.clientAuthMethod === 'client_secret_basic') &&
      !options?.hasSecretConfigured
    ) {
      errors.push('Client secret is required in the Secret Vault for confidential AD FS Server Applications.');
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  return { valid: false, errors: ['Unsupported authentication provider.'], warnings: [] };
}

function parseProviderConfigJson(
  providerId: EnterpriseAuthProviderId,
  rawJson: string | null | undefined,
  requestOrigin?: string | null
): AnyAuthProviderConfig {
  const defaults = getDefaultConfigForProvider(providerId, requestOrigin);
  if (!rawJson) return defaults;
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object') return defaults;
    // Strip any accidental secret keys if ever passed
    const {
      clientSecret: _cs,
      client_secret: _cs2,
      proxySecret: _ps,
      proxy_secret: _ps2,
      password: _pw,
      ...safeParsed
    } = parsed as Record<string, any>;
    const merged = { ...defaults, ...safeParsed } as any;
    if (providerId === 'LOCAL_AUTH') {
      merged.autoFallbackOnExternalFailure = false;
    }
    return merged;
  } catch {
    return defaults;
  }
}

async function hasVaultSecret(secretRefId: string | null): Promise<boolean> {
  if (!secretRefId) return false;
  try {
    const svc = getSecretManagementService();
    const list = svc.listSecrets();
    const found = list.find((s) => s.id === secretRefId);
    return Boolean(found && found.hasSensitiveValues);
  } catch {
    return false;
  }
}

export async function getVaultProviderSecret(
  providerId: EnterpriseAuthProviderId
): Promise<string | null> {
  const secretRefId = PROVIDER_SECRET_REF_MAP[providerId];
  if (!secretRefId) return null;
  try {
    const svc = getSecretManagementService();
    const decrypted = await svc.getDecryptedSecretInternalAsync(secretRefId);
    if (!decrypted) return null;
    return decrypted.sensitiveValues.secret || decrypted.sensitiveValues.clientSecret || null;
  } catch {
    return null;
  }
}

export async function saveVaultProviderSecret(
  providerId: EnterpriseAuthProviderId,
  rawSecret: string,
  actor: string,
  metadata?: Record<string, string | number | boolean | null>
): Promise<string> {
  const secretRefId = PROVIDER_SECRET_REF_MAP[providerId];
  if (!secretRefId) {
    throw new HttpError(400, `Provider ${providerId} does not store an external vault secret.`);
  }
  const trimmed = String(rawSecret || '').trim();
  if (trimmed.length < 12) {
    throw new HttpError(400, 'Provider credential secret must be at least 12 characters long.');
  }
  const svc = getSecretManagementService();
  await svc.upsertSecret({
    id: secretRefId,
    name: `${PROVIDER_META[providerId].displayName} Secret`,
    category: providerId === 'IIS_WINDOWS_AUTH' ? 'ldap_ad' : 'api_key',
    description: `Encrypted Wave 4 authentication secret for ${PROVIDER_META[providerId].displayName}.`,
    metadata: {
      providerId,
      managedBy: 'enterprise_auth',
      ...(metadata || {}),
    },
    sensitiveValues: { secret: trimmed },
    actor,
  });
  return secretRefId;
}

function deriveInfrastructureNote(providerId: EnterpriseAuthProviderId): string | null {
  if (providerId === 'IIS_WINDOWS_AUTH' && process.platform !== 'win32') {
    return `Host OS is ${process.platform}. Live IIS reverse-proxy Kerberos/NTLM requires Windows Server with IIS; isolated proxy verification remains supported.`;
  }
  if (providerId === 'MICROSOFT_ENTRA_OIDC') {
    return 'Requires a registered Microsoft Entra ID Application with HTTPS outbound access to login.microsoftonline.com.';
  }
  if (providerId === 'ADFS_OIDC') {
    return 'Requires Windows Server 2016/2019/2022 AD FS Application Group over HTTPS with trusted enterprise TLS CA certificates.';
  }
  return null;
}

export async function listAuthProviderConfigs(
  db: IDatabaseProvider,
  requestOrigin?: string | null
): Promise<SanitizedAuthProviderRecord[]> {
  await ensureAuthProviderConfigsSeeded(db);
  const rows = await db.queryAll<any>('SELECT * FROM auth_provider_configs');
  const countRows = await db.queryAll<{ provider_id: string; cnt: number }>(
    `SELECT provider_id, COUNT(*) as cnt
     FROM user_external_identities
     WHERE status = 'ACTIVE'
     GROUP BY provider_id`
  );
  const countMap = new Map<string, number>(countRows.map((r) => [r.provider_id, Number(r.cnt || 0)]));
  const rowMap = new Map<string, any>(rows.map((r) => [r.provider_id, r]));

  const results: SanitizedAuthProviderRecord[] = [];
  for (const providerId of SUPPORTED_PROVIDER_ORDER) {
    const row = rowMap.get(providerId);
    const meta = PROVIDER_META[providerId];
    const secretRefId = row?.secret_ref_id ?? PROVIDER_SECRET_REF_MAP[providerId];
    const secretPresent = await hasVaultSecret(secretRefId);
    const config = parseProviderConfigJson(providerId, row?.config_json, requestOrigin);

    results.push({
      providerId,
      displayName: row?.display_name || meta.displayName,
      protocol: meta.protocol,
      enabled: Boolean(row?.enabled),
      isDefault: Boolean(row?.is_default),
      configStatus: (row?.config_status || 'DISABLED') as AuthProviderConfigStatus,
      config,
      secretRefId,
      hasSecretConfigured: secretPresent,
      lastValidatedAt: row?.last_validated_at ?? null,
      lastTestedAt: row?.last_tested_at ?? null,
      lastLiveVerifiedAt: row?.last_live_verified_at ?? null,
      lastDiagnosticStatus: row?.last_diagnostic_status ?? null,
      lastDiagnosticMessage: row?.last_diagnostic_message ?? null,
      updatedAt: row?.updated_at ?? new Date().toISOString(),
      updatedByUserId: row?.updated_by_user_id ? Number(row.updated_by_user_id) : null,
      linkedIdentityCount: countMap.get(providerId) ?? 0,
      infrastructureNote: deriveInfrastructureNote(providerId),
    });
  }
  return results;
}

export async function getAuthProviderConfig(
  db: IDatabaseProvider,
  providerId: EnterpriseAuthProviderId,
  requestOrigin?: string | null
): Promise<SanitizedAuthProviderRecord> {
  const all = await listAuthProviderConfigs(db, requestOrigin);
  const found = all.find((p) => p.providerId === providerId);
  if (!found) {
    throw new HttpError(404, `Authentication provider '${providerId}' not found.`);
  }
  return found;
}

/**
 * Returns ONLY sanitized, login-screen-safe provider options (zero secrets, zero internal server topology).
 */
export async function getPublicLoginProviders(
  db: IDatabaseProvider,
  requestOrigin?: string | null
): Promise<{
  providers: PublicAuthProviderOption[];
  emergencyLocalAdminAvailable: boolean;
}> {
  const all = await listAuthProviderConfigs(db, requestOrigin);
  const enabledProviders = all.filter((p) => p.enabled);

  const publicOptions: PublicAuthProviderOption[] = enabledProviders.map((p) => {
    let availableForSignIn = true;
    let availabilityMessage: string | null = null;

    if (p.providerId !== 'LOCAL_AUTH') {
      const validation = validateProviderConfiguration(p.providerId, p.config, {
        hasSecretConfigured: p.hasSecretConfigured,
      });
      if (!validation.valid) {
        availableForSignIn = false;
        availabilityMessage = 'Provider configuration is incomplete. Contact your administrator.';
      } else if (p.configStatus === 'UNAVAILABLE') {
        availableForSignIn = false;
        availabilityMessage = 'Identity provider is temporarily unavailable.';
      }
    }

    return {
      providerId: p.providerId,
      displayName: p.displayName,
      protocol: p.protocol,
      isDefault: p.isDefault,
      configStatus: p.configStatus,
      availableForSignIn,
      availabilityMessage,
    };
  });

  // Check if protected emergency local admin sign-in is configured & available when LOCAL_AUTH is disabled
  const localCfg = all.find((p) => p.providerId === 'LOCAL_AUTH');
  const localConfigObj = (localCfg?.config || {}) as LocalAuthProviderConfig;
  let emergencyLocalAdminAvailable = false;
  if (!localCfg?.enabled && localConfigObj.allowEmergencyAdminLogin !== false) {
    const emergencyCount = await db.queryOne<{ cnt: number }>(
      `SELECT COUNT(DISTINCT u.id) as cnt
       FROM users u
       JOIN rbac_user_role_assignments ura ON ura.user_id = u.id AND ura.is_active = 1
       JOIN rbac_roles r ON r.id = ura.role_id AND r.code = 'GLOBAL_ADMIN'
       WHERE u.is_active = 1 AND COALESCE(u.is_emergency_admin, 0) = 1`
    );
    emergencyLocalAdminAvailable = Number(emergencyCount?.cnt || 0) > 0;
  }

  return {
    providers: publicOptions,
    emergencyLocalAdminAvailable,
  };
}

/**
 * Verifies that disabling a provider (especially LOCAL_AUTH) cannot lock out every Global Administrator.
 */
export async function assertAdminLockoutProtection(
  db: IDatabaseProvider,
  proposedEnabledMap: Record<EnterpriseAuthProviderId, boolean>
): Promise<void> {
  const enabledIds = SUPPORTED_PROVIDER_ORDER.filter((id) => proposedEnabledMap[id]);
  if (enabledIds.length === 0) {
    throw new HttpError(
      400,
      'Administrator lockout protection: At least one authentication provider must remain enabled.'
    );
  }

  // If LOCAL_AUTH remains enabled, ensure at least one active GLOBAL_ADMIN has a valid scrypt password
  if (proposedEnabledMap.LOCAL_AUTH) {
    const localAdmins = await db.queryAll<{ id: number; password_hash: string }>(
      `SELECT DISTINCT u.id, u.password_hash
       FROM users u
       JOIN rbac_user_role_assignments ura ON ura.user_id = u.id AND ura.is_active = 1
       JOIN rbac_roles r ON r.id = ura.role_id AND r.code = 'GLOBAL_ADMIN'
       WHERE u.is_active = 1`
    );
    const viableLocalAdmin = localAdmins.some(
      (a) => classifyPasswordHashFormat(a.password_hash) === 'scrypt'
    );
    if (viableLocalAdmin) {
      return;
    }
  }

  // LOCAL_AUTH is being disabled (or has no valid scrypt admin):
  // Require BOTH:
  //  1) At least one enabled external provider is LIVE_VERIFIED and has an active linked GLOBAL_ADMIN.
  //  2) At least one active GLOBAL_ADMIN is designated as a protected emergency local admin (is_emergency_admin = 1)
  //     with a valid scrypt password, OR at least two independent live-verified external admin paths exist.
  const externalEnabled: EnterpriseAuthProviderId[] = enabledIds.filter(
    (id) => id !== 'LOCAL_AUTH'
  );
  if (externalEnabled.length === 0) {
    throw new HttpError(
      400,
      'Administrator lockout protection: Cannot disable Local Authentication without an enabled external identity provider.'
    );
  }

  const allConfigs = await listAuthProviderConfigs(db);
  const liveVerifiedExternals = allConfigs.filter(
    (c) => externalEnabled.includes(c.providerId) && c.configStatus === 'LIVE_VERIFIED'
  );

  if (liveVerifiedExternals.length === 0) {
    throw new HttpError(
      400,
      'Administrator lockout protection: External-only authentication requires at least one enabled external provider to be Live Authentication Verified before disabling Local Authentication.'
    );
  }

  const verifiedIds = liveVerifiedExternals.map((c) => c.providerId);
  const ph = verifiedIds.map(() => '?').join(',');
  const linkedGlobalAdmins = await db.queryOne<{ cnt: number }>(
    `SELECT COUNT(DISTINCT u.id) as cnt
     FROM users u
     JOIN rbac_user_role_assignments ura ON ura.user_id = u.id AND ura.is_active = 1
     JOIN rbac_roles r ON r.id = ura.role_id AND r.code = 'GLOBAL_ADMIN'
     JOIN user_external_identities uei ON uei.user_id = u.id AND uei.status = 'ACTIVE'
     WHERE u.is_active = 1 AND uei.provider_id IN (${ph})`,
    verifiedIds
  );

  if (Number(linkedGlobalAdmins?.cnt || 0) === 0) {
    throw new HttpError(
      400,
      'Administrator lockout protection: At least one active Global Administrator must have a linked external identity on a live-verified provider before disabling Local Authentication.'
    );
  }

  const emergencyAdmins = await db.queryAll<{ id: number; password_hash: string }>(
    `SELECT DISTINCT u.id, u.password_hash
     FROM users u
     JOIN rbac_user_role_assignments ura ON ura.user_id = u.id AND ura.is_active = 1
     JOIN rbac_roles r ON r.id = ura.role_id AND r.code = 'GLOBAL_ADMIN'
     WHERE u.is_active = 1 AND COALESCE(u.is_emergency_admin, 0) = 1`
  );
  const hasViableEmergencyAdmin = emergencyAdmins.some(
    (a) => classifyPasswordHashFormat(a.password_hash) === 'scrypt'
  );
  if (!hasViableEmergencyAdmin) {
    throw new HttpError(
      400,
      'Administrator lockout protection: Designate at least one active Global Administrator as a protected Local Emergency Administrator before disabling Local Authentication.'
    );
  }
}

export interface SaveAuthProviderInput {
  providerId: EnterpriseAuthProviderId;
  displayName?: string;
  enabled?: boolean;
  isDefault?: boolean;
  config?: Partial<AnyAuthProviderConfig>;
  /** Optional raw secret to store encrypted in Secret Vault (never written to DB config_json). */
  secretValue?: string | null;
  actorUserId: number;
  actorUsername: string;
  currentSessionId?: number | null;
  requestOrigin?: string | null;
}

export async function saveAuthProviderConfig(
  db: IDatabaseProvider,
  input: SaveAuthProviderInput
): Promise<{
  provider: SanitizedAuthProviderRecord;
  validation: AuthValidationResult;
  revokedSessionsCount: number;
}> {
  const { providerId, actorUserId, actorUsername } = input;
  if (!isSupportedProviderId(providerId)) {
    throw new HttpError(400, `Unsupported authentication provider '${providerId}'.`);
  }

  await ensureAuthProviderConfigsSeeded(db);
  const allBefore = await listAuthProviderConfigs(db, input.requestOrigin);
  const current = allBefore.find((p) => p.providerId === providerId)!;

  // Merge non-sensitive config fields safely
  const rawIncoming = (input.config || {}) as Record<string, any>;
  const {
    clientSecret: _cs,
    client_secret: _cs2,
    proxySecret: _ps,
    proxy_secret: _ps2,
    password: _pw,
    ...safeIncoming
  } = rawIncoming;

  const mergedConfig: any = {
    ...current.config,
    ...safeIncoming,
  };

  if (providerId === 'LOCAL_AUTH') {
    mergedConfig.autoFallbackOnExternalFailure = false;
  } else if (providerId === 'MICROSOFT_ENTRA_OIDC') {
    const tenantId = String(mergedConfig.tenantId || '').trim();
    mergedConfig.tenantId = tenantId;
    if (tenantId && !String(mergedConfig.issuerUrl || '').trim()) {
      mergedConfig.issuerUrl = `https://login.microsoftonline.com/${tenantId}/v2.0`;
    }
    if (mergedConfig.issuerUrl && !String(mergedConfig.discoveryUrl || '').trim()) {
      mergedConfig.discoveryUrl = `${String(mergedConfig.issuerUrl).replace(/\/+$/, '')}/.well-known/openid-configuration`;
    }
    if (!String(mergedConfig.redirectUri || '').trim()) {
      mergedConfig.redirectUri = getDefaultRedirectUri('MICROSOFT_ENTRA_OIDC', input.requestOrigin);
    }
  } else if (providerId === 'ADFS_OIDC') {
    const fedUrl = String(mergedConfig.federationServerUrl || '').trim().replace(/\/+$/, '');
    mergedConfig.federationServerUrl = fedUrl;
    if (fedUrl && !String(mergedConfig.issuerUrl || '').trim()) {
      mergedConfig.issuerUrl = fedUrl;
    }
    if (fedUrl && !String(mergedConfig.discoveryUrl || '').trim()) {
      mergedConfig.discoveryUrl = `${fedUrl}/.well-known/openid-configuration`;
    }
    if (!String(mergedConfig.redirectUri || '').trim()) {
      mergedConfig.redirectUri = getDefaultRedirectUri('ADFS_OIDC', input.requestOrigin);
    }
  }

  // Save secret into encrypted Secret Vault if provided
  let secretRefId = current.secretRefId ?? PROVIDER_SECRET_REF_MAP[providerId];
  let secretUpdated = false;
  if (typeof input.secretValue === 'string' && input.secretValue.trim().length > 0) {
    secretRefId = await saveVaultProviderSecret(providerId, input.secretValue.trim(), actorUsername, {
      updatedByUserId: actorUserId,
    });
    secretUpdated = true;
  }

  const hasSecret = secretUpdated ? true : await hasVaultSecret(secretRefId);
  const validation = validateProviderConfiguration(providerId, mergedConfig, {
    hasSecretConfigured: hasSecret,
  });

  const nextEnabled = input.enabled !== undefined ? Boolean(input.enabled) : current.enabled;
  const nextIsDefault = input.isDefault !== undefined ? Boolean(input.isDefault) : current.isDefault;

  // Enforce that enabling an external provider requires valid configuration
  if (nextEnabled && providerId !== 'LOCAL_AUTH' && !validation.valid) {
    throw new HttpError(
      400,
      `Cannot enable ${current.displayName} until configuration errors are resolved: ${validation.errors.join(' ')}`
    );
  }

  // Enforce lockout protection across all 4 providers
  const proposedEnabledMap = {} as Record<EnterpriseAuthProviderId, boolean>;
  for (const p of allBefore) {
    proposedEnabledMap[p.providerId] = p.providerId === providerId ? nextEnabled : p.enabled;
  }
  await assertAdminLockoutProtection(db, proposedEnabledMap);

  // Determine honest config status:
  // Saving configuration NEVER elevates an external provider to CONNECTION_TESTED or LIVE_VERIFIED!
  const configChanged =
    JSON.stringify(mergedConfig) !== JSON.stringify(current.config) || secretUpdated;
  const nowIso = new Date().toISOString();
  let nextStatus: AuthProviderConfigStatus = current.configStatus;
  let nextDiagnosticMessage = current.lastDiagnosticMessage;
  let nextDiagnosticStatus = current.lastDiagnosticStatus;

  if (providerId === 'LOCAL_AUTH') {
    nextStatus = nextEnabled ? 'LIVE_VERIFIED' : 'DISABLED';
    nextDiagnosticStatus = nextEnabled ? 'OK' : 'DISABLED';
    nextDiagnosticMessage = nextEnabled
      ? 'Local salted scrypt authentication is active.'
      : 'Local Authentication disabled for standard users; protected Emergency Administrator path remains active.';
  } else if (!nextEnabled && !validation.valid) {
    nextStatus =
      providerId === 'IIS_WINDOWS_AUTH' && process.platform !== 'win32'
        ? 'INFRASTRUCTURE_BLOCKED'
        : 'DISABLED';
    nextDiagnosticStatus = 'INVALID';
    nextDiagnosticMessage = validation.errors.join(' ');
  } else if (configChanged || current.configStatus === 'DISABLED' || current.configStatus === 'INFRASTRUCTURE_BLOCKED') {
    if (providerId === 'IIS_WINDOWS_AUTH' && process.platform !== 'win32') {
      nextStatus = validation.valid ? 'INFRASTRUCTURE_BLOCKED' : 'CONFIGURED';
      nextDiagnosticStatus = validation.valid ? 'INFRASTRUCTURE_BLOCKED' : 'INVALID';
      nextDiagnosticMessage = validation.valid
        ? 'Configuration validated; live IIS Windows Authentication requires a Windows Server IIS reverse-proxy host.'
        : validation.errors.join(' ');
    } else if (validation.valid) {
      nextStatus = 'VALIDATED';
      nextDiagnosticStatus = 'VALIDATED';
      nextDiagnosticMessage =
        'Configuration validated. Run discovery/connection test and complete a live sign-in to mark as Live Authentication Verified.';
    } else {
      nextStatus = 'CONFIGURED';
      nextDiagnosticStatus = 'INCOMPLETE';
      nextDiagnosticMessage = validation.errors.join(' ');
    }
  }

  let revokedSessionsCount = 0;
  const isDisabling = current.enabled && !nextEnabled;

  await db.withTransaction(async (tx) => {
    if (nextIsDefault && nextEnabled) {
      await tx.execute('UPDATE auth_provider_configs SET is_default = 0');
    }

    await tx.execute(
      `UPDATE auth_provider_configs
       SET display_name = ?,
           enabled = ?,
           is_default = ?,
           config_status = ?,
           config_json = ?,
           secret_ref_id = ?,
           last_validated_at = ?,
           last_tested_at = CASE WHEN ? = 1 THEN NULL ELSE last_tested_at END,
           last_live_verified_at = CASE WHEN ? = 1 AND provider_id != 'LOCAL_AUTH' THEN NULL ELSE last_live_verified_at END,
           last_diagnostic_status = ?,
           last_diagnostic_message = ?,
           updated_by_user_id = ?,
           updated_at = ?
       WHERE provider_id = ?`,
      [
        String(input.displayName || current.displayName).trim().slice(0, 140),
        nextEnabled ? 1 : 0,
        nextIsDefault && nextEnabled ? 1 : 0,
        nextStatus,
        JSON.stringify(mergedConfig),
        secretRefId,
        validation.valid ? nowIso : current.lastValidatedAt,
        configChanged ? 1 : 0,
        configChanged ? 1 : 0,
        nextDiagnosticStatus,
        nextDiagnosticMessage,
        actorUserId,
        nowIso,
        providerId,
      ]
    );

    if (isDisabling) {
      revokedSessionsCount = await revokeSessionsForAuthProvider(tx, providerId, {
        excludeSessionId: input.currentSessionId ?? null,
        preserveEmergencySessions: providerId === 'LOCAL_AUTH',
      });
    }

    await appendAuditLog(tx, {
      companyId: null,
      targetType: 'AUTH_PROVIDER',
      targetId: 0,
      eventType: isDisabling ? 'AUTH_PROVIDER_DISABLED' : 'AUTH_PROVIDER_UPDATED',
      actorUserId,
      occurredAt: nowIso,
      reason: `Updated authentication provider ${providerId} (enabled=${nextEnabled}, status=${nextStatus}, secretUpdated=${secretUpdated}, revokedSessions=${revokedSessionsCount})`,
    });
  });

  const updated = await getAuthProviderConfig(db, providerId, input.requestOrigin);
  return { provider: updated, validation, revokedSessionsCount };
}

export async function updateProviderStatusDiagnostic(
  db: IDatabaseProvider,
  providerId: EnterpriseAuthProviderId,
  update: {
    configStatus: AuthProviderConfigStatus;
    diagnosticStatus: string;
    diagnosticMessage: string;
    markTested?: boolean;
    markLiveVerified?: boolean;
  }
): Promise<void> {
  const nowIso = new Date().toISOString();
  await db.execute(
    `UPDATE auth_provider_configs
     SET config_status = ?,
         last_diagnostic_status = ?,
         last_diagnostic_message = ?,
         last_tested_at = CASE WHEN ? = 1 THEN ? ELSE last_tested_at END,
         last_live_verified_at = CASE WHEN ? = 1 THEN ? ELSE last_live_verified_at END,
         updated_at = ?
     WHERE provider_id = ?`,
    [
      update.configStatus,
      update.diagnosticStatus,
      update.diagnosticMessage.slice(0, 500),
      update.markTested ? 1 : 0,
      nowIso,
      update.markLiveVerified ? 1 : 0,
      nowIso,
      nowIso,
      providerId,
    ]
  );
}

/**
 * Designates or revokes the protected local emergency administrator flag on an active Global Administrator.
 * Protected emergency access STILL requires full scrypt password + lockout checks and NEVER grants
 * database-independent Recovery Console authority.
 */
export async function setEmergencyAdminFlag(
  db: IDatabaseProvider,
  params: {
    targetUserId: number;
    isEmergencyAdmin: boolean;
    actorUserId: number;
    actorUsername: string;
  }
): Promise<{ userId: number; username: string; isEmergencyAdmin: boolean }> {
  const target = await db.queryOne<{
    id: number;
    username: string;
    is_active: number;
    password_hash: string;
    is_emergency_admin: number;
  }>(
    'SELECT id, username, is_active, password_hash, is_emergency_admin FROM users WHERE id = ?',
    [params.targetUserId]
  );

  if (!target || !target.is_active) {
    throw new HttpError(404, 'Active target user account not found.');
  }

  const isGlobalAdminRow = await db.queryOne<{ cnt: number }>(
    `SELECT COUNT(*) as cnt
     FROM rbac_user_role_assignments ura
     JOIN rbac_roles r ON r.id = ura.role_id
     WHERE ura.user_id = ? AND ura.is_active = 1 AND r.code = 'GLOBAL_ADMIN'`,
    [params.targetUserId]
  );
  if (Number(isGlobalAdminRow?.cnt || 0) === 0) {
    throw new HttpError(
      400,
      'Only an active Global Administrator can be designated as a protected Local Emergency Administrator.'
    );
  }

  if (params.isEmergencyAdmin && classifyPasswordHashFormat(target.password_hash) !== 'scrypt') {
    throw new HttpError(
      400,
      'Target Global Administrator must have a valid local scrypt password set before being designated as an Emergency Administrator.'
    );
  }

  // Prevent removing the last emergency admin when LOCAL_AUTH is disabled
  if (!params.isEmergencyAdmin) {
    const localCfg = await getAuthProviderConfig(db, 'LOCAL_AUTH');
    if (!localCfg.enabled) {
      const otherEmergency = await db.queryOne<{ cnt: number }>(
        `SELECT COUNT(DISTINCT u.id) as cnt
         FROM users u
         JOIN rbac_user_role_assignments ura ON ura.user_id = u.id AND ura.is_active = 1
         JOIN rbac_roles r ON r.id = ura.role_id AND r.code = 'GLOBAL_ADMIN'
         WHERE u.is_active = 1 AND COALESCE(u.is_emergency_admin, 0) = 1 AND u.id != ?`,
        [params.targetUserId]
      );
      if (Number(otherEmergency?.cnt || 0) === 0) {
        throw new HttpError(
          400,
          'Cannot remove the last protected Local Emergency Administrator while Local Authentication is disabled.'
        );
      }
    }
  }

  const nowIso = new Date().toISOString();
  await db.withTransaction(async (tx) => {
    await tx.execute('UPDATE users SET is_emergency_admin = ?, updated_at = ? WHERE id = ?', [
      params.isEmergencyAdmin ? 1 : 0,
      nowIso,
      params.targetUserId,
    ]);
    await appendAuditLog(tx, {
      companyId: null,
      targetType: 'USER',
      targetId: params.targetUserId,
      eventType: params.isEmergencyAdmin ? 'EMERGENCY_ADMIN_DESIGNATED' : 'EMERGENCY_ADMIN_REVOKED',
      actorUserId: params.actorUserId,
      occurredAt: nowIso,
      reason: `${params.actorUsername} ${
        params.isEmergencyAdmin ? 'designated' : 'revoked'
      } protected Local Emergency Administrator flag for '${target.username}'.`,
    });
  });

  return {
    userId: target.id,
    username: target.username,
    isEmergencyAdmin: params.isEmergencyAdmin,
  };
}
