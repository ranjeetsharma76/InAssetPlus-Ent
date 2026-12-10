/**
 * AssetPlus Enterprise Edition — Wave 4D & 4E Shared OpenID Connect (OIDC) Engine
 *
 * One unified OIDC architecture serving BOTH:
 *  - MICROSOFT_ENTRA_OIDC (Microsoft Entra ID — organizational tenant enforcement, oid/tid)
 *  - ADFS_OIDC            (On-premises AD FS 2016/2019/2022 — trusted federation server)
 *
 * Built on established, OpenID-certified libraries (`openid-client` v6 + `jose` v6):
 *  - OIDC Discovery (`/.well-known/openid-configuration`)
 *  - Authorization Code Flow + PKCE (S256)
 *  - Server-side durable `state` + `nonce` + single-use callback replay protection
 *  - Signature verification with automatic JWKS signing-key rotation (`jose.createRemoteJWKSet`)
 *  - Strict issuer, audience, expiration, not-before, nonce, and Entra tenant (`tid`) validation
 *  - Zero storage of provider access tokens or refresh tokens
 *  - Vault-protected client secrets (never logged or returned to clients)
 *  - Supports both iframe-compatible Popup postMessage flow and standard full-window Redirect flow
 */

import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import * as oidc from 'openid-client';
import { createLocalJWKSet, jwtVerify } from 'jose';
import type { JSONWebKeySet, JWTPayload } from 'jose';
import type { IDatabaseProvider } from '../database/types.ts';
import { HttpError } from '../authHelpers.ts';
import {
  getAuthProviderConfig,
  getVaultProviderSecret,
  updateProviderStatusDiagnostic,
  validateProviderConfiguration,
} from './authProviderService.ts';
import { resolveVerifiedExternalIdentity } from './identityMappingService.ts';
import { sanitizeReturnToPath, validateOidcEndpointUrl } from './oidcSecurity.ts';
import {
  issueApplicationSession,
  IssuedSessionResult,
  resolveRequestClientIp,
} from './sessionService.ts';
import type {
  AdfsOidcProviderConfig,
  EntraOidcProviderConfig,
  OidcAuthProviderId,
} from './types.ts';

const OIDC_TX_TTL_MS = 5 * 60_000; // 5 minutes
const OIDC_EXCHANGE_TICKET_TTL_MS = 60_000; // 60 seconds single-use exchange for popup/redirect SPA

interface OidcDiscoveryMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
  code_challenge_methods_supported?: string[];
  id_token_signing_alg_values_supported?: string[];
}

interface PendingSessionExchangeTicket {
  ticketHash: string;
  browserBindingHash: string | null;
  result: IssuedSessionResult;
  returnTo: string;
  expiresAtMs: number;
}

const sessionExchangeTickets = new Map<string, PendingSessionExchangeTicket>();

function cleanupExpiredExchangeTickets(): void {
  const now = Date.now();
  for (const [k, v] of sessionExchangeTickets.entries()) {
    if (v.expiresAtMs <= now) {
      sessionExchangeTickets.delete(k);
    }
  }
}

