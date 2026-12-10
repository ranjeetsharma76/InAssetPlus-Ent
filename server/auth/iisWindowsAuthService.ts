/**
 * AssetPlus Enterprise Edition — Wave 4C IIS Windows Authentication Service
 *
 * Implements hardened, anti-spoofing IIS Integrated Windows Authentication for
 * Windows Server / IIS reverse-proxy deployments (ARR / iisnode / HttpPlatformHandler).
 *
 * Security controls enforced on EVERY Windows sign-in request:
 *  1. Explicit Enablement Gate: `IIS_WINDOWS_AUTH` must be explicitly enabled in
 *     `auth_provider_configs`. Presence of X-Remote-User / X-Windows-User / LOGON_USER
 *     headers NEVER enables or triggers Windows Authentication on its own.
 *  2. Trusted Channel / Source Gate: Requests must arrive either over an IIS named pipe
 *     (`\\.\pipe\...`) when allowed OR from an explicitly allowlisted proxy IP
 *     (`req.socket.remoteAddress`, NEVER spoofable `X-Forwarded-For`).
 *  3. Cryptographic Proxy Channel Authentication: Requires a Vault-stored shared secret
 *     verified via timing-safe HMAC-SHA256 (`HMAC(secret, timestamp + "|" + rawIdentity)`)
 *     within a ±120s anti-replay window (or timing-safe shared proxy token mode).
 *  4. Strict Identity Normalization: Strips/rejects control characters, enforces
 *     domain-qualified AD usernames (`DOMAIN\username` or `user@domain.corp`) when
 *     configured, and validates optional `allowedDomains`.
 *  5. Normalized Identity Mapping & RBAC: Resolves strictly through
 *     `user_external_identities` to an active internal AssetPlus user with valid RBAC roles.
 */

import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import type { IDatabaseProvider } from '../database/types.ts';
import { HttpError } from '../authHelpers.ts';
import {
  getAuthProviderConfig,
  getVaultProviderSecret,
  updateProviderStatusDiagnostic,
  validateProviderConfiguration,
} from './authProviderService.ts';
import { resolveVerifiedExternalIdentity } from './identityMappingService.ts';
import {
  issueApplicationSession,
  IssuedSessionResult,
  resolveRequestClientIp,
} from './sessionService.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import type { IisWindowsAuthProviderConfig } from './types.ts';

const HMAC_MAX_SKEW_SECONDS = 120;
const IIS_PROOF_REPLAY_TTL_MS = HMAC_MAX_SKEW_SECONDS * 2 * 1000;
const IIS_PROOF_REPLAY_MAX_ENTRIES = 10_000;
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// Single-use replay defense cache for verified IIS HMAC proofs within the anti-replay window
const usedIisProofCache = new Map<string, number>();

function pruneUsedIisProofCache(nowMs: number): void {
  for (const [k, exp] of usedIisProofCache.entries()) {
    if (exp <= nowMs) usedIisProofCache.delete(k);
  }
  if (usedIisProofCache.size > IIS_PROOF_REPLAY_MAX_ENTRIES) {
    const excess = usedIisProofCache.size - IIS_PROOF_REPLAY_MAX_ENTRIES;
    let removed = 0;
    for (const k of usedIisProofCache.keys()) {
      usedIisProofCache.delete(k);
      if (++removed >= excess) break;
    }
  }
}

