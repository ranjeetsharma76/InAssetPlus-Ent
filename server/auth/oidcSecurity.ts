/**
 * AssetPlus Enterprise Edition — Wave 4D/4E OIDC Endpoint Safety, SSRF & Redirect Guards
 *
 * Enforces strict outbound URL validation before any OIDC metadata discovery, JWKS fetch,
 * or token exchange request is executed:
 *  - HTTPS only (strict TLS validation; never disables certificate verification).
 *  - Blocks loopback, link-local, and cloud metadata IP addresses (including DNS lookup check).
 *  - Enforces official Microsoft Entra ID host allowlist for MICROSOFT_ENTRA_OIDC.
 *  - Blocks open redirects on `return_to` paths.
 */

import dns from 'node:dns/promises';
import net from 'node:net';
import { HttpError } from '../authHelpers.ts';
import type { OidcAuthProviderId } from './types.ts';

const TRUSTED_ENTRA_HOSTS = new Set([
  'login.microsoftonline.com',
  'login.microsoftonline.us',
  'login.chinacloudapi.cn',
  'sts.windows.net',
]);

function isLoopbackOrMetadataIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1' || normalized === '::') {
    return true;
  }
  if (normalized.startsWith('::ffff:')) {
    return isLoopbackOrMetadataIp(normalized.slice(7));
  }
  if (net.isIPv4(normalized)) {
    const octets = normalized.split('.').map(Number);
    if (octets.length !== 4) return true;
    const [a, b] = octets;
    if (a === 127) return true; // Loopback 127.0.0.0/8
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 169 && b === 254) return true; // Link-local / Cloud metadata 169.254.0.0/16
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }
  if (net.isIPv6(normalized)) {
    if (normalized.startsWith('fe80:') || normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) {
      return true; // IPv6 link-local fe80::/10
    }
    return false;
  }
  return true;
}

function isPrivateRfc1918Ip(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  if (normalized.startsWith('::ffff:')) {
    return isPrivateRfc1918Ip(normalized.slice(7));
  }
  if (net.isIPv4(normalized)) {
    const [a, b] = normalized.split('.').map(Number);
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    return false;
  }
  if (net.isIPv6(normalized)) {
    return normalized.startsWith('fc') || normalized.startsWith('fd'); // ULA fc00::/7
  }
  return false;
}

export async function validateOidcEndpointUrl(
  rawUrl: string,
  providerId: OidcAuthProviderId,
  options?: { allowIsolatedTestLoopback?: boolean }
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new HttpError(400, 'Invalid OIDC endpoint URL format.');
  }

  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'OIDC endpoint URLs must not contain embedded credentials.');
  }

  // Only allow HTTP loopback when explicitly invoked via isolated unit-test DI override
  if (options?.allowIsolatedTestLoopback) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new HttpError(400, 'Invalid URL scheme.');
    }
    return parsed;
  }

  if (parsed.protocol !== 'https:') {
    throw new HttpError(
      400,
      `OIDC endpoint '${parsed.origin}' must use HTTPS with valid TLS certificates.`
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === 'metadata.google.internal' ||
    hostname === 'metadata' ||
    hostname.endsWith('.internal')
  ) {
    throw new HttpError(400, `Blocked restricted OIDC host '${hostname}'.`);
  }

  if (providerId === 'MICROSOFT_ENTRA_OIDC') {
    const isAllowedEntraHost =
      TRUSTED_ENTRA_HOSTS.has(hostname) ||
      hostname.endsWith('.login.microsoftonline.com') ||
      hostname.endsWith('.microsoftonline.com');
    if (!isAllowedEntraHost) {
      throw new HttpError(
        400,
        `Untrusted Microsoft Entra ID host '${hostname}'. Expected login.microsoftonline.com (or authorized sovereign cloud host).`
      );
    }
  }

  // If hostname is a raw IP literal, check directly
  if (net.isIP(hostname)) {
    if (isLoopbackOrMetadataIp(hostname)) {
      throw new HttpError(400, 'Blocked loopback or link-local metadata IP in OIDC endpoint.');
    }
    if (providerId === 'MICROSOFT_ENTRA_OIDC' && isPrivateRfc1918Ip(hostname)) {
      throw new HttpError(400, 'Blocked private network IP for Microsoft Entra ID endpoint.');
    }
    return parsed;
  }

  // Resolve DNS to prevent DNS rebinding to loopback or cloud metadata services
  try {
    const records = await dns.lookup(hostname, { all: true });
    for (const rec of records) {
      if (isLoopbackOrMetadataIp(rec.address)) {
        throw new HttpError(
          400,
          `OIDC endpoint host '${hostname}' resolved to a blocked loopback or metadata address.`
        );
      }
      if (providerId === 'MICROSOFT_ENTRA_OIDC' && isPrivateRfc1918Ip(rec.address)) {
        throw new HttpError(
          400,
          `Microsoft Entra ID endpoint host '${hostname}' resolved to a blocked private network address.`
        );
      }
    }
  } catch (err: any) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(
      502,
      `Unable to resolve OIDC endpoint host '${hostname}': ${err?.code || 'DNS lookup failed'}.`
    );
  }

  return parsed;
}

/**
 * Prevents open redirects by allowing ONLY safe relative application paths.
 */
export function sanitizeReturnToPath(rawReturnTo: unknown): string {
  if (typeof rawReturnTo !== 'string') return '/';
  const trimmed = rawReturnTo.trim();
  if (!trimmed) return '/';
  if (!trimmed.startsWith('/')) return '/';
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\') || /[\r\n\0]/.test(trimmed)) {
    return '/';
  }
  if (/^\/[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return '/';
  }
  return trimmed.slice(0, 200);
}
