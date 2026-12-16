/**
 * AssetPlus Enterprise Edition — Wave 6I: Notifications, Integrations & Scheduled Automation
 *
 * Provider-independent (SQLite + Microsoft SQL Server) service implementing:
 *  - SSRF-hardened outbound URL & DNS validation for webhooks and ERP connectors
 *  - AES-256-GCM encrypted webhook/ERP credentials & HMAC-SHA256 payload signing
 *  - Event-driven notification rules with severity gating, role/email routing & throttling
 *  - Durable per-user in-app notification inbox
 *  - Transactional outbox with idempotency keys, exponential backoff retries,
 *    per-endpoint circuit breakers, immutable delivery attempt logs & Dead-Letter Queue replay
 *  - Lease-locked scheduled automation orchestrator honoring migration maintenance & restore barriers
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import dnsCallback from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { getActiveDb } from '../database/providerRegistry.ts';
import { resolveRuntimeStoragePaths } from '../database/paths.ts';
import { isBusinessApiReady } from '../database/startupBootstrap.ts';
import { DatabaseProviderUnavailableError, IDatabaseProvider } from '../database/types.ts';
import { HttpError } from '../authHelpers.ts';
import {
  getSecretManagementService,
  SYSTEM_SECRET_IDS,
} from '../secrets/secretManagementService.ts';
import {
  isRestoreInProgress,
  registerRestoreSchedulerParticipant,
} from './backupRestoreService.ts';
import { isMigrationMaintenanceBarrierActive } from '../migration/migrationEngine.ts';
import { evaluateAndSyncAlerts } from './alertEngine.ts';
import { executeScheduledReport } from './reportGovernanceService.ts';
import { generateDuePmWorkOrders } from './eamMaintenanceService.ts';
import { runIdleLicenseReclamationScan } from './itamEnterpriseService.ts';

// =========================================================================
// CONSTANTS & TYPES
// =========================================================================

export const ENTERPRISE_EVENT_TYPES = [
  '*',
  'ALERT_RAISED',
  'ALERT_SLA_BREACHED',
  'ASSET_CAPITALIZED',
  'ASSET_TRANSFERRED',
  'ASSET_RETIRED',
  'WARRANTY_EXPIRING',
  'CONTRACT_EXPIRING',
  'WARRANTY_CLAIM_UPDATED',
  'CONTRACT_SLA_BREACHED',
  'PM_WO_GENERATED',
  'SAM_RECLAMATION_CANDIDATES',
  'BUDGET_THRESHOLD_BREACHED',
  'CAPEX_PLAN_REVIEWED',
  'VERIFICATION_CAMPAIGN_SIGNED_OFF',
  'REPORT_SCHEDULE_COMPLETED',
  'REPORT_SCHEDULE_FAILED',
  'INTEGRATION_TEST_EVENT',
] as const;

export const SEVERITY_RANK: Record<string, number> = {
  INFO: 0,
  UPCOMING: 1,
  WARNING: 2,
  CRITICAL: 3,
};

export const VALID_CONNECTOR_TYPES = new Set([
  'WEBHOOK',
  'SAP_ERP',
  'ORACLE_ERP',
  'DYNAMICS_365',
  'SERVICENOW',
  'GENERIC_REST',
]);

export const VALID_AUTH_MODES = new Set([
  'HMAC_SHA256',
  'BEARER_TOKEN',
  'API_KEY_HEADER',
  'NONE',
]);

export const VALID_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH']);

export const VALID_CHANNELS = new Set(['IN_APP', 'EMAIL_DIGEST', 'WEBHOOK', 'ERP_SYNC']);

export const VALID_JOB_TYPES = new Set([
  'ALERT_EVALUATION',
  'SCHEDULED_REPORTS_DISPATCH',
  'PM_WORK_ORDER_GENERATION',
  'SAM_RECLAMATION_SCAN',
  'OUTBOX_DELIVERY_DRAIN',
  'WARRANTY_CONTRACT_EXPIRY_DIGEST',
]);

export interface OutboundTransportRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

export interface OutboundTransportResponse {
  ok: boolean;
  status: number;
  bodyText: string;
}

export type OutboundHttpTransport = (
  req: OutboundTransportRequest
) => Promise<OutboundTransportResponse>;

const CIRCUIT_BREAKER_THRESHOLD = 3;
const CIRCUIT_OPEN_MINUTES = 15;
const JOB_LEASE_MINUTES = 5;

function buildEndpointVaultSecretId(companyId: number, code: string): string {
  const slug = String(code || 'endpoint')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .slice(0, 64);
  return `automation.endpoint.c${companyId}.${slug}`;
}

function resolveSecretEncryptionKey(): Buffer {
  // 1. Primary custody: Centralized Secret Vault v2 (RMK/DEK protected, persisted across restarts)
  try {
    const svc = getSecretManagementService();
    if (svc.isUnlocked()) {
      const existing = svc.getDecryptedSecretInternal(SYSTEM_SECRET_IDS.AUTOMATION_INTEGRATION_KEY);
      if (existing?.sensitiveValues?.encryptionKeyHex) {
        const keyBytes = Buffer.from(existing.sensitiveValues.encryptionKeyHex, 'hex');
        if (keyBytes.length === 32) {
          return keyBytes;
        }
      }
      const generated = crypto.randomBytes(32);
      svc.upsertSecretSync({
        id: SYSTEM_SECRET_IDS.AUTOMATION_INTEGRATION_KEY,
        name: 'Automation & Integration Credential Key',
        category: 'custom',
        description:
          '256-bit AES-GCM wrapping key for automation webhook and ERP integration credentials.',
        metadata: {
          algorithm: 'AES-256-GCM',
          purpose: 'automation_integration_credentials',
        },
        sensitiveValues: {
          encryptionKeyHex: generated.toString('hex'),
        },
        preserveExistingSensitiveFields: false,
        actor: 'system:automation_service',
      });
      return generated;
    }
  } catch {
    // Vault may not be initialized in standalone test harnesses; continue to explicit env or fail closed
  }

  // 2. Explicit environment key (for deployments injecting a dedicated automation key)
  const configured =
    process.env.INASSET_AUTOMATION_KEY ||
    process.env.INASSET_CONFIG_KEY ||
    '';
  if (configured.trim().length >= 16) {
    return crypto.createHash('sha256').update(configured.trim(), 'utf8').digest();
  }

  // 3. Fail closed in production — NEVER fall back to an ephemeral in-memory key that loses credentials on restart
  if (process.env.NODE_ENV === 'production') {
    throw new HttpError(
      503,
      'Secret Vault is locked or unavailable and INASSET_AUTOMATION_KEY is not configured. Integration credentials cannot be processed safely.'
    );
  }

  // 4. Non-production / isolated test harness ONLY: durable mode-0600 keyfile inside centralized dataDir
  const paths = resolveRuntimeStoragePaths();
  const keyFilePath = path.resolve(paths.dataDir, '.automation-credential.key');
  const dir = path.dirname(keyFilePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (fs.existsSync(keyFilePath)) {
    const raw = fs.readFileSync(keyFilePath, 'utf8').trim();
    const existingBytes = Buffer.from(raw, 'hex');
    if (existingBytes.length === 32) {
      return existingBytes;
    }
  }
  const generated = crypto.randomBytes(32);
  fs.writeFileSync(keyFilePath, generated.toString('hex'), { mode: 0o600 });
  return generated;
}

function storeEndpointCredential(
  companyId: number,
  endpointCode: string,
  plaintextSecret: string,
  actorUserId?: number | null
): { secretVaultRef: string | null; encryptedSecretJson: string | null; secretLast4: string } {
  const secretLast4 = plaintextSecret.slice(-4);
  const vaultSecretId = buildEndpointVaultSecretId(companyId, endpointCode);
  try {
    const svc = getSecretManagementService();
    if (svc.isUnlocked()) {
      svc.upsertSecretSync({
        id: vaultSecretId,
        name: `Integration Endpoint (${endpointCode})`,
        category: 'custom',
        description: `Outbound integration credential for company #${companyId} endpoint ${endpointCode}.`,
        metadata: {
          companyId,
          endpointCode,
          purpose: 'integration_endpoint_credential',
        },
        sensitiveValues: {
          credentialValue: plaintextSecret,
        },
        preserveExistingSensitiveFields: false,
        actor: actorUserId ? `user:${actorUserId}` : 'system:automation_service',
      });
      return {
        secretVaultRef: vaultSecretId,
        encryptedSecretJson: null,
        secretLast4,
      };
    }
  } catch {
    // Fall through to Vault-key/env AES-GCM storage if vault is not initialized in unit tests
  }
  return {
    secretVaultRef: null,
    encryptedSecretJson: encryptEndpointSecret(plaintextSecret),
    secretLast4,
  };
}

function resolveEndpointCredential(endpoint: {
  secret_vault_ref?: string | null;
  encrypted_secret_json?: string | null;
}): string | null {
  if (endpoint.secret_vault_ref) {
    try {
      const svc = getSecretManagementService();
      if (svc.isUnlocked()) {
        const secret = svc.getDecryptedSecretInternal(endpoint.secret_vault_ref);
        if (secret?.sensitiveValues?.credentialValue) {
          return secret.sensitiveValues.credentialValue;
        }
        // Support generic single-value vault secrets referenced manually by admins
        const values = Object.values(secret?.sensitiveValues || {}).filter(
          (v): v is string => typeof v === 'string' && v.length > 0
        );
        if (values.length > 0) return values[0];
      } else if (process.env.NODE_ENV === 'production') {
        throw new HttpError(
          503,
          'Secret Vault is locked; Vault-backed integration credential cannot be resolved.'
        );
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
    }
  }
  return decryptEndpointSecret(endpoint.encrypted_secret_json);
}

export function encryptEndpointSecret(plaintextSecret: string): string {
  const key = resolveSecretEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintextSecret, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: authTag.toString('base64'),
    ct: encrypted.toString('base64'),
  });
}

export function decryptEndpointSecret(encryptedJson: string | null | undefined): string | null {
  if (!encryptedJson) return null;
  try {
    const parsed = JSON.parse(encryptedJson);
    if (!parsed?.iv || !parsed?.tag || !parsed?.ct) return null;
    const key = resolveSecretEncryptionKey();
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(parsed.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(parsed.ct, 'base64')),
      decipher.final(),
    ]);
    return plain.toString('utf8');
  } catch (err) {
    if (err instanceof HttpError) throw err;
    return null;
  }
}

export function signWebhookPayload(
  secret: string,
  timestampSec: string,
  bodyJson: string
): string {
  const hmac = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${bodyJson}`, 'utf8')
    .digest('hex');
  return `sha256=${hmac}`;
}

export function verifyWebhookSignature(
  secret: string,
  timestampSec: string,
  bodyJson: string,
  signatureHeader: string
): boolean {
  const expected = signWebhookPayload(secret, timestampSec, bodyJson);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signatureHeader || ''), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// =========================================================================
// SSRF & OUTBOUND URL SAFETY GUARDS
// =========================================================================

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const oct = Number(part);
    if (oct < 0 || oct > 255) return null;
    num = (num << 8) | oct;
  }
  return num >>> 0;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;

  // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1)
  if (ip.startsWith('::ffff:')) {
    const v4Part = ip.slice(7);
    if (net.isIPv4(v4Part)) return isPrivateOrReservedIp(v4Part);
  }

  if (net.isIPv4(ip)) {
    const val = ipv4ToInt(ip);
    if (val === null) return true;
    const first = (val >>> 24) & 0xff;
    const second = (val >>> 16) & 0xff;
    // 0.0.0.0/8 (current network)
    if (first === 0) return true;
    // 10.0.0.0/8 (RFC1918)
    if (first === 10) return true;
    // 100.64.0.0/10 (CGNAT)
    if (first === 100 && second >= 64 && second <= 127) return true;
    // 127.0.0.0/8 (Loopback)
    if (first === 127) return true;
    // 169.254.0.0/16 (Link-local / Cloud Metadata 169.254.169.254)
    if (first === 169 && second === 254) return true;
    // 172.16.0.0/12 (RFC1918)
    if (first === 172 && second >= 16 && second <= 31) return true;
    // 192.168.0.0/16 (RFC1918)
    if (first === 192 && second === 168) return true;
    // 198.18.0.0/15 (Benchmarking)
    if (first === 198 && (second === 18 || second === 19)) return true;
    // 224.0.0.0/4 (Multicast) & 240.0.0.0/4 (Reserved / Broadcast)
    if (first >= 224) return true;
    return false;
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    // Unique local (fc00::/7) and Link-local (fe80::/10) and Multicast (ff00::/8)
    if (/^(fc|fd|fe[89ab]|ff)/i.test(ip)) return true;
    return false;
  }

  return false;
}

export function validateSafeOutboundUrl(rawUrl: string): URL {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || trimmed.length > 1000) {
    throw new HttpError(400, 'Target URL is required and must be at most 1000 characters.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, 'Target URL is not a valid absolute URL.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new HttpError(400, `Unsupported URL protocol "${parsed.protocol}". Only https:// and http:// are allowed.`);
  }

  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'Embedded credentials in target URL are prohibited. Use governed authentication modes instead.');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new HttpError(400, 'Target URL must contain a valid hostname.');
  }

  const blockedHostnames = new Set([
    'localhost',
    'ip6-localhost',
    'ip6-loopback',
    'metadata.google.internal',
    'metadata',
    'instance-data',
  ]);
  if (
    blockedHostnames.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new HttpError(400, `Blocked outbound target hostname "${hostname}": internal or loopback destinations are not permitted.`);
  }

  if (net.isIP(hostname) && isPrivateOrReservedIp(hostname)) {
    throw new HttpError(400, `Blocked outbound target IP "${hostname}": loopback, private, and cloud metadata addresses are not permitted.`);
  }

  return parsed;
}

async function assertHostResolvesPublic(hostname: string): Promise<void> {
  const cleanHost = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(cleanHost)) {
    if (isPrivateOrReservedIp(cleanHost)) {
      throw new HttpError(400, `Blocked private or metadata IP destination: ${cleanHost}`);
    }
    return;
  }
  const records = await dns.lookup(cleanHost, { all: true });
  if (!records || records.length === 0) {
    throw new HttpError(502, `Unable to resolve outbound host "${cleanHost}".`);
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new HttpError(
        400,
        `Outbound host "${cleanHost}" resolved to blocked private/internal IP ${rec.address}.`
      );
    }
  }
}

async function defaultHttpTransport(req: OutboundTransportRequest): Promise<OutboundTransportResponse> {
  const parsed = validateSafeOutboundUrl(req.url);
  // Early, readable rejection for private/metadata targets (same message as before)
  await assertHostResolvesPublic(parsed.hostname);
  // A-13: the connection itself uses a validating DNS lookup, so the address that is checked is the
  // address that is dialled. This closes the DNS-rebinding window between the check above and connect.
  return sendPinnedHttpRequest(parsed, req);
}

/** dns.lookup replacement that refuses private, loopback, link-local and metadata addresses. */
function publicOnlyLookup(
  hostname: string,
  options: any,
  callback: (err: NodeJS.ErrnoException | null, address?: any, family?: number) => void
): void {
  dnsCallback.lookup(hostname, { ...(options || {}), all: true }, (err, addresses) => {
    if (err) return callback(err);
    const list = (Array.isArray(addresses) ? addresses : []) as Array<{ address: string; family: number }>;
    if (list.length === 0) {
      return callback(Object.assign(new Error(`Unable to resolve outbound host "${hostname}".`), { code: 'ENOTFOUND' }));
    }
    const blocked = list.find((rec) => isPrivateOrReservedIp(rec.address));
    if (blocked) {
      return callback(
        Object.assign(
          new Error(`Outbound host "${hostname}" resolved to blocked private/internal IP ${blocked.address}.`),
          { code: 'EBLOCKEDADDRESS' }
        )
      );
    }
    if (options && options.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

export function sendPinnedHttpRequest(parsed: URL, req: OutboundTransportRequest): Promise<OutboundTransportResponse> {
  const timeoutMs = Math.max(1000, Math.min(30000, req.timeoutMs || 10000));
  const client = parsed.protocol === 'https:' ? https : http;
  const bodyBuffer = req.body !== undefined && req.body !== null ? Buffer.from(String(req.body), 'utf8') : null;
  const headers: Record<string, string | number> = { ...(req.headers || {}) };
  if (bodyBuffer && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-length')) {
    headers['Content-Length'] = bodyBuffer.length;
  }

  return new Promise<OutboundTransportResponse>((resolve, reject) => {
    const outbound = client.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: req.method,
        headers,
        lookup: publicOnlyLookup as any,
        timeout: timeoutMs,
        servername: net.isIP(parsed.hostname.replace(/^\[|\]$/g, '')) ? undefined : parsed.hostname,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let received = 0;
        response.on('data', (chunk: Buffer) => {
          // Only the first 800 characters are kept; stop buffering beyond 64 KB
          if (received < 65_536) {
            chunks.push(chunk);
            received += chunk.length;
          }
        });
        response.on('end', () => {
          const status = Number(response.statusCode || 0);
          resolve({
            ok: status >= 200 && status < 300,
            status,
            bodyText: Buffer.concat(chunks).toString('utf8').slice(0, 800),
          });
        });
        response.on('error', reject);
      }
    );
    const hardTimer = setTimeout(() => {
      outbound.destroy(Object.assign(new Error(`Outbound request timed out after ${timeoutMs} ms.`), { name: 'TimeoutError' }));
    }, timeoutMs);
    outbound.on('timeout', () => {
      outbound.destroy(Object.assign(new Error(`Outbound request timed out after ${timeoutMs} ms.`), { name: 'TimeoutError' }));
    });
    outbound.on('error', (err) => {
      clearTimeout(hardTimer);
      reject(err);
    });
    outbound.on('close', () => clearTimeout(hardTimer));
    if (bodyBuffer) outbound.write(bodyBuffer);
    outbound.end();
  });
}

// =========================================================================
// HELPERS
// =========================================================================

function parseJsonArray<T = string>(raw: string | null | undefined, fallback: T[] = []): T[] {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function parseJsonObject(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const key = String(k).trim();
      if (!key || key.length > 64) continue;
      // Never allow custom headers to override security-critical headers
      if (/^(host|content-length|authorization|x-assetplus-signature-256)$/i.test(key)) continue;
      out[key] = String(v ?? '').slice(0, 512);
    }
    return out;
  } catch {
    return {};
  }
}

function sanitizeEndpointRow(row: any) {
  if (!row) return null;
  const { encrypted_secret_json, ...safe } = row;
  return {
    ...safe,
    is_enabled: Boolean(row.is_enabled),
    has_secret: Boolean(encrypted_secret_json || row.secret_vault_ref),
    secret_masked: row.secret_last4 ? `••••••••${row.secret_last4}` : null,
    event_types: parseJsonArray<string>(row.event_types_json, ['*']),
    custom_headers: parseJsonObject(row.custom_headers_json),
  };
}

function sanitizeRuleRow(row: any) {
  if (!row) return null;
  return {
    ...row,
    is_enabled: Boolean(row.is_enabled),
    recipient_roles: parseJsonArray<string>(row.recipient_roles_json, []),
    recipient_emails: parseJsonArray<string>(row.recipient_emails_json, []),
  };
}

function computePayloadSha256(payloadJson: string): string {
  return crypto.createHash('sha256').update(payloadJson, 'utf8').digest('hex');
}

function addMinutesIso(baseDate: Date, minutes: number): string {
  return new Date(baseDate.getTime() + minutes * 60_000).toISOString();
}

function limitSql(dialect: string, selectWithoutLimit: string, limit: number): string {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  if (dialect === 'mssql') {
    return selectWithoutLimit.replace(/^\s*SELECT\s+/i, `SELECT TOP (${safeLimit}) `);
  }
  return `${selectWithoutLimit} LIMIT ${safeLimit}`;
}

// =========================================================================
// 1. WEBHOOK & ERP INTEGRATION ENDPOINTS
// =========================================================================

export async function listIntegrationEndpoints(db: IDatabaseProvider, companyId: number) {
  const rows = await db.queryAll<any>(
    `SELECT * FROM integration_endpoints WHERE company_id = ? ORDER BY created_at DESC, id DESC`,
    [companyId]
  );
  return rows.map(sanitizeEndpointRow);
}

export async function createIntegrationEndpoint(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    code: string;
    name: string;
    connectorType?: string;
    targetUrl: string;
    httpMethod?: string;
    eventTypes?: string[];
    authMode?: string;
    authHeaderName?: string | null;
    secretValue?: string | null;
    secretVaultRef?: string | null;
    customHeaders?: Record<string, string>;
    timeoutMs?: number;
    maxRetries?: number;
    isEnabled?: boolean;
    actorUserId: number;
  }
) {
  const code = String(params.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const name = String(params.name || '').trim();
  if (!code || code.length < 2 || code.length > 64) {
    throw new HttpError(400, 'Endpoint code must be 2–64 alphanumeric/underscore/hyphen characters.');
  }
  if (!name || name.length > 200) {
    throw new HttpError(400, 'Endpoint name is required.');
  }

  const connectorType = String(params.connectorType || 'WEBHOOK').toUpperCase();
  if (!VALID_CONNECTOR_TYPES.has(connectorType)) {
    throw new HttpError(400, `Unsupported connector_type: ${connectorType}`);
  }

  const parsedUrl = validateSafeOutboundUrl(params.targetUrl);
  const httpMethod = String(params.httpMethod || 'POST').toUpperCase();
  if (!VALID_HTTP_METHODS.has(httpMethod)) {
    throw new HttpError(400, 'http_method must be POST, PUT, or PATCH.');
  }

  const authMode = String(params.authMode || 'HMAC_SHA256').toUpperCase();
  if (!VALID_AUTH_MODES.has(authMode)) {
    throw new HttpError(400, `Unsupported auth_mode: ${authMode}`);
  }

  const eventTypes =
    Array.isArray(params.eventTypes) && params.eventTypes.length > 0
      ? params.eventTypes.map((e) => String(e).trim().toUpperCase()).filter(Boolean)
      : ['*'];

  const customHeaders = parseJsonObject(JSON.stringify(params.customHeaders || {}));
  const timeoutMs = Math.max(1000, Math.min(30000, Math.floor(Number(params.timeoutMs ?? 10000))));
  const maxRetries = Math.max(0, Math.min(10, Math.floor(Number(params.maxRetries ?? 3))));
  const isEnabled = params.isEnabled === false ? 0 : 1;

  const trimmedSecret = typeof params.secretValue === 'string' ? params.secretValue.trim() : '';
  let resolvedSecretVaultRef: string | null = params.secretVaultRef
    ? String(params.secretVaultRef).trim()
    : null;
  let encryptedSecretJson: string | null = null;
  let secretLast4: string | null = null;
  if (trimmedSecret.length > 0) {
    if (trimmedSecret.length < 8) {
      throw new HttpError(400, 'Endpoint secret/token must be at least 8 characters.');
    }
    const stored = storeEndpointCredential(params.companyId, code, trimmedSecret, params.actorUserId);
    resolvedSecretVaultRef = stored.secretVaultRef || resolvedSecretVaultRef;
    encryptedSecretJson = stored.encryptedSecretJson;
    secretLast4 = stored.secretLast4;
  } else if (authMode === 'HMAC_SHA256' && !resolvedSecretVaultRef) {
    // Auto-generate strong 24-byte hex signing secret if none supplied for HMAC_SHA256
    const generated = crypto.randomBytes(24).toString('hex');
    const stored = storeEndpointCredential(params.companyId, code, generated, params.actorUserId);
    resolvedSecretVaultRef = stored.secretVaultRef;
    encryptedSecretJson = stored.encryptedSecretJson;
    secretLast4 = stored.secretLast4;
  }

  const now = new Date().toISOString();
  const duplicate = await db.queryOne<{ id: number }>(
    `SELECT id FROM integration_endpoints WHERE company_id = ? AND code = ?`,
    [params.companyId, code]
  );
  if (duplicate) {
    throw new HttpError(409, `Integration endpoint code "${code}" already exists in this company.`);
  }

  const id = Number(
    await db.executeInsert(
      `INSERT INTO integration_endpoints (
        company_id, code, name, connector_type, target_url, http_method,
        event_types_json, auth_mode, auth_header_name, secret_vault_ref,
        encrypted_secret_json, secret_last4, custom_headers_json,
        timeout_ms, max_retries, is_enabled, circuit_state, consecutive_failures,
        created_by_user_id, updated_by_user_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CLOSED', 0, ?, ?, ?, ?)`,
      [
        params.companyId,
        code,
        name,
        connectorType,
        parsedUrl.toString(),
        httpMethod,
        JSON.stringify(eventTypes),
        authMode,
        params.authHeaderName ? String(params.authHeaderName).trim().slice(0, 128) : null,
        resolvedSecretVaultRef ? resolvedSecretVaultRef.slice(0, 200) : null,
        encryptedSecretJson,
        secretLast4,
        JSON.stringify(customHeaders),
        timeoutMs,
        maxRetries,
        isEnabled,
        params.actorUserId,
        params.actorUserId,
        now,
        now,
      ]
    )
  );

  const row = await db.queryOne<any>(`SELECT * FROM integration_endpoints WHERE id = ?`, [id]);
  return sanitizeEndpointRow(row);
}

export async function updateIntegrationEndpoint(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    endpointId: number;
    name?: string;
    targetUrl?: string;
    httpMethod?: string;
    eventTypes?: string[];
    authMode?: string;
    authHeaderName?: string | null;
    secretValue?: string | null;
    customHeaders?: Record<string, string>;
    timeoutMs?: number;
    maxRetries?: number;
    isEnabled?: boolean;
    actorUserId: number;
  }
) {
  const existing = await db.queryOne<any>(
    `SELECT * FROM integration_endpoints WHERE id = ? AND company_id = ?`,
    [params.endpointId, params.companyId]
  );
  if (!existing) throw new HttpError(404, 'Integration endpoint not found in this company.');

  const nextName = params.name !== undefined ? String(params.name).trim() : existing.name;
  if (!nextName) throw new HttpError(400, 'Endpoint name cannot be empty.');

  const nextUrl =
    params.targetUrl !== undefined
      ? validateSafeOutboundUrl(params.targetUrl).toString()
      : existing.target_url;

  const nextMethod =
    params.httpMethod !== undefined
      ? String(params.httpMethod).toUpperCase()
      : existing.http_method;
  if (!VALID_HTTP_METHODS.has(nextMethod)) {
    throw new HttpError(400, 'http_method must be POST, PUT, or PATCH.');
  }

  const nextAuthMode =
    params.authMode !== undefined ? String(params.authMode).toUpperCase() : existing.auth_mode;
  if (!VALID_AUTH_MODES.has(nextAuthMode)) {
    throw new HttpError(400, `Unsupported auth_mode: ${nextAuthMode}`);
  }

  const nextEventsJson =
    params.eventTypes !== undefined
      ? JSON.stringify(
          (Array.isArray(params.eventTypes) ? params.eventTypes : ['*'])
            .map((e) => String(e).trim().toUpperCase())
            .filter(Boolean)
        )
      : existing.event_types_json;

  const nextHeadersJson =
    params.customHeaders !== undefined
      ? JSON.stringify(parseJsonObject(JSON.stringify(params.customHeaders)))
      : existing.custom_headers_json;

  let nextSecretVaultRef = existing.secret_vault_ref || null;
  let nextEncryptedSecret = existing.encrypted_secret_json;
  let nextSecretLast4 = existing.secret_last4;
  if (typeof params.secretValue === 'string' && params.secretValue.trim().length > 0) {
    const trimmed = params.secretValue.trim();
    if (trimmed.length < 8) {
      throw new HttpError(400, 'Endpoint secret/token must be at least 8 characters.');
    }
    const stored = storeEndpointCredential(
      params.companyId,
      String(existing.code || `ep_${params.endpointId}`),
      trimmed,
      params.actorUserId
    );
    nextSecretVaultRef = stored.secretVaultRef || nextSecretVaultRef;
    nextEncryptedSecret = stored.encryptedSecretJson;
    nextSecretLast4 = stored.secretLast4;
  }

  const nextTimeout =
    params.timeoutMs !== undefined
      ? Math.max(1000, Math.min(30000, Math.floor(Number(params.timeoutMs))))
      : Number(existing.timeout_ms);
  const nextMaxRetries =
    params.maxRetries !== undefined
      ? Math.max(0, Math.min(10, Math.floor(Number(params.maxRetries))))
      : Number(existing.max_retries);
  const nextEnabled =
    params.isEnabled !== undefined ? (params.isEnabled ? 1 : 0) : Number(existing.is_enabled);

  const now = new Date().toISOString();
  await db.execute(
    `UPDATE integration_endpoints
     SET name = ?, target_url = ?, http_method = ?, event_types_json = ?,
         auth_mode = ?, auth_header_name = ?, secret_vault_ref = ?, encrypted_secret_json = ?, secret_last4 = ?,
         custom_headers_json = ?, timeout_ms = ?, max_retries = ?, is_enabled = ?,
         updated_by_user_id = ?, updated_at = ?
     WHERE id = ? AND company_id = ?`,
    [
      nextName,
      nextUrl,
      nextMethod,
      nextEventsJson,
      nextAuthMode,
      params.authHeaderName !== undefined ? params.authHeaderName : existing.auth_header_name,
      nextSecretVaultRef,
      nextEncryptedSecret,
      nextSecretLast4,
      nextHeadersJson,
      nextTimeout,
      nextMaxRetries,
      nextEnabled,
      params.actorUserId,
      now,
      params.endpointId,
      params.companyId,
    ]
  );

  const updated = await db.queryOne<any>(`SELECT * FROM integration_endpoints WHERE id = ?`, [
    params.endpointId,
  ]);
  return sanitizeEndpointRow(updated);
}

