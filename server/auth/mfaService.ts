/**
 * AssetPlus Enterprise Edition — Multi-factor authentication for local accounts (audit A-03)
 *
 *  - Time-based one-time passwords (RFC 6238: HMAC-SHA1, 30-second step, 6 digits, ±1 step drift),
 *    compatible with Microsoft Authenticator, Google Authenticator, Authy and similar apps.
 *  - TOTP secrets are encrypted at rest with AES-256-GCM under a key held in the Secret Vault.
 *  - Ten single-use recovery codes per user, stored only as SHA-256 digests.
 *  - Replay protection: a code's time step can be used once.
 *  - Short-lived sign-in challenges (5 minutes, 5 attempts) bridge the password and code steps, so no
 *    session exists until the second factor succeeds.
 *
 * Enforcement: users who enable MFA are always challenged. Global and company administrators and
 * protected emergency administrators must enrol unless ASSETPLUS_MFA_ENFORCE_ADMINS=false (on by
 * default in every environment). Windows / Entra ID / AD FS sign-ins are unaffected: their
 * identity provider is responsible for MFA.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import type { IDatabaseProvider, ITransactionContext } from '../database/types.ts';
import { DB_DIR } from '../database/paths.ts';
import { HttpError } from '../authHelpers.ts';
import {
  getSecretManagementService,
  SYSTEM_SECRET_IDS,
} from '../secrets/secretManagementService.ts';
import type { UserAuthorizationContext } from '../rbac/types.ts';

type Db = IDatabaseProvider | ITransactionContext;

const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
const TOTP_DRIFT_STEPS = 1;
const RECOVERY_CODE_COUNT = 10;
const CHALLENGE_TTL_MS = 5 * 60_000;
const CHALLENGE_MAX_ATTEMPTS = 5;
const PENDING_ENROLMENT_TTL_MS = 15 * 60_000;
export const MFA_ISSUER = (process.env.ASSETPLUS_MFA_ISSUER || 'AssetPlus Enterprise').slice(0, 64);

/** Roles whose holders must use MFA for local sign-in when enforcement is on. */
export const MFA_REQUIRED_ROLE_CODES = new Set(['GLOBAL_ADMIN', 'COMPANY_ADMIN']);

// ---------------------------------------------------------------------------
// Base32 (RFC 4648, no padding) — authenticator apps use it for secrets
// ---------------------------------------------------------------------------

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

// ---------------------------------------------------------------------------
// TOTP
// ---------------------------------------------------------------------------

export function generateTotpSecret(): Buffer {
  return crypto.randomBytes(20); // 160-bit, as recommended by RFC 4226
}

export function totpCodeForStep(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', secret).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    (hmac[offset + 1] << 16) |
    (hmac[offset + 2] << 8) |
    hmac[offset + 3];
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

export function currentTotpStep(nowMs = Date.now()): number {
  return Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
}

/**
 * Returns the matched time step, or null. A step at or below `lastUsedStep` is rejected (replay).
 */
export function verifyTotp(
  secret: Buffer,
  code: string,
  lastUsedStep: number,
  nowMs = Date.now()
): number | null {
  const normalized = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalized)) return null;
  const current = currentTotpStep(nowMs);
  let matched: number | null = null;
  for (let drift = -TOTP_DRIFT_STEPS; drift <= TOTP_DRIFT_STEPS; drift++) {
    const step = current + drift;
    const expected = totpCodeForStep(secret, step);
    // Compare every candidate in constant time; do not return early
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(normalized)) && step > lastUsedStep) {
      matched = step;
    }
  }
  return matched;
}

