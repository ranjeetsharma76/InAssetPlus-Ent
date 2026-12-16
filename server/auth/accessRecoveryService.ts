/**
 * AssetPlus Enterprise Edition — Account access recovery without email
 *
 * Two ways to obtain a one-time password reset code; both are redeemed on the sign-in page
 * ("Forgot password?" → "I have a reset code"), where the user chooses their own new password:
 *
 *  1. Administrator-issued (normal case). An administrator with users.password.reset opens the user,
 *     clicks "Generate reset code" and passes the code to the person over a trusted channel
 *     (phone, Teams, in person) after confirming who they are. The administrator never learns the
 *     new password. Optionally the same code also clears the user's two-step verification.
 *
 *  2. Host-issued (break-glass, when no administrator can sign in). Someone with access to the server
 *     runs `npm run access:recover -- --user <username> [--reset-mfa]`. The script writes a hashed,
 *     expiring ticket to the data directory and prints the code. Possession of the server is the
 *     trust anchor, as for the first-run setup token.
 *
 * Codes: 12 characters (about 59 bits) from an unambiguous alphabet, stored only as SHA-256 digests,
 * valid for ASSETPLUS_RESET_CODE_TTL_MINUTES (default 60), at most 5 wrong attempts, single use.
 * Redeeming a code revokes every session of the account and clears lockout. Two-step verification is
 * still required at the next sign-in unless the ticket explicitly resets it.
 *
 * When an email/SMTP connector is added later, the same ticket can be delivered by email: only the
 * delivery step changes; redemption stays identical.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IDatabaseProvider, ITransactionContext } from '../database/types.ts';
import { caseInsensitiveEquals } from '../database/dialectSql.ts';
import { getActiveDataDir } from '../database/startupBootstrap.ts';
import { HttpError } from '../authHelpers.ts';
import { removeMfaFactor } from './mfaService.ts';

type Db = IDatabaseProvider | ITransactionContext;

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const MAX_ATTEMPTS = 5;
export const HOST_RECOVERY_FILE_NAME = '.access-recovery.json';
const GENERIC_INVALID = 'The reset code is invalid or has expired. Ask your administrator for a new one.';

export function resetCodeTtlMinutes(): number {
  const raw = Number(process.env.ASSETPLUS_RESET_CODE_TTL_MINUTES);
  return Number.isFinite(raw) && raw >= 5 && raw <= 24 * 60 ? Math.floor(raw) : 60;
}

export function generateResetCode(): string {
  let raw = '';
  for (let i = 0; i < 12; i++) raw += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
}

export function normalizeResetCode(code: string): string {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function hashResetCode(code: string): string {
  return crypto.createHash('sha256').update(`assetplus-pwreset-v1|${normalizeResetCode(code)}`).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// ---------------------------------------------------------------------------
// Administrator-issued tickets
// ---------------------------------------------------------------------------

export async function issueAdminResetTicket(
  db: Db,
  params: { targetUserId: number; issuedByUserId: number; resetMfa: boolean }
): Promise<{ code: string; expiresAt: string }> {
  const code = generateResetCode();
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const expiresAt = new Date(now + resetCodeTtlMinutes() * 60_000).toISOString();
  // Only the newest code for a user is valid
  await db.execute('DELETE FROM password_reset_tickets WHERE user_id = ? AND used_at IS NULL', [params.targetUserId]);
  await db.execute(
    `INSERT INTO password_reset_tickets (user_id, code_hash, issued_by_user_id, reset_mfa, attempt_count, expires_at, created_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
    [params.targetUserId, hashResetCode(code), params.issuedByUserId, params.resetMfa ? 1 : 0, expiresAt, nowIso]
  );
  return { code, expiresAt };
}

// ---------------------------------------------------------------------------
// Host-issued ticket (break-glass file written by scripts/issue-access-recovery.mjs)
// ---------------------------------------------------------------------------

interface HostTicketFile {
  version: 1;
  username: string;
  codeHash: string;
  resetMfa: boolean;
  unlock: boolean;
  expiresAt: string;
  issuedAt: string;
  attempts?: number;
}

export function resolveHostRecoveryFilePath(): string {
  if (process.env.INASSET_ACCESS_RECOVERY_FILE) return path.resolve(process.env.INASSET_ACCESS_RECOVERY_FILE);
  const dataDir = process.env.INASSET_DATA_DIR ? path.resolve(process.env.INASSET_DATA_DIR) : getActiveDataDir();
  return path.join(dataDir, HOST_RECOVERY_FILE_NAME);
}

function readHostTicket(): HostTicketFile | null {
  const filePath = resolveHostRecoveryFilePath();
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as HostTicketFile;
    if (parsed?.version !== 1 || !parsed.username || !/^[0-9a-f]{64}$/.test(parsed.codeHash)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function deleteHostTicket(): void {
  try {
    fs.rmSync(resolveHostRecoveryFilePath(), { force: true });
  } catch {
    // Best effort
  }
}

function recordHostTicketFailure(ticket: HostTicketFile): void {
  const attempts = Number(ticket.attempts || 0) + 1;
  if (attempts >= MAX_ATTEMPTS) {
    deleteHostTicket();
    return;
  }
  try {
    fs.writeFileSync(resolveHostRecoveryFilePath(), JSON.stringify({ ...ticket, attempts }, null, 2), { mode: 0o600 });
  } catch {
    deleteHostTicket();
  }
}

// ---------------------------------------------------------------------------
// Redemption
// ---------------------------------------------------------------------------

export interface RedeemedTicket {
  userId: number;
  username: string;
  companyId: number | null;
  source: 'ADMIN' | 'HOST';
  issuedByUserId: number | null;
  resetMfa: boolean;
}

/**
 * Validates a reset code for a username. On success the ticket is consumed and the caller
 * must set the password in the same request. Throws a generic 400 for every failure so that
 * account existence is not revealed.
 */