export async function deleteIntegrationEndpoint(
  db: IDatabaseProvider,
  companyId: number,
  endpointId: number
) {
  const existing = await db.queryOne<{ id: number }>(
    `SELECT id FROM integration_endpoints WHERE id = ? AND company_id = ?`,
    [endpointId, companyId]
  );
  if (!existing) throw new HttpError(404, 'Integration endpoint not found in this company.');

  await db.withTransaction(async (tx) => {
    await tx.execute(
      `UPDATE notification_rules SET webhook_endpoint_id = NULL WHERE company_id = ? AND webhook_endpoint_id = ?`,
      [companyId, endpointId]
    );
    await tx.execute(
      `UPDATE integration_outbox_events SET endpoint_id = NULL, status = 'CANCELLED' WHERE company_id = ? AND endpoint_id = ? AND status IN ('PENDING','RETRY_SCHEDULED')`,
      [companyId, endpointId]
    );
    await tx.execute(`DELETE FROM integration_endpoints WHERE id = ? AND company_id = ?`, [
      endpointId,
      companyId,
    ]);
  });
  return { deleted: true, id: endpointId };
}

export async function resetEndpointCircuitBreaker(
  db: IDatabaseProvider,
  companyId: number,
  endpointId: number,
  actorUserId: number
) {
  const existing = await db.queryOne<any>(
    `SELECT * FROM integration_endpoints WHERE id = ? AND company_id = ?`,
    [endpointId, companyId]
  );
  if (!existing) throw new HttpError(404, 'Integration endpoint not found in this company.');

  const now = new Date().toISOString();
  await db.execute(
    `UPDATE integration_endpoints
     SET circuit_state = 'CLOSED', consecutive_failures = 0, circuit_open_until = NULL,
         last_error_message = NULL, updated_by_user_id = ?, updated_at = ?
     WHERE id = ? AND company_id = ?`,
    [actorUserId, now, endpointId, companyId]
  );
  const updated = await db.queryOne<any>(`SELECT * FROM integration_endpoints WHERE id = ?`, [
    endpointId,
  ]);
  return sanitizeEndpointRow(updated);
}

