/**
 * INDOZUKI – Enterprise Secret Management Service (Tableau-Inspired Two-Level Key Hierarchy)
 *
 * Hierarchy:
 *   Platform Protector (Azure Key Vault / Windows DPAPI / Linux OS Keystore / Env Key)
 *     └─ protects ─▶ Root Master Key (RMK, 256-bit CSPRNG, versioned, stored outside data/)
 *                      └─ wraps (AES-256-GCM + AAD) ─▶ Data Encryption Keys (DEK v1..vN, 256-bit CSPRNG)
 *                                                        └─ encrypts (AES-256-GCM + AAD) ─▶ Centralized Vault Secrets
 *
 * Critical Guarantees:
 *   • Automatic first-boot key provisioning with zero manual key creation.
 *   • Strict fail-closed behavior: NEVER silently regenerates an existing key when unseal/decrypt fails.
 *   • Zero plaintext secret values or raw key bytes written to disk, logs, or API responses.
 *   • Non-destructive automatic migration & parity verification from legacy INASSET_CONFIG_KEY vault.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DB_DIR } from '../database/paths.ts';
import { ProtectorPrerequisiteError, resolveAutoProtector } from './protectors.ts';
import {
  AesGcmEnvelope,
  DecryptedSecretPayload,
  DekKeyRecord,
  EncryptedSecretRecord,
  IMasterKeyProtector,
  KeyAuditAction,
  KeyAuditEvent,
  KeyringManifest,
  LegacyMigrationRecord,
  ProtectedRecoveryBundle,
  ProvisioningStatus,
  RecoveryReadiness,
  RecoveryValidationResult,
  SanitizedSecretSummary,
  SecretCategory,
  SecretManagementStatus,
  SecretVaultFile,
  SelfTestResult,
  VaultHealthState,
} from './types.ts';

const CANARY_PLAINTEXT = 'INDOZUKI-VAULT-INTEGRITY-CANARY-V2';
const LEGACY_SCRYPT_SALT = 'inasset-db-vault-v1';
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keyLength: 32 as const };
const MAX_AUDIT_ENTRIES = 1000;

export const SYSTEM_SECRET_IDS = {
  PRIMARY_MSSQL_PROFILE: 'db.mssql.primary',
  AUDIT_LEDGER_HMAC_KEY: 'audit.ledger.checkpoint_hmac_key',
  AUTOMATION_INTEGRATION_KEY: 'automation.integration.credential_key',
  MFA_TOTP_ENCRYPTION_KEY: 'auth.mfa.totp_encryption_key',
} as const;

export interface SecretManagementServiceOptions {
  dataDir?: string;
  keystoreDir?: string;
  protector?: IMasterKeyProtector;
  legacyRuntimeConfigPath?: string;
  legacyKeyfilePath?: string;
  legacyEnvKeyOverride?: string;
  allowNewProductionInstall?: boolean;
}

export class VaultLockedError extends Error {
  readonly code = 'VAULT_LOCKED_RECOVERY_REQUIRED';
  constructor(message: string) {
    super(message);
    this.name = 'VaultLockedError';
  }
}

function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function computeKeyFingerprint(keyBytes: Buffer): string {
  return sha256Hex(keyBytes).slice(0, 16).toUpperCase();
}

function aesGcmEncrypt(key: Buffer, plaintext: Buffer, aad: string): AesGcmEnvelope {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    aad,
  };
}

function aesGcmDecrypt(key: Buffer, envelope: AesGcmEnvelope, expectedAad?: string): Buffer {
  if (expectedAad !== undefined && envelope.aad !== expectedAad) {
    throw new Error('Ciphertext AAD binding mismatch (possible tampering or record substitution).');
  }
  const iv = Buffer.from(envelope.iv, 'base64');
  const authTag = Buffer.from(envelope.authTag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(envelope.aad, 'utf8'));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function writeJsonAtomically(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on Windows NTFS
  }
}

export function validateBackupPassphrase(passphrase: string): { valid: boolean; error?: string } {
  const trimmed = passphrase || '';
  if (trimmed.length < 14) {
    return { valid: false, error: 'Recovery passphrase must be at least 14 characters long.' };
  }
  let classes = 0;
  if (/[a-z]/.test(trimmed)) classes++;
  if (/[A-Z]/.test(trimmed)) classes++;
  if (/[0-9]/.test(trimmed)) classes++;
  if (/[^a-zA-Z0-9]/.test(trimmed)) classes++;
  if (classes < 3) {
    return {
      valid: false,
      error: 'Recovery passphrase must include at least 3 character types (uppercase, lowercase, digits, symbols).',
    };
  }
  return { valid: true };
}

function computeBundleIntegrityHash(bundle: Omit<ProtectedRecoveryBundle, 'integritySha256'>): string {
  const canonical = JSON.stringify({
    format: bundle.format,
    bundleVersion: bundle.bundleVersion,
    vaultId: bundle.vaultId,
    createdAt: bundle.createdAt,
    createdBy: bundle.createdBy,
    sourceHostname: bundle.sourceHostname,
    sourcePlatform: bundle.sourcePlatform,
    sourceProtectorType: bundle.sourceProtectorType,
    rmkVersion: bundle.rmkVersion,
    rmkFingerprint: bundle.rmkFingerprint,
    activeDekVersion: bundle.activeDekVersion,
    dekCount: bundle.dekCount,
    kdf: bundle.kdf,
    envelope: bundle.envelope,
  });
  return sha256Hex(canonical);
}

function deriveLegacyV1Key(secretMaterial: string): Buffer {
  return crypto.scryptSync(secretMaterial.trim(), LEGACY_SCRYPT_SALT, 32);
}

function decryptLegacyV1Envelope<T>(
  envelope: { iv: string; authTag: string; ciphertext: string },
  secretMaterial: string
): T {
  const key = deriveLegacyV1Key(secretMaterial);
  try {
    const iv = Buffer.from(envelope.iv, 'base64');
    const authTag = Buffer.from(envelope.authTag, 'base64');
    const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plain.toString('utf8')) as T;
  } finally {
    key.fill(0);
  }
}

export class SecretManagementService {
  readonly dataDir: string;
  readonly keyringPath: string;
  readonly vaultPath: string;
  readonly auditPath: string;
  readonly legacyRuntimeConfigPath: string;
  readonly legacyKeyfilePath: string;
  readonly legacyBackupPath: string;

  private readonly protector: IMasterKeyProtector;
  private readonly legacyEnvKeyOverride?: string;
  private readonly configuredKeystoreDir?: string;
  private readonly allowNewProductionInstall?: boolean;

  private vaultState: VaultHealthState = 'UNINITIALIZED';
  private lockedReason?: string;
  private manifest: KeyringManifest | null = null;
  private vault: SecretVaultFile | null = null;
  private activeRmk: Buffer | null = null;
  private unlockedDeks: Map<number, Buffer> = new Map();
  private initialized = false;
  private provisionedFreshInCurrentProcess = false;
  private loadedManifestDigest: string | null = null;
  private loadedVaultDigest: string | null = null;

  constructor(opts?: SecretManagementServiceOptions) {
    this.dataDir = path.resolve(opts?.dataDir || DB_DIR);
    this.keyringPath = path.join(this.dataDir, 'secrets-keyring.manifest.json');
    this.vaultPath = path.join(this.dataDir, 'secrets-vault.enc.json');
    this.auditPath = path.join(this.dataDir, 'secrets-audit.json');
    this.legacyRuntimeConfigPath = path.resolve(
      opts?.legacyRuntimeConfigPath || path.join(this.dataDir, 'db-runtime.enc.json')
    );
    this.legacyKeyfilePath = path.resolve(
      opts?.legacyKeyfilePath || path.join(this.dataDir, '.inasset-config.key')
    );
    this.legacyBackupPath = path.join(this.dataDir, 'db-runtime.legacy-v1.bak.json');
    this.legacyEnvKeyOverride = opts?.legacyEnvKeyOverride;
    this.configuredKeystoreDir = opts?.keystoreDir;
    this.allowNewProductionInstall = opts?.allowNewProductionInstall;
    this.protector =
      opts?.protector ||
      resolveAutoProtector({
        appDataDir: this.dataDir,
        keystoreDir: opts?.keystoreDir,
      });
  }

  getProtector(): IMasterKeyProtector {
    return this.protector;
  }

  isUnlocked(): boolean {
    return this.vaultState === 'HEALTHY' && this.activeRmk !== null && this.unlockedDeks.size > 0;
  }

  getVaultState(): VaultHealthState {
    return this.vaultState;
  }

  wasProvisionedFreshInCurrentProcess(): boolean {
    return this.provisionedFreshInCurrentProcess;
  }

  private clearInMemoryKeys(): void {
    if (this.activeRmk) {
      this.activeRmk.fill(0);
      this.activeRmk = null;
    }
    for (const buf of this.unlockedDeks.values()) {
      buf.fill(0);
    }
    this.unlockedDeks.clear();
  }

  private assertUnlocked(): void {
    if (!this.initialized) {
      throw new Error('Secret Management Service has not been initialized yet.');
    }
    if (!this.isUnlocked() || !this.manifest || !this.vault) {
      throw new VaultLockedError(
        this.lockedReason ||
          'Secret Vault is in Locked Recovery Mode. Restore from a Protected Key Backup in Admin → Security → Secret Management.'
      );
    }
  }

  private appendAuditEvent(params: {
    action: KeyAuditAction;
    actor: string;
    outcome: 'SUCCESS' | 'FAILED' | 'BLOCKED';
    details: string;
    secretId?: string;
    rmkVersion?: number;
    dekVersion?: number;
  }): KeyAuditEvent {
    const existing = this.readAuditLog();
    const prevHash = existing.length > 0 ? existing[0].entryHash : 'GENESIS';
    const timestamp = new Date().toISOString();
    const id = `keyaud_${crypto.randomUUID().slice(0, 12)}`;
    const base = {
      id,
      timestamp,
      action: params.action,
      actor: params.actor,
      outcome: params.outcome,
      protectorType: this.protector.type,
      rmkVersion: params.rmkVersion ?? this.manifest?.activeRmkVersion,
      dekVersion: params.dekVersion ?? this.manifest?.activeDekVersion,
      secretId: params.secretId,
      details: params.details,
      prevHash,
    };
    const entryHash = sha256Hex(JSON.stringify(base));
    const event: KeyAuditEvent = { ...base, entryHash };
    const next = [event, ...existing].slice(0, MAX_AUDIT_ENTRIES);
    writeJsonAtomically(this.auditPath, next);
    return event;
  }

  readAuditLog(): KeyAuditEvent[] {
    try {
      if (!fs.existsSync(this.auditPath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.auditPath, 'utf8'));
      return Array.isArray(parsed) ? (parsed as KeyAuditEvent[]) : [];
    } catch {
      return [];
    }
  }

  verifyAuditChainIntegrity(): { valid: boolean; checkedCount: number; brokenAtId?: string } {
    const events = this.readAuditLog();
    if (events.length === 0) return { valid: true, checkedCount: 0 };
    // Stored newest-first; validate oldest to newest
    const chrono = [...events].reverse();
    let expectedPrev = chrono[0].prevHash; // GENESIS unless truncated at MAX_AUDIT_ENTRIES
    for (let i = 0; i < chrono.length; i++) {
      const ev = chrono[i];
      if (i > 0 && ev.prevHash !== expectedPrev) {
        return { valid: false, checkedCount: i + 1, brokenAtId: ev.id };
      }
      const { entryHash, ...rest } = ev;
      const recomputed = sha256Hex(JSON.stringify(rest));
      if (recomputed !== entryHash) {
        return { valid: false, checkedCount: i + 1, brokenAtId: ev.id };
      }
      expectedPrev = entryHash;
    }
    return { valid: true, checkedCount: chrono.length };
  }

  private computeFileDigest(filePath: string): string | null {
    try {
      if (!fs.existsSync(filePath)) return null;
      return sha256Hex(fs.readFileSync(filePath));
    } catch {
      return null;
    }
  }

  private recordLoadedDigests(): void {
    this.loadedManifestDigest = this.computeFileDigest(this.keyringPath);
    this.loadedVaultDigest = this.computeFileDigest(this.vaultPath);
  }

  /**
   * Lightweight synchronous reload when another instance updated secrets-vault.enc.json
   * under the same keyring/DEK set (multi-instance shared storage support).
   */
  private syncVaultIfUpdated(): void {
    if (!this.isUnlocked() || !fs.existsSync(this.vaultPath)) return;
    const diskDigest = this.computeFileDigest(this.vaultPath);
    if (diskDigest && diskDigest !== this.loadedVaultDigest) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.vaultPath, 'utf8')) as SecretVaultFile;
        if (parsed && parsed.schemaVersion === 2 && parsed.entries && typeof parsed.entries === 'object') {
          this.vault = parsed;
          this.loadedVaultDigest = diskDigest;
        }
      } catch {
        // Ignore transient concurrent read error; explicit refresh will retry
      }
    }
  }

  /**
   * Cache invalidation & key-version refresh for multi-instance deployments and post-rotation sync.
   * Detects changes to secrets-keyring.manifest.json or secrets-vault.enc.json (or forces reload),
   * clears cached KMS tokens & in-memory keys, and re-unseals the latest RMK/DEK hierarchy.
   */
  async refreshFromSharedStorage(
    actor = 'system:cache_refresh',
    force = false
  ): Promise<{ refreshed: boolean; keyringChanged: boolean; vaultChanged: boolean; status: SecretManagementStatus }> {
    const diskManifestDigest = this.computeFileDigest(this.keyringPath);
    const diskVaultDigest = this.computeFileDigest(this.vaultPath);
    const keyringChanged = Boolean(diskManifestDigest && diskManifestDigest !== this.loadedManifestDigest);
    const vaultChanged = Boolean(diskVaultDigest && diskVaultDigest !== this.loadedVaultDigest);

    if (!force && !keyringChanged && !vaultChanged) {
      return { refreshed: false, keyringChanged: false, vaultChanged: false, status: this.getStatus() };
    }

    if (force || keyringChanged) {
      this.protector.invalidateCache?.();
      if (fs.existsSync(this.keyringPath) || fs.existsSync(this.vaultPath)) {
        await this.loadAndUnlockExisting(actor, { auditAsRefresh: true });
        this.initialized = true;
      }
      return { refreshed: true, keyringChanged: true, vaultChanged, status: this.getStatus() };
    }

    // Only vault entries changed under the same active keyring
    this.syncVaultIfUpdated();
    return { refreshed: true, keyringChanged: false, vaultChanged: true, status: this.getStatus() };
  }

  /**
   * 7-Step Automatic First-Boot Provisioning & Fail-Closed Startup Unseal
   */
  async initialize(actor = 'system:startup'): Promise<SecretManagementStatus> {
    const dataDirExisted = fs.existsSync(this.dataDir);
    const keyringExists = dataDirExisted && fs.existsSync(this.keyringPath);
    const vaultExists = dataDirExisted && fs.existsSync(this.vaultPath);

    // STRICT FAIL-CLOSED RULE: If keyring or vault already exists, NEVER regenerate keys!
    if (keyringExists || vaultExists) {
      await this.loadAndUnlockExisting(actor);
      this.initialized = true;
      if (this.isUnlocked()) {
        await this.migrateLegacyVaultIfNeeded(actor);
      }
      return this.getStatus();
    }

    // PRODUCTION & POST-PROVISIONING RUNTIME DATA-LOSS SAFEGUARD:
    // If both keyring and vault files disappeared despite durable evidence of a previously
    // provisioned installation or external keystore artifacts, REFUSE to silently mint a brand-new RMK/DEK!
    const priorProvisioningEvidence = this.detectPriorProvisioningVaultLossEvidence();
    if (priorProvisioningEvidence) {
      this.clearInMemoryKeys();
      this.vaultState = 'LOCKED_RECOVERY_REQUIRED';
      this.lockedReason =
        `Secret Vault files are missing despite prior installation/vault evidence (${priorProvisioningEvidence}). Automatic encryption key recreation is blocked to prevent silent key replacement; restore from a Protected Key Backup.`;
      this.initialized = true;
      if (dataDirExisted) {
        this.appendAuditEvent({
          action: 'VAULT_LOCKED_KEY_MISMATCH',
          actor,
          outcome: 'BLOCKED',
          details: `Fail-closed production safeguard engaged: ${this.lockedReason}`,
        });
      }
      return this.getStatus();
    }

    // Production fail-safe guard: NEVER silently generate an ephemeral/host-bound key when no production protector is configured!
    if (this.protector.prerequisiteMissing) {
      const desc = this.protector.describe();
      this.clearInMemoryKeys();
      this.vaultState = 'UNINITIALIZED';
      this.lockedReason =
        desc.prerequisiteInstructions ||
        'No production key protector is configured. Configure Azure Key Vault Managed Identity or an orchestrator secret before initializing the vault.';
      this.initialized = true;
      if (dataDirExisted) {
        this.appendAuditEvent({
          action: 'PROTECTOR_PREREQUISITE_BLOCKED',
          actor,
          outcome: 'BLOCKED',
          details: `Blocked unconfigured production initialization: ${this.lockedReason}`,
        });
      }
      return this.getStatus();
    }

    // COMPLETE RUNTIME DATA-DIRECTORY LOSS GUARD (Production):
    // Even if the entire data/ directory was deleted or unmounted (taking keyring, vault, audit, and
    // installation-state with it), refuse to silently mint fresh production encryption keys unless
    // explicit host authorization for a brand-new production installation is provided.
    const authorizedNewProductionInstall =
      this.allowNewProductionInstall === true ||
      process.env.INASSET_ALLOW_NEW_PRODUCTION_INSTALL === 'true';
    if (process.env.NODE_ENV === 'production' && !authorizedNewProductionInstall) {
      this.clearInMemoryKeys();
      this.vaultState = 'LOCKED_RECOVERY_REQUIRED';
      this.lockedReason =
        'Production safeguard: Secret Vault and keyring manifest are absent (possible complete runtime data-directory loss or unmounted volume). Automatic encryption key generation is blocked; restore the runtime data volume or Protected Key Backup, or explicitly authorize a brand-new production installation via INASSET_ALLOW_NEW_PRODUCTION_INSTALL=true.';
      this.initialized = true;
      if (dataDirExisted) {
        this.appendAuditEvent({
          action: 'VAULT_LOCKED_KEY_MISMATCH',
          actor,
          outcome: 'BLOCKED',
          details: `Fail-closed complete data-loss guard engaged: ${this.lockedReason}`,
        });
      }
      return this.getStatus();
    }

    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    }

    // First-time automatic provisioning (authorized new installation or non-production)
    await this.provisionFreshKeyHierarchy(actor);
    this.initialized = true;

    // Seamless transition from legacy INASSET_CONFIG_KEY / db-runtime.enc.json if present
    await this.migrateLegacyVaultIfNeeded(actor);
    return this.getStatus();
  }

  private detectPriorProvisioningVaultLossEvidence(): string | null {
    // 1. Check durable installation-state.json in the same data directory
    const installStatePath = path.join(this.dataDir, 'installation-state.json');
    if (fs.existsSync(installStatePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(installStatePath, 'utf8'));
        if (parsed?.hasCompletedProvisioning === true || parsed?.vaultRequiredForStartup === true) {
          return 'installation-state.json indicates a previously provisioned installation';
        }
      } catch {
        // Ignore unreadable state file here; lifecycle guard handles it separately
      }
    }

    // 2. Check encrypted DB runtime config referencing a v2 vault secret
    if (fs.existsSync(this.legacyRuntimeConfigPath)) {
      try {
        const runtimeCfg = JSON.parse(fs.readFileSync(this.legacyRuntimeConfigPath, 'utf8'));
        if (runtimeCfg?.secretVaultRef) {
          return `db-runtime.enc.json references vault secret "${runtimeCfg.secretVaultRef}"`;
        }
      } catch {
        // Ignore parse failure
      }
    }

    // 3. Check tamper-evident secrets-audit.json for prior key provisioning events
    const priorAudit = this.readAuditLog();
    if (
      priorAudit.some(
        (ev) =>
          ev.outcome === 'SUCCESS' &&
          (ev.action === 'AUTO_PROVISION' ||
            ev.action === 'RECOVERY_RESTORE' ||
            ev.action === 'VAULT_REINITIALIZED_EMPTY')
      )
    ) {
      return 'secrets-audit.json records prior encryption key provisioning';
    }

    // 4. Check external host anchor / keystore directory strictly outside data/
    const explicitAnchor = process.env.INDOZUKI_HOST_ANCHOR_PATH?.trim();
    if (explicitAnchor) {
      const resolvedAnchor = path.resolve(explicitAnchor);
      if (
        resolvedAnchor !== this.dataDir &&
        !resolvedAnchor.startsWith(`${this.dataDir}${path.sep}`) &&
        fs.existsSync(resolvedAnchor)
      ) {
        return `external host installation anchor exists at "${resolvedAnchor}"`;
      }
    }

    const externalKeystore =
      this.configuredKeystoreDir?.trim() || process.env.INDOZUKI_KEYSTORE_DIR?.trim();
    if (externalKeystore) {
      const resolvedKs = path.resolve(externalKeystore);
      if (
        resolvedKs !== this.dataDir &&
        !resolvedKs.startsWith(`${this.dataDir}${path.sep}`) &&
        fs.existsSync(resolvedKs)
      ) {
        try {
          const entries = fs.readdirSync(resolvedKs);
          if (entries.includes('host-installation-anchor.json')) {
            return `external host installation anchor exists in keystore "${resolvedKs}"`;
          }
          const sealed = entries.find((f) =>
            /^rmk-v\d+\.(sealed\.json|cred|dpapi|bin)$/i.test(f)
          );
          if (sealed) {
            return `existing sealed Root Master Key artifact (${sealed}) found in external keystore "${resolvedKs}"`;
          }
        } catch {
          // Ignore unreadable keystore dir
        }
      }
    }

    return null;
  }

  private async provisionFreshKeyHierarchy(actor: string): Promise<void> {
    this.clearInMemoryKeys();
    const now = new Date().toISOString();
    const vaultId = `indozuki_vault_${crypto.randomUUID().slice(0, 12)}`;
    const rmk = crypto.randomBytes(32);
    const dek = crypto.randomBytes(32);
    const rmkVersion = 1;
    const dekVersion = 1;
    const rmkFingerprint = computeKeyFingerprint(rmk);

    const sealed = await this.protector.sealRmk(rmk, rmkVersion);

    // Verify immediate unseal before persisting manifest
    const unsealedVerify = await this.protector.unsealRmk(sealed.sealedRef, sealed.metadata);
    if (!crypto.timingSafeEqual(rmk, unsealedVerify)) {
      unsealedVerify.fill(0);
      rmk.fill(0);
      dek.fill(0);
      throw new Error('Root Master Key unseal verification failed during first-time provisioning.');
    }
    unsealedVerify.fill(0);

    const dekAad = `indozuki-dek-v2|dek:${dekVersion}|rmk:${rmkVersion}|vault:${vaultId}`;
    const wrappedDek = aesGcmEncrypt(rmk, dek, dekAad);
    const canaryAad = `indozuki-canary-v2|dek:${dekVersion}|vault:${vaultId}`;
    const canaryEnvelope = aesGcmEncrypt(dek, Buffer.from(CANARY_PLAINTEXT, 'utf8'), canaryAad);

    // Verify round-trip unwrap + canary decrypt
    const unwrappedDek = aesGcmDecrypt(rmk, wrappedDek, dekAad);
    const decryptedCanary = aesGcmDecrypt(unwrappedDek, canaryEnvelope, canaryAad).toString('utf8');
    unwrappedDek.fill(0);
    if (decryptedCanary !== CANARY_PLAINTEXT) {
      rmk.fill(0);
      dek.fill(0);
      throw new Error('DEK/Canary cryptographic verification failed during provisioning.');
    }

    const protectorDesc = this.protector.describe();
    const legacyInfo = this.detectLegacyArtifacts();

    const manifest: KeyringManifest = {
      schemaVersion: 2,
      vaultId,
      activeRmkVersion: rmkVersion,
      activeRmkFingerprint: rmkFingerprint,
      activeDekVersion: dekVersion,
      provisioningStatus: 'AUTO_PROVISIONED',
      provisionedAt: now,
      lastSelfTestAt: now,
      lastSelfTestPassed: true,
      protector: {
        ...protectorDesc,
        sealedRef: sealed.sealedRef,
        sealedMeta: sealed.metadata,
      },
      canaryEnvelope,
      keys: [
        {
          dekVersion,
          rmkVersion,
          rmkFingerprint,
          algorithm: 'aes-256-gcm',
          status: 'ACTIVE',
          wrappedDek,
          createdAt: now,
        },
      ],
      legacyMigration: {
        status: legacyInfo.hasLegacyV1Profile ? 'PENDING' : 'NOT_APPLICABLE',
        detectedAt: legacyInfo.hasLegacyV1Profile ? now : undefined,
        legacyKeyfilePresent: legacyInfo.legacyKeyfilePresent,
        legacyEnvVarPresent: legacyInfo.legacyEnvVarPresent,
        migratedSecretIds: [],
      },
    };

    const vaultFile: SecretVaultFile = {
      schemaVersion: 2,
      vaultId,
      updatedAt: now,
      entries: {},
    };

    writeJsonAtomically(this.keyringPath, manifest);
    writeJsonAtomically(this.vaultPath, vaultFile);

    this.manifest = manifest;
    this.vault = vaultFile;
    this.activeRmk = rmk;
    this.unlockedDeks.set(dekVersion, dek);
    this.vaultState = 'HEALTHY';
    this.lockedReason = undefined;
    this.provisionedFreshInCurrentProcess = true;
    this.recordLoadedDigests();

    this.appendAuditEvent({
      action: 'AUTO_PROVISION',
      actor,
      outcome: 'SUCCESS',
      rmkVersion,
      dekVersion,
      details: `Automatically provisioned RMK v${rmkVersion} (${rmkFingerprint}) and DEK v${dekVersion} protected by ${protectorDesc.displayName}.`,
    });
  }

  private async loadAndUnlockExisting(
    actor: string,
    opts?: { auditAsRefresh?: boolean }
  ): Promise<void> {
    this.clearInMemoryKeys();
    try {
      if (!fs.existsSync(this.keyringPath)) {
        throw new Error(
          'Encrypted secrets vault exists, but keyring manifest is missing. Silent regeneration is forbidden; restore from a Protected Key Backup.'
        );
      }
      const manifest = JSON.parse(fs.readFileSync(this.keyringPath, 'utf8')) as KeyringManifest;
      this.manifest = manifest;

      if (fs.existsSync(this.vaultPath)) {
        this.vault = JSON.parse(fs.readFileSync(this.vaultPath, 'utf8')) as SecretVaultFile;
      } else {
        this.vault = {
          schemaVersion: 2,
          vaultId: manifest.vaultId,
          updatedAt: new Date().toISOString(),
          entries: {},
        };
      }

      if (this.protector.prerequisiteMissing) {
        const desc = this.protector.describe();
        throw new ProtectorPrerequisiteError(
          desc.prerequisiteInstructions ||
            'Production key protector is not configured; existing vault kept locked safely.'
        );
      }

      const sealedRef = manifest.protector?.sealedRef;
      if (!sealedRef) {
        throw new Error('Keyring manifest has no protected Root Master Key reference.');
      }

      // Propagate persisted dpapiScope from manifest.protector into unseal metadata so env drift cannot select wrong scope
      const effectiveSealedMeta: Record<string, unknown> = {
        ...(manifest.protector?.sealedMeta || {}),
        ...(manifest.protector?.dpapiScope ? { dpapiScope: manifest.protector.dpapiScope } : {}),
      };

      const rmk = await this.protector.unsealRmk(sealedRef, effectiveSealedMeta);
      const fingerprint = computeKeyFingerprint(rmk);
      if (fingerprint !== manifest.activeRmkFingerprint) {
        rmk.fill(0);
        throw new Error(
          `Root Master Key fingerprint mismatch (expected ${manifest.activeRmkFingerprint}, got ${fingerprint}).`
        );
      }

      const deks = new Map<number, Buffer>();
      for (const keyRec of manifest.keys) {
        const expectedAad = `indozuki-dek-v2|dek:${keyRec.dekVersion}|rmk:${keyRec.rmkVersion}|vault:${manifest.vaultId}`;
        const unwrapped = aesGcmDecrypt(rmk, keyRec.wrappedDek, expectedAad);
        deks.set(keyRec.dekVersion, unwrapped);
      }

      const activeDek = deks.get(manifest.activeDekVersion);
      if (!activeDek) {
        rmk.fill(0);
        for (const b of deks.values()) b.fill(0);
        throw new Error(`Active DEK v${manifest.activeDekVersion} not found in keyring.`);
      }

      const canaryAad = `indozuki-canary-v2|dek:${manifest.activeDekVersion}|vault:${manifest.vaultId}`;
      const canary = aesGcmDecrypt(activeDek, manifest.canaryEnvelope, canaryAad).toString('utf8');
      if (canary !== CANARY_PLAINTEXT) {
        rmk.fill(0);
        for (const b of deks.values()) b.fill(0);
        throw new Error('Vault canary verification failed after DEK unwrap.');
      }

      this.activeRmk = rmk;
      this.unlockedDeks = deks;
      this.vaultState = 'HEALTHY';
      this.lockedReason = undefined;
      this.recordLoadedDigests();

      // Keep legacy presence flags current
      const legacyInfo = this.detectLegacyArtifacts();
      if (this.manifest.legacyMigration) {
        this.manifest.legacyMigration.legacyKeyfilePresent = legacyInfo.legacyKeyfilePresent;
        this.manifest.legacyMigration.legacyEnvVarPresent = legacyInfo.legacyEnvVarPresent;
      }

      this.appendAuditEvent({
        action: opts?.auditAsRefresh ? 'CACHE_REFRESH' : 'STARTUP_UNLOCK',
        actor,
        outcome: 'SUCCESS',
        rmkVersion: manifest.activeRmkVersion,
        dekVersion: manifest.activeDekVersion,
        details: `${opts?.auditAsRefresh ? 'Refreshed cache and re-unlocked' : 'Unlocked'} vault (${Object.keys(this.vault.entries).length} secrets) using ${this.protector.displayName} (RMK v${manifest.activeRmkVersion}, DEK v${manifest.activeDekVersion}).`,
      });
    } catch (err: any) {
      this.clearInMemoryKeys();
      const isPrerequisiteErr =
        err instanceof ProtectorPrerequisiteError || Boolean(this.protector.prerequisiteMissing);
      this.vaultState = 'LOCKED_RECOVERY_REQUIRED';
      this.lockedReason =
        err?.message ||
        'Root Master Key could not be unsealed on this host. Restore from a Protected Key Backup to unlock.';
      if (this.manifest) {
        this.manifest = {
          ...this.manifest,
          provisioningStatus: isPrerequisiteErr ? 'PREREQUISITE_REQUIRED' : 'LOCKED_KEY_MISMATCH',
        };
      }
      this.appendAuditEvent({
        action: isPrerequisiteErr ? 'PROTECTOR_PREREQUISITE_BLOCKED' : 'VAULT_LOCKED_KEY_MISMATCH',
        actor,
        outcome: 'BLOCKED',
        details: `Fail-closed protection engaged: ${this.lockedReason}`,
      });
    }
  }

  /**
   * Controlled re-initialization strictly for a LOCKED vault verified to contain ZERO secrets
   * and ZERO unmigrated legacy v1 credentials. Archives the locked manifest & vault separately
   * (never touching existing backups), preserves the full SHA-256 audit chain, and appends an
   * explicit VAULT_REINITIALIZED_EMPTY event.
   */
  async reinitializeLockedEmptyVault(opts: {
    actor: string;
    archiveDir: string;
    reason: string;
  }): Promise<{
    archivedVaultId: string | null;
    archivedRmkFingerprint: string | null;
    archiveDir: string;
    archiveChecksums: Record<string, string>;
    newStatus: SecretManagementStatus;
  }> {
    if (this.vaultState !== 'LOCKED_RECOVERY_REQUIRED') {
      throw new Error(
        `Controlled empty-vault re-initialization is only permitted when vaultState is LOCKED_RECOVERY_REQUIRED (current state: ${this.vaultState}).`
      );
    }
    if (this.protector.prerequisiteMissing) {
      throw new ProtectorPrerequisiteError(
        this.protector.describe().prerequisiteInstructions ||
          'Cannot re-initialize vault while production key protector prerequisites are missing.'
      );
    }

    // Pre-condition 1: Verify audit chain integrity BEFORE making any changes
    const preAudit = this.verifyAuditChainIntegrity();
    if (!preAudit.valid) {
      throw new Error(
        `Pre-condition failed: existing audit chain integrity check failed at ${preAudit.brokenAtId || 'unknown'}.`
      );
    }

    // Pre-condition 2: Independently verify vault contains STRICTLY ZERO secrets
    if (fs.existsSync(this.vaultPath)) {
      const rawVault = JSON.parse(fs.readFileSync(this.vaultPath, 'utf8')) as SecretVaultFile;
      const entryCount = rawVault?.entries ? Object.keys(rawVault.entries).length : 0;
      if (entryCount > 0) {
        throw new Error(
          `Refused empty-vault re-initialization: vault contains ${entryCount} encrypted secret(s). Use Protected Key Backup restoration instead.`
        );
      }
    }

    // Pre-condition 3: Verify no unmigrated legacy v1 profile depends on legacy keys
    const legacy = this.detectLegacyArtifacts();
    if (legacy.hasLegacyV1Profile) {
      throw new Error(
        'Refused empty-vault re-initialization: an unmigrated legacy v1 SQL Server profile still exists in db-runtime.enc.json.'
      );
    }

    const archivedVaultId = this.manifest?.vaultId || null;
    const archivedRmkFingerprint = this.manifest?.activeRmkFingerprint || null;

    // Step 1: Archive locked manifest & vault to a dedicated new directory with SHA-256 verification
    const resolvedArchiveDir = path.resolve(opts.archiveDir);
    if (fs.existsSync(resolvedArchiveDir) && fs.readdirSync(resolvedArchiveDir).length > 0) {
      throw new Error(`Archive directory "${resolvedArchiveDir}" already exists and is not empty.`);
    }
    fs.mkdirSync(resolvedArchiveDir, { recursive: true, mode: 0o700 });

    const archiveChecksums: Record<string, string> = {};
    for (const filePath of [this.keyringPath, this.vaultPath]) {
      if (!fs.existsSync(filePath)) continue;
      const base = path.basename(filePath);
      const srcHash = sha256Hex(fs.readFileSync(filePath));
      const destPath = path.join(resolvedArchiveDir, base);
      fs.copyFileSync(filePath, destPath);
      try {
        fs.chmodSync(destPath, 0o600);
      } catch {
        // ignore on Windows
      }
      const destHash = sha256Hex(fs.readFileSync(destPath));
      if (srcHash !== destHash) {
        throw new Error(`Archive checksum verification failed for ${base}. Aborting re-initialization.`);
      }
      archiveChecksums[base] = destHash;
    }

    writeJsonAtomically(path.join(resolvedArchiveDir, 'ARCHIVE_MANIFEST.json'), {
      archivedAt: new Date().toISOString(),
      actor: opts.actor,
      reason: opts.reason,
      archivedVaultId,
      archivedRmkFingerprint,
      checksums: archiveChecksums,
    });

    // Step 2: Provision fresh v2 vault under the hardened protector (overwriting locked empty artifacts cleanly)
    await this.provisionFreshKeyHierarchy(opts.actor);
    this.initialized = true;

    // Step 3: Append explicit VAULT_REINITIALIZED_EMPTY event linked to the preserved historical audit chain
    this.appendAuditEvent({
      action: 'VAULT_REINITIALIZED_EMPTY',
      actor: opts.actor,
      outcome: 'SUCCESS',
      rmkVersion: this.manifest?.activeRmkVersion,
      dekVersion: this.manifest?.activeDekVersion,
      details: `Controlled re-initialization of verified empty locked vault (archived vaultId=${archivedVaultId || 'none'}, archived RMK=${archivedRmkFingerprint || 'none'}, archive=${path.basename(resolvedArchiveDir)}) into fresh vaultId=${this.manifest?.vaultId} (${this.manifest?.activeRmkFingerprint}) under ${this.protector.displayName}. Reason: ${opts.reason}`,
    });

    // Step 4: Verify audit chain integrity post-reinitialization
    const postAudit = this.verifyAuditChainIntegrity();
    if (!postAudit.valid) {
      throw new Error('Post-reinitialization audit chain integrity verification failed.');
    }

    return {
      archivedVaultId,
      archivedRmkFingerprint,
      archiveDir: resolvedArchiveDir,
      archiveChecksums,
      newStatus: this.getStatus(),
    };
  }

  private detectLegacyArtifacts(): {
    hasLegacyV1Profile: boolean;
    legacyKeyfilePresent: boolean;
    legacyEnvVarPresent: boolean;
    legacyRuntimeRaw: any | null;
  } {
    const legacyKeyfilePresent = fs.existsSync(this.legacyKeyfilePath);
    const envVal = this.legacyEnvKeyOverride ?? process.env.INASSET_CONFIG_KEY;
    const legacyEnvVarPresent = Boolean(envVal && envVal.trim().length >= 16);
    let legacyRuntimeRaw: any = null;
    let hasLegacyV1Profile = false;

    if (fs.existsSync(this.legacyRuntimeConfigPath)) {
      try {
        legacyRuntimeRaw = JSON.parse(fs.readFileSync(this.legacyRuntimeConfigPath, 'utf8'));
        hasLegacyV1Profile = Boolean(
          legacyRuntimeRaw?.encryptedMssqlProfile?.iv &&
            legacyRuntimeRaw?.encryptedMssqlProfile?.authTag &&
            legacyRuntimeRaw?.encryptedMssqlProfile?.ciphertext &&
            legacyRuntimeRaw?.secretVaultRef !== SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE
        );
      } catch {
        legacyRuntimeRaw = null;
      }
    }

    return {
      hasLegacyV1Profile,
      legacyKeyfilePresent,
      legacyEnvVarPresent,
      legacyRuntimeRaw,
    };
  }

  /**
   * Non-destructive migration from legacy INASSET_CONFIG_KEY / .inasset-config.key vault
   * into the two-level RMK/DEK centralized vault. Never deletes legacy key until explicitly retired.
   */
  async migrateLegacyVaultIfNeeded(actor = 'system:migration'): Promise<LegacyMigrationRecord> {
    this.assertUnlocked();
    const manifest = this.manifest!;
    const legacy = this.detectLegacyArtifacts();

    manifest.legacyMigration = {
      ...manifest.legacyMigration,
      legacyKeyfilePresent: legacy.legacyKeyfilePresent,
      legacyEnvVarPresent: legacy.legacyEnvVarPresent,
    };

    if (!legacy.hasLegacyV1Profile) {
      if (
        manifest.legacyMigration.status === 'PENDING' &&
        this.vault?.entries[SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE]
      ) {
        manifest.legacyMigration.status = 'MIGRATED_AND_VERIFIED';
      }
      writeJsonAtomically(this.keyringPath, manifest);
      return manifest.legacyMigration;
    }

    const now = new Date().toISOString();
    try {
      // 1. Preserve untouched pre-migration backup of db-runtime.enc.json
      if (!fs.existsSync(this.legacyBackupPath)) {
        fs.copyFileSync(this.legacyRuntimeConfigPath, this.legacyBackupPath);
        try {
          fs.chmodSync(this.legacyBackupPath, 0o600);
        } catch {
          // ignore on Windows
        }
      }

      // 2. Decrypt legacy payload trying INASSET_CONFIG_KEY env var first, then legacy keyfile
      const candidates: string[] = [];
      const envVal = this.legacyEnvKeyOverride ?? process.env.INASSET_CONFIG_KEY;
      if (envVal && envVal.trim().length >= 16) candidates.push(envVal.trim());
      if (fs.existsSync(this.legacyKeyfilePath)) {
        const fileKey = fs.readFileSync(this.legacyKeyfilePath, 'utf8').trim();
        if (fileKey) candidates.push(fileKey);
      }

      let decryptedLegacyProfile: Record<string, any> | null = null;
      let lastErr: Error | null = null;
      for (const candidateKey of candidates) {
        try {
          decryptedLegacyProfile = decryptLegacyV1Envelope<Record<string, any>>(
            legacy.legacyRuntimeRaw.encryptedMssqlProfile,
            candidateKey
          );
          break;
        } catch (e: any) {
          lastErr = e;
        }
      }

      if (!decryptedLegacyProfile) {
        throw new Error(
          `Unable to decrypt legacy INASSET_CONFIG_KEY profile (${lastErr?.message || 'missing legacy key'}). Legacy file left untouched.`
        );
      }

      const legacyDigest = sha256Hex(JSON.stringify(decryptedLegacyProfile));

      // 3. Store into centralized v2 vault under DEK
      const { password, ...publicFields } = decryptedLegacyProfile;
      await this.upsertSecret({
        id: SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE,
        name: 'Primary SQL Server Connection Profile',
        category: 'database',
        description: 'Migrated automatically from legacy INASSET_CONFIG_KEY runtime vault.',
        metadata: {
          server: publicFields.server || '',
          port: Number(publicFields.port || 1433),
          database: publicFields.database || '',
          instanceName: publicFields.instanceName || '',
          authMode: publicFields.authMode || 'sql',
          username: publicFields.username || '',
          domain: publicFields.domain || '',
          encrypt: Boolean(publicFields.encrypt ?? true),
          trustServerCertificate: Boolean(publicFields.trustServerCertificate ?? false),
          connectionTimeoutMs: Number(publicFields.connectionTimeoutMs || 15000),
          requestTimeoutMs: Number(publicFields.requestTimeoutMs || 60000),
        },
        sensitiveValues: {
          password: typeof password === 'string' ? password : '',
        },
        actor,
      });

      // 4. Verify round-trip decryption parity in memory
      const verifiedSecret = this.getDecryptedSecretInternal(SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE);
      if (!verifiedSecret) {
        throw new Error('Post-migration read-back of SQL Server secret returned empty.');
      }
      const reconstructed: Record<string, any> = {
        ...decryptedLegacyProfile,
        password: verifiedSecret.sensitiveValues.password ?? '',
      };
      const v2Digest = sha256Hex(JSON.stringify(reconstructed));
      if (v2Digest !== legacyDigest) {
        throw new Error('SHA-256 parity mismatch between legacy profile and v2 encrypted secret.');
      }

      // 5. Update runtime config pointer cleanly (removing legacy v1 ciphertext only AFTER verified backup & v2 parity)
      const nextRuntime = {
        ...legacy.legacyRuntimeRaw,
        version: 2,
        secretVaultRef: SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE,
        migratedFromLegacyAt: now,
        encryptedMssqlProfile: undefined,
      };
      writeJsonAtomically(this.legacyRuntimeConfigPath, nextRuntime);

      manifest.provisioningStatus = 'MIGRATED_FROM_LEGACY';
      manifest.legacyMigration = {
        status: 'MIGRATED_AND_VERIFIED',
        detectedAt: manifest.legacyMigration.detectedAt || now,
        migratedAt: now,
        verifiedAt: now,
        legacyBackupPath: this.legacyBackupPath,
        legacyKeyfilePresent: fs.existsSync(this.legacyKeyfilePath),
        legacyEnvVarPresent: legacy.legacyEnvVarPresent,
        migratedSecretIds: [SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE],
      };
      writeJsonAtomically(this.keyringPath, manifest);

      this.appendAuditEvent({
        action: 'LEGACY_MIGRATION',
        actor,
        outcome: 'SUCCESS',
        secretId: SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE,
        details:
          'Migrated legacy INASSET_CONFIG_KEY SQL Server profile into two-level RMK/DEK vault with 100% SHA-256 parity. Legacy backup preserved.',
      });
      return manifest.legacyMigration;
    } catch (err: any) {
      manifest.legacyMigration = {
        ...manifest.legacyMigration,
        status: 'FAILED',
        errorMessage: err?.message || 'Legacy vault migration failed.',
        legacyKeyfilePresent: fs.existsSync(this.legacyKeyfilePath),
        legacyEnvVarPresent: legacy.legacyEnvVarPresent,
      };
      writeJsonAtomically(this.keyringPath, manifest);
      this.appendAuditEvent({
        action: 'LEGACY_MIGRATION',
        actor,
        outcome: 'FAILED',
        details: manifest.legacyMigration.errorMessage || 'Legacy vault migration failed.',
      });
      return manifest.legacyMigration;
    }
  }

  /**
   * Explicitly retires the legacy colocated plaintext .inasset-config.key file ONLY after
   * verifying that legacy migration succeeded (or no legacy profile remains).
   */
  retireLegacyKeyfile(actor: string): LegacyMigrationRecord {
    this.assertUnlocked();
    const manifest = this.manifest!;
    const legacy = this.detectLegacyArtifacts();

    if (legacy.hasLegacyV1Profile) {
      throw new Error(
        'Cannot retire legacy keyfile while an unmigrated v1 SQL Server profile still exists in db-runtime.enc.json.'
      );
    }

    if (fs.existsSync(this.legacyKeyfilePath)) {
      // Overwrite with random bytes before unlinking
      try {
        const size = fs.statSync(this.legacyKeyfilePath).size;
        fs.writeFileSync(this.legacyKeyfilePath, crypto.randomBytes(Math.max(size, 64)));
      } catch {
        // ignore
      }
      fs.unlinkSync(this.legacyKeyfilePath);
    }

    const now = new Date().toISOString();
    manifest.legacyMigration = {
      ...manifest.legacyMigration,
      status: 'LEGACY_KEYFILE_RETIRED',
      legacyKeyfilePresent: false,
      legacyKeyfileRetiredAt: now,
    };
    writeJsonAtomically(this.keyringPath, manifest);
    this.recordLoadedDigests();

    this.appendAuditEvent({
      action: 'LEGACY_KEYFILE_RETIRE',
      actor,
      outcome: 'SUCCESS',
      details: 'Securely wiped and removed legacy colocated .inasset-config.key file after verifying zero dependent v1 credentials.',
    });
    return manifest.legacyMigration;
  }

  // ---------------------------------------------------------------------------
  // Centralized Secret CRUD (Zero Plaintext Exposure via Public Methods)
  // ---------------------------------------------------------------------------

  listSecrets(category?: SecretCategory): SanitizedSecretSummary[] {
    this.syncVaultIfUpdated();
    if (!this.vault) return [];
    const records = Object.values(this.vault.entries)
      .filter((r) => !category || r.category === category)
      .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));

    return records.map((r) => this.toSanitizedSummary(r));
  }

  getSecretMetadata(id: string): SanitizedSecretSummary | null {
    this.syncVaultIfUpdated();
    const rec = this.vault?.entries[id];
    return rec ? this.toSanitizedSummary(rec) : null;
  }

  private toSanitizedSummary(rec: EncryptedSecretRecord): SanitizedSecretSummary {
    return {
      id: rec.id,
      name: rec.name,
      category: rec.category,
      description: rec.description,
      dekVersion: rec.dekVersion,
      rmkVersion: rec.rmkVersion,
      secretVersion: rec.secretVersion,
      metadata: { ...rec.metadata },
      sensitiveFieldNames: [...rec.sensitiveFieldNames],
      hasSensitiveValues: rec.sensitiveFieldNames.length > 0,
      isSystemManaged: rec.id === SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      updatedBy: rec.updatedBy,
    };
  }

  async upsertSecret(params: {
    id: string;
    name: string;
    category: SecretCategory;
    description?: string;
    metadata?: Record<string, string | number | boolean | null | undefined>;
    sensitiveValues?: Record<string, string | undefined>;
    preserveExistingSensitiveFields?: boolean;
    actor: string;
  }): Promise<SanitizedSecretSummary> {
    return this.upsertSecretSync(params);
  }

  upsertSecretSync(params: {
    id: string;
    name: string;
    category: SecretCategory;
    description?: string;
    metadata?: Record<string, string | number | boolean | null | undefined>;
    sensitiveValues?: Record<string, string | undefined>;
    preserveExistingSensitiveFields?: boolean;
    actor: string;
  }): SanitizedSecretSummary {
    this.assertUnlocked();
    const manifest = this.manifest!;
    const vault = this.vault!;

    const cleanId = params.id
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, '_');
    if (!cleanId || cleanId.length < 2) {
      throw new Error('Secret identifier must be at least 2 alphanumeric/dot/dash characters.');
    }
    if (!params.name || !params.name.trim()) {
      throw new Error('Secret display name is required.');
    }

    const existingRecord = vault.entries[cleanId];
    let mergedSensitive: Record<string, string> = {};

    // Preserve previously encrypted sensitive values ONLY if existing record decrypts cleanly
    if (existingRecord && params.preserveExistingSensitiveFields !== false) {
      const existingDecrypted = this.getDecryptedSecretInternal(cleanId);
      if (existingDecrypted) {
        mergedSensitive = { ...existingDecrypted.sensitiveValues };
      }
    }

    if (params.sensitiveValues) {
      for (const [k, v] of Object.entries(params.sensitiveValues)) {
        const keyName = k.trim();
        if (!keyName) continue;
        if (typeof v === 'string' && v.length > 0) {
          mergedSensitive[keyName] = v;
        } else if (v === '' && params.preserveExistingSensitiveFields === false) {
          delete mergedSensitive[keyName];
        }
      }
    }

    const activeDek = this.unlockedDeks.get(manifest.activeDekVersion);
    if (!activeDek) {
      throw new Error(`Active DEK v${manifest.activeDekVersion} is not loaded in memory.`);
    }

    const now = new Date().toISOString();
    const aad = `indozuki-secret-v2|id:${cleanId}|cat:${params.category}|dek:${manifest.activeDekVersion}`;
    const plaintextBuffer = Buffer.from(JSON.stringify(mergedSensitive), 'utf8');
    const envelope = aesGcmEncrypt(activeDek, plaintextBuffer, aad);
    plaintextBuffer.fill(0);

    const record: EncryptedSecretRecord = {
      id: cleanId,
      name: params.name.trim(),
      category: params.category,
      description: params.description?.trim() || undefined,
      dekVersion: manifest.activeDekVersion,
      rmkVersion: manifest.activeRmkVersion,
      secretVersion: existingRecord ? existingRecord.secretVersion + 1 : 1,
      metadata: { ...(params.metadata || {}) },
      sensitiveFieldNames: Object.keys(mergedSensitive).sort(),
      envelope,
      createdAt: existingRecord?.createdAt || now,
      updatedAt: now,
      updatedBy: params.actor,
    };

    vault.entries[cleanId] = record;
    vault.updatedAt = now;
    writeJsonAtomically(this.vaultPath, vault);
    this.recordLoadedDigests();

    this.appendAuditEvent({
      action: 'SECRET_UPSERT',
      actor: params.actor,
      outcome: 'SUCCESS',
      secretId: cleanId,
      dekVersion: manifest.activeDekVersion,
      rmkVersion: manifest.activeRmkVersion,
      details: `${existingRecord ? 'Updated' : 'Created'} encrypted ${params.category} secret "${cleanId}" (v${record.secretVersion}, DEK v${manifest.activeDekVersion}, ${record.sensitiveFieldNames.length} encrypted field(s)).`,
    });

    return this.toSanitizedSummary(record);
  }

  /**
   * SERVER-INTERNAL ONLY: Decrypts a secret record for backend service use (DB provider, SMTP, LDAP, etc.).
   * Automatically refreshes vault entries if another instance wrote under an active DEK.
   * NEVER expose the return value of this method on any HTTP API endpoint.
   */
  getDecryptedSecretInternal(id: string): DecryptedSecretPayload | null {
    this.assertUnlocked();
    this.syncVaultIfUpdated();
    const record = this.vault!.entries[id];
    if (!record) return null;

    const dek = this.unlockedDeks.get(record.dekVersion);
    if (!dek) {
      throw new Error(`Required DEK v${record.dekVersion} for secret "${id}" is not available in keyring. Refresh shared keyring cache.`);
    }
    const expectedAad = `indozuki-secret-v2|id:${record.id}|cat:${record.category}|dek:${record.dekVersion}`;
    const plain = aesGcmDecrypt(dek, record.envelope, expectedAad);
    try {
      const sensitiveValues = JSON.parse(plain.toString('utf8')) as Record<string, string>;
      return {
        id: record.id,
        name: record.name,
        category: record.category,
        description: record.description,
        metadata: { ...record.metadata },
        sensitiveValues,
        dekVersion: record.dekVersion,
        secretVersion: record.secretVersion,
      };
    } finally {
      plain.fill(0);
    }
  }

  /**
   * SERVER-INTERNAL ONLY (Multi-Instance Aware):
   * Checks shared storage for key rotation or secret updates, invalidates cache & reloads keys if needed,
   * then decrypts the requested secret.
   */
  async getDecryptedSecretInternalAsync(id: string): Promise<DecryptedSecretPayload | null> {
    await this.refreshFromSharedStorage('system:auto_sync', false);
    return this.getDecryptedSecretInternal(id);
  }

  deleteSecret(id: string, actor: string): boolean {
    this.assertUnlocked();
    this.syncVaultIfUpdated();
    const vault = this.vault!;
    if (!vault.entries[id]) return false;

    const cat = vault.entries[id].category;
    delete vault.entries[id];
    vault.updatedAt = new Date().toISOString();
    writeJsonAtomically(this.vaultPath, vault);
    this.recordLoadedDigests();

    this.appendAuditEvent({
      action: 'SECRET_DELETE',
      actor,
      outcome: 'SUCCESS',
      secretId: id,
      details: `Deleted encrypted ${cat} secret "${id}" from vault.`,
    });
    return true;
  }

  // ---------------------------------------------------------------------------
  // Key Versioning, Controlled DEK Rotation & RMK Rewrapping
  // ---------------------------------------------------------------------------

  getKeyringMetadata(): {
    activeRmkVersion: number;
    activeRmkFingerprint: string | null;
    activeDekVersion: number;
    keys: Array<{
      dekVersion: number;
      rmkVersion: number;
      rmkFingerprint: string;
      algorithm: string;
      status: 'ACTIVE' | 'RETIRED';
      createdAt: string;
      rotatedAt?: string;
      secretCount: number;
    }>;
  } {
    if (!this.manifest) {
      return { activeRmkVersion: 0, activeRmkFingerprint: null, activeDekVersion: 0, keys: [] };
    }
    const entries = Object.values(this.vault?.entries || {});
    return {
      activeRmkVersion: this.manifest.activeRmkVersion,
      activeRmkFingerprint: this.manifest.activeRmkFingerprint,
      activeDekVersion: this.manifest.activeDekVersion,
      keys: this.manifest.keys
        .map((k) => ({
          dekVersion: k.dekVersion,
          rmkVersion: k.rmkVersion,
          rmkFingerprint: k.rmkFingerprint,
          algorithm: k.algorithm,
          status: k.status,
          createdAt: k.createdAt,
          rotatedAt: k.rotatedAt,
          secretCount: entries.filter((e) => e.dekVersion === k.dekVersion).length,
        }))
        .sort((a, b) => b.dekVersion - a.dekVersion),
    };
  }

  /**
   * Controlled DEK Rotation:
   * Mints DEK v(N+1), wraps under active RMK, re-encrypts ALL vault secrets & canary under v(N+1),
   * verifies 100% decrypt parity in memory, and atomically commits keyring + vault without data loss.
   */
  async rotateDek(actor: string, reason?: string): Promise<{
    previousDekVersion: number;
    newDekVersion: number;
    reencryptedSecrets: number;
    rotatedAt: string;
  }> {
    this.assertUnlocked();
    const manifest = this.manifest!;
    const vault = this.vault!;
    const rmk = this.activeRmk!;

    const previousDekVersion = manifest.activeDekVersion;
    const newDekVersion = Math.max(...manifest.keys.map((k) => k.dekVersion), 0) + 1;
    const newDek = crypto.randomBytes(32);
    const now = new Date().toISOString();

    const newDekAad = `indozuki-dek-v2|dek:${newDekVersion}|rmk:${manifest.activeRmkVersion}|vault:${manifest.vaultId}`;
    const wrappedNewDek = aesGcmEncrypt(rmk, newDek, newDekAad);

    // Stage re-encryption of every secret in memory and verify parity before committing
    const stagedEntries: Record<string, EncryptedSecretRecord> = {};
    const entryIds = Object.keys(vault.entries);
    for (const id of entryIds) {
      const existing = vault.entries[id];
      const decrypted = this.getDecryptedSecretInternal(id);
      if (!decrypted) {
        newDek.fill(0);
        throw new Error(`DEK rotation aborted: unable to decrypt secret "${id}".`);
      }
      const beforeHash = sha256Hex(JSON.stringify(decrypted.sensitiveValues));
      const nextAad = `indozuki-secret-v2|id:${existing.id}|cat:${existing.category}|dek:${newDekVersion}`;
      const plainBuf = Buffer.from(JSON.stringify(decrypted.sensitiveValues), 'utf8');
      const nextEnvelope = aesGcmEncrypt(newDek, plainBuf, nextAad);
      plainBuf.fill(0);

      // Verify decrypt with newDek immediately
      const checkBuf = aesGcmDecrypt(newDek, nextEnvelope, nextAad);
      const afterHash = sha256Hex(checkBuf.toString('utf8'));
      checkBuf.fill(0);
      if (afterHash !== beforeHash) {
        newDek.fill(0);
        throw new Error(`DEK rotation aborted: parity check failed on secret "${id}".`);
      }

      stagedEntries[id] = {
        ...existing,
        dekVersion: newDekVersion,
        rmkVersion: manifest.activeRmkVersion,
        envelope: nextEnvelope,
        updatedAt: now,
      };
    }

    const nextCanaryAad = `indozuki-canary-v2|dek:${newDekVersion}|vault:${manifest.vaultId}`;
    const nextCanary = aesGcmEncrypt(newDek, Buffer.from(CANARY_PLAINTEXT, 'utf8'), nextCanaryAad);

    const nextKeys: DekKeyRecord[] = manifest.keys.map((k) =>
      k.status === 'ACTIVE' ? { ...k, status: 'RETIRED', rotatedAt: now } : k
    );
    nextKeys.push({
      dekVersion: newDekVersion,
      rmkVersion: manifest.activeRmkVersion,
      rmkFingerprint: manifest.activeRmkFingerprint,
      algorithm: 'aes-256-gcm',
      status: 'ACTIVE',
      wrappedDek: wrappedNewDek,
      createdAt: now,
    });

    const nextManifest: KeyringManifest = {
      ...manifest,
      activeDekVersion: newDekVersion,
      lastRotatedAt: now,
      canaryEnvelope: nextCanary,
      keys: nextKeys,
    };

    const nextVault: SecretVaultFile = {
      ...vault,
      updatedAt: now,
      entries: stagedEntries,
    };

    // Persist keyring first so new DEK exists before vault references it, then vault
    writeJsonAtomically(this.keyringPath, nextManifest);
    writeJsonAtomically(this.vaultPath, nextVault);

    this.manifest = nextManifest;
    this.vault = nextVault;
    this.unlockedDeks.set(newDekVersion, newDek);
    this.recordLoadedDigests();

    this.appendAuditEvent({
      action: 'DEK_ROTATION',
      actor,
      outcome: 'SUCCESS',
      rmkVersion: manifest.activeRmkVersion,
      dekVersion: newDekVersion,
      details: `Rotated DEK v${previousDekVersion} → v${newDekVersion} and re-encrypted ${entryIds.length} secret(s) with 100% verification.${
        reason ? ` Reason: ${reason}` : ''
      }`,
    });

    return {
      previousDekVersion,
      newDekVersion,
      reencryptedSecrets: entryIds.length,
      rotatedAt: now,
    };
  }

  /**
   * Controlled RMK Rotation & Atomic DEK Rewrap:
   * Mints RMK v(M+1), refreshes KMS cache (picking up newly rotated Azure Key Vault KEK versions),
   * seals via platform protector, rewraps ALL DEKs in keyring under RMK v(M+1),
   * verifies unseal + unwrap + canary decrypt, and commits atomically without modifying vault ciphertexts.
   */
  async rotateRmkAndRewrapDeks(actor: string, reason?: string): Promise<{
    previousRmkVersion: number;
    newRmkVersion: number;
    newRmkFingerprint: string;
    rewrappedDekCount: number;
    rotatedAt: string;
  }> {
    this.assertUnlocked();
    const manifest = this.manifest!;
    const previousRmkVersion = manifest.activeRmkVersion;
    const newRmkVersion = previousRmkVersion + 1;
    const newRmk = crypto.randomBytes(32);
    const newFingerprint = computeKeyFingerprint(newRmk);
    const now = new Date().toISOString();

    // Invalidate protector cache so external KMS (e.g., Azure Key Vault) wraps with the newest KEK version
    this.protector.invalidateCache?.();
    const sealed = await this.protector.sealRmk(newRmk, newRmkVersion);
    const verifyUnseal = await this.protector.unsealRmk(sealed.sealedRef, sealed.metadata);
    if (!crypto.timingSafeEqual(newRmk, verifyUnseal)) {
      verifyUnseal.fill(0);
      newRmk.fill(0);
      throw new Error('RMK rotation aborted: platform protector unseal verification failed.');
    }
    verifyUnseal.fill(0);

    const rewrappedKeys: DekKeyRecord[] = [];
    for (const keyRec of manifest.keys) {
      const dekBytes = this.unlockedDeks.get(keyRec.dekVersion);
      if (!dekBytes) {
        newRmk.fill(0);
        throw new Error(`RMK rewrap aborted: DEK v${keyRec.dekVersion} not unlocked.`);
      }
      const nextAad = `indozuki-dek-v2|dek:${keyRec.dekVersion}|rmk:${newRmkVersion}|vault:${manifest.vaultId}`;
      const wrappedDek = aesGcmEncrypt(newRmk, dekBytes, nextAad);
      // Verify immediate unwrap with newRmk
      const checkDek = aesGcmDecrypt(newRmk, wrappedDek, nextAad);
      const eq = crypto.timingSafeEqual(dekBytes, checkDek);
      checkDek.fill(0);
      if (!eq) {
        newRmk.fill(0);
        throw new Error(`RMK rewrap aborted: unwrap verification failed for DEK v${keyRec.dekVersion}.`);
      }
      rewrappedKeys.push({
        ...keyRec,
        rmkVersion: newRmkVersion,
        rmkFingerprint: newFingerprint,
        wrappedDek,
      });
    }

    const protectorDesc = this.protector.describe();
    const nextManifest: KeyringManifest = {
      ...manifest,
      activeRmkVersion: newRmkVersion,
      activeRmkFingerprint: newFingerprint,
      lastRmkRotatedAt: now,
      lastRotatedAt: now,
      protector: {
        ...protectorDesc,
        sealedRef: sealed.sealedRef,
        sealedMeta: sealed.metadata,
      },
      keys: rewrappedKeys,
    };

    writeJsonAtomically(this.keyringPath, nextManifest);

    if (this.activeRmk) this.activeRmk.fill(0);
    this.activeRmk = newRmk;
    this.manifest = nextManifest;
    this.recordLoadedDigests();

    this.appendAuditEvent({
      action: 'RMK_ROTATION_REWRAP',
      actor,
      outcome: 'SUCCESS',
      rmkVersion: newRmkVersion,
      dekVersion: manifest.activeDekVersion,
      details: `Rotated RMK v${previousRmkVersion} → v${newRmkVersion} (${newFingerprint}) under ${protectorDesc.displayName} and rewrapped ${rewrappedKeys.length} DEK(s).${
        reason ? ` Reason: ${reason}` : ''
      }`,
    });

    return {
      previousRmkVersion,
      newRmkVersion,
      newRmkFingerprint: newFingerprint,
      rewrappedDekCount: rewrappedKeys.length,
      rotatedAt: now,
    };
  }

  // ---------------------------------------------------------------------------
  // Passphrase-Protected Key Backup, Non-Destructive Validation & DR Restore
  // ---------------------------------------------------------------------------

  async exportProtectedBackup(passphrase: string, actor: string): Promise<ProtectedRecoveryBundle> {
    this.assertUnlocked();
    const passCheck = validateBackupPassphrase(passphrase);
    if (!passCheck.valid) {
      throw new Error(passCheck.error);
    }

    const manifest = this.manifest!;
    const rmk = this.activeRmk!;
    const now = new Date().toISOString();
    const salt = crypto.randomBytes(32);

    const wrappingKey = crypto.scryptSync(passphrase, salt, SCRYPT_PARAMS.keyLength, {
      N: SCRYPT_PARAMS.N,
      r: SCRYPT_PARAMS.r,
      p: SCRYPT_PARAMS.p,
    });

    try {
      const payloadObject = {
        vaultId: manifest.vaultId,
        rmkVersion: manifest.activeRmkVersion,
        rmkFingerprint: manifest.activeRmkFingerprint,
        rmkBase64: rmk.toString('base64'),
        activeDekVersion: manifest.activeDekVersion,
        canaryEnvelope: manifest.canaryEnvelope,
        keys: manifest.keys,
      };
      const aad = `indozuki-recovery-bundle-v1|vault:${manifest.vaultId}|rmk:${manifest.activeRmkVersion}`;
      const plainBuf = Buffer.from(JSON.stringify(payloadObject), 'utf8');
      const envelope = aesGcmEncrypt(wrappingKey, plainBuf, aad);
      plainBuf.fill(0);

      const unsignedBundle: Omit<ProtectedRecoveryBundle, 'integritySha256'> = {
        format: 'INDOZUKI_KEY_RECOVERY_BUNDLE',
        bundleVersion: 1,
        vaultId: manifest.vaultId,
        createdAt: now,
        createdBy: actor,
        sourceHostname: os.hostname(),
        sourcePlatform: process.platform,
        sourceProtectorType: this.protector.type,
        rmkVersion: manifest.activeRmkVersion,
        rmkFingerprint: manifest.activeRmkFingerprint,
        activeDekVersion: manifest.activeDekVersion,
        dekCount: manifest.keys.length,
        kdf: {
          algorithm: 'scrypt',
          salt: salt.toString('base64'),
          N: SCRYPT_PARAMS.N,
          r: SCRYPT_PARAMS.r,
          p: SCRYPT_PARAMS.p,
          keyLength: 32,
        },
        envelope,
      };

      const integritySha256 = computeBundleIntegrityHash(unsignedBundle);
      const bundle: ProtectedRecoveryBundle = { ...unsignedBundle, integritySha256 };

      manifest.lastBackupAt = now;
      manifest.lastBackupRmkVersion = manifest.activeRmkVersion;
      manifest.lastBackupDekVersion = manifest.activeDekVersion;
      manifest.lastBackupFingerprint = manifest.activeRmkFingerprint;
      writeJsonAtomically(this.keyringPath, manifest);

      this.appendAuditEvent({
        action: 'BACKUP_EXPORT',
        actor,
        outcome: 'SUCCESS',
        rmkVersion: manifest.activeRmkVersion,
        dekVersion: manifest.activeDekVersion,
        details: `Exported passphrase-protected recovery bundle (RMK v${manifest.activeRmkVersion}, DEK v${manifest.activeDekVersion}, SHA-256 ${integritySha256.slice(0, 12)}...).`,
      });

      return bundle;
    } finally {
      wrappingKey.fill(0);
    }
  }

  private decryptRecoveryBundlePayload(
    bundle: ProtectedRecoveryBundle,
    passphrase: string
  ): {
    integrityVerified: boolean;
    payload: {
      vaultId: string;
      rmkVersion: number;
      rmkFingerprint: string;
      rmkBase64: string;
      activeDekVersion: number;
      canaryEnvelope: AesGcmEnvelope;
      keys: DekKeyRecord[];
    };
  } {
    if (!bundle || bundle.format !== 'INDOZUKI_KEY_RECOVERY_BUNDLE' || bundle.bundleVersion !== 1) {
      throw new Error('Invalid recovery bundle format. Expected INDOZUKI_KEY_RECOVERY_BUNDLE v1.');
    }

    const { integritySha256, ...unsigned } = bundle;
    const expectedHash = computeBundleIntegrityHash(unsigned);
    const expectedBuf = Buffer.from(expectedHash, 'utf8');
    const actualBuf = Buffer.from(String(integritySha256 || ''), 'utf8');
    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      throw new Error('Recovery bundle integrity check failed (SHA-256 mismatch; file may be corrupted or tampered).');
    }

    // Validate scrypt KDF parameters to prevent malformed or abusive resource-exhaustion bundles
    if (
      !bundle.kdf ||
      bundle.kdf.algorithm !== 'scrypt' ||
      bundle.kdf.keyLength !== 32 ||
      !Number.isInteger(bundle.kdf.N) ||
      bundle.kdf.N < 16384 ||
      bundle.kdf.N > 131072 ||
      (bundle.kdf.N & (bundle.kdf.N - 1)) !== 0 ||
      !Number.isInteger(bundle.kdf.r) ||
      bundle.kdf.r < 1 ||
      bundle.kdf.r > 16 ||
      !Number.isInteger(bundle.kdf.p) ||
      bundle.kdf.p < 1 ||
      bundle.kdf.p > 4
    ) {
      throw new Error('Recovery bundle KDF parameters are invalid or outside supported security bounds.');
    }

    const salt = Buffer.from(bundle.kdf.salt, 'base64');
    const wrappingKey = crypto.scryptSync(passphrase, salt, bundle.kdf.keyLength, {
      N: bundle.kdf.N,
      r: bundle.kdf.r,
      p: bundle.kdf.p,
    });

    try {
      const expectedAad = `indozuki-recovery-bundle-v1|vault:${bundle.vaultId}|rmk:${bundle.rmkVersion}`;
      const plainBuf = aesGcmDecrypt(wrappingKey, bundle.envelope, expectedAad);
      const payload = JSON.parse(plainBuf.toString('utf8'));
      plainBuf.fill(0);
      return { integrityVerified: true, payload };
    } catch {
      throw new Error('Recovery bundle decryption failed (incorrect recovery passphrase or corrupted envelope).');
    } finally {
      wrappingKey.fill(0);
    }
  }

  /**
   * Non-destructive dry-run validation of a Protected Key Backup bundle.
   * Never mutates live keys or vault state.
   */
  async validateRecoveryBundle(
    bundle: ProtectedRecoveryBundle,
    passphrase: string,
    actor: string
  ): Promise<RecoveryValidationResult> {
    const warnings: string[] = [];
    try {
      const { integrityVerified, payload } = this.decryptRecoveryBundlePayload(bundle, passphrase);
      const rmkBytes = Buffer.from(payload.rmkBase64, 'base64');
      const computedFp = computeKeyFingerprint(rmkBytes);
      const fingerprintVerified = computedFp === bundle.rmkFingerprint && computedFp === payload.rmkFingerprint;

      // Verify all DEKs in the bundle unwrap cleanly under the recovered RMK
      const testDeks = new Map<number, Buffer>();
      try {
        for (const k of payload.keys) {
          const aad = `indozuki-dek-v2|dek:${k.dekVersion}|rmk:${k.rmkVersion}|vault:${payload.vaultId}`;
          testDeks.set(k.dekVersion, aesGcmDecrypt(rmkBytes, k.wrappedDek, aad));
        }
        const activeDek = testDeks.get(payload.activeDekVersion);
        if (!activeDek) throw new Error('Bundle is missing its active DEK record.');
        const canaryAad = `indozuki-canary-v2|dek:${payload.activeDekVersion}|vault:${payload.vaultId}`;
        const canary = aesGcmDecrypt(activeDek, payload.canaryEnvelope, canaryAad).toString('utf8');
        if (canary !== CANARY_PLAINTEXT) throw new Error('Bundle canary decryption mismatch.');
      } finally {
        rmkBytes.fill(0);
        for (const b of testDeks.values()) b.fill(0);
      }

      const matchesLiveVaultId = Boolean(this.manifest && this.manifest.vaultId === payload.vaultId);
      const matchesLiveRmkFingerprint = Boolean(
        this.manifest && this.manifest.activeRmkFingerprint === computedFp
      );

      if (this.manifest && !matchesLiveVaultId) {
        warnings.push('Bundle belongs to a different Vault ID than the currently loaded vault.');
      }
      if (this.manifest && matchesLiveVaultId && !matchesLiveRmkFingerprint) {
        warnings.push(
          `Bundle contains RMK v${payload.rmkVersion} (${computedFp}), while live vault uses RMK v${this.manifest.activeRmkVersion} (${this.manifest.activeRmkFingerprint}).`
        );
      }
      if (this.manifest && payload.activeDekVersion < this.manifest.activeDekVersion) {
        warnings.push(
          `Bundle active DEK v${payload.activeDekVersion} is older than current DEK v${this.manifest.activeDekVersion}. Export a fresh backup.`
        );
      }

      if (this.manifest && this.isUnlocked()) {
        this.manifest.lastRecoveryValidatedAt = new Date().toISOString();
        writeJsonAtomically(this.keyringPath, this.manifest);
      }

      this.appendAuditEvent({
        action: 'BACKUP_VALIDATE',
        actor,
        outcome: 'SUCCESS',
        rmkVersion: payload.rmkVersion,
        dekVersion: payload.activeDekVersion,
        details: `Validated recovery bundle (RMK v${payload.rmkVersion}, ${payload.keys.length} DEKs, SHA-256 & canary verified).`,
      });

      return {
        valid: integrityVerified && fingerprintVerified,
        integrityVerified,
        passphraseVerified: true,
        fingerprintVerified,
        matchesLiveVaultId,
        matchesLiveRmkFingerprint,
        bundleRmkVersion: payload.rmkVersion,
        bundleActiveDekVersion: payload.activeDekVersion,
        bundleDekCount: payload.keys.length,
        bundleCreatedAt: bundle.createdAt,
        sourcePlatform: bundle.sourcePlatform,
        sourceProtectorType: bundle.sourceProtectorType,
        warnings,
      };
    } catch (err: any) {
      this.appendAuditEvent({
        action: 'BACKUP_VALIDATE',
        actor,
        outcome: 'FAILED',
        details: `Recovery bundle validation failed: ${err?.message || 'invalid bundle'}`,
      });
      return {
        valid: false,
        integrityVerified: false,
        passphraseVerified: false,
        fingerprintVerified: false,
        matchesLiveVaultId: false,
        matchesLiveRmkFingerprint: false,
        bundleRmkVersion: bundle?.rmkVersion || 0,
        bundleActiveDekVersion: bundle?.activeDekVersion || 0,
        bundleDekCount: bundle?.dekCount || 0,
        bundleCreatedAt: bundle?.createdAt || '',
        sourcePlatform: bundle?.sourcePlatform || 'unknown',
        sourceProtectorType: bundle?.sourceProtectorType || 'linux_os_keystore',
        warnings,
        error: err?.message || 'Recovery bundle validation failed.',
      };
    }
  }

  /**
   * Restores RMK + DEK keyring from a Protected Recovery Bundle, seals the recovered RMK
   * under the CURRENT host's platform protector (enabling Windows/Linux server migration and
   * Locked Recovery Mode unlock), verifies every existing vault secret decrypts cleanly, and unlocks!
   */
  async restoreFromRecoveryBundle(
    bundle: ProtectedRecoveryBundle,
    passphrase: string,
    actor: string
  ): Promise<{
    restored: boolean;
    rmkVersion: number;
    activeDekVersion: number;
    secretsVerified: number;
    protectorDisplayName: string;
  }> {
    const { payload } = this.decryptRecoveryBundlePayload(bundle, passphrase);
    const recoveredRmk = Buffer.from(payload.rmkBase64, 'base64');
    const computedFp = computeKeyFingerprint(recoveredRmk);
    if (computedFp !== payload.rmkFingerprint) {
      recoveredRmk.fill(0);
      throw new Error('Recovered RMK fingerprint mismatch inside backup bundle.');
    }

    const recoveredDeks = new Map<number, Buffer>();
    try {
      for (const k of payload.keys) {
        const aad = `indozuki-dek-v2|dek:${k.dekVersion}|rmk:${k.rmkVersion}|vault:${payload.vaultId}`;
        recoveredDeks.set(k.dekVersion, aesGcmDecrypt(recoveredRmk, k.wrappedDek, aad));
      }
      const activeDek = recoveredDeks.get(payload.activeDekVersion);
      if (!activeDek) {
        throw new Error(`Recovered bundle is missing active DEK v${payload.activeDekVersion}.`);
      }

      const canaryAad = `indozuki-canary-v2|dek:${payload.activeDekVersion}|vault:${payload.vaultId}`;
      const canary = aesGcmDecrypt(activeDek, payload.canaryEnvelope, canaryAad).toString('utf8');
      if (canary !== CANARY_PLAINTEXT) {
        throw new Error('Recovered keyring failed canary integrity check.');
      }

      // If an encrypted vault file already exists on disk, verify EVERY secret decrypts cleanly before committing!
      let vaultFile: SecretVaultFile;
      if (fs.existsSync(this.vaultPath)) {
        vaultFile = JSON.parse(fs.readFileSync(this.vaultPath, 'utf8')) as SecretVaultFile;
      } else {
        vaultFile = {
          schemaVersion: 2,
          vaultId: payload.vaultId,
          updatedAt: new Date().toISOString(),
          entries: {},
        };
      }

      let secretsVerified = 0;
      for (const rec of Object.values(vaultFile.entries)) {
        const dek = recoveredDeks.get(rec.dekVersion);
        if (!dek) {
          throw new Error(
            `Recovery bundle does not contain DEK v${rec.dekVersion} required by vault secret "${rec.id}".`
          );
        }
        const expectedAad = `indozuki-secret-v2|id:${rec.id}|cat:${rec.category}|dek:${rec.dekVersion}`;
        const plain = aesGcmDecrypt(dek, rec.envelope, expectedAad);
        plain.fill(0);
        secretsVerified++;
      }

      // Seal the recovered RMK under the CURRENT host's active protector (e.g. new Windows DPAPI or Linux keystore)
      const sealed = await this.protector.sealRmk(recoveredRmk, payload.rmkVersion);
      const unsealCheck = await this.protector.unsealRmk(sealed.sealedRef, sealed.metadata);
      if (!crypto.timingSafeEqual(recoveredRmk, unsealCheck)) {
        unsealCheck.fill(0);
        throw new Error('Failed to verify newly sealed RMK on target host during recovery.');
      }
      unsealCheck.fill(0);

      const now = new Date().toISOString();
      const protectorDesc = this.protector.describe();
      const legacyInfo = this.detectLegacyArtifacts();

      const restoredManifest: KeyringManifest = {
        schemaVersion: 2,
        vaultId: payload.vaultId,
        activeRmkVersion: payload.rmkVersion,
        activeRmkFingerprint: computedFp,
        activeDekVersion: payload.activeDekVersion,
        provisioningStatus: 'RECOVERED_FROM_BACKUP',
        provisionedAt: this.manifest?.provisionedAt || bundle.createdAt || now,
        lastRotatedAt: this.manifest?.lastRotatedAt,
        lastRmkRotatedAt: this.manifest?.lastRmkRotatedAt,
        lastBackupAt: bundle.createdAt,
        lastBackupRmkVersion: payload.rmkVersion,
        lastBackupDekVersion: payload.activeDekVersion,
        lastBackupFingerprint: computedFp,
        lastRecoveryValidatedAt: now,
        lastSelfTestAt: now,
        lastSelfTestPassed: true,
        protector: {
          ...protectorDesc,
          sealedRef: sealed.sealedRef,
          sealedMeta: sealed.metadata,
        },
        canaryEnvelope: payload.canaryEnvelope,
        keys: payload.keys,
        legacyMigration: this.manifest?.legacyMigration || {
          status: legacyInfo.hasLegacyV1Profile ? 'PENDING' : 'NOT_APPLICABLE',
          legacyKeyfilePresent: legacyInfo.legacyKeyfilePresent,
          legacyEnvVarPresent: legacyInfo.legacyEnvVarPresent,
          migratedSecretIds: [],
        },
      };

      writeJsonAtomically(this.keyringPath, restoredManifest);
      if (!fs.existsSync(this.vaultPath)) {
        writeJsonAtomically(this.vaultPath, vaultFile);
      }

      this.clearInMemoryKeys();
      this.manifest = restoredManifest;
      this.vault = vaultFile;
      this.activeRmk = recoveredRmk;
      this.unlockedDeks = recoveredDeks;
      this.vaultState = 'HEALTHY';
      this.lockedReason = undefined;
      this.initialized = true;
      this.recordLoadedDigests();

      this.appendAuditEvent({
        action: 'RECOVERY_RESTORE',
        actor,
        outcome: 'SUCCESS',
        rmkVersion: payload.rmkVersion,
        dekVersion: payload.activeDekVersion,
        details: `Recovered RMK v${payload.rmkVersion} (${computedFp}) & ${payload.keys.length} DEK(s) from backup, sealed under ${protectorDesc.displayName}, and verified ${secretsVerified} secret(s).`,
      });

      return {
        restored: true,
        rmkVersion: payload.rmkVersion,
        activeDekVersion: payload.activeDekVersion,
        secretsVerified,
        protectorDisplayName: protectorDesc.displayName,
      };
    } catch (err) {
      recoveredRmk.fill(0);
      for (const b of recoveredDeks.values()) b.fill(0);
      this.appendAuditEvent({
        action: 'RECOVERY_RESTORE',
        actor,
        outcome: 'FAILED',
        details: `Recovery restore failed: ${(err as any)?.message || 'unknown error'}`,
      });
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Live Encryption Self-Test & Status Reporting
  // ---------------------------------------------------------------------------

  async runSelfTest(actor = 'system:self_test'): Promise<SelfTestResult> {
    const testedAt = new Date().toISOString();
    if (!this.isUnlocked() || !this.manifest || !this.vault) {
      return {
        passed: false,
        testedAt,
        rmkUnsealOk: false,
        dekUnwrapOk: false,
        canaryDecryptOk: false,
        roundTripEncryptDecryptOk: false,
        aadTamperRejectionOk: false,
        secretsVerifiedCount: 0,
        secretsFailedCount: Object.keys(this.vault?.entries || {}).length,
        error: this.lockedReason || 'Vault is locked and requires recovery.',
      };
    }

    const manifest = this.manifest;
    let rmkUnsealOk = false;
    let dekUnwrapOk = false;
    let canaryDecryptOk = false;
    let roundTripEncryptDecryptOk = false;
    let aadTamperRejectionOk = false;
    let secretsVerifiedCount = 0;
    let secretsFailedCount = 0;

    try {
      // 1. Live protector unseal check
      const effectiveSealedMeta: Record<string, unknown> = {
        ...(manifest.protector.sealedMeta || {}),
        ...(manifest.protector.dpapiScope ? { dpapiScope: manifest.protector.dpapiScope } : {}),
      };
      const liveRmk = await this.protector.unsealRmk(
        manifest.protector.sealedRef!,
        effectiveSealedMeta
      );
      rmkUnsealOk = computeKeyFingerprint(liveRmk) === manifest.activeRmkFingerprint;

      // 2. Live DEK unwrap check
      const activeRec = manifest.keys.find((k) => k.dekVersion === manifest.activeDekVersion);
      if (!activeRec) throw new Error('Active DEK missing in keyring.');
      const dekAad = `indozuki-dek-v2|dek:${activeRec.dekVersion}|rmk:${activeRec.rmkVersion}|vault:${manifest.vaultId}`;
      const liveDek = aesGcmDecrypt(liveRmk, activeRec.wrappedDek, dekAad);
      dekUnwrapOk = true;
      liveRmk.fill(0);

      // 3. Live canary check
      const canaryAad = `indozuki-canary-v2|dek:${manifest.activeDekVersion}|vault:${manifest.vaultId}`;
      const canary = aesGcmDecrypt(liveDek, manifest.canaryEnvelope, canaryAad).toString('utf8');
      canaryDecryptOk = canary === CANARY_PLAINTEXT;

      // 4. Synthetic encrypt/decrypt round-trip + AAD tamper rejection
      const sample = `selftest-${crypto.randomBytes(12).toString('hex')}`;
      const sampleAad = 'indozuki-selftest-aad';
      const env = aesGcmEncrypt(liveDek, Buffer.from(sample, 'utf8'), sampleAad);
      const dec = aesGcmDecrypt(liveDek, env, sampleAad).toString('utf8');
      roundTripEncryptDecryptOk = dec === sample;

      try {
        aesGcmDecrypt(liveDek, env, 'tampered-aad');
        aadTamperRejectionOk = false;
      } catch {
        aadTamperRejectionOk = true;
      }
      liveDek.fill(0);

      // 5. Verify all stored secrets decrypt cleanly
      for (const id of Object.keys(this.vault.entries)) {
        try {
          const s = this.getDecryptedSecretInternal(id);
          if (s) secretsVerifiedCount++;
          else secretsFailedCount++;
        } catch {
          secretsFailedCount++;
        }
      }

      const passed =
        rmkUnsealOk &&
        dekUnwrapOk &&
        canaryDecryptOk &&
        roundTripEncryptDecryptOk &&
        aadTamperRejectionOk &&
        secretsFailedCount === 0;

      manifest.lastSelfTestAt = testedAt;
      manifest.lastSelfTestPassed = passed;
      writeJsonAtomically(this.keyringPath, manifest);
      this.recordLoadedDigests();

      this.appendAuditEvent({
        action: 'SELF_TEST',
        actor,
        outcome: passed ? 'SUCCESS' : 'FAILED',
        details: passed
          ? `Cryptographic self-test passed (RMK unseal, DEK unwrap, canary, AAD tamper check, ${secretsVerifiedCount} secret(s) verified).`
          : `Cryptographic self-test detected failures (${secretsFailedCount} secret(s) failed).`,
      });

      return {
        passed,
        testedAt,
        rmkUnsealOk,
        dekUnwrapOk,
        canaryDecryptOk,
        roundTripEncryptDecryptOk,
        aadTamperRejectionOk,
        secretsVerifiedCount,
        secretsFailedCount,
      };
    } catch (err: any) {
      this.appendAuditEvent({
        action: 'SELF_TEST',
        actor,
        outcome: 'FAILED',
        details: `Cryptographic self-test failed: ${err?.message || 'unknown error'}`,
      });
      return {
        passed: false,
        testedAt,
        rmkUnsealOk,
        dekUnwrapOk,
        canaryDecryptOk,
        roundTripEncryptDecryptOk,
        aadTamperRejectionOk,
        secretsVerifiedCount,
        secretsFailedCount,
        error: err?.message || 'Self-test failed.',
      };
    }
  }

  getStatus(): SecretManagementStatus {
    this.syncVaultIfUpdated();
    const manifest = this.manifest;
    const entries = Object.values(this.vault?.entries || {});
    const secretCountsByCategory: Record<SecretCategory, number> = {
      database: 0,
      smtp: 0,
      api_key: 0,
      ldap_ad: 0,
      custom: 0,
    };
    for (const e of entries) {
      if (e.category in secretCountsByCategory) {
        secretCountsByCategory[e.category]++;
      }
    }

    const protectorDesc = this.protector.describe();
    const isPrerequisiteMissing = Boolean(protectorDesc.prerequisiteMissing);

    let recoveryReadiness: RecoveryReadiness = 'BACKUP_RECOMMENDED';
    let recoveryReadinessReason =
      'No Protected Key Backup has been exported yet. Export and store a passphrase-protected recovery bundle offline before production cutover or server migration.';

    if (isPrerequisiteMissing) {
      recoveryReadiness = 'RECOVERY_REQUIRED';
      recoveryReadinessReason =
        protectorDesc.prerequisiteInstructions ||
        this.lockedReason ||
        'Configure a production-grade key protector (Azure Key Vault Managed Identity or orchestrator secret) before operating in production.';
    } else if (this.vaultState === 'LOCKED_RECOVERY_REQUIRED') {
      recoveryReadiness = 'RECOVERY_REQUIRED';
      recoveryReadinessReason =
        this.lockedReason ||
        'Vault is locked because the Root Master Key could not be unsealed. Upload a Protected Key Backup to unlock.';
    } else if (manifest?.lastBackupAt) {
      const backupOutdated =
        (manifest.lastBackupRmkVersion ?? 0) < manifest.activeRmkVersion ||
        (manifest.lastBackupDekVersion ?? 0) < manifest.activeDekVersion;
      if (backupOutdated) {
        recoveryReadiness = 'BACKUP_STALE';
        recoveryReadinessReason = `Keys were rotated since the last backup (Backup covered RMK v${manifest.lastBackupRmkVersion}/DEK v${manifest.lastBackupDekVersion}; active is RMK v${manifest.activeRmkVersion}/DEK v${manifest.activeDekVersion}). Export a fresh backup.`;
      } else {
        recoveryReadiness = 'READY';
        recoveryReadinessReason = `Protected Key Backup matches active RMK v${manifest.activeRmkVersion} and DEK v${manifest.activeDekVersion}.`;
      }
    }

    const encryptionHealth: 'HEALTHY' | 'WARNING' | 'CRITICAL' =
      isPrerequisiteMissing || this.vaultState === 'LOCKED_RECOVERY_REQUIRED'
        ? 'CRITICAL'
        : this.vaultState !== 'HEALTHY' || manifest?.lastSelfTestPassed === false
        ? 'CRITICAL'
        : !protectorDesc.productionGrade ||
          recoveryReadiness === 'BACKUP_RECOMMENDED' ||
          recoveryReadiness === 'BACKUP_STALE'
        ? 'WARNING'
        : 'HEALTHY';

    const legacyInfo = this.detectLegacyArtifacts();
    const legacyMigration: LegacyMigrationRecord = manifest?.legacyMigration
      ? {
          ...manifest.legacyMigration,
          legacyKeyfilePresent: legacyInfo.legacyKeyfilePresent,
          legacyEnvVarPresent: legacyInfo.legacyEnvVarPresent,
        }
      : {
          status: legacyInfo.hasLegacyV1Profile ? 'PENDING' : 'NOT_APPLICABLE',
          legacyKeyfilePresent: legacyInfo.legacyKeyfilePresent,
          legacyEnvVarPresent: legacyInfo.legacyEnvVarPresent,
          migratedSecretIds: [],
        };

    const persistedKeyVaultVersion =
      typeof manifest?.protector?.sealedMeta?.keyVersion === 'string'
        ? manifest.protector.sealedMeta.keyVersion
        : undefined;
    const persistedDpapiScope = manifest?.protector?.dpapiScope || protectorDesc.dpapiScope;
    const persistedAclEnforced =
      typeof manifest?.protector?.sealedMeta?.aclEnforced === 'boolean'
        ? manifest.protector.sealedMeta.aclEnforced
        : protectorDesc.aclEnforced;

    const protectorSnapshot = manifest?.protector
      ? {
          ...protectorDesc,
          dpapiScope: persistedDpapiScope,
          aclEnforced: persistedAclEnforced,
          keyVaultKeyVersion: persistedKeyVaultVersion || protectorDesc.keyVaultKeyVersion,
          sealedRef: undefined, // Never expose raw filesystem path of sealed RMK over API
          sealedMeta: undefined,
        }
      : protectorDesc;

    return {
      vaultId: manifest?.vaultId || null,
      vaultState: this.vaultState,
      provisioningStatus: isPrerequisiteMissing
        ? 'PREREQUISITE_REQUIRED'
        : manifest?.provisioningStatus || 'NOT_PROVISIONED',
      lockedReason: this.lockedReason,
      activeRmkVersion: manifest?.activeRmkVersion || 0,
      activeDekVersion: manifest?.activeDekVersion || 0,
      activeRmkFingerprint: manifest?.activeRmkFingerprint || null,
      totalDekVersions: manifest?.keys.length || 0,
      provisionedAt: manifest?.provisionedAt,
      lastRotationAt: manifest?.lastRotatedAt,
      lastRmkRotationAt: manifest?.lastRmkRotatedAt,
      lastBackupAt: manifest?.lastBackupAt,
      lastRecoveryValidatedAt: manifest?.lastRecoveryValidatedAt,
      lastSelfTestAt: manifest?.lastSelfTestAt,
      encryptionHealth,
      recoveryReadiness,
      recoveryReadinessReason,
      protector: protectorSnapshot,
      totalSecrets: entries.length,
      secretCountsByCategory,
      legacyMigration,
      dpapiGuidance: {
        activePlatform: process.platform,
        recommendedWindowsIdentity:
          'Dedicated Windows Service Account (e.g., NT SERVICE\\IndozukiInAsset or Active Directory gMSA)',
        currentUserScopeSummary:
          'CurrentUser Scope (Recommended): Binds the Root Master Key strictly to the INDOZUKI Windows Service account. Automatic NTFS ACLs restrict the keystore directory to SYSTEM + the service identity. Other local users cannot unwrap it; service-account changes or server replacement require a Protected Recovery Bundle.',
        localMachineScopeSummary:
          'LocalMachine Scope (INDOZUKI_DPAPI_SCOPE=LocalMachine): Binds the Root Master Key to the Windows Server machine key with automatic NTFS ACL hardening (inheritance removed; Users/Everyone stripped; access granted only to SYSTEM + service identity). Survives service-account credential resets on the same host.',
        migrationRequirement:
          'Windows DPAPI blobs are non-portable across servers or OS rebuilds. Always export and validate a passphrase-protected Recovery Bundle before server migration, OS upgrade, or service-account changes.',
        serviceAccountChangeProcedure:
          'Before changing the Windows Service account: (1) Export and dry-run validate a Protected Recovery Bundle. (2) Reassign the Windows Service logon identity and update INDOZUKI_WINDOWS_SERVICE_IDENTITY if set. (3) Restart the service (enters fail-closed Locked Recovery Mode). (4) Restore the Recovery Bundle in Admin → Secret Management to re-seal RMK under the new service account and re-apply NTFS ACLs.',
        serverReplacementProcedure:
          'For server replacement or OS rebuild: (1) Export and validate a Protected Recovery Bundle on the source server. (2) Install INDOZUKI on the replacement server and restore database + data/secrets-vault.enc.json + data/secrets-keyring.manifest.json (do NOT copy old .dpapi blobs). (3) Start the service (enters fail-closed Locked Recovery Mode). (4) Restore the Recovery Bundle to seal the RMK under the new server DPAPI identity and run Encryption Self-Test. (Azure Key Vault deployments skip manual key transfer completely via Managed Identity + portable manifest.)',
      },
    };
  }

  buildAuditCsv(): string {
    const events = this.readAuditLog();
    const esc = (v: unknown) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = [
      'Event ID',
      'Timestamp',
      'Action',
      'Outcome',
      'Actor',
      'Protector',
      'RMK Version',
      'DEK Version',
      'Secret ID',
      'Details',
      'Chain Hash',
    ].join(',');
    const rows = events.map((e) =>
      [
        e.id,
        e.timestamp,
        e.action,
        e.outcome,
        e.actor,
        e.protectorType || '',
        e.rmkVersion ?? '',
        e.dekVersion ?? '',
        e.secretId || '',
        e.details,
        e.entryHash,
      ]
        .map(esc)
        .join(',')
    );
    return [header, ...rows].join('\n');
  }
}

// Singleton service instance used across Express routes and database provider registry
let defaultSecretService: SecretManagementService | null = null;

export function configureDefaultSecretManagementService(
  opts?: SecretManagementServiceOptions | null
): void {
  if (!opts) {
    defaultSecretService = null;
    return;
  }
  defaultSecretService = new SecretManagementService(opts);
}

export function getSecretManagementService(): SecretManagementService {
  if (!defaultSecretService) {
    defaultSecretService = new SecretManagementService();
  }
  return defaultSecretService;
}

export async function initializeSecretManagementService(): Promise<SecretManagementStatus> {
  return getSecretManagementService().initialize('system:startup');
}
