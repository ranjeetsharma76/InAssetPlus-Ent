/**
 * INDOZUKI Platform-Independent Master Key Protectors (RMK Custody Layer)
 *
 * Priority auto-detection:
 *  1. Azure Key Vault KMS (AZURE_KEY_VAULT_URL + AZURE_KEY_VAULT_KEY_NAME)
 *     - Managed Identity (App Service/Container Apps IDENTITY_ENDPOINT or VM/AKS IMDS) or Service Principal
 *     - Portable manifest-stored wrapped RMK (zero local RMK files; multi-instance & server-replacement ready)
 *  2. Orchestrator-Mounted Secret File (INDOZUKI_MASTER_KEY_FILE — Kubernetes/Docker/Vault Agent)
 *     - Portable manifest-stored wrapped RMK (zero local /etc or /tmp files)
 *  3. Orchestrator-Injected Master Key (INDOZUKI_MASTER_KEY — K8s/Cloud Run/systemd EnvironmentFile)
 *     - Portable manifest-stored wrapped RMK (zero local /etc or /tmp files)
 *  4. Windows Server DPAPI (win32 — native Crypt32 binding preferred, PowerShell fallback, automatic NTFS ACLs)
 *  5. Linux systemd-creds (bare-metal/VM systemd host ONLY with explicit persistent non-ephemeral INDOZUKI_KEYSTORE_DIR)
 *  6. Production Guard (NODE_ENV=production on Linux/containers without 1–5):
 *     - Fails safely via UnconfiguredProductionProtector (never silently generates ephemeral/host-bound keys)
 *  7. Development/Non-Production Persistent Keystore (NODE_ENV !== production ONLY):
 *     - Explicitly flagged productionGrade = false; uses persistent out-of-data workspace volume (never /etc or /tmp)
 *     - Container-recreation safe (never derives seal key from ephemeral hostname or empty /etc/machine-id)
 *
 * Plaintext Root Master Keys are NEVER written to disk alongside encrypted configuration.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import {
  DpapiBackend,
  DpapiScope,
  IMasterKeyProtector,
  ProtectorMetadataSnapshot,
  ProtectorType,
} from './types.ts';

const DPAPI_APP_ENTROPY = 'INDOZUKI-SECRET-MGMT-RMK-V2';
const WINDOWS_PRINCIPAL_REGEX = /^[a-zA-Z0-9._\\ -]{1,128}$/;

export class ProtectorPrerequisiteError extends Error {
  readonly code = 'PROTECTOR_PREREQUISITE_REQUIRED';
  constructor(message: string) {
    super(message);
    this.name = 'ProtectorPrerequisiteError';
  }
}

export interface CommandRunner {
  run(
    command: string,
    args: string[],
    options?: { input?: string | Buffer; timeoutMs?: number }
  ): { status: number; stdout: string; stderr: string };
}

export interface NativeDpapiBinding {
  protectData(data: Uint8Array, entropy: Uint8Array | null, scope: DpapiScope): Uint8Array;
  unprotectData(data: Uint8Array, entropy: Uint8Array | null, scope: DpapiScope): Uint8Array;
}

export type FetchLike = typeof fetch;

export const defaultCommandRunner: CommandRunner = {
  run(command, args, options) {
    const res = spawnSync(command, args, {
      input: options?.input,
      encoding: 'utf8',
      timeout: options?.timeoutMs ?? 15000,
      windowsHide: true,
    });
    return {
      status: res.status ?? (res.error ? 1 : 0),
      stdout: typeof res.stdout === 'string' ? res.stdout : '',
      stderr: typeof res.stderr === 'string' ? res.stderr : res.error?.message || '',
    };
  },
};

function ensureSecureDirectory(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Windows NTFS ignores POSIX chmod; ACLs enforced via icacls on Windows Server
  }
}

function writeFileAtomicallySecure(filePath: string, data: string | Buffer): void {
  ensureSecureDirectory(path.dirname(filePath));
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, data, { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on Windows
  }
}

/**
 * Returns true if the path resides in an ephemeral Linux/container location (/tmp, /var/tmp, /dev/shm, /etc)
 * that must NEVER be used for persistent key custody.
 */