// =========================================================================
// 2. NOTIFICATION RULES & IN-APP NOTIFICATION INBOX
// =========================================================================

export async function listNotificationRules(db: IDatabaseProvider, companyId: number) {
  const rows = await db.queryAll<any>(
    `SELECT r.*, e.name AS endpoint_name, e.code AS endpoint_code
     FROM notification_rules r
     LEFT JOIN integration_endpoints e ON e.id = r.webhook_endpoint_id
     WHERE r.company_id = ?
     ORDER BY r.created_at DESC, r.id DESC`,
    [companyId]
  );
  return rows.map(sanitizeRuleRow);
}

export async function createNotificationRule(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    name: string;
    eventType: string;
    severityMin?: string;
    channelType: string;
    recipientRoles?: string[];
    recipientEmails?: string[];
    webhookEndpointId?: number | null;
    throttleMinutes?: number;
    isEnabled?: boolean;
    actorUserId: number;
  }
) {
  const name = String(params.name || '').trim();
  const eventType = String(params.eventType || '').trim().toUpperCase();
  const severityMin = String(params.severityMin || 'INFO').toUpperCase();
  const channelType = String(params.channelType || 'IN_APP').toUpperCase();

  if (!name || name.length > 200) throw new HttpError(400, 'Notification rule name is required.');
  if (!eventType) throw new HttpError(400, 'event_type is required.');
  if (SEVERITY_RANK[severityMin] === undefined) {
    throw new HttpError(400, 'severity_min must be INFO, UPCOMING, WARNING, or CRITICAL.');
  }
  if (!VALID_CHANNELS.has(channelType)) {
    throw new HttpError(400, 'channel_type must be IN_APP, EMAIL_DIGEST, WEBHOOK, or ERP_SYNC.');
  }

  let webhookEndpointId: number | null = params.webhookEndpointId
    ? Number(params.webhookEndpointId)
    : null;
  if ((channelType === 'WEBHOOK' || channelType === 'ERP_SYNC') && webhookEndpointId) {
    const ep = await db.queryOne<{ id: number }>(
      `SELECT id FROM integration_endpoints WHERE id = ? AND company_id = ?`,
      [webhookEndpointId, params.companyId]
    );
    if (!ep) {
      throw new HttpError(400, 'Referenced integration endpoint does not belong to this company.');
    }
  } else if (channelType === 'WEBHOOK' || channelType === 'ERP_SYNC') {
    throw new HttpError(400, 'webhook_endpoint_id is required for WEBHOOK and ERP_SYNC rules.');
  } else {
    webhookEndpointId = null;
  }

  const recipientRoles = Array.isArray(params.recipientRoles)
    ? params.recipientRoles.map((r) => String(r).trim()).filter(Boolean)
    : ['Administrator', 'AssetManager'];

  const recipientEmails = Array.isArray(params.recipientEmails)
    ? params.recipientEmails
        .map((e) => String(e).trim().toLowerCase())
        .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))
    : [];

  if (channelType === 'EMAIL_DIGEST' && recipientEmails.length === 0 && recipientRoles.length === 0) {
    throw new HttpError(400, 'EMAIL_DIGEST rules require at least one recipient email or role.');
  }

  const throttleMinutes = Math.max(0, Math.min(10080, Math.floor(Number(params.throttleMinutes ?? 0))));
  const isEnabled = params.isEnabled === false ? 0 : 1;
  const now = new Date().toISOString();

  const id = Number(
    await db.executeInsert(
      `INSERT INTO notification_rules (
        company_id, name, event_type, severity_min, channel_type,
        recipient_roles_json, recipient_emails_json, webhook_endpoint_id,
        throttle_minutes, is_enabled, created_by_user_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        params.companyId,
        name,
        eventType,
        severityMin,
        channelType,
        JSON.stringify(recipientRoles),
        JSON.stringify(recipientEmails),
        webhookEndpointId,
        throttleMinutes,
        isEnabled,
        params.actorUserId,
        now,
        now,
      ]
    )
  );

  const row = await db.queryOne<any>(`SELECT * FROM notification_rules WHERE id = ?`, [id]);
  return sanitizeRuleRow(row);
}

export async function updateNotificationRule(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    ruleId: number;
    name?: string;
    severityMin?: string;
    recipientRoles?: string[];
    recipientEmails?: string[];
    throttleMinutes?: number;
    isEnabled?: boolean;
  }
) {
  const existing = await db.queryOne<any>(
    `SELECT * FROM notification_rules WHERE id = ? AND company_id = ?`,
    [params.ruleId, params.companyId]
  );
  if (!existing) throw new HttpError(404, 'Notification rule not found in this company.');

  const nextName = params.name !== undefined ? String(params.name).trim() : existing.name;
  const nextSev =
    params.severityMin !== undefined
      ? String(params.severityMin).toUpperCase()
      : existing.severity_min;
  if (SEVERITY_RANK[nextSev] === undefined) {
    throw new HttpError(400, 'Invalid severity_min.');
  }

  const nextRolesJson =
    params.recipientRoles !== undefined
      ? JSON.stringify(params.recipientRoles.map((r) => String(r).trim()).filter(Boolean))
      : existing.recipient_roles_json;
  const nextEmailsJson =
    params.recipientEmails !== undefined
      ? JSON.stringify(
          params.recipientEmails
            .map((e) => String(e).trim().toLowerCase())
            .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))
        )
      : existing.recipient_emails_json;
  const nextThrottle =
    params.throttleMinutes !== undefined
      ? Math.max(0, Math.min(10080, Math.floor(Number(params.throttleMinutes))))
      : Number(existing.throttle_minutes);
  const nextEnabled =
    params.isEnabled !== undefined ? (params.isEnabled ? 1 : 0) : Number(existing.is_enabled);

  const now = new Date().toISOString();
  await db.execute(
    `UPDATE notification_rules
     SET name = ?, severity_min = ?, recipient_roles_json = ?, recipient_emails_json = ?,
         throttle_minutes = ?, is_enabled = ?, updated_at = ?
     WHERE id = ? AND company_id = ?`,
    [
      nextName,
      nextSev,
      nextRolesJson,
      nextEmailsJson,
      nextThrottle,
      nextEnabled,
      now,
      params.ruleId,
      params.companyId,
    ]
  );
  const row = await db.queryOne<any>(`SELECT * FROM notification_rules WHERE id = ?`, [params.ruleId]);
  return sanitizeRuleRow(row);
}

export async function deleteNotificationRule(
  db: IDatabaseProvider,
  companyId: number,
  ruleId: number
) {
  const existing = await db.queryOne<{ id: number }>(
    `SELECT id FROM notification_rules WHERE id = ? AND company_id = ?`,
    [ruleId, companyId]
  );
  if (!existing) throw new HttpError(404, 'Notification rule not found in this company.');
  await db.execute(`DELETE FROM notification_rules WHERE id = ? AND company_id = ?`, [
    ruleId,
    companyId,
  ]);
  return { deleted: true, id: ruleId };
}

export async function listUserNotifications(
  db: IDatabaseProvider,
  companyId: number,
  userId: number,
  unreadOnly = false,
  limit = 50
) {
  const clauses = ['company_id = ?', 'user_id = ?'];
  const params: any[] = [companyId, userId];
  if (unreadOnly) clauses.push('is_read = 0');

  const sql = limitSql(
    db.dialect,
    `SELECT * FROM in_app_notifications WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC`,
    limit
  );
  const items = await db.queryAll<any>(sql, params);
  const unreadRow = await db.queryOne<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM in_app_notifications WHERE company_id = ? AND user_id = ? AND is_read = 0`,
    [companyId, userId]
  );
  return {
    unread_count: Number(unreadRow?.cnt || 0),
    items: items.map((i) => ({ ...i, is_read: Boolean(i.is_read) })),
  };
}