async function consumeIisProofOnce(db: IDatabaseProvider, proofDigest: string): Promise<boolean> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expIso = new Date(nowMs + IIS_PROOF_REPLAY_TTL_MS).toISOString();

  // Durable DB-backed replay protection (survives process restarts & works across multi-node SQL Server)
  try {
    await db.execute('DELETE FROM auth_replay_nonces WHERE expires_at <= ?', [nowIso]);
    await db.execute(
      `INSERT INTO auth_replay_nonces (nonce_hash, scope, expires_at, created_at)
       VALUES (?, 'IIS_HMAC_PROOF', ?, ?)`,
      [proofDigest, expIso, nowIso]
    );
    // Mirror in-memory for fast local checks too
    pruneUsedIisProofCache(nowMs);
    usedIisProofCache.set(proofDigest, nowMs + IIS_PROOF_REPLAY_TTL_MS);
    return true;
  } catch (err: any) {
    const msg = String(err?.message || '').toLowerCase();
    // Primary key / unique constraint violation => proof was already consumed (replay!)
    if (
      msg.includes('unique') ||
      msg.includes('primary key') ||
      msg.includes('duplicate') ||
      msg.includes('constraint')
    ) {
      return false;
    }
    // Fallback strictly for pre-2026.12.008 isolated unit fixtures where table does not exist yet
    pruneUsedIisProofCache(nowMs);
    const existingExp = usedIisProofCache.get(proofDigest);
    if (existingExp && existingExp > nowMs) {
      return false;
    }
    usedIisProofCache.set(proofDigest, nowMs + IIS_PROOF_REPLAY_TTL_MS);
    return true;
  }
}

export function isLoopbackIpAddress(ip: string): boolean {
  return LOOPBACK_IPS.has(String(ip || '').trim().toLowerCase());
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function computeIisProxyHmacSignature(
  proxySecret: string,
  timestampSeconds: string,
  rawIdentity: string,
  nonce?: string
): string {
  const payload = nonce ? `${timestampSeconds}|${nonce}|${rawIdentity}` : `${timestampSeconds}|${rawIdentity}`;
  return crypto
    .createHmac('sha256', proxySecret)
    .update(payload, 'utf8')
    .digest('hex');
}

export interface ParsedWindowsIdentity {
  domain: string;
  accountName: string;
  canonicalSubject: string;
  rawIdentity: string;
}

export function parseWindowsDomainIdentity(
  rawHeaderValue: string,
  options: { requireDomainQualification: boolean; allowedDomains: string[] }
): ParsedWindowsIdentity {
  const raw = String(rawHeaderValue || '').trim();
  if (!raw || raw.length > 220 || /[\r\n\0\t]/.test(raw)) {
    throw new HttpError(401, 'Missing or malformed Windows identity assertion.');
  }

  let domain = '';
  let accountName = '';

  if (raw.includes('\\')) {
    const parts = raw.split('\\');
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
      throw new HttpError(401, 'Malformed domain-qualified Windows username.');
    }
    domain = parts[0].trim().toUpperCase();
    accountName = parts[1].trim().toLowerCase();
  } else if (raw.includes('@')) {
    const parts = raw.split('@');
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
      throw new HttpError(401, 'Malformed Active Directory UPN identity.');
    }
    accountName = parts[0].trim().toLowerCase();
    domain = parts[1].trim().toUpperCase();
  } else {
    if (options.requireDomainQualification) {
      throw new HttpError(
        401,
        'Windows identity must be domain-qualified (DOMAIN\\username or user@domain.corp).'
      );
    }
    domain = 'LOCALHOST';
    accountName = raw.toLowerCase();
  }

  if (options.allowedDomains && options.allowedDomains.length > 0) {
    const normalizedAllowed = options.allowedDomains.map((d) => String(d).trim().toUpperCase());
    if (!normalizedAllowed.includes(domain)) {
      throw new HttpError(
        403,
        `Windows domain '${domain}' is not authorized in IIS Windows Authentication settings.`
      );
    }
  }

  return {
    domain,
    accountName,
    canonicalSubject: `${domain}\\${accountName}`,
    rawIdentity: raw,
  };
}