export function isEphemeralKeystorePath(dirPath: string): boolean {
  if (process.platform === 'win32') return false;
  const normalized = path.resolve(dirPath);
  const tmpDir = path.resolve(os.tmpdir());
  const forbiddenPrefixes = ['/tmp', '/var/tmp', '/dev/shm', '/etc', tmpDir];
  return forbiddenPrefixes.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}${path.sep}`)
  );
}

/**
 * Detects containerised Linux runtimes (Docker, Kubernetes, Cloud Run, Azure Container Apps, Podman).
 */
export function isRunningInContainer(): boolean {
  if (process.platform !== 'linux') return false;
  if (
    process.env.KUBERNETES_SERVICE_HOST ||
    process.env.K_SERVICE ||
    process.env.CONTAINER_APP_NAME ||
    process.env.DOCKER_CONTAINER === 'true'
  ) {
    return true;
  }
  try {
    if (fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')) return true;
    if (fs.existsSync('/proc/1/cgroup')) {
      const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8');
      if (/docker|kubepods|containerd|crio|lxc/i.test(cgroup)) return true;
    }
  } catch {
    // Ignore restricted /proc access
  }
  return false;
}

/**
 * Resolves a persistent keystore directory strictly OUTSIDE the application data/ directory
 * and NEVER inside ephemeral /etc or /tmp paths.
 */
export function resolvePersistentKeystoreDir(opts?: {
  appDataDir?: string;
  explicitDir?: string;
  allowEphemeralForTesting?: boolean;
}): string {
  const normalizedAppData = opts?.appDataDir ? path.resolve(opts.appDataDir) : '';
  const explicitRaw = opts?.explicitDir || process.env.INDOZUKI_KEYSTORE_DIR;

  if (explicitRaw && explicitRaw.trim()) {
    const resolved = path.resolve(explicitRaw.trim());
    if (
      normalizedAppData &&
      (resolved === normalizedAppData || resolved.startsWith(`${normalizedAppData}${path.sep}`))
    ) {
      throw new Error(
        `Invalid keystore directory "${resolved}": key custody material must be stored strictly outside the application data directory.`
      );
    }
    if (!opts?.allowEphemeralForTesting && isEphemeralKeystorePath(resolved)) {
      throw new Error(
        `Refused ephemeral keystore path "${resolved}": /etc, /tmp, /var/tmp, and /dev/shm cannot be used for persistent key custody.`
      );
    }
    ensureSecureDirectory(resolved);
    return resolved;
  }

  if (process.platform === 'win32') {
    const programData = process.env.ProgramData || 'C:\\ProgramData';
    const winDir = path.join(programData, 'INDOZUKI', 'KeyStore');
    ensureSecureDirectory(winDir);
    return winDir;
  }

  // Non-Windows persistent out-of-data location (sibling to data/ on the persistent app volume, never /etc or /tmp)
  const persistentBase = normalizedAppData
    ? path.dirname(normalizedAppData)
    : path.resolve(process.cwd());
  const candidate = path.resolve(persistentBase, '.indozuki-keystore');

  if (
    normalizedAppData &&
    (candidate === normalizedAppData || candidate.startsWith(`${normalizedAppData}${path.sep}`))
  ) {
    throw new Error('Unable to resolve a persistent keystore directory outside the application data directory.');
  }
  if (!opts?.allowEphemeralForTesting && isEphemeralKeystorePath(candidate)) {
    throw new Error(
      `Refused ephemeral keystore path "${candidate}". Configure an external KMS (Azure Key Vault), orchestrator secret (INDOZUKI_MASTER_KEY_FILE), or a persistent non-ephemeral INDOZUKI_KEYSTORE_DIR.`
    );
  }

  ensureSecureDirectory(candidate);
  return candidate;
}

function tryLoadNativeDpapiBinding(): NativeDpapiBinding | null {
  if (process.platform !== 'win32') return null;
  try {
    const req = createRequire(import.meta.url);
    for (const pkgName of ['@primno/dpapi', 'win-dpapi']) {
      try {
        const mod = req(pkgName);
        const api = mod?.Dpapi || mod?.default || mod;
        if (typeof api?.protectData === 'function' && typeof api?.unprotectData === 'function') {
          return {
            protectData: (data, entropy, scope) =>
              api.protectData(Buffer.from(data), entropy ? Buffer.from(entropy) : null, scope),
            unprotectData: (data, entropy, scope) =>
              api.unprotectData(Buffer.from(data), entropy ? Buffer.from(entropy) : null, scope),
          };
        }
      } catch {
        // Optional native package not installed; try next candidate
      }
    }
  } catch {
    // Ignore dynamic require errors
  }
  return null;
}

function extractKeyVersionFromKid(kid?: string): string | undefined {
  if (!kid) return undefined;
  try {
    const u = new URL(kid);
    const parts = u.pathname.split('/').filter(Boolean);
    // Expected: /keys/<keyName>/<keyVersion>
    if (parts.length >= 3 && parts[0] === 'keys') {
      return parts[2];
    }
  } catch {
    // Ignore malformed URI
  }
  return undefined;
}

// ============================================================================
// 1. Azure Key Vault KMS Protector (Cloud / Multi-Instance / Managed Identity)
// ============================================================================

export interface AzureKeyVaultProtectorOptions {
  vaultUrl: string;
  keyName: string;
  keyVersion?: string;
  managedIdentityClientId?: string;
  fetchImpl?: FetchLike;
  env?: NodeJS.ProcessEnv;
}

export class AzureKeyVaultProtector implements IMasterKeyProtector {
  readonly type: ProtectorType = 'azure_key_vault';
  readonly displayName = 'Azure Key Vault (Managed Identity / External KMS)';
  readonly platform = 'cloud';
  readonly productionGrade = true;
  readonly portableWrappedRmk = true;
  readonly storageLocationLabel: string;
  readonly scopeDescription =
    'Hardware/cloud-backed KEK in Azure Key Vault (RSA-OAEP-256 wrapKey/unwrapKey) with portable manifest-stored wrapped RMK. Zero host-specific key files; supports Managed Identity, multi-instance sharing, and seamless server replacement.';

  private readonly vaultUrl: string;
  private readonly keyName: string;
  private readonly pinnedKeyVersion?: string;
  private readonly managedIdentityClientId?: string;
  private readonly apiVersion = '7.4';
  private readonly fetchImpl: FetchLike;
  private readonly env: NodeJS.ProcessEnv;

  private cachedToken: { token: string; expiresAtMs: number } | null = null;
  private lastObservedKeyVersion?: string;

  constructor(opts: AzureKeyVaultProtectorOptions) {
    const cleaned = opts.vaultUrl.trim().replace(/\/+$/, '');
    if (!/^https:\/\/[a-zA-Z0-9._-]+(:\d+)?$/.test(cleaned) && !opts.fetchImpl) {
      throw new Error('AZURE_KEY_VAULT_URL must be a valid HTTPS Azure Key Vault URI.');
    }
    this.vaultUrl = cleaned;
    this.keyName = opts.keyName.trim();
    this.pinnedKeyVersion = opts.keyVersion?.trim() || undefined;
    this.lastObservedKeyVersion = this.pinnedKeyVersion;
    this.env = opts.env || process.env;
    this.managedIdentityClientId =
      opts.managedIdentityClientId?.trim() || this.env.AZURE_CLIENT_ID?.trim() || undefined;
    this.fetchImpl = opts.fetchImpl || fetch;
    this.storageLocationLabel = `${this.vaultUrl}/keys/${this.keyName} (Portable Manifest)`;
  }

  invalidateCache(): void {
    this.cachedToken = null;
  }

  private async acquireAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.cachedToken && this.cachedToken.expiresAtMs > now + 120_000) {
      return this.cachedToken.token;
    }

    const tenantId = this.env.AZURE_TENANT_ID?.trim();
    const clientId = this.env.AZURE_CLIENT_ID?.trim();
    const clientSecret = this.env.AZURE_CLIENT_SECRET?.trim();

    // 1. Explicit Service Principal (when all three env vars are provided)
    if (tenantId && clientId && clientSecret) {
      const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;
      const body = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret,
        scope: 'https://vault.azure.net/.default',
      });
      const res = await this.fetchImpl(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
      if (!res.ok) {
        throw new Error(`Azure AD token request failed (${res.status}).`);
      }
      const data = (await res.json()) as { access_token?: string; expires_in?: number | string };
      if (!data.access_token) throw new Error('Azure AD response did not include access_token.');
      const ttlSec = Math.max(Number(data.expires_in || 300), 180);
      this.cachedToken = { token: data.access_token, expiresAtMs: now + ttlSec * 1000 };
      return data.access_token;
    }

    // 2. Azure App Service / Container Apps / Functions Managed Identity (IDENTITY_ENDPOINT / MSI_ENDPOINT)
    const identityEndpoint = this.env.IDENTITY_ENDPOINT?.trim() || this.env.MSI_ENDPOINT?.trim();
    const identityHeader = this.env.IDENTITY_HEADER?.trim() || this.env.MSI_SECRET?.trim();
    if (identityEndpoint && identityHeader) {
      const url = new URL(identityEndpoint);
      url.searchParams.set('api-version', '2019-08-01');
      url.searchParams.set('resource', 'https://vault.azure.net');
      if (this.managedIdentityClientId) {
        url.searchParams.set('client_id', this.managedIdentityClientId);
      }
      const headerKey = this.env.IDENTITY_HEADER ? 'X-IDENTITY-HEADER' : 'Secret';
      const res = await this.fetchImpl(url.toString(), {
        headers: { [headerKey]: identityHeader },
      });
      if (!res.ok) {
        throw new Error(`Azure Managed Identity endpoint token request failed (${res.status}).`);
      }
      const data = (await res.json()) as {
        access_token?: string;
        expires_on?: number | string;
        expires_in?: number | string;
      };
      if (!data.access_token) {
        throw new Error('Azure Managed Identity endpoint did not return an access_token.');
      }
      const expiresAtMs = data.expires_on
        ? Number(data.expires_on) * 1000
        : now + Math.max(Number(data.expires_in || 300), 180) * 1000;
      this.cachedToken = { token: data.access_token, expiresAtMs };
      return data.access_token;
    }

    // 3. Azure VM / AKS Managed Identity (IMDS)
    const imdsUrl = new URL('http://169.254.169.254/metadata/identity/oauth2/token');
    imdsUrl.searchParams.set('api-version', '2018-02-01');
    imdsUrl.searchParams.set('resource', 'https://vault.azure.net');
    if (this.managedIdentityClientId) {
      imdsUrl.searchParams.set('client_id', this.managedIdentityClientId);
    }
    const res = await this.fetchImpl(imdsUrl.toString(), { headers: { Metadata: 'true' } });
    if (!res.ok) {
      throw new Error(
        `Unable to obtain Azure Key Vault token via Managed Identity (${res.status}) and no Service Principal env vars are set.`
      );
    }
    const data = (await res.json()) as {
      access_token?: string;
      expires_on?: number | string;
      expires_in?: number | string;
    };
    if (!data.access_token) throw new Error('Azure IMDS did not return an access_token.');
    const expiresAtMs = data.expires_on
      ? Number(data.expires_on) * 1000
      : now + Math.max(Number(data.expires_in || 300), 180) * 1000;
    this.cachedToken = { token: data.access_token, expiresAtMs };
    return data.access_token;
  }

  private buildKeyEndpoint(action: 'wrapkey' | 'unwrapkey'): string {
    const verSegment = this.pinnedKeyVersion ? `/${encodeURIComponent(this.pinnedKeyVersion)}` : '';
    return `${this.vaultUrl}/keys/${encodeURIComponent(this.keyName)}${verSegment}/${action}?api-version=${this.apiVersion}`;
  }

  async sealRmk(
    rmkBytes: Buffer,
    rmkVersion: number
  ): Promise<{ sealedRef: string; metadata: Record<string, unknown> }> {
    const token = await this.acquireAccessToken();
    const res = await this.fetchImpl(this.buildKeyEndpoint('wrapkey'), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        alg: 'RSA-OAEP-256',
        value: rmkBytes.toString('base64url'),
      }),
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) this.invalidateCache();
      throw new Error(`Azure Key Vault wrapKey failed (${res.status}).`);
    }
    const payload = (await res.json()) as { kid: string; value: string };
    const keyVersion = extractKeyVersionFromKid(payload.kid) || this.pinnedKeyVersion;
    if (keyVersion) this.lastObservedKeyVersion = keyVersion;

    // Portable storage: wrapped RMK ciphertext is stored directly inside the keyring manifest
    // (protected by Azure Key Vault RSA-OAEP-256 KEK) — zero local host keystore files required!
    return {
      sealedRef: `akv-manifest://rmk-v${rmkVersion}`,
      metadata: {
        portable: true,
        rmkVersion,
        kid: payload.kid,
        keyVersion,
        vaultUrl: this.vaultUrl,
        keyName: this.keyName,
        alg: 'RSA-OAEP-256',
        wrappedValue: payload.value,
      },
    };
  }

  async unsealRmk(sealedRef: string, metadata?: Record<string, unknown>): Promise<Buffer> {
    let kid = typeof metadata?.kid === 'string' ? metadata.kid : undefined;
    let alg = typeof metadata?.alg === 'string' ? metadata.alg : 'RSA-OAEP-256';
    let wrappedValue = typeof metadata?.wrappedValue === 'string' ? metadata.wrappedValue : undefined;

    // Backwards-compatible fallback for legacy pre-Phase-1 local .akv.json file refs
    if (!wrappedValue && sealedRef && !sealedRef.startsWith('akv-manifest://')) {
      if (!fs.existsSync(sealedRef)) {
        throw new Error('Azure Key Vault wrapped RMK reference is missing from manifest and local keystore.');
      }
      const stored = JSON.parse(fs.readFileSync(sealedRef, 'utf8')) as {
        kid?: string;
        alg?: string;
        wrappedValue: string;
      };
      kid = stored.kid || kid;
      alg = stored.alg || alg;
      wrappedValue = stored.wrappedValue;
    }

    if (!wrappedValue) {
      throw new Error('Azure Key Vault wrapped RMK ciphertext is missing from keyring manifest.');
    }

    const token = await this.acquireAccessToken();
    const endpoint = kid
      ? `${kid.replace(/\/+$/, '')}/unwrapkey?api-version=${this.apiVersion}`
      : this.buildKeyEndpoint('unwrapkey');
    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        alg,
        value: wrappedValue,
      }),
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) this.invalidateCache();
      throw new Error(`Azure Key Vault unwrapKey failed (${res.status}).`);
    }
    const payload = (await res.json()) as { value: string };
    const observedVer = extractKeyVersionFromKid(kid);
    if (observedVer) this.lastObservedKeyVersion = observedVer;
    return Buffer.from(payload.value, 'base64url');
  }

  async hasSealedMaterial(sealedRef?: string, metadata?: Record<string, unknown>): Promise<boolean> {
    if (typeof metadata?.wrappedValue === 'string' && metadata.wrappedValue.length > 0) {
      return true;
    }
    return Boolean(sealedRef && !sealedRef.startsWith('akv-manifest://') && fs.existsSync(sealedRef));
  }

  describe(): ProtectorMetadataSnapshot {
    return {
      type: this.type,
      displayName: this.displayName,
      platform: this.platform,
      productionGrade: this.productionGrade,
      portableWrappedRmk: true,
      storageLocationLabel: this.storageLocationLabel,
      scopeDescription: this.scopeDescription,
      keyVaultUri: this.vaultUrl,
      keyVaultKeyName: this.keyName,
      keyVaultKeyVersion: this.lastObservedKeyVersion || this.pinnedKeyVersion,
    };
  }
}