export async function markNotificationRead(
  db: IDatabaseProvider,
  companyId: number,
  userId: number,
  notificationId: number
) {
  const existing = await db.queryOne<{ id: number }>(
    `SELECT id FROM in_app_notifications WHERE id = ? AND company_id = ? AND user_id = ?`,
    [notificationId, companyId, userId]
  );
  if (!existing) throw new HttpError(404, 'Notification not found.');
  const now = new Date().toISOString();
  await db.execute(
    `UPDATE in_app_notifications SET is_read = 1, read_at = ? WHERE id = ? AND company_id = ? AND user_id = ?`,
    [now, notificationId, companyId, userId]
  );
  return { id: notificationId, is_read: true, read_at: now };
}

export async function markAllNotificationsRead(
  db: IDatabaseProvider,
  companyId: number,
  userId: number
) {
  const now = new Date().toISOString();
  await db.execute(
    `UPDATE in_app_notifications SET is_read = 1, read_at = ? WHERE company_id = ? AND user_id = ? AND is_read = 0`,
    [now, companyId, userId]
  );
  return { success: true, read_at: now };
}

// =========================================================================
// 3. EVENT PUBLISHING & TRANSACTIONAL OUTBOX ROUTING
// =========================================================================

export interface PublishEnterpriseEventInput {
  companyId: number;
  eventType: string;
  severity?: 'INFO' | 'UPCOMING' | 'WARNING' | 'CRITICAL';
  title: string;
  message: string;
  entityType?: string | null;
  entityId?: number | null;
  actionUrl?: string | null;
  payload?: Record<string, any>;
  idempotencyBaseKey?: string | null;
  actorUserId?: number | null;
  explicitEndpointId?: number | null;
}