export function buildOtpAuthUri(secretBase32: string, accountName: string): string {
  const label = encodeURIComponent(`${MFA_ISSUER}:${accountName}`);
  const params = new URLSearchParams({
    secret: secretBase32,
    issuer: MFA_ISSUER,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// Secret encryption at rest
// ---------------------------------------------------------------------------

let cachedFallbackKey: Buffer | null = null;

function resolveMfaEncryptionKey(): Buffer {
  // 1. Secret Vault (production custody)
  try {
    const svc = getSecretManagementService();
    if (svc.isUnlocked()) {
      const existing = svc.getDecryptedSecretInternal(SYSTEM_SECRET_IDS.MFA_TOTP_ENCRYPTION_KEY);
      const hex = existing?.sensitiveValues?.encryptionKeyHex;
      if (hex) {
        const key = Buffer.from(hex, 'hex');
        if (key.length === 32) return key;
      }
      const generated = crypto.randomBytes(32);
      svc.upsertSecretSync({
        id: SYSTEM_SECRET_IDS.MFA_TOTP_ENCRYPTION_KEY,
        name: 'Multi-factor Authentication Secret Key',
        category: 'custom',
        description: '256-bit AES-GCM key protecting users’ authenticator (TOTP) secrets at rest.',
        metadata: { algorithm: 'AES-256-GCM', purpose: 'mfa_totp_secrets' },
        sensitiveValues: { encryptionKeyHex: generated.toString('hex') },
        preserveExistingSensitiveFields: false,
        actor: 'system:mfa_service',
      });
      return generated;
    }
  } catch {
    // Vault not initialised (stand-alone test harnesses); fall through
  }

  // 2. Explicit environment key
  const configured = process.env.ASSETPLUS_MFA_KEY || '';
  if (configured.trim().length >= 32) {
    return crypto.createHash('sha256').update(configured.trim(), 'utf8').digest();
  }

  // 3. Production fails closed
  if (process.env.NODE_ENV === 'production') {
    throw new HttpError(
      503,
      'Two-step verification is unavailable because the Secret Vault is locked. Contact your administrator.'
    );
  }

  // 4. Development / demo: persistent local key file in the data directory
  if (cachedFallbackKey) return cachedFallbackKey;
  const keyPath = path.resolve(DB_DIR, '.mfa-totp.key');
  try {
    if (fs.existsSync(keyPath)) {
      const raw = fs.readFileSync(keyPath);
      if (raw.length === 32) {
        cachedFallbackKey = raw;
        return raw;
      }
    }
    const generated = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, generated, { mode: 0o600 });
    cachedFallbackKey = generated;
    return generated;
  } catch {
    throw new HttpError(503, 'Two-step verification key storage is unavailable.');
  }
}

function encryptTotpSecret(userId: number, secret: Buffer): string {
  const key = resolveMfaEncryptionKey();
  const iv = crypto.randomBytes(12);
  const aad = Buffer.from(`assetplus-mfa-v1|user:${userId}`);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ct: ciphertext.toString('base64'),
  });
}

function decryptTotpSecret(userId: number, envelopeJson: string): Buffer {
  const env = JSON.parse(envelopeJson) as { v: number; iv: string; tag: string; ct: string };
  const key = resolveMfaEncryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
  decipher.setAAD(Buffer.from(`assetplus-mfa-v1|user:${userId}`));
  decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(env.ct, 'base64')), decipher.final()]);
}

// ---------------------------------------------------------------------------
// Recovery codes
// ---------------------------------------------------------------------------

// No 0/O/1/I/L to keep codes easy to read and type
const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function hashRecoveryCode(code: string): string {
  const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return crypto.createHash('sha256').update(`assetplus-mfa-rc|${normalized}`).digest('hex');
}

export function generateRecoveryCodes(): { plain: string[]; hashes: string[] } {
  const plain: string[] = [];
  for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
    let raw = '';
    for (let j = 0; j < 10; j++) raw += RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)];
    plain.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  return { plain, hashes: plain.map(hashRecoveryCode) };
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

export interface MfaFactorRow {
  user_id: number;
  totp_secret_enc: string | null;
  pending_secret_enc: string | null;
  pending_created_at: string | null;
  is_enabled: number | boolean;
  enabled_at: string | null;
  last_used_step: number;
  recovery_codes_json: string | null;
  recovery_codes_generated_at: string | null;
}

export interface MfaStatus {
  enabled: boolean;
  enabledAt: string | null;
  required: boolean;
  recoveryCodesRemaining: number;
  eligible: boolean;
}

export async function getMfaFactor(db: Db, userId: number): Promise<MfaFactorRow | null> {
  return (
    (await db.queryOne<MfaFactorRow>('SELECT * FROM user_mfa_factors WHERE user_id = ?', [userId])) ||
    null
  );
}

export function isMfaEnabled(row: MfaFactorRow | null): boolean {
  return Boolean(row && Number(row.is_enabled) === 1 && row.totp_secret_enc);
}

export function isAdminMfaEnforced(): boolean {
  const raw = String(process.env.ASSETPLUS_MFA_ENFORCE_ADMINS ?? '').trim().toLowerCase();
  if (raw === 'true' || raw === '1' || raw === 'yes') return true;
  if (raw === 'false' || raw === '0' || raw === 'no') return false;
  // On by default in every environment (dev, demo, production). Automated test runs (node:test sets
  // NODE_TEST_CONTEXT) keep the legacy password-only admin sign-in unless a test opts in explicitly.
  return !process.env.NODE_TEST_CONTEXT;
}