export async function issueOidcSessionExchangeTicket(
  db: IDatabaseProvider,
  result: IssuedSessionResult,
  returnTo: string,
  browserBindingHash?: string | null
): Promise<string> {
  cleanupExpiredExchangeTickets();
  const rawTicket = `oidc_ex_${crypto.randomBytes(24).toString('hex')}`;
  const ticketHash = hashTokenSha256(rawTicket);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(nowMs + OIDC_EXCHANGE_TICKET_TTL_MS).toISOString();
  const bindingHash = browserBindingHash || null;

  try {
    await db.execute('DELETE FROM auth_oidc_exchange_tickets WHERE expires_at <= ?', [nowIso]);
    await db.execute(
      `INSERT INTO auth_oidc_exchange_tickets (
         ticket_hash, browser_binding_hash, payload_json, return_to, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
      [ticketHash, bindingHash, JSON.stringify(result), returnTo, expiresAtIso, nowIso]
    );
  } catch {
    // Fallback strictly for pre-2026.12.008 isolated fixtures
    sessionExchangeTickets.set(ticketHash, {
      ticketHash,
      browserBindingHash: bindingHash,
      result,
      returnTo,
      expiresAtMs: nowMs + OIDC_EXCHANGE_TICKET_TTL_MS,
    });
  }
  return rawTicket;
}

export async function consumeOidcSessionExchangeTicket(
  db: IDatabaseProvider,
  rawTicket: string,
  presentedBrowserBindingHash?: string | null
): Promise<{ result: IssuedSessionResult; returnTo: string } | null> {
  cleanupExpiredExchangeTickets();
  if (!rawTicket || typeof rawTicket !== 'string') return null;
  const ticketHash = hashTokenSha256(rawTicket.trim());
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  try {
    const consumed = await db.withTransaction(async (tx) => {
      const row = await tx.queryOne<{
        ticket_hash: string;
        browser_binding_hash: string | null;
        payload_json: string;
        return_to: string;
        expires_at: string;
        consumed_at: string | null;
      }>('SELECT * FROM auth_oidc_exchange_tickets WHERE ticket_hash = ?', [ticketHash]);
      if (!row || row.consumed_at) return null;
      if (new Date(row.expires_at).getTime() <= nowMs) return null;
      if (row.browser_binding_hash) {
        if (!presentedBrowserBindingHash) return null;
        const a = Buffer.from(row.browser_binding_hash, 'utf8');
        const b = Buffer.from(presentedBrowserBindingHash, 'utf8');
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
      }
      const upd = await tx.execute(
        'UPDATE auth_oidc_exchange_tickets SET consumed_at = ? WHERE ticket_hash = ? AND consumed_at IS NULL',
        [nowIso, ticketHash]
      );
      const affected = Number((upd as any)?.changes ?? (upd as any)?.rowsAffected ?? 0);
      if (affected === 0) return null;
      return row;
    });
    if (consumed) {
      return {
        result: JSON.parse(consumed.payload_json) as IssuedSessionResult,
        returnTo: consumed.return_to,
      };
    }
  } catch {
    // Table may not exist in legacy unmigrated fixture; fall through to in-memory map
  }

  const entry = sessionExchangeTickets.get(ticketHash);
  if (!entry) return null;
  sessionExchangeTickets.delete(ticketHash); // Strict single-use
  if (entry.expiresAtMs <= nowMs) return null;
  if (entry.browserBindingHash) {
    if (!presentedBrowserBindingHash) return null;
    const a = Buffer.from(entry.browserBindingHash, 'utf8');
    const b = Buffer.from(presentedBrowserBindingHash, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  }
  return { result: entry.result, returnTo: entry.returnTo };
}

/**
 * Isolated test-only fetch override (ONLY settable via unit test code import; NEVER via HTTP/env).
 * Keeps production strictly bound to HTTPS + SSRF + real TLS validation.
 */
type OidcFetchFn = typeof globalThis.fetch;
let testOnlyFetchOverride: { fetchFn: OidcFetchFn; allowLoopback: boolean } | null = null;

export function setOidcTestFetchOverrideForTests(
  fetchFn: OidcFetchFn | null,
  options?: { allowLoopback?: boolean }
): void {
  if (!fetchFn) {
    testOnlyFetchOverride = null;
    return;
  }
  testOnlyFetchOverride = {
    fetchFn,
    allowLoopback: Boolean(options?.allowLoopback),
  };
}

function hashTokenSha256(val: string): string {
  return crypto.createHash('sha256').update(val, 'utf8').digest('hex');
}

function isOidcProviderId(providerId: string): providerId is OidcAuthProviderId {
  return providerId === 'MICROSOFT_ENTRA_OIDC' || providerId === 'ADFS_OIDC';
}

function resolveDiscoveryUrl(
  providerId: OidcAuthProviderId,
  config: EntraOidcProviderConfig | AdfsOidcProviderConfig
): string {
  if (config.discoveryUrl && config.discoveryUrl.trim()) {
    return config.discoveryUrl.trim();
  }
  if (providerId === 'MICROSOFT_ENTRA_OIDC') {
    const c = config as EntraOidcProviderConfig;
    const base = c.issuerUrl?.trim() || `https://login.microsoftonline.com/${c.tenantId.trim()}/v2.0`;
    return `${base.replace(/\/+$/, '')}/.well-known/openid-configuration`;
  }
  const c = config as AdfsOidcProviderConfig;
  const base = (c.issuerUrl || c.federationServerUrl || '').trim().replace(/\/+$/, '');
  return `${base}/.well-known/openid-configuration`;
}

async function safeOidcFetch(
  url: string,
  providerId: OidcAuthProviderId,
  init?: RequestInit
): Promise<globalThis.Response> {
  const allowLoopback = Boolean(testOnlyFetchOverride?.allowLoopback);
  await validateOidcEndpointUrl(url, providerId, { allowIsolatedTestLoopback: allowLoopback });
  const fn = testOnlyFetchOverride?.fetchFn || globalThis.fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    return await fn(url, {
      ...init,
      signal: controller.signal,
      redirect: 'error', // Block silent cross-host redirect SSRF
    });
  } catch (err: any) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(
      502,
      `OIDC outbound request failed (${err?.code || err?.name || 'network error'}). Verify HTTPS reachability and TLS trust.`
    );
  } finally {
    clearTimeout(timeout);
  }
}