export async function publishEnterpriseEvent(
  db: IDatabaseProvider,
  input: PublishEnterpriseEventInput
) {
  const companyId = Number(input.companyId);
  const eventType = String(input.eventType || '').trim().toUpperCase();
  const severity = String(input.severity || 'INFO').toUpperCase();
  const title = String(input.title || '').trim().slice(0, 300);
  const message = String(input.message || '').trim().slice(0, 2000);

  if (!eventType || !title || !message) {
    throw new HttpError(400, 'event_type, title, and message are required.');
  }
  if (SEVERITY_RANK[severity] === undefined) {
    throw new HttpError(400, 'Invalid severity.');
  }

  const nowDate = new Date();
  const now = nowDate.toISOString();
  const eventRank = SEVERITY_RANK[severity];
  const baseKey =
    input.idempotencyBaseKey && String(input.idempotencyBaseKey).trim()
      ? String(input.idempotencyBaseKey).trim().slice(0, 140)
      : `${companyId}:${eventType}:${input.entityType || 'NONE'}:${input.entityId ?? 0}:${crypto.randomUUID()}`;

  const canonicalEnvelope = {
    event_type: eventType,
    severity,
    company_id: companyId,
    title,
    message,
    entity_type: input.entityType || null,
    entity_id: input.entityId ?? null,
    action_url: input.actionUrl || null,
    occurred_at: now,
    data: input.payload || {},
  };
  const payloadJson = JSON.stringify(canonicalEnvelope);
  const payloadSha256 = computePayloadSha256(payloadJson);

  return db.withTransaction(async (tx) => {
    let inAppCreated = 0;
    let outboxQueued = 0;
    let throttledCount = 0;
    let deduplicatedCount = 0;
    const queuedEndpointIds = new Set<number>();

    const enqueueOutboxTx = async (opts: {
      channelType: 'EMAIL_DIGEST' | 'WEBHOOK' | 'ERP_SYNC';
      endpointId: number | null;
      ruleId: number | null;
      recipientSummary: string;
      maxRetries: number;
      keySuffix: string;
    }) => {
      const idemKey = `${baseKey}:${opts.keySuffix}`.slice(0, 250);
      const exists = await tx.queryOne<{ id: number }>(
        `SELECT id FROM integration_outbox_events WHERE idempotency_key = ?`,
        [idemKey]
      );
      if (exists) {
        deduplicatedCount++;
        return null;
      }

      const outboxId = Number(
        await tx.executeInsert(
          `INSERT INTO integration_outbox_events (
            company_id, idempotency_key, event_type, severity, entity_type, entity_id,
            channel_type, endpoint_id, rule_id, recipient_summary, payload_json, payload_sha256,
            status, attempt_count, max_retries, next_attempt_at,
            created_by_user_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?, ?, ?, ?)`,
          [
            companyId,
            idemKey,
            eventType,
            severity,
            input.entityType || null,
            input.entityId ?? null,
            opts.channelType,
            opts.endpointId,
            opts.ruleId,
            opts.recipientSummary.slice(0, 500),
            payloadJson,
            payloadSha256,
            opts.maxRetries,
            now,
            input.actorUserId ?? null,
            now,
            now,
          ]
        )
      );
      outboxQueued++;
      return outboxId;
    };

    // If an explicit endpoint test is requested, queue directly for that endpoint
    if (input.explicitEndpointId) {
      const ep = await tx.queryOne<any>(
        `SELECT * FROM integration_endpoints WHERE id = ? AND company_id = ?`,
        [input.explicitEndpointId, companyId]
      );
      if (!ep) throw new HttpError(404, 'Integration endpoint not found in this company.');
      const channelType = ep.connector_type === 'WEBHOOK' ? 'WEBHOOK' : 'ERP_SYNC';
      const outboxId = await enqueueOutboxTx({
        channelType,
        endpointId: ep.id,
        ruleId: null,
        recipientSummary: `${ep.name} (${ep.target_url})`,
        maxRetries: Number(ep.max_retries ?? 3),
        keySuffix: `EP-${ep.id}`,
      });
      return {
        event_type: eventType,
        in_app_created: 0,
        outbox_queued: outboxQueued,
        throttled: 0,
        deduplicated: deduplicatedCount,
        outbox_id: outboxId,
      };
    }

    // 1. Evaluate active company notification rules
    const rules = await tx.queryAll<any>(
      `SELECT * FROM notification_rules
       WHERE company_id = ? AND is_enabled = 1 AND (event_type = ? OR event_type = '*')
       ORDER BY id ASC`,
      [companyId, eventType]
    );

    for (const rule of rules) {
      const minRank = SEVERITY_RANK[String(rule.severity_min || 'INFO')] ?? 0;
      if (eventRank < minRank) continue;

      // Throttle window enforcement
      const throttleMins = Number(rule.throttle_minutes || 0);
      if (throttleMins > 0) {
        const cutoffIso = addMinutesIso(nowDate, -throttleMins);
        const dedupKey = `R${rule.id}:${eventType}:${input.entityType || 'NONE'}:${input.entityId ?? 0}`;
        if (rule.channel_type === 'IN_APP') {
          const recent = await tx.queryOne<{ id: number }>(
            `SELECT id FROM in_app_notifications
             WHERE company_id = ? AND rule_id = ? AND dedup_key = ? AND created_at >= ?`,
            [companyId, rule.id, dedupKey, cutoffIso]
          );
          if (recent) {
            throttledCount++;
            continue;
          }
        } else {
          const recentOutbox = await tx.queryOne<{ id: number }>(
            `SELECT id FROM integration_outbox_events
             WHERE company_id = ? AND rule_id = ? AND event_type = ?
               AND COALESCE(entity_type, '') = ? AND COALESCE(entity_id, 0) = ?
               AND created_at >= ?`,
            [companyId, rule.id, eventType, input.entityType || '', input.entityId ?? 0, cutoffIso]
          );
          if (recentOutbox) {
            throttledCount++;
            continue;
          }
        }
      }

      if (rule.channel_type === 'IN_APP') {
        const roles = parseJsonArray<string>(rule.recipient_roles_json, []);
        if (roles.length === 0) continue;
        const placeholders = roles.map(() => '?').join(',');
        const users = await tx.queryAll<{ id: number }>(
          `SELECT id FROM users
           WHERE is_active = 1
             AND (company_id = ? OR company_id IS NULL)
             AND role_code IN (${placeholders})`,
          [companyId, ...roles]
        );
        const dedupKey = `R${rule.id}:${eventType}:${input.entityType || 'NONE'}:${input.entityId ?? 0}`;
        for (const u of users) {
          await tx.execute(
            `INSERT INTO in_app_notifications (
              company_id, user_id, rule_id, event_type, severity,
              title, message, entity_type, entity_id, action_url, dedup_key,
              is_read, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
            [
              companyId,
              u.id,
              rule.id,
              eventType,
              severity,
              title,
              message,
              input.entityType || null,
              input.entityId ?? null,
              input.actionUrl || null,
              dedupKey,
              now,
            ]
          );
          inAppCreated++;
        }
      } else if (rule.channel_type === 'EMAIL_DIGEST') {
        const emails = parseJsonArray<string>(rule.recipient_emails_json, []);
        const roles = parseJsonArray<string>(rule.recipient_roles_json, []);
        const targetEmails = new Set<string>(emails);
        if (roles.length > 0) {
          const placeholders = roles.map(() => '?').join(',');
          const roleUsers = await tx.queryAll<{ email: string }>(
            `SELECT email FROM users
             WHERE is_active = 1 AND email IS NOT NULL AND email != ''
               AND (company_id = ? OR company_id IS NULL)
               AND role_code IN (${placeholders})`,
            [companyId, ...roles]
          );
          for (const ru of roleUsers) {
            if (ru.email) targetEmails.add(ru.email.toLowerCase());
          }
        }
        if (targetEmails.size > 0) {
          await enqueueOutboxTx({
            channelType: 'EMAIL_DIGEST',
            endpointId: null,
            ruleId: rule.id,
            recipientSummary: Array.from(targetEmails).join(', '),
            maxRetries: 3,
            keySuffix: `RULE-${rule.id}-EMAIL`,
          });
        }
      } else if (
        (rule.channel_type === 'WEBHOOK' || rule.channel_type === 'ERP_SYNC') &&
        rule.webhook_endpoint_id
      ) {
        const ep = await tx.queryOne<any>(
          `SELECT * FROM integration_endpoints WHERE id = ? AND company_id = ? AND is_enabled = 1`,
          [rule.webhook_endpoint_id, companyId]
        );
        if (ep) {
          queuedEndpointIds.add(Number(ep.id));
          await enqueueOutboxTx({
            channelType: rule.channel_type,
            endpointId: ep.id,
            ruleId: rule.id,
            recipientSummary: `${ep.name} (${ep.target_url})`,
            maxRetries: Number(ep.max_retries ?? 3),
            keySuffix: `RULE-${rule.id}-EP-${ep.id}`,
          });
        }
      }
    }

    // 2. Also match enabled integration endpoints directly subscribed to this event type
    const endpoints = await tx.queryAll<any>(
      `SELECT * FROM integration_endpoints WHERE company_id = ? AND is_enabled = 1`,
      [companyId]
    );
    for (const ep of endpoints) {
      if (queuedEndpointIds.has(Number(ep.id))) continue;
      const subscribed = parseJsonArray<string>(ep.event_types_json, ['*']);
      if (!subscribed.includes('*') && !subscribed.includes(eventType)) continue;
      const channelType = ep.connector_type === 'WEBHOOK' ? 'WEBHOOK' : 'ERP_SYNC';
      await enqueueOutboxTx({
        channelType,
        endpointId: ep.id,
        ruleId: null,
        recipientSummary: `${ep.name} (${ep.target_url})`,
        maxRetries: Number(ep.max_retries ?? 3),
        keySuffix: `DIRECT-EP-${ep.id}`,
      });
    }

    return {
      event_type: eventType,
      in_app_created: inAppCreated,
      outbox_queued: outboxQueued,
      throttled: throttledCount,
      deduplicated: deduplicatedCount,
    };
  });
}

// =========================================================================
// 4. OUTBOX DISPATCHER, EXPONENTIAL BACKOFF, CIRCUIT BREAKER & DLQ REPLAY
// =========================================================================

export async function listOutboxEvents(
  db: IDatabaseProvider,
  companyId: number,
  opts?: { status?: string; eventType?: string; limit?: number }
) {
  const clauses = ['o.company_id = ?'];
  const params: any[] = [companyId];
  if (opts?.status && opts.status !== 'ALL') {
    clauses.push('o.status = ?');
    params.push(String(opts.status).toUpperCase());
  }
  if (opts?.eventType && opts.eventType !== 'ALL') {
    clauses.push('o.event_type = ?');
    params.push(String(opts.eventType).toUpperCase());
  }

  const sql = limitSql(
    db.dialect,
    `SELECT o.*, e.code AS endpoint_code, e.name AS endpoint_name, e.connector_type
     FROM integration_outbox_events o
     LEFT JOIN integration_endpoints e ON e.id = o.endpoint_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY o.created_at DESC, o.id DESC`,
    opts?.limit ?? 100
  );
  return db.queryAll<any>(sql, params);
}

export async function listDeliveryAttempts(
  db: IDatabaseProvider,
  companyId: number,
  outboxEventId: number
) {
  const evt = await db.queryOne<{ id: number }>(
    `SELECT id FROM integration_outbox_events WHERE id = ? AND company_id = ?`,
    [outboxEventId, companyId]
  );
  if (!evt) throw new HttpError(404, 'Outbox event not found in this company.');

  return db.queryAll<any>(
    `SELECT * FROM integration_delivery_attempts
     WHERE outbox_event_id = ? AND company_id = ?
     ORDER BY attempt_number ASC, id ASC`,
    [outboxEventId, companyId]
  );
}

export async function dispatchOutboxEventById(
  db: IDatabaseProvider,
  companyId: number,
  outboxEventId: number,
  transport: OutboundHttpTransport = defaultHttpTransport
) {
  const evt = await db.queryOne<any>(
    `SELECT * FROM integration_outbox_events WHERE id = ? AND company_id = ?`,
    [outboxEventId, companyId]
  );
  if (!evt) throw new HttpError(404, 'Outbox event not found in this company.');
  if (evt.status === 'DELIVERED' || evt.status === 'CANCELLED') {
    return evt;
  }

  const startedMs = Date.now();
  const nowDate = new Date();
  const now = nowDate.toISOString();
  const nextAttemptNumber = Number(evt.attempt_count || 0) + 1;
  const maxRetries = Math.max(0, Number(evt.max_retries ?? 3));

  // EMAIL_DIGEST channel (audit-logged notification dispatch)
  if (evt.channel_type === 'EMAIL_DIGEST') {
    const durationMs = Math.max(1, Date.now() - startedMs);
    await db.withTransaction(async (tx) => {
      await tx.execute(
        `INSERT INTO integration_delivery_attempts (
          outbox_event_id, company_id, endpoint_id, attempt_number,
          status, http_status, duration_ms, signature_header_present,
          response_excerpt, error_message, attempted_at
        ) VALUES (?, ?, NULL, ?, 'DELIVERED', 200, ?, 0, ?, NULL, ?)`,
        [
          evt.id,
          companyId,
          nextAttemptNumber,
          durationMs,
          `Digest recorded for recipients: ${evt.recipient_summary || 'configured roles'}`,
          now,
        ]
      );
      await tx.execute(
        `UPDATE integration_outbox_events
         SET status = 'DELIVERED', attempt_count = ?, last_http_status = 200,
             last_response_excerpt = ?, last_error = NULL, delivered_at = ?, updated_at = ?
         WHERE id = ?`,
        [
          nextAttemptNumber,
          `Digest dispatched (${evt.recipient_summary || 'internal'})`,
          now,
          now,
          evt.id,
        ]
      );
    });
    return db.queryOne<any>(`SELECT * FROM integration_outbox_events WHERE id = ?`, [evt.id]);
  }

  // WEBHOOK / ERP_SYNC channel
  const endpoint = evt.endpoint_id
    ? await db.queryOne<any>(
        `SELECT * FROM integration_endpoints WHERE id = ? AND company_id = ?`,
        [evt.endpoint_id, companyId]
      )
    : null;

  if (!endpoint || !endpoint.is_enabled) {
    const errMsg = !endpoint
      ? 'Target integration endpoint no longer exists.'
      : 'Target integration endpoint is disabled.';
    await db.withTransaction(async (tx) => {
      await tx.execute(
        `INSERT INTO integration_delivery_attempts (
          outbox_event_id, company_id, endpoint_id, attempt_number,
          status, http_status, duration_ms, signature_header_present,
          response_excerpt, error_message, attempted_at
        ) VALUES (?, ?, ?, ?, 'FAILED', NULL, 1, 0, NULL, ?, ?)`,
        [evt.id, companyId, evt.endpoint_id || null, nextAttemptNumber, errMsg, now]
      );
      await tx.execute(
        `UPDATE integration_outbox_events
         SET status = 'DEAD_LETTERED', attempt_count = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
        [nextAttemptNumber, errMsg, now, evt.id]
      );
    });
    return db.queryOne<any>(`SELECT * FROM integration_outbox_events WHERE id = ?`, [evt.id]);
  }

  // Circuit breaker check
  if (
    endpoint.circuit_state === 'OPEN' &&
    endpoint.circuit_open_until &&
    String(endpoint.circuit_open_until) > now
  ) {
    const errMsg = `Circuit breaker OPEN until ${endpoint.circuit_open_until}. Deferring delivery.`;
    const nextRetryAt = String(endpoint.circuit_open_until);
    await db.withTransaction(async (tx) => {
      await tx.execute(
        `INSERT INTO integration_delivery_attempts (
          outbox_event_id, company_id, endpoint_id, attempt_number,
          status, http_status, duration_ms, signature_header_present,
          response_excerpt, error_message, attempted_at
        ) VALUES (?, ?, ?, ?, 'CIRCUIT_OPEN', NULL, 1, 0, NULL, ?, ?)`,
        [evt.id, companyId, endpoint.id, nextAttemptNumber, errMsg, now]
      );
      await tx.execute(
        `UPDATE integration_outbox_events
         SET status = 'RETRY_SCHEDULED', next_attempt_at = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
        [nextRetryAt, errMsg, now, evt.id]
      );
    });
    return db.queryOne<any>(`SELECT * FROM integration_outbox_events WHERE id = ?`, [evt.id]);
  }

  // Re-validate URL safety at dispatch time
  let safeUrl: URL;
  try {
    safeUrl = validateSafeOutboundUrl(endpoint.target_url);
  } catch (urlErr: any) {
    const errMsg = urlErr?.message || 'Blocked unsafe outbound URL.';
    await db.withTransaction(async (tx) => {
      await tx.execute(
        `INSERT INTO integration_delivery_attempts (
          outbox_event_id, company_id, endpoint_id, attempt_number,
          status, http_status, duration_ms, signature_header_present,
          response_excerpt, error_message, attempted_at
        ) VALUES (?, ?, ?, ?, 'BLOCKED_SSRF', NULL, 1, 0, NULL, ?, ?)`,
        [evt.id, companyId, endpoint.id, nextAttemptNumber, errMsg, now]
      );
      await tx.execute(
        `UPDATE integration_outbox_events
         SET status = 'DEAD_LETTERED', attempt_count = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
        [nextAttemptNumber, errMsg, now, evt.id]
      );
    });
    return db.queryOne<any>(`SELECT * FROM integration_outbox_events WHERE id = ?`, [evt.id]);
  }

  // Assemble signed outbound headers
  const timestampSec = String(Math.floor(nowDate.getTime() / 1000));
  const headers: Record<string, string> = {
    ...parseJsonObject(endpoint.custom_headers_json),
    'Content-Type': 'application/json',
    'User-Agent': 'AssetPlus-Enterprise-Webhook/6.5',
    'X-AssetPlus-Event': evt.event_type,
    'X-AssetPlus-Delivery-Id': String(evt.id),
    'X-AssetPlus-Idempotency-Key': evt.idempotency_key,
    'X-AssetPlus-Timestamp': timestampSec,
    'X-AssetPlus-Payload-SHA256': evt.payload_sha256,
  };

  let signaturePresent = 0;
  const plainSecret = resolveEndpointCredential(endpoint);
  if (endpoint.auth_mode === 'HMAC_SHA256' && plainSecret) {
    headers['X-AssetPlus-Signature-256'] = signWebhookPayload(
      plainSecret,
      timestampSec,
      evt.payload_json
    );
    signaturePresent = 1;
  } else if (endpoint.auth_mode === 'BEARER_TOKEN' && plainSecret) {
    headers['Authorization'] = `Bearer ${plainSecret}`;
  } else if (endpoint.auth_mode === 'API_KEY_HEADER' && plainSecret) {
    const hdrName = String(endpoint.auth_header_name || 'X-API-Key').trim();
    headers[hdrName] = plainSecret;
  }

  // Execute HTTP call
  let ok = false;
  let httpStatus: number | null = null;
  let responseExcerpt: string | null = null;
  let errorMessage: string | null = null;

  try {
    const resp = await transport({
      url: safeUrl.toString(),
      method: endpoint.http_method || 'POST',
      headers,
      body: evt.payload_json,
      timeoutMs: Number(endpoint.timeout_ms || 10000),
    });
    ok = Boolean(resp.ok);
    httpStatus = Number(resp.status) || null;
    responseExcerpt = String(resp.bodyText || '').slice(0, 800);
    if (!ok) {
      errorMessage = `HTTP ${httpStatus}: ${responseExcerpt || 'Non-2xx response'}`.slice(0, 800);
    }
  } catch (err: any) {
    ok = false;
    errorMessage = String(err?.message || 'Outbound transport failure').slice(0, 800);
  }

  const durationMs = Math.max(1, Date.now() - startedMs);

  await db.withTransaction(async (tx) => {
    await tx.execute(
      `INSERT INTO integration_delivery_attempts (
        outbox_event_id, company_id, endpoint_id, attempt_number,
        status, http_status, duration_ms, signature_header_present,
        response_excerpt, error_message, attempted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        evt.id,
        companyId,
        endpoint.id,
        nextAttemptNumber,
        ok ? 'DELIVERED' : 'FAILED',
        httpStatus,
        durationMs,
        signaturePresent,
        responseExcerpt,
        errorMessage,
        now,
      ]
    );

    if (ok) {
      await tx.execute(
        `UPDATE integration_outbox_events
         SET status = 'DELIVERED', attempt_count = ?, last_http_status = ?,
             last_response_excerpt = ?, last_error = NULL, delivered_at = ?, updated_at = ?
         WHERE id = ?`,
        [nextAttemptNumber, httpStatus, responseExcerpt, now, now, evt.id]
      );
      await tx.execute(
        `UPDATE integration_endpoints
         SET circuit_state = 'CLOSED', consecutive_failures = 0, circuit_open_until = NULL,
             last_success_at = ?, last_error_message = NULL, updated_at = ?
         WHERE id = ?`,
        [now, now, endpoint.id]
      );
    } else {
      const exhausted = nextAttemptNumber > maxRetries;
      const backoffMins = Math.min(60, Math.pow(2, nextAttemptNumber));
      const nextRetryAt = addMinutesIso(nowDate, backoffMins);
      const nextStatus = exhausted ? 'DEAD_LETTERED' : 'RETRY_SCHEDULED';

      await tx.execute(
        `UPDATE integration_outbox_events
         SET status = ?, attempt_count = ?, next_attempt_at = ?, last_http_status = ?,
             last_response_excerpt = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
        [
          nextStatus,
          nextAttemptNumber,
          nextRetryAt,
          httpStatus,
          responseExcerpt,
          errorMessage,
          now,
          evt.id,
        ]
      );

      const nextFailCount = Number(endpoint.consecutive_failures || 0) + 1;
      const tripCircuit = nextFailCount >= CIRCUIT_BREAKER_THRESHOLD;
      const nextCircuitState = tripCircuit ? 'OPEN' : 'CLOSED';
      const circuitOpenUntil = tripCircuit ? addMinutesIso(nowDate, CIRCUIT_OPEN_MINUTES) : null;

      await tx.execute(
        `UPDATE integration_endpoints
         SET consecutive_failures = ?, circuit_state = ?, circuit_open_until = ?,
             last_failure_at = ?, last_error_message = ?, updated_at = ?
         WHERE id = ?`,
        [nextFailCount, nextCircuitState, circuitOpenUntil, now, errorMessage, now, endpoint.id]
      );
    }
  });

  return db.queryOne<any>(`SELECT * FROM integration_outbox_events WHERE id = ?`, [evt.id]);
}

export async function processOutboxQueue(
  db: IDatabaseProvider,
  opts?: {
    companyId?: number | null;
    limit?: number;
    ignoreScheduleTime?: boolean;
    transport?: OutboundHttpTransport;
  }
) {
  const now = new Date().toISOString();
  const clauses = ["status IN ('PENDING', 'RETRY_SCHEDULED')"];
  const params: any[] = [];
  if (opts?.companyId) {
    clauses.push('company_id = ?');
    params.push(opts.companyId);
  }
  if (!opts?.ignoreScheduleTime) {
    clauses.push('next_attempt_at <= ?');
    params.push(now);
  }

  const sql = limitSql(
    db.dialect,
    `SELECT id, company_id FROM integration_outbox_events
     WHERE ${clauses.join(' AND ')}
     ORDER BY next_attempt_at ASC, id ASC`,
    opts?.limit ?? 25
  );
  const dueRows = await db.queryAll<{ id: number; company_id: number }>(sql, params);

  let delivered = 0;
  let retryScheduled = 0;
  let deadLettered = 0;

  for (const row of dueRows) {
    const res = await dispatchOutboxEventById(
      db,
      Number(row.company_id),
      Number(row.id),
      opts?.transport || defaultHttpTransport
    );
    if (res?.status === 'DELIVERED') delivered++;
    else if (res?.status === 'DEAD_LETTERED') deadLettered++;
    else retryScheduled++;
  }

  return {
    processed: dueRows.length,
    delivered,
    retry_scheduled: retryScheduled,
    dead_lettered: deadLettered,
  };
}

export async function replayOutboxEvent(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    outboxEventId: number;
    dispatchNow?: boolean;
    transport?: OutboundHttpTransport;
  }
) {
  const existing = await db.queryOne<any>(
    `SELECT * FROM integration_outbox_events WHERE id = ? AND company_id = ?`,
    [params.outboxEventId, params.companyId]
  );
  if (!existing) throw new HttpError(404, 'Outbox event not found in this company.');
  if (existing.status === 'DELIVERED') {
    throw new HttpError(409, 'Event has already been delivered and cannot be replayed.');
  }

  const now = new Date().toISOString();
  const nextReplayCount = Number(existing.replayed_from_dlq_count || 0) + 1;
  await db.execute(
    `UPDATE integration_outbox_events
     SET status = 'PENDING', attempt_count = 0, next_attempt_at = ?,
         last_error = NULL, replayed_from_dlq_count = ?, updated_at = ?
     WHERE id = ? AND company_id = ?`,
    [now, nextReplayCount, now, params.outboxEventId, params.companyId]
  );

  if (params.dispatchNow) {
    return dispatchOutboxEventById(
      db,
      params.companyId,
      params.outboxEventId,
      params.transport || defaultHttpTransport
    );
  }
  return db.queryOne<any>(`SELECT * FROM integration_outbox_events WHERE id = ?`, [
    params.outboxEventId,
  ]);
}

