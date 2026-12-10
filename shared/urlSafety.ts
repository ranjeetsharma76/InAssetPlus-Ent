/**
 * Shared URL & Logo Safety Validators (Backend + Frontend)
 *
 * Enforces strict protocol allowlisting to block javascript:, vbscript:, data:text/html,
 * and SVG script payloads across company website links and organization branding logos.
 */

const ALLOWED_WEBSITE_PROTOCOLS = new Set(['http:', 'https:']);
const SAFE_DATA_IMAGE_REGEX =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]{8,}$/i;

/**
 * Validates and normalizes an external website URL.
 * Accepts ONLY `http://` or `https://` URLs. Returns `null` if blank or unsafe.
 */
export function sanitizeSafeWebsiteUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 2048 || /[\u0000-\u001F\u007F]/.test(trimmed)) return null;

  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_WEBSITE_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Validates a website URL submitted to the API or form.
 * Empty/nullish values return `null`; non-empty unsafe values throw an Error.
 */
export function assertSafeWebsiteUrl(raw: unknown, fieldLabel = 'Website URL'): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const sanitized = sanitizeSafeWebsiteUrl(trimmed);
  if (!sanitized) {
    throw new Error(`${fieldLabel} must be a valid http:// or https:// URL.`);
  }
  return sanitized;
}

/**
 * Validates a branding logo URL (allows safe root-relative paths, http(s) URLs,
 * or safe base64 raster data URIs; explicitly blocks SVG and script schemes).
 */
export function sanitizeSafeLogoUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 2_000_000 || /[\u0000-\u001F\u007F]/.test(trimmed)) return null;

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('..') || /\.svg(?:[?#]|$)/i.test(trimmed)) {
      return null;
    }
    return trimmed;
  }
  if (/^data:/i.test(trimmed)) {
    return SAFE_DATA_IMAGE_REGEX.test(trimmed) ? trimmed : null;
  }
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_WEBSITE_PROTOCOLS.has(parsed.protocol.toLowerCase())) return null;
    if (/\.svg(?:[?#]|$)/i.test(parsed.pathname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}