// Per-URI JWKS cache backed strictly by safeOidcFetch (enforces HTTPS + DNS SSRF + redirect:'error')
interface CachedJwksEntry {
  keySet: ReturnType<typeof createLocalJWKSet>;
  fetchedAtMs: number;
}
const safeJwksCache = new Map<string, CachedJwksEntry>();
const JWKS_CACHE_TTL_MS = 600_000; // 10 minutes
const JWKS_REFRESH_COOLDOWN_MS = 30_000; // 30 seconds DoS guard in production

async function fetchDiscoveryDocument(
  providerId: OidcAuthProviderId,
  config: EntraOidcProviderConfig | AdfsOidcProviderConfig
): Promise<OidcDiscoveryMetadata> {
  const discoveryUrl = resolveDiscoveryUrl(providerId, config);
  const res = await safeOidcFetch(discoveryUrl, providerId, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new HttpError(
      502,
      `OIDC discovery endpoint returned HTTP ${res.status}. Verify issuer and metadata URL.`
    );
  }
  const doc = (await res.json()) as Partial<OidcDiscoveryMetadata>;
  if (
    !doc ||
    typeof doc.issuer !== 'string' ||
    typeof doc.authorization_endpoint !== 'string' ||
    typeof doc.token_endpoint !== 'string' ||
    typeof doc.jwks_uri !== 'string'
  ) {
    throw new HttpError(
      502,
      'OIDC discovery metadata is missing required fields (issuer, authorization_endpoint, token_endpoint, jwks_uri).'
    );
  }

  // Validate all discovered endpoints against SSRF / HTTPS policy too!
  const allowLoopback = Boolean(testOnlyFetchOverride?.allowLoopback);
  await validateOidcEndpointUrl(doc.authorization_endpoint, providerId, {
    allowIsolatedTestLoopback: allowLoopback,
  });
  await validateOidcEndpointUrl(doc.token_endpoint, providerId, {
    allowIsolatedTestLoopback: allowLoopback,
  });
  await validateOidcEndpointUrl(doc.jwks_uri, providerId, {
    allowIsolatedTestLoopback: allowLoopback,
  });
  if (doc.end_session_endpoint) {
    await validateOidcEndpointUrl(doc.end_session_endpoint, providerId, {
      allowIsolatedTestLoopback: allowLoopback,
    });
  }

  // Verify discovered issuer matches configured expected issuer (when explicitly configured)
  const expectedIssuer = config.issuerUrl?.trim().replace(/\/+$/, '');
  if (expectedIssuer && doc.issuer.replace(/\/+$/, '').toLowerCase() !== expectedIssuer.toLowerCase()) {
    throw new HttpError(
      502,
      `OIDC discovery issuer mismatch: expected '${expectedIssuer}', received '${doc.issuer}'.`
    );
  }

  return doc as OidcDiscoveryMetadata;
}

async function loadValidatedJwks(
  jwksUri: string,
  providerId: OidcAuthProviderId,
  forceRefresh = false
): Promise<ReturnType<typeof createLocalJWKSet>> {
  const nowMs = Date.now();
  const cached = safeJwksCache.get(jwksUri);
  if (!testOnlyFetchOverride && !forceRefresh && cached && nowMs - cached.fetchedAtMs < JWKS_CACHE_TTL_MS) {
    return cached.keySet;
  }
  if (
    !testOnlyFetchOverride &&
    forceRefresh &&
    cached &&
    nowMs - cached.fetchedAtMs < JWKS_REFRESH_COOLDOWN_MS
  ) {
    return cached.keySet;
  }

  const jwksRes = await safeOidcFetch(jwksUri, providerId, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!jwksRes.ok) {
    throw new HttpError(502, `Failed to fetch OIDC JWKS (HTTP ${jwksRes.status}).`);
  }
  const jwks = (await jwksRes.json()) as JSONWebKeySet;
  if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length === 0) {
    throw new HttpError(502, 'OIDC JWKS response contained no valid signing keys.');
  }
  const keySet = createLocalJWKSet(jwks);
  if (!testOnlyFetchOverride) {
    safeJwksCache.set(jwksUri, { keySet, fetchedAtMs: nowMs });
  }
  return keySet;
}