// =========================================================================
// 5. UNIFIED SCHEDULED AUTOMATION JOBS & RELIABILITY ORCHESTRATOR
// =========================================================================

const DEFAULT_AUTOMATION_JOBS = [
  {
    job_key: 'OUTBOX_DELIVERY_DRAIN',
    name: 'Outbox & Webhook Delivery Dispatcher',
    job_type: 'OUTBOX_DELIVERY_DRAIN',
    interval_minutes: 2,
  },
  {
    job_key: 'ALERT_EVALUATION',
    name: 'Unified Alerts & SLA Escalation Sweep',
    job_type: 'ALERT_EVALUATION',
    interval_minutes: 30,
  },
  {
    job_key: 'SCHEDULED_REPORTS_DISPATCH',
    name: 'Scheduled Reports Governance Dispatch',
    job_type: 'SCHEDULED_REPORTS_DISPATCH',
    interval_minutes: 15,
  },
  {
    job_key: 'PM_WORK_ORDER_GENERATION',
    name: 'Preventive Maintenance Due Work-Order Generator',
    job_type: 'PM_WORK_ORDER_GENERATION',
    interval_minutes: 60,
  },
  {
    job_key: 'SAM_RECLAMATION_SCAN',
    name: 'Software Idle-Seat Reclamation Policy Scanner',
    job_type: 'SAM_RECLAMATION_SCAN',
    interval_minutes: 1440,
  },
  {
    job_key: 'WARRANTY_CONTRACT_EXPIRY_DIGEST',
    name: 'Warranty & Contract Expiry Proactive Digest',
    job_type: 'WARRANTY_CONTRACT_EXPIRY_DIGEST',
    interval_minutes: 1440,
  },
] as const;

export async function ensureDefaultAutomationJobsForCompany(
  db: IDatabaseProvider,
  companyId: number,
  actorUserId?: number | null
) {
  const now = new Date().toISOString();
  for (const def of DEFAULT_AUTOMATION_JOBS) {
    const exists = await db.queryOne<{ id: number }>(
      `SELECT id FROM automation_job_schedules WHERE company_id = ? AND job_key = ?`,
      [companyId, def.job_key]
    );
    if (!exists) {
      await db.execute(
        `INSERT INTO automation_job_schedules (
          company_id, job_key, name, job_type, interval_minutes, is_enabled,
          config_json, next_run_at, consecutive_failures, created_by_user_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, '{}', ?, 0, ?, ?, ?)`,
        [
          companyId,
          def.job_key,
          def.name,
          def.job_type,
          def.interval_minutes,
          addMinutesIso(new Date(), def.interval_minutes),
          actorUserId ?? null,
          now,
          now,
        ]
      );
    }
  }
}