export async function consumeResetTicket(db: Db, username: string, code: string): Promise<RedeemedTicket> {
  const identity = String(username || '').trim();
  const normalized = normalizeResetCode(code);
  if (!identity || normalized.length !== 12) throw new HttpError(400, GENERIC_INVALID);

  const user = await db.queryOne<any>(
    `SELECT id, username, company_id, auth_provider, is_active FROM users
     WHERE ${caseInsensitiveEquals(db.dialect, 'username')} OR ${caseInsensitiveEquals(db.dialect, 'email')}`,
    [identity, identity]
  );
  const provider = String(user?.auth_provider || 'LOCAL').toUpperCase();
  if (!user || !user.is_active || !(provider === 'LOCAL' || provider === 'LOCAL_AUTH')) {
    throw new HttpError(400, GENERIC_INVALID);
  }
  const userId = Number(user.id);
  const digest = hashResetCode(normalized);
  const nowIso = new Date().toISOString();

  // 1. Administrator-issued ticket
  const ticket = await db.queryOne<any>(
    `SELECT id, code_hash, issued_by_user_id, reset_mfa, attempt_count, expires_at
     FROM password_reset_tickets
     WHERE user_id = ? AND used_at IS NULL
     ORDER BY id DESC`,
    [userId]
  );
  if (ticket) {
    const expired = new Date(ticket.expires_at).getTime() <= Date.now();
    const exhausted = Number(ticket.attempt_count || 0) >= MAX_ATTEMPTS;
    if (!expired && !exhausted) {
      if (safeEqualHex(String(ticket.code_hash), digest)) {
        const claimed = await db.execute(
          'UPDATE password_reset_tickets SET used_at = ? WHERE id = ? AND used_at IS NULL',
          [nowIso, ticket.id]
        );
        if (Number(claimed?.rowsAffected ?? 1) === 0) throw new HttpError(400, GENERIC_INVALID);
        return {
          userId,
          username: String(user.username),
          companyId: user.company_id ?? null,
          source: 'ADMIN',
          issuedByUserId: ticket.issued_by_user_id ?? null,
          resetMfa: Number(ticket.reset_mfa) === 1,
        };
      }
      await db.execute('UPDATE password_reset_tickets SET attempt_count = attempt_count + 1 WHERE id = ?', [ticket.id]);
    }
  }

  // 2. Host-issued break-glass ticket
  const host = readHostTicket();
  if (host && String(host.username).toLowerCase() === String(user.username).toLowerCase()) {
    if (new Date(host.expiresAt).getTime() <= Date.now()) {
      deleteHostTicket();
    } else if (safeEqualHex(host.codeHash, digest)) {
      deleteHostTicket();
      return {
        userId,
        username: String(user.username),
        companyId: user.company_id ?? null,
        source: 'HOST',
        issuedByUserId: null,
        resetMfa: Boolean(host.resetMfa),
      };
    } else {
      recordHostTicketFailure(host);
    }
  }

  throw new HttpError(400, GENERIC_INVALID);
}

/** Applies the new password after a successful redemption (inside the caller's transaction). */
export async function applyRecoveredPassword(
  tx: Db,
  redeemed: RedeemedTicket,
  newPasswordHash: string
): Promise<void> {
  const nowIso = new Date().toISOString();
  await tx.execute(
    `UPDATE users SET password_hash = ?, must_change_password = 0, password_reset_requested_at = NULL,
       failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE id = ?`,
    [newPasswordHash, nowIso, redeemed.userId]
  );
  await tx.execute('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [
    nowIso,
    redeemed.userId,
  ]);
  if (redeemed.resetMfa) {
    await removeMfaFactor(tx, redeemed.userId);
  }
}