async function verifyIdTokenWithKeyRotation(
  idToken: string,
  providerId: OidcAuthProviderId,
  metadata: OidcDiscoveryMetadata,
  expectedAudience: string,
  expectedNonce: string
): Promise<JWTPayload> {
  let payload: JWTPayload;

  const keySet = await loadValidatedJwks(metadata.jwks_uri, providerId, false);
  try {
    const verified = await jwtVerify(idToken, keySet, {
      issuer: metadata.issuer,
      audience: expectedAudience,
      clockTolerance: 30,
    });
    payload = verified.payload;
  } catch (err: any) {
    // Support automatic signing-key rotation when an unknown kid is encountered
    const code = String(err?.code || '');
    if (
      code === 'ERR_JWKS_NO_MATCHING_KEY' ||
      code === 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED'
    ) {
      const refreshedKeySet = await loadValidatedJwks(metadata.jwks_uri, providerId, true);
      const verified = await jwtVerify(idToken, refreshedKeySet, {
        issuer: metadata.issuer,
        audience: expectedAudience,
        clockTolerance: 30,
      });
      payload = verified.payload;
    } else {
      throw err;
    }
  }

  // Strict nonce verification (prevents ID token replay / mix-up)
  if (!payload.nonce || typeof payload.nonce !== 'string' || payload.nonce !== expectedNonce) {
    throw new HttpError(401, 'OIDC ID token nonce verification failed.');
  }

  // Strict expiration presence check
  if (typeof payload.exp !== 'number') {
    throw new HttpError(401, 'OIDC ID token is missing required expiration (exp) claim.');
  }

  return payload;
}

/**
 * Tests live OIDC discovery metadata and JWKS availability without simulating user authentication.
 * Promotes status ONLY up to CONNECTION_TESTED (never LIVE_VERIFIED).
 */
export async function testOidcProviderDiscovery(
  db: IDatabaseProvider,
  providerId: OidcAuthProviderId
): Promise<{
  ok: boolean;
  configStatus: 'CONNECTION_TESTED' | 'UNAVAILABLE';
  message: string;
  metadata?: {
    issuer: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    jwksUri: string;
    endSessionEndpoint: string | null;
    jwksKeyCount: number;
    pkceSupported: boolean;
  };
}> {
  if (!isOidcProviderId(providerId)) {
    throw new HttpError(400, `Provider '${providerId}' is not an OIDC provider.`);
  }

  const provider = await getAuthProviderConfig(db, providerId);
  const config = provider.config as EntraOidcProviderConfig | AdfsOidcProviderConfig;
  const validation = validateProviderConfiguration(providerId, config, {
    hasSecretConfigured: provider.hasSecretConfigured,
  });

  if (!validation.valid) {
    const msg = `Configuration invalid: ${validation.errors.join(' ')}`;
    await updateProviderStatusDiagnostic(db, providerId, {
      configStatus: 'UNAVAILABLE',
      diagnosticStatus: 'INVALID_CONFIG',
      diagnosticMessage: msg,
      markTested: true,
    });
    return { ok: false, configStatus: 'UNAVAILABLE', message: msg };
  }

  try {
    const metadata = await fetchDiscoveryDocument(providerId, config);
    const jwksRes = await safeOidcFetch(metadata.jwks_uri, providerId, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!jwksRes.ok) {
      throw new HttpError(502, `JWKS endpoint returned HTTP ${jwksRes.status}.`);
    }
    const jwksBody = (await jwksRes.json()) as { keys?: unknown[] };
    const jwksKeyCount = Array.isArray(jwksBody?.keys) ? jwksBody.keys.length : 0;
    if (jwksKeyCount === 0) {
      throw new HttpError(502, 'OIDC JWKS endpoint returned zero signing keys.');
    }

    const pkceSupported =
      !metadata.code_challenge_methods_supported ||
      metadata.code_challenge_methods_supported.includes('S256');

    const msg = `OIDC discovery succeeded (issuer=${metadata.issuer}, ${jwksKeyCount} JWKS signing key(s) reachable). Complete a live sign-in to mark as Live Authentication Verified.`;
    await updateProviderStatusDiagnostic(db, providerId, {
      configStatus: 'CONNECTION_TESTED',
      diagnosticStatus: 'CONNECTION_TESTED',
      diagnosticMessage: msg,
      markTested: true,
    });

    return {
      ok: true,
      configStatus: 'CONNECTION_TESTED',
      message: msg,
      metadata: {
        issuer: metadata.issuer,
        authorizationEndpoint: metadata.authorization_endpoint,
        tokenEndpoint: metadata.token_endpoint,
        jwksUri: metadata.jwks_uri,
        endSessionEndpoint: metadata.end_session_endpoint || null,
        jwksKeyCount,
        pkceSupported,
      },
    };
  } catch (err: any) {
    const msg = err?.message || 'OIDC discovery test failed.';
    await updateProviderStatusDiagnostic(db, providerId, {
      configStatus: 'UNAVAILABLE',
      diagnosticStatus: 'TEST_FAILED',
      diagnosticMessage: msg,
      markTested: true,
    });
    return { ok: false, configStatus: 'UNAVAILABLE', message: msg };
  }
}