export async function listAutomationJobs(db: IDatabaseProvider, companyId: number) {
  await ensureDefaultAutomationJobsForCompany(db, companyId);
  const rows = await db.queryAll<any>(
    `SELECT * FROM automation_job_schedules WHERE company_id = ? ORDER BY id ASC`,
    [companyId]
  );
  return rows.map((r) => ({
    ...r,
    is_enabled: Boolean(r.is_enabled),
    is_locked: Boolean(r.locked_by && r.lock_expires_at && String(r.lock_expires_at) > new Date().toISOString()),
  }));
}

export async function createOrUpdateAutomationJob(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    jobId?: number;
    jobKey?: string;
    name?: string;
    jobType?: string;
    intervalMinutes?: number;
    isEnabled?: boolean;
    actorUserId: number;
  }
) {
  const now = new Date().toISOString();
  if (params.jobId) {
    const existing = await db.queryOne<any>(
      `SELECT * FROM automation_job_schedules WHERE id = ? AND company_id = ?`,
      [params.jobId, params.companyId]
    );
    if (!existing) throw new HttpError(404, 'Automation job schedule not found in this company.');

    const nextName = params.name !== undefined ? String(params.name).trim() : existing.name;
    const nextInterval =
      params.intervalMinutes !== undefined
        ? Math.max(1, Math.min(43200, Math.floor(Number(params.intervalMinutes))))
        : Number(existing.interval_minutes);
    const nextEnabled =
      params.isEnabled !== undefined ? (params.isEnabled ? 1 : 0) : Number(existing.is_enabled);
    const nextRunAt =
      params.intervalMinutes !== undefined
        ? addMinutesIso(new Date(), nextInterval)
        : existing.next_run_at;

    await db.execute(
      `UPDATE automation_job_schedules
       SET name = ?, interval_minutes = ?, is_enabled = ?, next_run_at = ?, updated_at = ?
       WHERE id = ? AND company_id = ?`,
      [nextName, nextInterval, nextEnabled, nextRunAt, now, params.jobId, params.companyId]
    );
    const updated = await db.queryOne<any>(`SELECT * FROM automation_job_schedules WHERE id = ?`, [
      params.jobId,
    ]);
    return { ...updated, is_enabled: Boolean(updated.is_enabled) };
  }

  const jobType = String(params.jobType || '').toUpperCase();
  if (!VALID_JOB_TYPES.has(jobType)) {
    throw new HttpError(400, `Unsupported automation job_type: ${jobType}`);
  }
  const jobKey = String(params.jobKey || `${jobType}_${Date.now()}`)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '');
  const name = String(params.name || jobType).trim();
  const intervalMinutes = Math.max(1, Math.min(43200, Math.floor(Number(params.intervalMinutes ?? 60))));
  const isEnabled = params.isEnabled === false ? 0 : 1;

  const dup = await db.queryOne<{ id: number }>(
    `SELECT id FROM automation_job_schedules WHERE company_id = ? AND job_key = ?`,
    [params.companyId, jobKey]
  );
  if (dup) throw new HttpError(409, `Automation job key "${jobKey}" already exists in this company.`);

  const id = Number(
    await db.executeInsert(
      `INSERT INTO automation_job_schedules (
        company_id, job_key, name, job_type, interval_minutes, is_enabled,
        config_json, next_run_at, consecutive_failures, created_by_user_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, '{}', ?, 0, ?, ?, ?)`,
      [
        params.companyId,
        jobKey,
        name,
        jobType,
        intervalMinutes,
        isEnabled,
        addMinutesIso(new Date(), intervalMinutes),
        params.actorUserId,
        now,
        now,
      ]
    )
  );
  const created = await db.queryOne<any>(`SELECT * FROM automation_job_schedules WHERE id = ?`, [id]);
  return { ...created, is_enabled: Boolean(created.is_enabled) };
}

export async function listAutomationJobRuns(
  db: IDatabaseProvider,
  companyId: number,
  limit = 50
) {
  const sql = limitSql(
    db.dialect,
    `SELECT r.*, s.name AS job_name, s.job_key, u.display_name AS triggered_by_name
     FROM automation_job_runs r
     JOIN automation_job_schedules s ON s.id = r.schedule_id
     LEFT JOIN users u ON u.id = r.triggered_by_user_id
     WHERE r.company_id = ?
     ORDER BY r.started_at DESC, r.id DESC`,
    limit
  );
  return db.queryAll<any>(sql, [companyId]);
}

async function runWarrantyContractExpiryDigestJob(db: IDatabaseProvider, companyId: number) {
  const today = new Date().toISOString().slice(0, 10);
  const in60Days = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);

  const expiringWarranties = await db.queryOne<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM assets
     WHERE company_id = ? AND status NOT IN ('DISPOSED','RETIRED','TRANSFERRED_OUT')
       AND warranty_end_date IS NOT NULL AND warranty_end_date >= ? AND warranty_end_date <= ?`,
    [companyId, today, in60Days]
  );
  const expiringContracts = await db.queryOne<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM contracts
     WHERE company_id = ? AND status IN ('ACTIVE','EXPIRING_SOON')
       AND end_date >= ? AND end_date <= ?`,
    [companyId, today, in60Days]
  );

  const wCount = Number(expiringWarranties?.cnt || 0);
  const cCount = Number(expiringContracts?.cnt || 0);
  const total = wCount + cCount;

  if (wCount > 0) {
    await publishEnterpriseEvent(db, {
      companyId,
      eventType: 'WARRANTY_EXPIRING',
      severity: wCount >= 5 ? 'WARNING' : 'UPCOMING',
      title: `${wCount} Asset Warranties Expiring Within 60 Days`,
      message: `${wCount} active assets have OEM warranties expiring between ${today} and ${in60Days}. Review AMC renewal or extended coverage.`,
      entityType: 'WARRANTY_DIGEST',
      idempotencyBaseKey: `DIGEST-WARRANTY-${companyId}-${today}`,
      payload: { expiring_warranties_60d: wCount, window_end: in60Days },
    });
  }
  if (cCount > 0) {
    await publishEnterpriseEvent(db, {
      companyId,
      eventType: 'CONTRACT_EXPIRING',
      severity: 'WARNING',
      title: `${cCount} Vendor Contracts Expiring Within 60 Days`,
      message: `${cCount} active vendor contracts/AMCs expire between ${today} and ${in60Days}. Initiate renewal governance.`,
      entityType: 'CONTRACT_DIGEST',
      idempotencyBaseKey: `DIGEST-CONTRACT-${companyId}-${today}`,
      payload: { expiring_contracts_60d: cCount, window_end: in60Days },
    });
  }

  return {
    itemsProcessed: total,
    summary: `Scanned 60-day horizon: ${wCount} expiring warranties, ${cCount} expiring contracts.`,
  };
}