// ============================================================================
// 2. Windows Server DPAPI Protector (Native Crypt32 Preferred + Auto NTFS ACL)
// ============================================================================

export class WindowsDpapiProtector implements IMasterKeyProtector {
  readonly type: ProtectorType = 'windows_dpapi';
  readonly displayName: string;
  readonly platform = 'win32';
  readonly productionGrade = true;
  readonly portableWrappedRmk = false;
  readonly storageLocationLabel: string;
  readonly scopeDescription: string;
  readonly dpapiScope: DpapiScope;
  readonly dpapiBackend: DpapiBackend;

  private readonly keystoreDir: string;
  private readonly runner: CommandRunner;
  private readonly nativeDpapi: NativeDpapiBinding | null;
  private readonly serviceIdentity: string;
  private readonly enforceAcls: boolean;
  private lastAclEnforced = false;

  constructor(opts?: {
    scope?: DpapiScope;
    keystoreDir?: string;
    runner?: CommandRunner;
    nativeDpapi?: NativeDpapiBinding | null;
    serviceIdentity?: string;
    enforceAcls?: boolean;
    allowEphemeralForTesting?: boolean;
  }) {
    const envScope =
      process.env.INDOZUKI_DPAPI_SCOPE === 'LocalMachine' ? 'LocalMachine' : 'CurrentUser';
    this.dpapiScope = opts?.scope || envScope;
    this.keystoreDir = opts?.keystoreDir
      ? path.resolve(opts.keystoreDir)
      : resolvePersistentKeystoreDir({ allowEphemeralForTesting: opts?.allowEphemeralForTesting });
    this.runner = opts?.runner || defaultCommandRunner;
    this.nativeDpapi = opts?.nativeDpapi !== undefined ? opts.nativeDpapi : tryLoadNativeDpapiBinding();
    this.dpapiBackend = this.nativeDpapi ? 'native_crypt32' : 'powershell_protected_data';

    const rawIdentity =
      opts?.serviceIdentity?.trim() ||
      process.env.INDOZUKI_WINDOWS_SERVICE_IDENTITY?.trim() ||
      os.userInfo().username;
    if (!WINDOWS_PRINCIPAL_REGEX.test(rawIdentity)) {
      throw new Error('Invalid Windows service identity format for NTFS ACL hardening.');
    }
    this.serviceIdentity = rawIdentity;
    this.enforceAcls = opts?.enforceAcls ?? process.platform === 'win32';

    this.displayName = `Windows DPAPI (${this.dpapiScope} Scope · ${
      this.dpapiBackend === 'native_crypt32' ? 'Native Crypt32' : 'ProtectedData'
    })`;
    this.storageLocationLabel = this.keystoreDir;
    this.scopeDescription =
      this.dpapiScope === 'CurrentUser'
        ? 'Bound to the dedicated Windows Service account DPAPI identity with automatic restrictive NTFS ACLs (SYSTEM + service identity only). Other local users cannot unwrap the Root Master Key; service-account changes or server replacement require a Protected Recovery Bundle.'
        : 'Bound to the Windows Server machine DPAPI key with automatic restrictive NTFS ACLs (SYSTEM + service identity only, Users/Everyone removed). Survives service-account credential resets on the same host; server replacement requires a Protected Recovery Bundle.';
  }