/**
 * Initiates an OIDC Authorization Code Flow with durable server-side state, nonce, and PKCE S256.
 * Returns the provider's authorization URL so clients can open it directly in a popup (iframe-safe)
 * or full-window redirect.
 */
export async function startOidcAuthorizationFlow(
  db: IDatabaseProvider,
  providerId: OidcAuthProviderId,
  req: Request,
  options?: {
    flowMode?: 'popup' | 'redirect';
    returnTo?: string;
    requestOrigin?: string | null;
    browserBindingHash?: string | null;
  }
): Promise<{
  authorizationUrl: string;
  redirectUri: string;
  providerId: OidcAuthProviderId;
  expiresAt: string;
}> {
  if (!isOidcProviderId(providerId)) {
    throw new HttpError(400, `Provider '${providerId}' is not an OIDC provider.`);
  }

  const provider = await getAuthProviderConfig(db, providerId, options?.requestOrigin);
  if (!provider.enabled) {
    throw new HttpError(403, `${provider.displayName} is not enabled.`);
  }

  const config = provider.config as EntraOidcProviderConfig | AdfsOidcProviderConfig;
  const validation = validateProviderConfiguration(providerId, config, {
    hasSecretConfigured: provider.hasSecretConfigured,
  });
  if (!validation.valid) {
    throw new HttpError(503, `${provider.displayName} configuration is incomplete.`);
  }

  const metadata = await fetchDiscoveryDocument(providerId, config);

  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const codeVerifier = config.pkceEnabled ? oidc.randomPKCECodeVerifier() : null;
  const codeChallenge = codeVerifier ? await oidc.calculatePKCECodeChallenge(codeVerifier) : null;

  const stateHash = hashTokenSha256(state);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + OIDC_TX_TTL_MS).toISOString();
  const returnTo = sanitizeReturnToPath(options?.returnTo);
  const flowMode: 'popup' | 'redirect' = options?.flowMode === 'redirect' ? 'redirect' : 'popup';
  const redirectUri = config.redirectUri.trim();
  const browserBindingHash = options?.browserBindingHash || null;

  // Prune expired transactions & persist new single-use browser-bound transaction atomically
  await db.withTransaction(async (tx) => {
    await tx.execute('DELETE FROM auth_oidc_transactions WHERE expires_at < ?', [nowIso]);
    try {
      await tx.execute(
        `INSERT INTO auth_oidc_transactions (
           state_hash, provider_id, nonce, code_verifier, redirect_uri,
           return_to, flow_mode, ip_address, user_agent, browser_binding_hash, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          stateHash,
          providerId,
          nonce,
          codeVerifier,
          redirectUri,
          returnTo,
          flowMode,
          resolveRequestClientIp(req),
          String(req.headers['user-agent'] || '').slice(0, 400),
          browserBindingHash,
          nowIso,
          expiresAt,
        ]
      );
    } catch {
      await tx.execute(
        `INSERT INTO auth_oidc_transactions (
           state_hash, provider_id, nonce, code_verifier, redirect_uri,
           return_to, flow_mode, ip_address, user_agent, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          stateHash,
          providerId,
          nonce,
          codeVerifier,
          redirectUri,
          returnTo,
          flowMode,
          resolveRequestClientIp(req),
          String(req.headers['user-agent'] || '').slice(0, 400),
          nowIso,
          expiresAt,
        ]
      );
    }
  });

  const authUrl = new URL(metadata.authorization_endpoint);
  authUrl.searchParams.set('client_id', config.clientId.trim());
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('response_mode', 'query');
  const scopes =
    Array.isArray(config.scopes) && config.scopes.length > 0
      ? Array.from(new Set(['openid', ...config.scopes]))
      : ['openid', 'profile', 'email'];
  authUrl.searchParams.set('scope', scopes.join(' '));
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('nonce', nonce);

  if (codeChallenge) {
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
  }

  return {
    authorizationUrl: authUrl.toString(),
    redirectUri,
    providerId,
    expiresAt,
  };
}