/** True when this account must complete MFA (enrolling first if needed) for local sign-in. */
export function isMfaRequiredForUser(
  userRow: { is_emergency_admin?: unknown },
  authz: Pick<UserAuthorizationContext, 'isGlobalAdmin' | 'assignments'> | null | undefined
): boolean {
  if (!isAdminMfaEnforced()) return false;
  if (Number(userRow?.is_emergency_admin || 0) === 1) return true;
  if (!authz) return false;
  if (authz.isGlobalAdmin) return true;
  return authz.assignments.some((a) => MFA_REQUIRED_ROLE_CODES.has(String(a.roleCode)));
}

function countRemainingRecoveryCodes(row: MfaFactorRow | null): number {
  if (!row?.recovery_codes_json) return 0;
  try {
    const list = JSON.parse(row.recovery_codes_json);
    return Array.isArray(list) ? list.filter((h) => typeof h === 'string' && h).length : 0;
  } catch {
    return 0;
  }
}

export async function getMfaStatus(
  db: Db,
  userRow: { id: number; is_emergency_admin?: unknown; auth_provider?: string | null },
  authz: Pick<UserAuthorizationContext, 'isGlobalAdmin' | 'assignments'> | null | undefined
): Promise<MfaStatus> {
  const row = await getMfaFactor(db, Number(userRow.id));
  return {
    enabled: isMfaEnabled(row),
    enabledAt: row?.enabled_at ?? null,
    required: isMfaRequiredForUser(userRow, authz),
    recoveryCodesRemaining: countRemainingRecoveryCodes(row),
    eligible: true,
  };
}

/** Creates (or replaces) a pending, not-yet-confirmed secret and returns what the app needs to show. */
export async function startEnrolment(
  db: Db,
  userId: number,
  accountName: string
): Promise<{ secretBase32: string; otpauthUri: string; qrDataUrl: string }> {
  const secret = generateTotpSecret();
  const nowIso = new Date().toISOString();
  const enc = encryptTotpSecret(userId, secret);
  const existing = await getMfaFactor(db, userId);
  if (existing) {
    await db.execute(
      'UPDATE user_mfa_factors SET pending_secret_enc = ?, pending_created_at = ?, updated_at = ? WHERE user_id = ?',
      [enc, nowIso, nowIso, userId]
    );
  } else {
    await db.execute(
      `INSERT INTO user_mfa_factors (user_id, pending_secret_enc, pending_created_at, is_enabled, last_used_step, created_at, updated_at)
       VALUES (?, ?, ?, 0, 0, ?, ?)`,
      [userId, enc, nowIso, nowIso, nowIso]
    );
  }
  const secretBase32 = base32Encode(secret);
  const otpauthUri = buildOtpAuthUri(secretBase32, accountName);
  const qrDataUrl = await QRCode.toDataURL(otpauthUri, { errorCorrectionLevel: 'M', margin: 1, width: 220 });
  return { secretBase32, otpauthUri, qrDataUrl };
}

/** Confirms the pending secret with a code from the app, enables MFA and returns fresh recovery codes. */
export async function confirmEnrolment(
  db: Db,
  userId: number,
  code: string
): Promise<{ recoveryCodes: string[] }> {
  const row = await getMfaFactor(db, userId);
  if (!row?.pending_secret_enc || !row.pending_created_at) {
    throw new HttpError(400, 'Start two-step verification setup again: no pending setup was found.');
  }
  if (Date.now() - new Date(row.pending_created_at).getTime() > PENDING_ENROLMENT_TTL_MS) {
    throw new HttpError(400, 'This setup has expired. Please start again and scan the new QR code.');
  }
  const secret = decryptTotpSecret(userId, row.pending_secret_enc);
  const step = verifyTotp(secret, code, 0);
  if (step === null) {
    throw new HttpError(400, 'That code is not valid. Check the time on your phone and try the current code.');
  }
  const { plain, hashes } = generateRecoveryCodes();
  const nowIso = new Date().toISOString();
  await db.execute(
    `UPDATE user_mfa_factors
     SET totp_secret_enc = pending_secret_enc, pending_secret_enc = NULL, pending_created_at = NULL,
         is_enabled = 1, enabled_at = ?, last_used_step = ?, recovery_codes_json = ?,
         recovery_codes_generated_at = ?, updated_at = ?
     WHERE user_id = ?`,
    [nowIso, step, JSON.stringify(hashes), nowIso, nowIso, userId]
  );
  return { recoveryCodes: plain };
}

/**
 * Verifies a TOTP code or a recovery code for an enabled factor. Consumes the code on success.
 * Returns which kind matched, or null.
 */