  private enforceWindowsKeystoreAcls(dirPath: string, filePath?: string): boolean {
    if (!this.enforceAcls) return false;

    const dirRes = this.runner.run('icacls', [
      dirPath,
      '/inheritance:r',
      '/grant:r',
      'SYSTEM:(OI)(CI)F',
      `${this.serviceIdentity}:(OI)(CI)F`,
      '/remove',
      'Users',
      'Everyone',
      'Authenticated Users',
      'BUILTIN\\Users',
    ]);
    if (dirRes.status !== 0) {
      throw new Error(
        `Failed to enforce restrictive NTFS ACLs on Windows keystore directory "${dirPath}": ${
          dirRes.stderr.trim() || 'icacls returned non-zero status'
        }`
      );
    }

    if (filePath) {
      const fileRes = this.runner.run('icacls', [
        filePath,
        '/inheritance:r',
        '/grant:r',
        'SYSTEM:F',
        `${this.serviceIdentity}:F`,
        '/remove',
        'Users',
        'Everyone',
        'Authenticated Users',
        'BUILTIN\\Users',
      ]);
      if (fileRes.status !== 0) {
        throw new Error(
          `Failed to enforce restrictive NTFS ACLs on sealed RMK file: ${
            fileRes.stderr.trim() || 'icacls returned non-zero status'
          }`
        );
      }
    }

    this.lastAclEnforced = true;
    return true;
  }

  private resolveEffectiveScope(metadata?: Record<string, unknown>): DpapiScope {
    const persisted = metadata?.dpapiScope;
    if (persisted === 'CurrentUser' || persisted === 'LocalMachine') {
      return persisted;
    }
    return this.dpapiScope;
  }

  async sealRmk(
    rmkBytes: Buffer,
    rmkVersion: number
  ): Promise<{ sealedRef: string; metadata: Record<string, unknown> }> {
    const blobFile = path.join(this.keystoreDir, `rmk-v${rmkVersion}.dpapi`);
    ensureSecureDirectory(this.keystoreDir);
    this.enforceWindowsKeystoreAcls(this.keystoreDir);

    let protectedB64: string;
    if (this.nativeDpapi) {
      const entropy = Buffer.from(DPAPI_APP_ENTROPY, 'utf8');
      const protectedBytes = this.nativeDpapi.protectData(rmkBytes, entropy, this.dpapiScope);
      protectedB64 = Buffer.from(protectedBytes).toString('base64');
    } else {
      // Fallback when no native DPAPI binding is installed: pass RMK strictly via stdin (never CLI args)
      const psScript = [
        'Add-Type -AssemblyName System.Security;',
        '$rawB64 = [Console]::In.ReadToEnd().Trim();',
        '$bytes = [Convert]::FromBase64String($rawB64);',
        `$entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_APP_ENTROPY}');`,
        `$scope = [System.Security.Cryptography.DataProtectionScope]::${this.dpapiScope};`,
        '$protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope);',
        '[Console]::Out.Write([Convert]::ToBase64String($protected));',
      ].join(' ');

      const res = this.runner.run(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { input: rmkBytes.toString('base64') }
      );

      if (res.status !== 0 || !res.stdout.trim()) {
        throw new Error(`Windows DPAPI Protect failed: ${res.stderr.trim() || 'non-zero exit code'}`);
      }
      protectedB64 = res.stdout.trim();
    }

    writeFileAtomicallySecure(blobFile, protectedB64);
    const aclEnforced = this.enforceWindowsKeystoreAcls(this.keystoreDir, blobFile);

    return {
      sealedRef: blobFile,
      metadata: {
        dpapiScope: this.dpapiScope,
        dpapiBackend: this.dpapiBackend,
        hostname: os.hostname(),
        serviceIdentity: this.serviceIdentity,
        aclEnforced,
        aclEnforcedAt: aclEnforced ? new Date().toISOString() : undefined,
      },
    };
  }

  async unsealRmk(sealedRef: string, metadata?: Record<string, unknown>): Promise<Buffer> {
    if (!fs.existsSync(sealedRef)) {
      throw new Error('Windows DPAPI sealed Root Master Key file is missing.');
    }
    // Always honor persisted scope recorded in keyring manifest so env drift cannot silently select wrong scope
    const effectiveScope = this.resolveEffectiveScope(metadata);
    const protectedB64 = fs.readFileSync(sealedRef, 'utf8').trim();

    if (this.nativeDpapi) {
      try {
        const entropy = Buffer.from(DPAPI_APP_ENTROPY, 'utf8');
        const plainBytes = this.nativeDpapi.unprotectData(
          Buffer.from(protectedB64, 'base64'),
          entropy,
          effectiveScope
        );
        return Buffer.from(plainBytes);
      } catch (err: any) {
        throw new Error(
          `Windows DPAPI native Unprotect failed (scope=${effectiveScope}; possible host change or service-account mismatch): ${
            err?.message || 'decryption rejected by DPAPI'
          }`
        );
      }
    }

    const psScript = [
      'Add-Type -AssemblyName System.Security;',
      '$encB64 = [Console]::In.ReadToEnd().Trim();',
      '$encBytes = [Convert]::FromBase64String($encB64);',
      `$entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_APP_ENTROPY}');`,
      `$scope = [System.Security.Cryptography.DataProtectionScope]::${effectiveScope};`,
      '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($encBytes, $entropy, $scope);',
      '[Console]::Out.Write([Convert]::ToBase64String($plain));',
    ].join(' ');

    const res = this.runner.run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { input: protectedB64 }
    );