/**
 * Completes the OIDC Authorization Code callback:
 *  - Validates & atomically consumes `state` (prevents CSRF & callback replay)
 *  - Exchanges `code` at token endpoint with PKCE verifier & Vault client secret
 *  - Verifies ID token signature via JWKS (with rotation), iss, aud, exp, nonce, and Entra tid
 *  - Discards provider access_token / refresh_token
 *  - Maps stable external subject -> active internal AssetPlus user + RBAC
 *  - Issues rotated AssetPlus application session + single-use exchange ticket
 */
export async function handleOidcCallback(
  db: IDatabaseProvider,
  providerId: OidcAuthProviderId,
  req: Request,
  res: Response,
  options?: { presentedBrowserBindingHash?: string | null }
): Promise<{
  flowMode: 'popup' | 'redirect';
  returnTo: string;
  sessionResult: IssuedSessionResult;
  exchangeTicket: string;
  browserBindingHash: string | null;
}> {
  if (!isOidcProviderId(providerId)) {
    throw new HttpError(400, `Unsupported OIDC provider '${providerId}'.`);
  }

  const providerError = typeof req.query.error === 'string' ? req.query.error : null;
  const providerErrorDesc =
    typeof req.query.error_description === 'string' ? req.query.error_description : null;
  if (providerError) {
    throw new HttpError(
      401,
      `Identity provider rejected sign-in (${providerError}${
        providerErrorDesc ? `: ${providerErrorDesc.slice(0, 160)}` : ''
      }).`
    );
  }

  const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
  const state = typeof req.query.state === 'string' ? req.query.state.trim() : '';
  if (!code || !state) {
    throw new HttpError(400, 'Missing required OIDC authorization code or state parameter.');
  }

  const provider = await getAuthProviderConfig(db, providerId);
  if (!provider.enabled) {
    throw new HttpError(403, `${provider.displayName} is disabled.`);
  }

  const stateHash = hashTokenSha256(state);
  const nowIso = new Date().toISOString();

  // Atomically verify browser-binding & consume single-use transaction (blocks callback replay & login CSRF)
  const txRow = await db.withTransaction(async (tx) => {
    const found = await tx.queryOne<any>(
      'SELECT * FROM auth_oidc_transactions WHERE state_hash = ?',
      [stateHash]
    );
    if (!found) {
      throw new HttpError(401, 'Invalid or unknown OIDC login state. Please start sign-in again.');
    }
    if (found.provider_id !== providerId) {
      throw new HttpError(401, 'OIDC provider mismatch for callback state.');
    }
    if (found.consumed_at) {
      throw new HttpError(401, 'OIDC callback replay detected: this sign-in state was already used.');
    }
    if (new Date(found.expires_at).getTime() <= Date.now()) {
      throw new HttpError(401, 'OIDC sign-in session expired. Please start sign-in again.');
    }
    if (found.browser_binding_hash) {
      const presented = options?.presentedBrowserBindingHash || '';
      const expectedBuf = Buffer.from(String(found.browser_binding_hash), 'utf8');
      const presentedBuf = Buffer.from(presented, 'utf8');
      if (!presented || expectedBuf.length !== presentedBuf.length || !crypto.timingSafeEqual(expectedBuf, presentedBuf)) {
        throw new HttpError(
          401,
          'Browser-bound OIDC transaction verification failed. Start sign-in again from the same browser session.'
        );
      }
    }
    const upd = await tx.execute(
      'UPDATE auth_oidc_transactions SET consumed_at = ? WHERE state_hash = ? AND consumed_at IS NULL',
      [nowIso, stateHash]
    );
    const affected = Number((upd as any)?.changes ?? (upd as any)?.rowsAffected ?? 0);
    if (affected === 0) {
      throw new HttpError(401, 'OIDC callback replay detected.');
    }
    return found;
  });

  const config = provider.config as EntraOidcProviderConfig | AdfsOidcProviderConfig;
  const metadata = await fetchDiscoveryDocument(providerId, config);

  // Prepare token endpoint request (Vault-protected client secret, never logged)
  const tokenParams = new URLSearchParams();
  tokenParams.set('grant_type', 'authorization_code');
  tokenParams.set('code', code);
  tokenParams.set('redirect_uri', txRow.redirect_uri);
  tokenParams.set('client_id', config.clientId.trim());
  if (txRow.code_verifier) {
    tokenParams.set('code_verifier', txRow.code_verifier);
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };

  if (config.clientAuthMethod !== 'none') {
    const clientSecret = await getVaultProviderSecret(providerId);
    if (!clientSecret) {
      throw new HttpError(
        503,
        `${provider.displayName} client secret is missing from the Secret Vault.`
      );
    }
    if (config.clientAuthMethod === 'client_secret_basic') {
      const basic = Buffer.from(`${config.clientId.trim()}:${clientSecret}`, 'utf8').toString('base64');
      headers['Authorization'] = `Basic ${basic}`;
    } else {
      tokenParams.set('client_secret', clientSecret);
    }
  }

  const tokenRes = await safeOidcFetch(metadata.token_endpoint, providerId, {
    method: 'POST',
    headers,
    body: tokenParams.toString(),
  });

  if (!tokenRes.ok) {
    throw new HttpError(
      401,
      `Identity provider token exchange failed (HTTP ${tokenRes.status}). Verify client credentials and redirect URI.`
    );
  }

  const tokenJson = (await tokenRes.json()) as {
    id_token?: string;
    access_token?: string;
    refresh_token?: string;
  };
  const idToken = typeof tokenJson.id_token === 'string' ? tokenJson.id_token : '';
  // Intentionally discard access_token and refresh_token (never persisted)
  if (!idToken) {
    throw new HttpError(401, 'Identity provider response did not include an OpenID Connect id_token.');
  }

  // Cryptographically validate signature (with JWKS rotation), issuer, audience, exp, and nonce
  const claims = await verifyIdTokenWithKeyRotation(
    idToken,
    providerId,
    metadata,
    config.clientId.trim(),
    txRow.nonce
  );

  // Extract provider-specific validated issuer/tenant & stable immutable subject
  let issuerOrTenant: string;
  let externalSubject: string;
  let externalUsername: string | null = null;
  let externalEmail: string | null = null;
  let displayName: string | null = null;

  if (providerId === 'MICROSOFT_ENTRA_OIDC') {
    const entraCfg = config as EntraOidcProviderConfig;
    const tokenTid = typeof claims.tid === 'string' ? claims.tid.trim().toLowerCase() : '';
    const allowedTenants = new Set<string>(
      [entraCfg.tenantId, ...(entraCfg.allowedTenantIds || [])]
        .map((t) => String(t || '').trim().toLowerCase())
        .filter(Boolean)
    );
    if (!tokenTid || !allowedTenants.has(tokenTid)) {
      throw new HttpError(
        403,
        'Access denied: Sign-in came from an unauthorized Microsoft Entra tenant.'
      );
    }
    const oid = typeof claims.oid === 'string' ? claims.oid.trim() : '';
    const sub = typeof claims.sub === 'string' ? claims.sub.trim() : '';
    if (!oid && !sub) {
      throw new HttpError(401, 'Microsoft Entra ID token missing immutable subject (oid/sub) claim.');
    }
    issuerOrTenant = tokenTid;
    externalSubject = oid || sub;
    externalUsername =
      (typeof claims.preferred_username === 'string' && claims.preferred_username) ||
      (typeof claims.upn === 'string' && claims.upn) ||
      null;
    externalEmail = typeof claims.email === 'string' ? claims.email : null;
    displayName = typeof claims.name === 'string' ? claims.name : null;
  } else {
    const adfsCfg = config as AdfsOidcProviderConfig;
    const iss = typeof claims.iss === 'string' ? claims.iss.trim() : metadata.issuer;
    const preferredClaim = adfsCfg.subjectClaim || 'sub';
    const rawSub =
      (typeof (claims as any)[preferredClaim] === 'string' &&
        String((claims as any)[preferredClaim]).trim()) ||
      (typeof claims.sub === 'string' ? claims.sub.trim() : '');
    if (!rawSub) {
      throw new HttpError(401, 'AD FS ID token missing immutable subject claim.');
    }
    issuerOrTenant = iss;
    externalSubject = rawSub;
    externalUsername =
      (typeof (claims as any).upn === 'string' && String((claims as any).upn)) ||
      (typeof claims.preferred_username === 'string' && claims.preferred_username) ||
      (typeof (claims as any).unique_name === 'string' && String((claims as any).unique_name)) ||
      null;
    externalEmail = typeof claims.email === 'string' ? claims.email : null;
    displayName = typeof claims.name === 'string' ? claims.name : null;
  }

  // Map verified external identity strictly to an active internal AssetPlus user
  const resolved = await resolveVerifiedExternalIdentity(
    db,
    {
      providerId,
      issuerOrTenant,
      externalSubject,
      externalUsername,
      externalEmail,
      displayName,
      rawMetadata: { iss: claims.iss },
    },
    {
      recordUnmappedAsPending: Boolean(config.recordUnmappedAsPending),
      clientIp: resolveRequestClientIp(req),
    }
  );

  // Promote provider status to LIVE_VERIFIED upon real end-to-end verified callback
  await updateProviderStatusDiagnostic(db, providerId, {
    configStatus: 'LIVE_VERIFIED',
    diagnosticStatus: 'LIVE_VERIFIED',
    diagnosticMessage: `Live OIDC authentication verified against issuer ${metadata.issuer}.`,
    markLiveVerified: true,
  });

  const sessionResult = await issueApplicationSession({
    db,
    req,
    res,
    userRow: resolved.userRow,
    authProvider: providerId,
    externalIdentityId: resolved.externalIdentityId,
    auditEventType:
      providerId === 'MICROSOFT_ENTRA_OIDC' ? 'LOGIN_SUCCESS_ENTRA_OIDC' : 'LOGIN_SUCCESS_ADFS_OIDC',
    auditReason: `${provider.displayName} OIDC session established for subject ${externalSubject.slice(
      0,
      64
    )} (issuer/tenant=${issuerOrTenant}).`,
  });

  const returnTo = sanitizeReturnToPath(txRow.return_to);
  const browserBindingHash = txRow.browser_binding_hash ? String(txRow.browser_binding_hash) : null;
  const exchangeTicket = await issueOidcSessionExchangeTicket(
    db,
    sessionResult,
    returnTo,
    browserBindingHash
  );

  return {
    flowMode: txRow.flow_mode === 'redirect' ? 'redirect' : 'popup',
    returnTo,
    sessionResult,
    exchangeTicket,
    browserBindingHash,
  };
}