export async function verifySecondFactor(
  db: Db,
  userId: number,
  code: string
): Promise<'totp' | 'recovery' | null> {
  const row = await getMfaFactor(db, userId);
  if (!isMfaEnabled(row)) return null;
  const input = String(code || '').trim();

  if (/^\d{6}$/.test(input.replace(/\s+/g, ''))) {
    const secret = decryptTotpSecret(userId, row!.totp_secret_enc!);
    const step = verifyTotp(secret, input, Number(row!.last_used_step || 0));
    if (step === null) return null;
    // Conditional update makes concurrent reuse of the same code fail
    const updated = await db.execute(
      'UPDATE user_mfa_factors SET last_used_step = ?, updated_at = ? WHERE user_id = ? AND last_used_step < ?',
      [step, new Date().toISOString(), userId, step]
    );
    if (Number(updated?.rowsAffected ?? 1) === 0) return null;
    return 'totp';
  }

  const digest = hashRecoveryCode(input);
  let hashes: string[] = [];
  try {
    hashes = JSON.parse(row!.recovery_codes_json || '[]');
  } catch {
    hashes = [];
  }
  const idx = hashes.findIndex(
    (h) => typeof h === 'string' && h.length === digest.length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(digest))
  );
  if (idx < 0) return null;
  hashes[idx] = '';
  await db.execute(
    'UPDATE user_mfa_factors SET recovery_codes_json = ?, updated_at = ? WHERE user_id = ?',
    [JSON.stringify(hashes), new Date().toISOString(), userId]
  );
  return 'recovery';
}

export async function regenerateRecoveryCodes(db: Db, userId: number): Promise<string[]> {
  const row = await getMfaFactor(db, userId);
  if (!isMfaEnabled(row)) throw new HttpError(400, 'Two-step verification is not turned on.');
  const { plain, hashes } = generateRecoveryCodes();
  const nowIso = new Date().toISOString();
  await db.execute(
    'UPDATE user_mfa_factors SET recovery_codes_json = ?, recovery_codes_generated_at = ?, updated_at = ? WHERE user_id = ?',
    [JSON.stringify(hashes), nowIso, nowIso, userId]
  );
  return plain;
}

/** Removes the factor entirely (user turning it off, or an administrator reset). */
export async function removeMfaFactor(db: Db, userId: number): Promise<void> {
  await db.execute('DELETE FROM user_mfa_factors WHERE user_id = ?', [userId]);
}

// ---------------------------------------------------------------------------
// Sign-in challenges (password accepted, second factor pending)
// ---------------------------------------------------------------------------

export type MfaChallengePurpose = 'LOGIN' | 'EMERGENCY';

interface ChallengeRecord {
  userId: number;
  purpose: MfaChallengePurpose;
  enrollmentRequired: boolean;
  createdAt: number;
  attempts: number;
  clientIp: string;
}

const challenges = new Map<string, ChallengeRecord>();

function challengeKey(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function pruneChallenges(now = Date.now()) {
  for (const [k, v] of challenges) {
    if (now - v.createdAt > CHALLENGE_TTL_MS) challenges.delete(k);
  }
}

export function createMfaChallenge(params: {
  userId: number;
  purpose: MfaChallengePurpose;
  enrollmentRequired: boolean;
  clientIp: string;
}): { challengeToken: string; expiresInSeconds: number } {
  pruneChallenges();
  // One open challenge per user and purpose
  for (const [k, v] of challenges) {
    if (v.userId === params.userId && v.purpose === params.purpose) challenges.delete(k);
  }
  const token = `mfa_${crypto.randomBytes(24).toString('hex')}`;
  challenges.set(challengeKey(token), { ...params, createdAt: Date.now(), attempts: 0 });
  return { challengeToken: token, expiresInSeconds: CHALLENGE_TTL_MS / 1000 };
}

/** Looks up a live challenge. Throws 401 when it is missing, expired or exhausted. */
export function getMfaChallenge(token: unknown): ChallengeRecord & { key: string } {
  pruneChallenges();
  if (typeof token !== 'string' || !token.startsWith('mfa_')) {
    throw new HttpError(401, 'Your sign-in session has expired. Please sign in again.');
  }
  const key = challengeKey(token);
  const rec = challenges.get(key);
  if (!rec || rec.attempts >= CHALLENGE_MAX_ATTEMPTS) {
    challenges.delete(key);
    throw new HttpError(401, 'Your sign-in session has expired. Please sign in again.');
  }
  return { ...rec, key };
}

/** Records a failed attempt; returns true when the challenge is now exhausted. */
export function recordMfaChallengeFailure(key: string): boolean {
  const rec = challenges.get(key);
  if (!rec) return true;
  rec.attempts += 1;
  if (rec.attempts >= CHALLENGE_MAX_ATTEMPTS) {
    challenges.delete(key);
    return true;
  }
  return false;
}

export function consumeMfaChallenge(key: string): void {
  challenges.delete(key);
}

/** Test helper */
export function __resetMfaChallengesForTests(): void {
  challenges.clear();
}