    if (res.status !== 0 || !res.stdout.trim()) {
      throw new Error(
        `Windows DPAPI Unprotect failed (scope=${effectiveScope}; possible Windows host change or service-account mismatch): ${
          res.stderr.trim() || 'decryption rejected by DPAPI'
        }`
      );
    }

    return Buffer.from(res.stdout.trim(), 'base64');
  }

  async hasSealedMaterial(sealedRef?: string): Promise<boolean> {
    return Boolean(sealedRef && fs.existsSync(sealedRef));
  }

  describe(): ProtectorMetadataSnapshot {
    return {
      type: this.type,
      displayName: this.displayName,
      platform: this.platform,
      productionGrade: this.productionGrade,
      portableWrappedRmk: false,
      storageLocationLabel: this.storageLocationLabel,
      scopeDescription: this.scopeDescription,
      dpapiScope: this.dpapiScope,
      dpapiBackend: this.dpapiBackend,
      aclEnforced: this.lastAclEnforced || this.enforceAcls,
    };
  }
}

// ============================================================================
// 3. Orchestrator-Mounted Secret File Protector (Kubernetes / Docker / Vault Agent)
// ============================================================================

export class OrchestratorSecretFileProtector implements IMasterKeyProtector {
  readonly type: ProtectorType = 'orchestrator_secret_file';
  readonly displayName = 'Orchestrator Secret File (Kubernetes / Docker / Vault Agent)';
  readonly platform = process.platform;
  readonly productionGrade = true;
  readonly portableWrappedRmk = true;
  readonly storageLocationLabel: string;
  readonly scopeDescription =
    'Root Master Key is wrapped using an orchestrator-mounted secret file (e.g., Kubernetes CSI Secret / Docker Swarm / Vault Agent) and stored portably inside the keyring manifest. Zero local /etc or /tmp files; survives container recreation and scales across instances.';

  private readonly secretFilePath: string;
  private cachedSecretHash: string | null = null;

  constructor(opts: { secretFilePath: string }) {
    if (!opts.secretFilePath || !opts.secretFilePath.trim()) {
      throw new Error('INDOZUKI_MASTER_KEY_FILE must point to a mounted secret file.');
    }
    this.secretFilePath = path.resolve(opts.secretFilePath.trim());
    this.storageLocationLabel = `Mounted Secret File (${path.basename(this.secretFilePath)}) · Portable Manifest`;
  }

  invalidateCache(): void {
    this.cachedSecretHash = null;
  }

  private readOrchestratorSecret(): Buffer {
    if (!fs.existsSync(this.secretFilePath)) {
      throw new Error(
        `Configured orchestrator secret file "${this.secretFilePath}" is not present or inaccessible.`
      );
    }
    const raw = fs.readFileSync(this.secretFilePath, 'utf8').trim();
    if (raw.length < 24) {
      throw new Error('Orchestrator secret file content must be at least 24 characters long.');
    }
    this.cachedSecretHash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
    return Buffer.from(raw, 'utf8');
  }

  private deriveKek(salt: Buffer): Buffer {
    const ikm = this.readOrchestratorSecret();
    try {
      return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, 'indozuki-secret-file-kek-v2', 32));
    } finally {
      ikm.fill(0);
    }
  }

  async sealRmk(
    rmkBytes: Buffer,
    rmkVersion: number
  ): Promise<{ sealedRef: string; metadata: Record<string, unknown> }> {
    const salt = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const kek = this.deriveKek(salt);
    const aad = `indozuki-secret-file-rmk-v${rmkVersion}`;
    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
      cipher.setAAD(Buffer.from(aad, 'utf8'));
      const encrypted = Buffer.concat([cipher.update(rmkBytes), cipher.final()]);
      const authTag = cipher.getAuthTag();

      // Stored portably in keyring manifest — zero ephemeral /etc or /tmp files!
      return {
        sealedRef: `secret-file-manifest://rmk-v${rmkVersion}`,
        metadata: {
          portable: true,
          format: 'indozuki-secret-file-sealed-rmk-v2',
          rmkVersion,
          secretFileName: path.basename(this.secretFilePath),
          salt: salt.toString('base64'),
          iv: iv.toString('base64'),
          authTag: authTag.toString('base64'),
          ciphertext: encrypted.toString('base64'),
          aad,
        },
      };
    } finally {
      kek.fill(0);
    }
  }

  async unsealRmk(_sealedRef: string, metadata?: Record<string, unknown>): Promise<Buffer> {
    if (
      !metadata ||
      typeof metadata.salt !== 'string' ||
      typeof metadata.iv !== 'string' ||
      typeof metadata.authTag !== 'string' ||
      typeof metadata.ciphertext !== 'string' ||
      typeof metadata.aad !== 'string'
    ) {
      throw new Error('Portable wrapped RMK envelope is missing from keyring manifest.');
    }
    const salt = Buffer.from(metadata.salt, 'base64');
    const iv = Buffer.from(metadata.iv, 'base64');
    const authTag = Buffer.from(metadata.authTag, 'base64');
    const ciphertext = Buffer.from(metadata.ciphertext, 'base64');
    const kek = this.deriveKek(salt);
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', kek, iv);
      decipher.setAAD(Buffer.from(metadata.aad, 'utf8'));
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error(
        'Failed to unseal Root Master Key using orchestrator secret file (secret mismatch or tampered envelope).'
      );
    } finally {
      kek.fill(0);
    }
  }

  async hasSealedMaterial(_sealedRef?: string, metadata?: Record<string, unknown>): Promise<boolean> {
    return Boolean(typeof metadata?.ciphertext === 'string' && fs.existsSync(this.secretFilePath));
  }

  describe(): ProtectorMetadataSnapshot {
    return {
      type: this.type,
      displayName: this.displayName,
      platform: this.platform,
      productionGrade: this.productionGrade,
      portableWrappedRmk: true,
      storageLocationLabel: this.storageLocationLabel,
      scopeDescription: this.scopeDescription,
    };
  }
}

// ============================================================================
// 4. External Orchestrator-Injected Master Key Protector (Portable Manifest)
// ============================================================================