/**
 * Validates that a configured `post_logout_redirect_uri` strictly matches an allowlisted
 * application origin (APP_URL / PUBLIC_APP_URL / configured redirectUri origin /
 * ASSETPLUS_ALLOWED_POST_LOGOUT_ORIGINS) to prevent post-logout open redirects.
 */
export function isAllowedPostLogoutRedirectUri(
  candidateUri: string | null | undefined,
  allowedReferenceOrigins: string[]
): boolean {
  if (!candidateUri || typeof candidateUri !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(candidateUri.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password) return false;

  const allowedOrigins = new Set<string>();
  const envCandidates = [
    process.env.APP_URL,
    process.env.PUBLIC_APP_URL,
    ...(String(process.env.ASSETPLUS_ALLOWED_POST_LOGOUT_ORIGINS || '').split(',')),
    ...allowedReferenceOrigins,
  ];
  for (const raw of envCandidates) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    try {
      allowedOrigins.add(new URL(trimmed).origin.toLowerCase());
    } catch {
      // ignore malformed env entries
    }
  }
  return allowedOrigins.has(parsed.origin.toLowerCase());
}

/**
 * Builds an optional RP-initiated provider logout URL if enabled and supported by discovery metadata.
 */
export async function buildOidcLogoutUrl(
  db: IDatabaseProvider,
  providerId: OidcAuthProviderId
): Promise<string | null> {
  if (!isOidcProviderId(providerId)) return null;
  try {
    const provider = await getAuthProviderConfig(db, providerId);
    const config = provider.config as EntraOidcProviderConfig | AdfsOidcProviderConfig;
    if (!config.enableProviderLogout) return null;
    const metadata = await fetchDiscoveryDocument(providerId, config);
    if (!metadata.end_session_endpoint) return null;
    const logoutUrl = new URL(metadata.end_session_endpoint);
    if (
      config.postLogoutRedirectUri &&
      isAllowedPostLogoutRedirectUri(config.postLogoutRedirectUri, [config.redirectUri || ''])
    ) {
      logoutUrl.searchParams.set('post_logout_redirect_uri', config.postLogoutRedirectUri.trim());
    }
    return logoutUrl.toString();
  } catch {
    return null;
  }
}