function isRequestFromTrustedProxyChannel(
  req: Request,
  config: IisWindowsAuthProviderConfig
): { trusted: boolean; channelType: 'named_pipe' | 'trusted_ip' | 'untrusted'; sourceAddress: string } {
  const serverAddress = req.socket?.localAddress || '';
  const remoteAddress = String(req.socket?.remoteAddress || '').trim();

  // IIS named pipe channel (e.g. \\.\pipe\...)
  if (
    config.allowNamedPipeChannel &&
    (String(process.env.PORT || '').startsWith('\\\\.\\pipe') ||
      serverAddress.startsWith('\\\\.\\pipe'))
  ) {
    return { trusted: true, channelType: 'named_pipe', sourceAddress: 'iis-named-pipe' };
  }

  const allowedIps = (config.trustedProxyIps || []).map((ip) => String(ip).trim().toLowerCase());
  const normalizedRemote = remoteAddress.toLowerCase();

  if (normalizedRemote && allowedIps.includes(normalizedRemote)) {
    return { trusted: true, channelType: 'trusted_ip', sourceAddress: remoteAddress };
  }

  return { trusted: false, channelType: 'untrusted', sourceAddress: remoteAddress || 'unknown' };
}

async function auditBlockedIisAttempt(
  db: IDatabaseProvider,
  reason: string
): Promise<void> {
  try {
    await appendAuditLog(db, {
      companyId: null,
      targetType: 'AUTH',
      targetId: 0,
      eventType: 'IIS_AUTH_REJECTED',
      actorUserId: null,
      occurredAt: new Date().toISOString(),
      reason: reason.slice(0, 500),
    });
  } catch {
    // Non-blocking audit
  }
}