export class EnvInjectedMasterKeyProtector implements IMasterKeyProtector {
  readonly type: ProtectorType = 'env_injected_master_key';
  readonly displayName = 'External Injected Master Key (Orchestrator Secret)';
  readonly platform = process.platform;
  readonly productionGrade = true;
  readonly portableWrappedRmk = true;
  readonly storageLocationLabel = 'Process Environment (INDOZUKI_MASTER_KEY) · Portable Manifest';
  readonly scopeDescription =
    'Root Master Key is sealed via HKDF+AES-256-GCM using an orchestrator-injected secret held exclusively in process memory and stored portably inside the keyring manifest. Zero local /etc or /tmp files; survives container recreation.';

  private readonly masterSecret: string;

  constructor(opts: { masterSecret: string; keystoreDir?: string }) {
    if (!opts.masterSecret || opts.masterSecret.trim().length < 24) {
      throw new Error('INDOZUKI_MASTER_KEY must be at least 24 characters long.');
    }
    this.masterSecret = opts.masterSecret.trim();
  }

  private deriveKek(salt: Buffer): Buffer {
    return Buffer.from(
      crypto.hkdfSync('sha256', Buffer.from(this.masterSecret, 'utf8'), salt, 'indozuki-rmk-kek-v2', 32)
    );
  }

  async sealRmk(
    rmkBytes: Buffer,
    rmkVersion: number
  ): Promise<{ sealedRef: string; metadata: Record<string, unknown> }> {
    const salt = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const kek = this.deriveKek(salt);
    const aad = `indozuki-env-rmk-v${rmkVersion}`;
    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
      cipher.setAAD(Buffer.from(aad, 'utf8'));
      const encrypted = Buffer.concat([cipher.update(rmkBytes), cipher.final()]);
      const authTag = cipher.getAuthTag();

      // Portable manifest storage: zero dependency on ephemeral container /etc or /tmp directories!
      return {
        sealedRef: `env-manifest://rmk-v${rmkVersion}`,
        metadata: {
          portable: true,
          envVar: 'INDOZUKI_MASTER_KEY',
          format: 'indozuki-env-sealed-rmk',
          rmkVersion,
          salt: salt.toString('base64'),
          iv: iv.toString('base64'),
          authTag: authTag.toString('base64'),
          ciphertext: encrypted.toString('base64'),
          aad,
        },
      };
    } finally {
      kek.fill(0);
    }
  }

  async unsealRmk(sealedRef: string, metadata?: Record<string, unknown>): Promise<Buffer> {
    let payload: Record<string, any> | null = null;
    if (
      metadata &&
      typeof metadata.salt === 'string' &&
      typeof metadata.iv === 'string' &&
      typeof metadata.authTag === 'string' &&
      typeof metadata.ciphertext === 'string' &&
      typeof metadata.aad === 'string'
    ) {
      payload = metadata;
    } else if (sealedRef && !sealedRef.startsWith('env-manifest://') && fs.existsSync(sealedRef)) {
      // Backwards-compatible fallback for older file-backed sealed envelopes
      payload = JSON.parse(fs.readFileSync(sealedRef, 'utf8'));
    }

    if (!payload) {
      throw new Error('Sealed RMK envelope is missing from keyring manifest.');
    }

    const salt = Buffer.from(payload.salt, 'base64');
    const iv = Buffer.from(payload.iv, 'base64');
    const authTag = Buffer.from(payload.authTag, 'base64');
    const ciphertext = Buffer.from(payload.ciphertext, 'base64');
    const kek = this.deriveKek(salt);
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', kek, iv);
      decipher.setAAD(Buffer.from(payload.aad, 'utf8'));
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error(
        'Failed to unseal Root Master Key using INDOZUKI_MASTER_KEY (key mismatch or tampered envelope).'
      );
    } finally {
      kek.fill(0);
    }
  }

  async hasSealedMaterial(sealedRef?: string, metadata?: Record<string, unknown>): Promise<boolean> {
    if (typeof metadata?.ciphertext === 'string' && metadata.ciphertext.length > 0) return true;
    return Boolean(sealedRef && !sealedRef.startsWith('env-manifest://') && fs.existsSync(sealedRef));
  }

  describe(): ProtectorMetadataSnapshot {
    return {
      type: this.type,
      displayName: this.displayName,
      platform: this.platform,
      productionGrade: this.productionGrade,
      portableWrappedRmk: true,
      storageLocationLabel: this.storageLocationLabel,
      scopeDescription: this.scopeDescription,
    };
  }
}

// ============================================================================
// 5. Linux systemd-creds Protector (Bare-Metal / VM systemd Hosts ONLY)
// ============================================================================

export class LinuxSystemdCredsProtector implements IMasterKeyProtector {
  readonly type: ProtectorType = 'linux_systemd_creds';
  readonly displayName = 'Linux systemd-creds (Host/TPM2 Sealed)';
  readonly platform = 'linux';
  readonly productionGrade = true;
  readonly portableWrappedRmk = false;
  readonly storageLocationLabel: string;
  readonly scopeDescription =
    'Root Master Key sealed via Linux systemd-creds using host/TPM2 credential key stored on an explicitly configured persistent non-ephemeral directory outside the application data directory.';

  private readonly keystoreDir: string;
  private readonly runner: CommandRunner;

  constructor(opts?: {
    keystoreDir?: string;
    appDataDir?: string;
    runner?: CommandRunner;
    allowEphemeralForTesting?: boolean;
  }) {
    this.keystoreDir = resolvePersistentKeystoreDir({
      appDataDir: opts?.appDataDir,
      explicitDir: opts?.keystoreDir,
      allowEphemeralForTesting: opts?.allowEphemeralForTesting,
    });
    this.runner = opts?.runner || defaultCommandRunner;
    this.storageLocationLabel = this.keystoreDir;
  }

  static isAvailable(runner: CommandRunner = defaultCommandRunner): boolean {
    if (process.platform !== 'linux') return false;
    if (isRunningInContainer()) return false;
    const probe = runner.run('systemd-creds', ['has-tpm2', '--quiet']);
    if (probe.status === 0) return true;
    const encProbe = runner.run('systemd-creds', ['encrypt', '--name=indozuki-probe', '-', '-'], {
      input: 'probe',
      timeoutMs: 3000,
    });
    return encProbe.status === 0 && encProbe.stdout.length > 0;
  }

  async sealRmk(
    rmkBytes: Buffer,
    rmkVersion: number
  ): Promise<{ sealedRef: string; metadata: Record<string, unknown> }> {
    const outPath = path.join(this.keystoreDir, `rmk-v${rmkVersion}.cred`);
    ensureSecureDirectory(this.keystoreDir);
    const credName = `indozuki-rmk-v${rmkVersion}`;
    const res = this.runner.run(
      'systemd-creds',
      ['encrypt', `--name=${credName}`, '-', outPath],
      { input: rmkBytes.toString('base64') }
    );
    if (res.status !== 0) {
      throw new Error(`systemd-creds encrypt failed: ${res.stderr.trim()}`);
    }
    try {
      fs.chmodSync(outPath, 0o600);
    } catch {
      // ignore
    }
    return { sealedRef: outPath, metadata: { credName, keystoreDir: this.keystoreDir } };
  }

