#!/usr/bin/env node
/**
 * AssetPlus — break-glass account recovery (no email needed)
 *
 * Run ON THE SERVER, in the application folder, when no administrator can sign in
 * (forgotten password, lost authenticator phone, locked out):
 *
 *   npm run access:recover -- --user <username> [--reset-mfa] [--ttl 60]
 *
 * It writes a hashed, single-use, expiring ticket to the data folder and prints a reset code.
 * On the sign-in page choose "Forgot password?" -> "I have a reset code", enter the username,
 * the code and a new password. The running server does not need a restart.
 *
 * Access to the server's data folder is the proof of authority, exactly as for the first-run
 * setup token. Every use is written to the audit log when the code is redeemed.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Read the installed .env (INASSET_DATA_DIR etc.) when run from the application folder
try {
  await import('dotenv/config');
} catch {
  // dotenv not installed (source checkout without dependencies): environment variables only
}

const args = process.argv.slice(2);
const readArg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const username = String(readArg('--user') || '').trim();
const resetMfa = args.includes('--reset-mfa');
const ttlMinutes = Math.min(24 * 60, Math.max(5, Number(readArg('--ttl')) || 60));

if (!username || username.startsWith('--')) {
  console.error('Usage: npm run access:recover -- --user <username> [--reset-mfa] [--ttl <minutes>]');
  process.exit(1);
}

const dataDir = path.resolve(process.env.INASSET_DATA_DIR || path.join(process.cwd(), 'data'));
const ticketPath = path.resolve(process.env.INASSET_ACCESS_RECOVERY_FILE || path.join(dataDir, '.access-recovery.json'));
if (!fs.existsSync(path.dirname(ticketPath))) {
  console.error(`[AccessRecovery] Data folder not found: ${path.dirname(ticketPath)}`);
  console.error('Run this from the AssetPlus application folder, or set INASSET_DATA_DIR to the data folder the server uses.');
  process.exit(1);
}

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
let raw = '';
for (let i = 0; i < 12; i++) raw += ALPHABET[crypto.randomInt(ALPHABET.length)];
const code = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
const codeHash = crypto.createHash('sha256').update(`assetplus-pwreset-v1|${raw}`).digest('hex');
const now = Date.now();
const expiresAt = new Date(now + ttlMinutes * 60_000).toISOString();

const ticket = {
  version: 1,
  username,
  codeHash,
  resetMfa,
  unlock: true,
  expiresAt,
  issuedAt: new Date(now).toISOString(),
  issuedOn: os.hostname(),
  attempts: 0,
};
fs.writeFileSync(ticketPath, JSON.stringify(ticket, null, 2), { encoding: 'utf8', mode: 0o600 });

console.log('');
console.log('=================================================================');
console.log('  AssetPlus — One-Time Account Recovery Code');
console.log('=================================================================');
console.log(`Username   : ${username}`);
console.log(`Reset code : ${code}`);
console.log(`Valid until: ${new Date(expiresAt).toLocaleString()} (${ttlMinutes} minutes, single use, 5 attempts)`);
console.log(`2-step     : ${resetMfa ? 'will be RESET (set it up again at next sign-in)' : 'unchanged (use the authenticator app or a recovery code)'}`);
console.log('');
console.log('Next: open AssetPlus -> "Forgot password?" -> "I have a reset code".');
console.log('Issuing a new code replaces this one. Delete the ticket file to cancel:');
console.log(`  ${ticketPath}`);
console.log('');