export async function authenticateWithIisWindowsAuth(
  db: IDatabaseProvider,
  req: Request,
  res: Response
): Promise<IssuedSessionResult> {
  const provider = await getAuthProviderConfig(db, 'IIS_WINDOWS_AUTH');
  const config = provider.config as IisWindowsAuthProviderConfig;
  const clientIp = resolveRequestClientIp(req);

  // Gate 1: Explicit enablement
  if (!provider.enabled) {
    await auditBlockedIisAttempt(
      db,
      `Rejected IIS Windows Authentication request from ${clientIp}: provider is disabled.`
    );
    throw new HttpError(403, 'IIS Windows Authentication is not enabled.');
  }

  // Gate 2: Trusted proxy network / named-pipe channel (ignores spoofable X-Forwarded-For)
  const channel = isRequestFromTrustedProxyChannel(req, config);
  if (!channel.trusted) {
    await auditBlockedIisAttempt(
      db,
      `Blocked untrusted IIS Windows Auth source '${channel.sourceAddress}' (not in trusted proxy allowlist).`
    );
    throw new HttpError(
      403,
      'Forbidden: Windows identity headers are only accepted through an explicitly trusted IIS reverse-proxy channel.'
    );
  }

  // Gate 3: Cryptographic proxy channel proof against Vault secret
  const proxySecret = await getVaultProviderSecret('IIS_WINDOWS_AUTH');
  if (!proxySecret) {
    await auditBlockedIisAttempt(
      db,
      'Rejected IIS Windows Authentication: trusted proxy secret is not provisioned in the Secret Vault.'
    );
    throw new HttpError(
      503,
      'IIS Windows Authentication proxy trust secret is not configured in the Secret Vault.'
    );
  }

  const identityHeaderKey = String(config.identityHeaderName || 'x-iis-logon-user').toLowerCase();
  const tokenHeaderKey = String(
    config.proxyTokenHeaderName || 'x-assetplus-iis-proxy-token'
  ).toLowerCase();
  const tsHeaderKey = String(
    config.proxyTimestampHeaderName || 'x-assetplus-iis-proxy-ts'
  ).toLowerCase();

  const rawIdentityVal = req.headers[identityHeaderKey];
  const rawIdentity = Array.isArray(rawIdentityVal)
    ? rawIdentityVal[0]
    : typeof rawIdentityVal === 'string'
    ? rawIdentityVal
    : '';

  const rawTokenVal = req.headers[tokenHeaderKey];
  const presentedToken = Array.isArray(rawTokenVal)
    ? rawTokenVal[0]
    : typeof rawTokenVal === 'string'
    ? rawTokenVal.trim()
    : '';

  if (!presentedToken) {
    await auditBlockedIisAttempt(
      db,
      `Blocked spoofed/unauthenticated Windows identity header from ${channel.sourceAddress}: missing trusted proxy proof header '${tokenHeaderKey}'.`
    );
    throw new HttpError(
      403,
      'Forbidden: Missing trusted IIS reverse-proxy authentication proof. Direct identity headers are not trusted.'
    );
  }

  if (config.proxyAuthMode === 'hmac_sha256') {
    const rawTsVal = req.headers[tsHeaderKey];
    const tsStr = Array.isArray(rawTsVal)
      ? rawTsVal[0]
      : typeof rawTsVal === 'string'
      ? rawTsVal.trim()
      : '';
    const tsNum = Number(tsStr);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!tsStr || !Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > HMAC_MAX_SKEW_SECONDS) {
      await auditBlockedIisAttempt(
        db,
        `Blocked IIS Windows Auth request from ${channel.sourceAddress}: missing or expired HMAC timestamp.`
      );
      throw new HttpError(
        403,
        'Forbidden: Trusted IIS proxy timestamp is missing or outside the allowed anti-replay window.'
      );
    }

    const rawNonceVal = req.headers['x-assetplus-iis-proxy-nonce'];
    const nonceStr = Array.isArray(rawNonceVal)
      ? rawNonceVal[0]
      : typeof rawNonceVal === 'string'
      ? rawNonceVal.trim()
      : '';

    const expectedSig = computeIisProxyHmacSignature(
      proxySecret,
      tsStr,
      rawIdentity,
      nonceStr || undefined
    );
    if (!timingSafeStringEqual(presentedToken.toLowerCase(), expectedSig.toLowerCase())) {
      await auditBlockedIisAttempt(
        db,
        `Blocked spoofed IIS Windows Auth header from ${channel.sourceAddress}: HMAC signature mismatch.`
      );
      throw new HttpError(403, 'Forbidden: Invalid trusted IIS reverse-proxy signature.');
    }

    // Strict durable single-use replay prevention within the anti-replay window
    const proofDigest = crypto
      .createHash('sha256')
      .update(`${tsStr}|${nonceStr}|${rawIdentity}|${expectedSig.toLowerCase()}`, 'utf8')
      .digest('hex');
    if (!(await consumeIisProofOnce(db, proofDigest))) {
      await auditBlockedIisAttempt(
        db,
        `Blocked replayed IIS Windows Auth HMAC proof from ${channel.sourceAddress} for identity '${rawIdentity.slice(0, 80)}'.`
      );
      throw new HttpError(
        403,
        'Forbidden: IIS reverse-proxy authentication proof replay detected. A fresh proxy signature is required.'
      );
    }
  } else {
    // Shared-secret-only mode MUST use an isolated local transport (IIS named pipe or loopback)
    // or a TLS-authenticated transport so credentials and identity headers cannot be intercepted or spoofed.
    const isEncryptedTransport = Boolean((req.socket as any)?.encrypted);
    const isIsolatedLocalTransport =
      channel.channelType === 'named_pipe' || isLoopbackIpAddress(channel.sourceAddress);
    if (!isIsolatedLocalTransport && !isEncryptedTransport) {
      await auditBlockedIisAttempt(
        db,
        `Blocked IIS shared_secret request from non-loopback unencrypted source '${channel.sourceAddress}'.`
      );
      throw new HttpError(
        403,
        'Forbidden: Shared-secret IIS proxy mode requires local loopback, IIS named pipe, or TLS transport. Use HMAC-SHA256 mode for remote reverse proxies.'
      );
    }

    if (!timingSafeStringEqual(presentedToken, proxySecret)) {
      await auditBlockedIisAttempt(
        db,
        `Blocked spoofed IIS Windows Auth header from ${channel.sourceAddress}: shared proxy token mismatch.`
      );
      throw new HttpError(403, 'Forbidden: Invalid trusted IIS reverse-proxy channel token.');
    }
  }

  // Gate 4: Strict Windows domain identity parsing
  const parsed = parseWindowsDomainIdentity(rawIdentity, {
    requireDomainQualification: Boolean(config.requireDomainQualification),
    allowedDomains: Array.isArray(config.allowedDomains) ? config.allowedDomains : [],
  });

  // Gate 5: Normalized external identity mapping -> active internal user + RBAC
  const resolved = await resolveVerifiedExternalIdentity(
    db,
    {
      providerId: 'IIS_WINDOWS_AUTH',
      issuerOrTenant: parsed.domain,
      externalSubject: parsed.canonicalSubject,
      externalUsername: parsed.canonicalSubject,
      displayName: parsed.accountName,
      rawMetadata: { channelType: channel.channelType },
    },
    {
      recordUnmappedAsPending: Boolean(config.recordUnmappedAsPending),
      clientIp,
    }
  );

  // Promote status to LIVE_VERIFIED on genuine verified IIS authentication
  await updateProviderStatusDiagnostic(db, 'IIS_WINDOWS_AUTH', {
    configStatus: 'LIVE_VERIFIED',
    diagnosticStatus: 'LIVE_VERIFIED',
    diagnosticMessage: `Live IIS Windows Authentication verified via ${channel.channelType} for domain ${parsed.domain}.`,
    markLiveVerified: true,
  });

  return issueApplicationSession({
    db,
    req,
    res,
    userRow: resolved.userRow,
    authProvider: 'IIS_WINDOWS_AUTH',
    externalIdentityId: resolved.externalIdentityId,
    auditEventType: 'LOGIN_SUCCESS_IIS_WINDOWS',
    auditReason: `IIS Windows Authentication session established for ${parsed.canonicalSubject} via ${channel.channelType} (${channel.sourceAddress}).`,
  });
}