  async unsealRmk(sealedRef: string, metadata?: Record<string, unknown>): Promise<Buffer> {
    if (!fs.existsSync(sealedRef)) {
      throw new Error('systemd-creds sealed RMK file is missing.');
    }
    const credName = typeof metadata?.credName === 'string' ? metadata.credName : undefined;
    const args = credName ? ['decrypt', `--name=${credName}`, sealedRef, '-'] : ['decrypt', sealedRef, '-'];
    const res = this.runner.run('systemd-creds', args);
    if (res.status !== 0 || !res.stdout.trim()) {
      throw new Error(`systemd-creds decrypt failed: ${res.stderr.trim()}`);
    }
    return Buffer.from(res.stdout.trim(), 'base64');
  }

  async hasSealedMaterial(sealedRef?: string): Promise<boolean> {
    return Boolean(sealedRef && fs.existsSync(sealedRef));
  }

  describe(): ProtectorMetadataSnapshot {
    return {
      type: this.type,
      displayName: this.displayName,
      platform: this.platform,
      productionGrade: this.productionGrade,
      portableWrappedRmk: false,
      storageLocationLabel: this.storageLocationLabel,
      scopeDescription: this.scopeDescription,
    };
  }
}

// ============================================================================
// 6. Fail-Safe Production Prerequisite Guard (Linux / Containers)
// ============================================================================

export class UnconfiguredProductionProtector implements IMasterKeyProtector {
  readonly type: ProtectorType = 'unconfigured_production';
  readonly displayName = 'Production Key Protector Not Configured (Fail-Safe Guard)';
  readonly platform = process.platform;
  readonly productionGrade = false;
  readonly portableWrappedRmk = false;
  readonly prerequisiteMissing = true;
  readonly storageLocationLabel = 'Blocked — No Production KMS / Orchestrator Secret Configured';
  readonly scopeDescription =
    'Production Linux/container deployments require an external KMS (Azure Key Vault via Managed Identity) or an orchestrator-managed secret (INDOZUKI_MASTER_KEY_FILE or INDOZUKI_MASTER_KEY). Software-sealed host keys and ephemeral /etc or /tmp paths are disabled in production to prevent unrecoverable key loss after container recreation.';

  readonly prerequisiteInstructions: string;

  constructor(reason?: string) {
    this.prerequisiteInstructions =
      reason ||
      'Configure one of the supported production protectors: (1) Azure Key Vault KMS (AZURE_KEY_VAULT_URL + AZURE_KEY_VAULT_KEY_NAME with Managed Identity), (2) Orchestrator-mounted secret file (INDOZUKI_MASTER_KEY_FILE, e.g., Kubernetes CSI / Docker Secrets / Vault Agent), (3) Orchestrator-injected secret (INDOZUKI_MASTER_KEY), or (4) Windows Server DPAPI on Windows deployments.';
  }

  async sealRmk(): Promise<{ sealedRef: string; metadata: Record<string, unknown> }> {
    throw new ProtectorPrerequisiteError(
      `Cannot provision or seal Root Master Key in production without a configured production key protector. ${this.prerequisiteInstructions}`
    );
  }

  async unsealRmk(): Promise<Buffer> {
    throw new ProtectorPrerequisiteError(
      `Cannot unseal Root Master Key in production without a configured production key protector. ${this.prerequisiteInstructions}`
    );
  }

  async hasSealedMaterial(): Promise<boolean> {
    return false;
  }

  describe(): ProtectorMetadataSnapshot {
    return {
      type: this.type,
      displayName: this.displayName,
      platform: this.platform,
      productionGrade: false,
      portableWrappedRmk: false,
      prerequisiteMissing: true,
      prerequisiteInstructions: this.prerequisiteInstructions,
      storageLocationLabel: this.storageLocationLabel,
      scopeDescription: this.scopeDescription,
    };
  }
}

// ============================================================================
// 7. Linux Local Persistent Keystore (Development / Non-Production ONLY)
// ============================================================================

export class LinuxOsKeystoreProtector implements IMasterKeyProtector {
  readonly type: ProtectorType = 'linux_os_keystore';
  readonly displayName = 'Linux Local Persistent Keystore (Development / Non-Production Only)';
  readonly platform = process.platform;
  /** Strictly false: local software sealing is NOT production-grade key custody. */
  readonly productionGrade = false;
  readonly portableWrappedRmk = false;
  readonly storageLocationLabel: string;
  readonly scopeDescription =
    'Non-production persistent software keystore stored outside data/ (0700/0600, never /etc or /tmp) using a persistent 256-bit custody anchor that survives container restarts and recreations. Not production-grade — configure Azure Key Vault or an orchestrator secret for production deployments.';

  private readonly keystoreDir: string;
  private readonly hostIdentityOverride?: string;

  constructor(opts?: {
    keystoreDir?: string;
    appDataDir?: string;
    hostIdentityOverride?: string;
    allowEphemeralForTesting?: boolean;
  }) {
    this.keystoreDir = resolvePersistentKeystoreDir({
      appDataDir: opts?.appDataDir,
      explicitDir: opts?.keystoreDir,
      allowEphemeralForTesting: opts?.allowEphemeralForTesting,
    });
    this.hostIdentityOverride = opts?.hostIdentityOverride;
    this.storageLocationLabel = `${this.keystoreDir} (Non-Production Persistent)`;
  }

  private getOrCreateCustodyAnchor(allowCreate: boolean): Buffer {
    // Support reading legacy .host-seal.anchor if migrating an existing test dir; write .custody-seal.anchor
    const primaryPath = path.join(this.keystoreDir, '.custody-seal.anchor');
    const legacyPath = path.join(this.keystoreDir, '.host-seal.anchor');
    if (fs.existsSync(primaryPath)) {
      return Buffer.from(fs.readFileSync(primaryPath, 'utf8').trim(), 'base64');
    }
    if (fs.existsSync(legacyPath)) {
      return Buffer.from(fs.readFileSync(legacyPath, 'utf8').trim(), 'base64');
    }
    if (!allowCreate) {
      throw new Error('Persistent local keystore custody anchor is missing; Root Master Key cannot be unsealed.');
    }
    const anchor = crypto.randomBytes(32);
    writeFileAtomicallySecure(primaryPath, anchor.toString('base64'));
    return anchor;
  }