export async function runAutomationJob(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    scheduleId: number;
    triggerType: 'SCHEDULED' | 'MANUAL';
    triggeredByUserId?: number | null;
    workerId?: string;
    simulateMaintenanceBarrier?: boolean;
    transport?: OutboundHttpTransport;
  }
) {
  const schedule = await db.queryOne<any>(
    `SELECT * FROM automation_job_schedules WHERE id = ? AND company_id = ?`,
    [params.scheduleId, params.companyId]
  );
  if (!schedule) throw new HttpError(404, 'Automation job schedule not found in this company.');

  const startedMs = Date.now();
  const nowDate = new Date();
  const now = nowDate.toISOString();
  const workerId = params.workerId || `worker-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;

  // 1. Maintenance & Restore Barrier Guard (Wave 5E Cutover & Backup Safety)
  const maintenanceActive =
    Boolean(params.simulateMaintenanceBarrier) ||
    isRestoreInProgress() ||
    isMigrationMaintenanceBarrierActive().active;

  if (maintenanceActive) {
    const runId = Number(
      await db.executeInsert(
        `INSERT INTO automation_job_runs (
          schedule_id, company_id, job_type, trigger_type, triggered_by_user_id,
          status, items_processed, summary_text, duration_ms, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, 'SKIPPED_MAINTENANCE', 0, ?, 1, ?, ?)`,
        [
          schedule.id,
          params.companyId,
          schedule.job_type,
          params.triggerType,
          params.triggeredByUserId ?? null,
          'Skipped safely because maintenance mode or database restore barrier is active.',
          now,
          now,
        ]
      )
    );
    return db.queryOne<any>(`SELECT * FROM automation_job_runs WHERE id = ?`, [runId]);
  }

  // 2. Atomic Durable Lease Lock Acquisition + Stale-Lease Interruption Recovery
  const leaseExpiresAt = addMinutesIso(nowDate, JOB_LEASE_MINUTES);
  const lockResult = await db.withTransaction(async (tx) => {
    const prior = await tx.queryOne<{ locked_by: string | null; lock_expires_at: string | null }>(
      `SELECT locked_by, lock_expires_at FROM automation_job_schedules WHERE id = ? AND company_id = ?`,
      [schedule.id, params.companyId]
    );
    const claim = await tx.execute(
      `UPDATE automation_job_schedules
       SET locked_by = ?, lock_expires_at = ?, updated_at = ?
       WHERE id = ? AND company_id = ?
         AND (locked_by IS NULL OR lock_expires_at IS NULL OR lock_expires_at <= ?)`,
      [workerId, leaseExpiresAt, now, schedule.id, params.companyId, now]
    );
    if (claim.rowsAffected !== 1) {
      return { acquired: false, reclaimedStaleLease: false };
    }
    const reclaimedStaleLease = Boolean(prior?.locked_by && prior?.lock_expires_at && String(prior.lock_expires_at) <= now);
    if (reclaimedStaleLease) {
      await tx.execute(
        `UPDATE automation_job_runs
         SET status = 'FAILED',
             error_message = COALESCE(error_message, 'Previous worker lease expired before completion; recovered by next worker.'),
             completed_at = COALESCE(completed_at, ?)
         WHERE schedule_id = ? AND status = 'RUNNING'`,
        [now, schedule.id]
      );
    }
    return { acquired: true, reclaimedStaleLease };
  });
  const lockAcquired = lockResult.acquired;

  if (!lockAcquired) {
    const runId = Number(
      await db.executeInsert(
        `INSERT INTO automation_job_runs (
          schedule_id, company_id, job_type, trigger_type, triggered_by_user_id,
          status, items_processed, summary_text, duration_ms, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, 'SKIPPED_LOCKED', 0, ?, 1, ?, ?)`,
        [
          schedule.id,
          params.companyId,
          schedule.job_type,
          params.triggerType,
          params.triggeredByUserId ?? null,
          'Skipped safely because another worker holds an active lease lock for this job.',
          now,
          now,
        ]
      )
    );
    return db.queryOne<any>(`SELECT * FROM automation_job_runs WHERE id = ?`, [runId]);
  }

  const runId = Number(
    await db.executeInsert(
      `INSERT INTO automation_job_runs (
        schedule_id, company_id, job_type, trigger_type, triggered_by_user_id,
        status, items_processed, started_at
      ) VALUES (?, ?, ?, ?, ?, 'RUNNING', 0, ?)`,
      [
        schedule.id,
        params.companyId,
        schedule.job_type,
        params.triggerType,
        params.triggeredByUserId ?? null,
        now,
      ]
    )
  );

  try {
    let itemsProcessed = 0;
    let summary = 'Completed cleanly.';

    if (schedule.job_type === 'OUTBOX_DELIVERY_DRAIN') {
      const res = await processOutboxQueue(db, {
        companyId: params.companyId,
        limit: 50,
        transport: params.transport,
      });
      itemsProcessed = res.processed;
      summary = `Processed ${res.processed} outbox events (${res.delivered} delivered, ${res.retry_scheduled} retry scheduled, ${res.dead_lettered} dead-lettered).`;
    } else if (schedule.job_type === 'PM_WORK_ORDER_GENERATION') {
      const pmRes = await generateDuePmWorkOrders(db, {
        companyId: params.companyId,
        asOfDate: now.slice(0, 10),
        actorUserId: params.triggeredByUserId ?? 1,
      });
      itemsProcessed = Number(pmRes.generated_count || 0);
      summary = `Evaluated ${pmRes.evaluated_schedules} PM plans: ${pmRes.generated_count} work orders generated, ${pmRes.suppressed_duplicate_count} suppressed due to existing open WOs.`;
      if (pmRes.generated_count > 0) {
        await publishEnterpriseEvent(db, {
          companyId: params.companyId,
          eventType: 'PM_WO_GENERATED',
          severity: 'INFO',
          title: `${pmRes.generated_count} Preventive Maintenance Work Orders Generated`,
          message: summary,
          entityType: 'PM_SCHEDULE',
          idempotencyBaseKey: `PM-GEN-${params.companyId}-${now.slice(0, 13)}`,
          payload: pmRes,
        });
      }
    } else if (schedule.job_type === 'SAM_RECLAMATION_SCAN') {
      const samRes = await runIdleLicenseReclamationScan(db, {
        companyId: params.companyId,
        actorUserId: params.triggeredByUserId ?? 1,
      });
      itemsProcessed = Number(samRes.candidate_count || 0);
      summary = `Idle-seat reclamation scan completed: ${samRes.candidate_count} candidates (${samRes.newly_flagged_count} newly flagged), projected savings ${samRes.projected_savings_exact}.`;
      if (samRes.newly_flagged_count > 0) {
        await publishEnterpriseEvent(db, {
          companyId: params.companyId,
          eventType: 'SAM_RECLAMATION_CANDIDATES',
          severity: 'WARNING',
          title: `${samRes.newly_flagged_count} Idle Software Seats Flagged for Reclamation`,
          message: summary,
          entityType: 'SAM_RECLAMATION',
          idempotencyBaseKey: `SAM-SCAN-${params.companyId}-${now.slice(0, 10)}`,
          payload: {
            candidate_count: samRes.candidate_count,
            newly_flagged_count: samRes.newly_flagged_count,
            projected_savings_exact: samRes.projected_savings_exact,
          },
        });
      }
    } else if (schedule.job_type === 'WARRANTY_CONTRACT_EXPIRY_DIGEST') {
      const dig = await runWarrantyContractExpiryDigestJob(db, params.companyId);
      itemsProcessed = dig.itemsProcessed;
      summary = dig.summary;
    } else if (schedule.job_type === 'ALERT_EVALUATION') {
      const alertRes = await evaluateAndSyncAlerts({
        companyId: params.companyId,
        asOfDate: now.slice(0, 10),
        triggerType: params.triggerType,
        triggeredByUserId: params.triggeredByUserId ?? null,
      });
      itemsProcessed = alertRes.totalDetected;
      summary = `Detected ${alertRes.totalDetected} active alerts (${alertRes.slaEscalated} SLA escalated, ${alertRes.autoResolved} auto-resolved).`;
    } else if (schedule.job_type === 'SCHEDULED_REPORTS_DISPATCH') {
      const dueReports = await db.queryAll<{ id: number }>(
        `SELECT id FROM scheduled_reports
         WHERE company_id = ? AND is_enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC`,
        [params.companyId, now]
      );
      for (const r of dueReports) {
        await executeScheduledReport(
          Number(r.id),
          params.triggerType,
          params.triggeredByUserId ?? null,
          'Wave 6I Automation Orchestrator'
        );
        itemsProcessed++;
      }
      summary = `Dispatched ${itemsProcessed} due scheduled reports for company #${params.companyId}.`;
    }

    const completedAt = new Date().toISOString();
    const durationMs = Math.max(1, Date.now() - startedMs);
    const nextRunAt = addMinutesIso(new Date(), Number(schedule.interval_minutes || 60));

    await db.withTransaction(async (tx) => {
      await tx.execute(
        `UPDATE automation_job_runs
         SET status = 'COMPLETED', items_processed = ?, summary_text = ?,
             duration_ms = ?, completed_at = ?
         WHERE id = ?`,
        [itemsProcessed, summary.slice(0, 1000), durationMs, completedAt, runId]
      );
      await tx.execute(
        `UPDATE automation_job_schedules
         SET last_run_at = ?, last_run_status = 'COMPLETED', last_run_summary = ?,
             next_run_at = ?, consecutive_failures = 0, locked_by = NULL, lock_expires_at = NULL,
             updated_at = ?
         WHERE id = ? AND locked_by = ?`,
        [completedAt, summary.slice(0, 1000), nextRunAt, completedAt, schedule.id, workerId]
      );
    });

    return db.queryOne<any>(`SELECT * FROM automation_job_runs WHERE id = ?`, [runId]);
  } catch (err: any) {
    const completedAt = new Date().toISOString();
    const durationMs = Math.max(1, Date.now() - startedMs);
    const errText = String(err?.message || 'Automation job failed').slice(0, 1000);
    const nextRunAt = addMinutesIso(new Date(), Number(schedule.interval_minutes || 60));

    await db.withTransaction(async (tx) => {
      await tx.execute(
        `UPDATE automation_job_runs
         SET status = 'FAILED', error_message = ?, duration_ms = ?, completed_at = ?
         WHERE id = ?`,
        [errText, durationMs, completedAt, runId]
      );
      await tx.execute(
        `UPDATE automation_job_schedules
         SET last_run_at = ?, last_run_status = 'FAILED', last_run_summary = ?,
             next_run_at = ?, consecutive_failures = consecutive_failures + 1,
             locked_by = NULL, lock_expires_at = NULL, updated_at = ?
         WHERE id = ? AND locked_by = ?`,
        [completedAt, errText, nextRunAt, completedAt, schedule.id, workerId]
      );
    });

    return db.queryOne<any>(`SELECT * FROM automation_job_runs WHERE id = ?`, [runId]);
  }
}

export async function getAutomationReliabilityHealth(db: IDatabaseProvider, companyId: number) {
  await ensureDefaultAutomationJobsForCompany(db, companyId);

  const [endpoints, outboxRows, rulesRow, jobs, recentFailures] = await Promise.all([
    db.queryAll<any>(
      `SELECT id, code, name, connector_type, is_enabled, circuit_state, consecutive_failures
       FROM integration_endpoints WHERE company_id = ?`,
      [companyId]
    ),
    db.queryAll<{ status: string; cnt: number }>(
      `SELECT status, COUNT(*) AS cnt FROM integration_outbox_events
       WHERE company_id = ? GROUP BY status`,
      [companyId]
    ),
    db.queryOne<{ total: number; enabled: number }>(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN is_enabled = 1 THEN 1 ELSE 0 END) AS enabled
       FROM notification_rules WHERE company_id = ?`,
      [companyId]
    ),
    db.queryAll<any>(
      `SELECT id, job_key, name, job_type, is_enabled, last_run_status, consecutive_failures, next_run_at
       FROM automation_job_schedules WHERE company_id = ? ORDER BY id ASC`,
      [companyId]
    ),
    db.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM automation_job_runs
       WHERE company_id = ? AND status = 'FAILED' AND started_at >= ?`,
      [companyId, addMinutesIso(new Date(), -1440)]
    ),
  ]);

  const outboxCounts: Record<string, number> = {
    PENDING: 0,
    RETRY_SCHEDULED: 0,
    DELIVERED: 0,
    DEAD_LETTERED: 0,
    CANCELLED: 0,
  };
  for (const r of outboxRows) {
    outboxCounts[String(r.status)] = Number(r.cnt || 0);
  }

  const openCircuits = endpoints.filter((e) => e.circuit_state === 'OPEN').length;
  const migrationBarrier = isMigrationMaintenanceBarrierActive();

  return {
    scheduler_running: isAutomationSchedulerRunning(),
    maintenance_paused: migrationBarrier.active || isRestoreInProgress(),
    endpoints_total: endpoints.length,
    endpoints_enabled: endpoints.filter((e) => Boolean(e.is_enabled)).length,
    open_circuits: openCircuits,
    rules_total: Number(rulesRow?.total || 0),
    rules_enabled: Number(rulesRow?.enabled || 0),
    outbox: outboxCounts,
    jobs_total: jobs.length,
    jobs_enabled: jobs.filter((j) => Boolean(j.is_enabled)).length,
    job_failures_24h: Number(recentFailures?.cnt || 0),
    overall_status:
      migrationBarrier.active || isRestoreInProgress()
        ? 'PAUSED_MAINTENANCE'
        : openCircuits > 0 || outboxCounts.DEAD_LETTERED > 0 || Number(recentFailures?.cnt || 0) > 0
          ? 'DEGRADED'
          : 'HEALTHY',
  };
}

// =========================================================================
// 6. BACKGROUND AUTOMATION SCHEDULER (RESTORE & CUTOVER SAFE)
// =========================================================================

let automationIntervalHandle: ReturnType<typeof setInterval> | null = null;
let automationTickInFlight = false;

export function startAutomationScheduler() {
  if (automationIntervalHandle) return;

  const tick = async () => {
    if (
      automationTickInFlight ||
      !isBusinessApiReady() ||
      isRestoreInProgress() ||
      isMigrationMaintenanceBarrierActive().active
    ) {
      return;
    }

    automationTickInFlight = true;
    try {
      const activeDb = getActiveDb();
      const now = new Date().toISOString();

      // 1. Drain due outbox events across all companies
      await processOutboxQueue(activeDb, { limit: 25 });

      // 2. Execute due automation schedules
      const dueJobs = await activeDb.queryAll<{ id: number; company_id: number }>(
        limitSql(
          activeDb.dialect,
          `SELECT id, company_id FROM automation_job_schedules
           WHERE is_enabled = 1 AND next_run_at <= ?
             AND (locked_by IS NULL OR lock_expires_at IS NULL OR lock_expires_at <= ?)
           ORDER BY next_run_at ASC`,
          10
        ),
        [now, now]
      );

      for (const job of dueJobs) {
        if (isRestoreInProgress() || isMigrationMaintenanceBarrierActive().active) break;
        await runAutomationJob(activeDb, {
          companyId: Number(job.company_id),
          scheduleId: Number(job.id),
          triggerType: 'SCHEDULED',
        });
      }
    } catch (err) {
      if (!(err instanceof DatabaseProviderUnavailableError)) {
        console.error('[Wave6AutomationScheduler] tick error:', err);
      }
    } finally {
      automationTickInFlight = false;
    }
  };

  automationIntervalHandle = setInterval(() => {
    void tick();
  }, 60_000);
  if (typeof automationIntervalHandle.unref === 'function') {
    automationIntervalHandle.unref();
  }
}

export function stopAutomationScheduler() {
  if (automationIntervalHandle) {
    clearInterval(automationIntervalHandle);
    automationIntervalHandle = null;
  }
}

export function isAutomationSchedulerRunning(): boolean {
  return Boolean(automationIntervalHandle);
}

registerRestoreSchedulerParticipant({
  name: 'wave6Automation',
  isRunning: () => Boolean(automationIntervalHandle),
  isTickInFlight: () => automationTickInFlight,
  stop: stopAutomationScheduler,
  start: startAutomationScheduler,
});