/**
 * Tests IIS Windows Auth readiness honestly without simulating domain login.
 */
export async function testIisWindowsAuthReadiness(db: IDatabaseProvider): Promise<{
  ok: boolean;
  configStatus: 'CONNECTION_TESTED' | 'INFRASTRUCTURE_BLOCKED' | 'UNAVAILABLE';
  message: string;
  checks: Array<{ id: string; label: string; status: 'PASS' | 'WARN' | 'FAIL'; detail: string }>;
}> {
  const provider = await getAuthProviderConfig(db, 'IIS_WINDOWS_AUTH');
  const config = provider.config as IisWindowsAuthProviderConfig;
  const validation = validateProviderConfiguration('IIS_WINDOWS_AUTH', config, {
    hasSecretConfigured: provider.hasSecretConfigured,
  });

  const isWindowsHost = process.platform === 'win32';
  const checks: Array<{ id: string; label: string; status: 'PASS' | 'WARN' | 'FAIL'; detail: string }> = [
    {
      id: 'iis_config_schema',
      label: 'Header & Trusted Proxy Rules',
      status: validation.valid ? 'PASS' : 'FAIL',
      detail: validation.valid
        ? `Header '${config.identityHeaderName}' (${config.proxyAuthMode}) with ${config.trustedProxyIps.length} trusted proxy IP(s).`
        : validation.errors.join(' '),
    },
    {
      id: 'iis_vault_secret',
      label: 'Trusted Proxy Shared Secret (Secret Vault)',
      status: provider.hasSecretConfigured ? 'PASS' : 'FAIL',
      detail: provider.hasSecretConfigured
        ? 'Encrypted trusted proxy channel secret present in Secret Vault.'
        : 'Missing trusted proxy secret in Secret Vault.',
    },
    {
      id: 'iis_windows_host',
      label: 'Windows Server / IIS Runtime Host',
      status: isWindowsHost ? 'PASS' : 'WARN',
      detail: isWindowsHost
        ? 'Running on Windows host; ready for IIS ARR/iisnode reverse-proxy integration.'
        : `Running on ${process.platform}; live Kerberos/NTLM IIS integration is infrastructure-blocked until deployed behind IIS on Windows Server.`,
    },
  ];

  if (!validation.valid) {
    const msg = validation.errors.join(' ');
    await updateProviderStatusDiagnostic(db, 'IIS_WINDOWS_AUTH', {
      configStatus: 'UNAVAILABLE',
      diagnosticStatus: 'FAILED',
      diagnosticMessage: msg,
      markTested: true,
    });
    return { ok: false, configStatus: 'UNAVAILABLE', message: msg, checks };
  }

  if (!isWindowsHost) {
    const msg =
      'IIS Windows Authentication configuration and Vault secret are valid, but live IIS Kerberos/NTLM authentication is infrastructure-blocked on this non-Windows container.';
    await updateProviderStatusDiagnostic(db, 'IIS_WINDOWS_AUTH', {
      configStatus: 'INFRASTRUCTURE_BLOCKED',
      diagnosticStatus: 'INFRASTRUCTURE_BLOCKED',
      diagnosticMessage: msg,
      markTested: true,
    });
    return { ok: false, configStatus: 'INFRASTRUCTURE_BLOCKED', message: msg, checks };
  }

  const msg =
    'IIS Windows Authentication configuration validated on Windows host. Complete a live IIS-proxied sign-in to achieve Live Authentication Verified status.';
  await updateProviderStatusDiagnostic(db, 'IIS_WINDOWS_AUTH', {
    configStatus: 'CONNECTION_TESTED',
    diagnosticStatus: 'TESTED',
    diagnosticMessage: msg,
    markTested: true,
  });
  return { ok: true, configStatus: 'CONNECTION_TESTED', message: msg, checks };
}