  private deriveSealKey(salt: Buffer, allowCreateAnchor: boolean, bindMode: 'anchor_v3' | 'host_v2'): Buffer {
    const anchor = this.getOrCreateCustodyAnchor(allowCreateAnchor);
    if (bindMode === 'host_v2' && this.hostIdentityOverride) {
      const ikm = Buffer.concat([Buffer.from(this.hostIdentityOverride, 'utf8'), anchor]);
      try {
        return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, 'indozuki-linux-host-seal-v2', 32));
      } finally {
        ikm.fill(0);
        anchor.fill(0);
      }
    }
    // Container-recreation-safe persistent anchor derivation (does NOT bind to ephemeral hostname or empty /etc/machine-id)
    try {
      return Buffer.from(
        crypto.hkdfSync('sha256', anchor, salt, 'indozuki-persistent-dev-keystore-v3', 32)
      );
    } finally {
      anchor.fill(0);
    }
  }

  async sealRmk(
    rmkBytes: Buffer,
    rmkVersion: number
  ): Promise<{ sealedRef: string; metadata: Record<string, unknown> }> {
    ensureSecureDirectory(this.keystoreDir);
    const salt = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const bindMode: 'anchor_v3' | 'host_v2' = this.hostIdentityOverride ? 'host_v2' : 'anchor_v3';
    const sealKey = this.deriveSealKey(salt, true, bindMode);
    const aad = `indozuki-os-keystore-rmk-v${rmkVersion}`;
    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', sealKey, iv);
      cipher.setAAD(Buffer.from(aad, 'utf8'));
      const ciphertext = Buffer.concat([cipher.update(rmkBytes), cipher.final()]);
      const authTag = cipher.getAuthTag();

      const sealedPath = path.join(this.keystoreDir, `rmk-v${rmkVersion}.sealed.json`);
      writeFileAtomicallySecure(
        sealedPath,
        JSON.stringify(
          {
            format: 'indozuki-os-sealed-rmk-v3',
            bindMode,
            rmkVersion,
            salt: salt.toString('base64'),
            iv: iv.toString('base64'),
            authTag: authTag.toString('base64'),
            ciphertext: ciphertext.toString('base64'),
            aad,
          },
          null,
          2
        )
      );

      return {
        sealedRef: sealedPath,
        metadata: {
          bindMode,
          containerRecreationSafe: bindMode === 'anchor_v3',
          keystoreDir: this.keystoreDir,
          nonProductionOnly: true,
        },
      };
    } finally {
      sealKey.fill(0);
    }
  }

  async unsealRmk(sealedRef: string): Promise<Buffer> {
    if (!fs.existsSync(sealedRef)) {
      throw new Error('Persistent local keystore sealed Root Master Key file is missing.');
    }
    const raw = JSON.parse(fs.readFileSync(sealedRef, 'utf8'));
    const salt = Buffer.from(raw.salt, 'base64');
    const iv = Buffer.from(raw.iv, 'base64');
    const authTag = Buffer.from(raw.authTag, 'base64');
    const ciphertext = Buffer.from(raw.ciphertext, 'base64');
    const bindMode: 'anchor_v3' | 'host_v2' =
      raw.bindMode === 'host_v2' || raw.format === 'indozuki-os-sealed-rmk-v2'
        ? 'host_v2'
        : 'anchor_v3';
    const sealKey = this.deriveSealKey(salt, false, bindMode);
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', sealKey, iv);
      decipher.setAAD(Buffer.from(raw.aad, 'utf8'));
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error(
        'Failed to unseal Root Master Key from local persistent keystore (missing custody anchor or tampered key material).'
      );
    } finally {
      sealKey.fill(0);
    }
  }

  async hasSealedMaterial(sealedRef?: string): Promise<boolean> {
    return Boolean(sealedRef && fs.existsSync(sealedRef));
  }

  describe(): ProtectorMetadataSnapshot {
    return {
      type: this.type,
      displayName: this.displayName,
      platform: this.platform,
      productionGrade: false,
      portableWrappedRmk: false,
      storageLocationLabel: this.storageLocationLabel,
      scopeDescription: this.scopeDescription,
    };
  }
}

// ============================================================================
// Auto-Detection Policy (Production-Safe, Zero Silent Ephemeral Fallback)
// ============================================================================

export function resolveAutoProtector(opts?: {
  appDataDir?: string;
  keystoreDir?: string;
  forcePlatform?: NodeJS.Platform;
  runner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  allowEphemeralForTesting?: boolean;
}): IMasterKeyProtector {
  const env = opts?.env || process.env;

  // 1. Explicit Cloud KMS (Azure Key Vault — Managed Identity or Service Principal)
  if (env.AZURE_KEY_VAULT_URL?.trim() && env.AZURE_KEY_VAULT_KEY_NAME?.trim()) {
    return new AzureKeyVaultProtector({
      vaultUrl: env.AZURE_KEY_VAULT_URL,
      keyName: env.AZURE_KEY_VAULT_KEY_NAME,
      keyVersion: env.AZURE_KEY_VAULT_KEY_VERSION || undefined,
      env,
    });
  }

  // 2. Orchestrator-Mounted Secret File (Kubernetes CSI / Docker Secrets / Vault Agent)
  if (env.INDOZUKI_MASTER_KEY_FILE?.trim()) {
    return new OrchestratorSecretFileProtector({
      secretFilePath: env.INDOZUKI_MASTER_KEY_FILE,
    });
  }

  // 3. Explicit Orchestrator-Injected Master Key (Kubernetes / Cloud Run / systemd EnvironmentFile)
  if (env.INDOZUKI_MASTER_KEY && env.INDOZUKI_MASTER_KEY.trim().length >= 24) {
    return new EnvInjectedMasterKeyProtector({
      masterSecret: env.INDOZUKI_MASTER_KEY,
    });
  }

  const platform = opts?.forcePlatform || process.platform;

  // 4. Windows Server DPAPI (dedicated service identity + automatic NTFS ACLs)
  if (platform === 'win32') {
    return new WindowsDpapiProtector({
      keystoreDir: opts?.keystoreDir,
      runner: opts?.runner,
      allowEphemeralForTesting: opts?.allowEphemeralForTesting,
    });
  }

  // 5. Bare-Metal / VM Linux systemd-creds ONLY when explicit persistent non-ephemeral INDOZUKI_KEYSTORE_DIR is provided
  const explicitKeystore = opts?.keystoreDir || env.INDOZUKI_KEYSTORE_DIR;
  if (
    platform === 'linux' &&
    explicitKeystore &&
    !isEphemeralKeystorePath(explicitKeystore) &&
    LinuxSystemdCredsProtector.isAvailable(opts?.runner)
  ) {
    return new LinuxSystemdCredsProtector({
      keystoreDir: explicitKeystore,
      appDataDir: opts?.appDataDir,
      runner: opts?.runner,
      allowEphemeralForTesting: opts?.allowEphemeralForTesting,
    });
  }

  // 6. Production Linux / Container Fail-Safe Guard:
  //    NEVER silently fall back to local software sealing or ephemeral /etc or /tmp paths in production!
  const isProd =
    env.NODE_ENV === 'production' || env.INDOZUKI_REQUIRE_PRODUCTION_PROTECTOR === 'true';
  if (isProd) {
    return new UnconfiguredProductionProtector();
  }

  // 7. Development / Non-Production Persistent Keystore (strictly outside data/, never /etc or /tmp, productionGrade=false)
  return new LinuxOsKeystoreProtector({
    keystoreDir: opts?.keystoreDir,
    appDataDir: opts?.appDataDir,
    allowEphemeralForTesting: opts?.allowEphemeralForTesting,
  });
}