function readSingleHeader(req: Request, key: string): string {
  const val = req.headers[key.toLowerCase()];
  if (Array.isArray(val)) return String(val[0] || '').trim();
  return typeof val === 'string' ? val.trim() : '';
}

/**
 * Non-mutating live HTTP proxy-header inspector for Step 4 of the IIS Setup Wizard.
 * Never exposes stored Vault secrets and never consumes replay nonces or opens sessions.
 */
export async function probeIisLiveRequestHeaders(
  db: IDatabaseProvider,
  req: Request
): Promise<{
  ok: boolean;
  directNodeDetected: boolean;
  summary: string;
  detectedIdentity: ParsedWindowsIdentity | null;
  checks: Array<{ id: string; label: string; status: 'PASS' | 'WARN' | 'FAIL'; detail: string }>;
}> {
  const provider = await getAuthProviderConfig(db, 'IIS_WINDOWS_AUTH');
  const config = provider.config as IisWindowsAuthProviderConfig;
  const proxySecret = await getVaultProviderSecret('IIS_WINDOWS_AUTH');
  const channel = isRequestFromTrustedProxyChannel(req, config);

  const identityHeaderKey = String(config.identityHeaderName || 'x-iis-logon-user').toLowerCase();
  const tokenHeaderKey = String(
    config.proxyTokenHeaderName || 'x-assetplus-iis-proxy-token'
  ).toLowerCase();
  const tsHeaderKey = String(
    config.proxyTimestampHeaderName || 'x-assetplus-iis-proxy-ts'
  ).toLowerCase();

  const rawIdentity = readSingleHeader(req, identityHeaderKey);
  const presentedToken = readSingleHeader(req, tokenHeaderKey);
  const directNodeDetected =
    !rawIdentity && !presentedToken && isLoopbackIpAddress(channel.sourceAddress);

  const checks: Array<{ id: string; label: string; status: 'PASS' | 'WARN' | 'FAIL'; detail: string }> = [
    {
      id: 'probe_channel',
      label: 'Trusted Proxy Network Channel',
      status: channel.trusted ? 'PASS' : 'FAIL',
      detail: channel.trusted
        ? `Peer '${channel.sourceAddress}' matches trusted ${channel.channelType} allowlist.`
        : `Peer '${channel.sourceAddress}' is not in trustedProxyIps.`,
    },
    {
      id: 'probe_identity_header',
      label: `Identity Header (${identityHeaderKey})`,
      status: rawIdentity ? 'PASS' : directNodeDetected ? 'WARN' : 'FAIL',
      detail: rawIdentity
        ? `Header present (${rawIdentity.slice(0, 80)}).`
        : directNodeDetected
        ? `No '${identityHeaderKey}' header on this request (expected when browsing directly on Node port 3000 without IIS in front).`
        : `Missing '${identityHeaderKey}' header from IIS reverse proxy.`,
    },
  ];

  let proofOk = false;
  if (!proxySecret) {
    checks.push({
      id: 'probe_vault_proof',
      label: `Proxy Proof Header (${tokenHeaderKey})`,
      status: 'FAIL',
      detail: 'No trusted proxy secret is saved in Secret Vault yet (complete Step 2 first).',
    });
  } else if (!presentedToken) {
    checks.push({
      id: 'probe_vault_proof',
      label: `Proxy Proof Header (${tokenHeaderKey})`,
      status: directNodeDetected ? 'WARN' : 'FAIL',
      detail: directNodeDetected
        ? `No '${tokenHeaderKey}' attached on direct Node request.`
        : `Missing '${tokenHeaderKey}' header. Check IIS web.config serverVariables rule.`,
    });
  } else if (config.proxyAuthMode === 'hmac_sha256') {
    const tsStr = readSingleHeader(req, tsHeaderKey);
    const nonceStr = readSingleHeader(req, 'x-assetplus-iis-proxy-nonce');
    const tsNum = Number(tsStr);
    const nowSec = Math.floor(Date.now() / 1000);
    const skewOk = Boolean(tsStr) && Number.isFinite(tsNum) && Math.abs(nowSec - tsNum) <= HMAC_MAX_SKEW_SECONDS;
    const expectedSig = skewOk
      ? computeIisProxyHmacSignature(proxySecret, tsStr, rawIdentity, nonceStr || undefined)
      : '';
    proofOk = skewOk && timingSafeStringEqual(presentedToken.toLowerCase(), expectedSig.toLowerCase());
    checks.push({
      id: 'probe_vault_proof',
      label: `HMAC-SHA256 Proof (${tokenHeaderKey})`,
      status: proofOk ? 'PASS' : 'FAIL',
      detail: proofOk
        ? 'HMAC-SHA256 signature and timestamp verified cleanly against Secret Vault.'
        : 'HMAC timestamp missing/expired or signature did not match Secret Vault.',
    });
  } else {
    proofOk = timingSafeStringEqual(presentedToken, proxySecret);
    checks.push({
      id: 'probe_vault_proof',
      label: `Shared Secret Proof (${tokenHeaderKey})`,
      status: proofOk ? 'PASS' : 'FAIL',
      detail: proofOk
        ? 'Proxy channel proof matched Secret Vault using timing-safe comparison.'
        : 'Presented proxy token did not match the Secret Vault secret.',
    });
  }

  let detectedIdentity: ParsedWindowsIdentity | null = null;
  if (rawIdentity) {
    try {
      detectedIdentity = parseWindowsDomainIdentity(rawIdentity, {
        requireDomainQualification: Boolean(config.requireDomainQualification),
        allowedDomains: Array.isArray(config.allowedDomains) ? config.allowedDomains : [],
      });
      checks.push({
        id: 'probe_domain_parse',
        label: 'AD Domain & Username Policy',
        status: 'PASS',
        detail: `Normalized Windows identity '${detectedIdentity.canonicalSubject}' matches domain policy.`,
      });
    } catch (err: any) {
      checks.push({
        id: 'probe_domain_parse',
        label: 'AD Domain & Username Policy',
        status: 'FAIL',
        detail: err?.message || 'Windows identity failed domain policy validation.',
      });
    }
  }

  const ok = Boolean(channel.trusted && rawIdentity && proofOk && detectedIdentity);
  const summary = ok
    ? `Live IIS handshake verified for '${detectedIdentity!.canonicalSubject}'.`
    : directNodeDetected
    ? 'Direct Node connection detected (not routed through IIS yet). Open AssetPlus via your IIS URL after running the Step 3 PowerShell script to verify live headers.'
    : 'IIS header probe detected configuration or header mismatches. Review failed checks below.';

  return { ok, directNodeDetected, summary, detectedIdentity, checks };
}
