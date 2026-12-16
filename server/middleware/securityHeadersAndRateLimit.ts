/**
 * AssetPlus Enterprise Edition — HTTP Security Headers & Scoped Auth Rate Limiting (DEF-12)
 *
 * Design principles:
 * - Safe with reverse proxies (IIS ARR / nginx): defaults Express `trust proxy` to `'loopback'`
 *   so arbitrary user-supplied X-Forwarded-For headers from untrusted clients cannot spoof IP identity.
 * - Memory-bounded in-process rate limiter by default. Audit A-07: set
 *   ASSETPLUS_RATE_LIMIT_STORE=database to keep the counters in the application database instead,
 *   so limits are shared by every instance (PM2 cluster, several servers) and survive restarts.
 *   If the database cannot be reached the limiter falls back to memory; it never fails open.
 * - Full compatibility with Vite dev preview, iframe hosting, API JSON, and authenticated file downloads.
 */

import type { Express, Request, Response, NextFunction } from 'express';

interface RateBucket {
  count: number;
  resetAt: number;
}

const MAX_BUCKETS_PER_LIMITER = 10_000;
const activeLimiterStores: Map<string, RateBucket>[] = [];

export function resetRateLimitersForTests(): void {
  for (const store of activeLimiterStores) {
    store.clear();
  }
}

export interface RateLimiterOptions {
  name: string;
  windowMs: number;
  maxRequests: number;
  keyGenerator?: (req: Request) => string | null;
  message?: string;
}

type RateLimitStoreMode = 'memory' | 'database';

export function resolveRateLimitStoreMode(): RateLimitStoreMode {
  return String(process.env.ASSETPLUS_RATE_LIMIT_STORE || '').trim().toLowerCase() === 'database'
    ? 'database'
    : 'memory';
}

let lastDbSweepAt = 0;
let dbStoreWarned = false;

/** Atomically counts one hit in the shared table; returns the bucket after the hit. */
async function hitDatabaseBucket(key: string, windowMs: number, nowMs: number): Promise<RateBucket> {
  const { getActiveDb } = await import('../database/providerRegistry.ts');
  const db = getActiveDb();
  const resetAt = nowMs + windowMs;
  let row: { hit_count: number; reset_at: number } | undefined;
  if (db.dialect === 'mssql') {
    row = await db.queryOne<{ hit_count: number; reset_at: number }>(
      `MERGE [dbo].[rate_limit_buckets] WITH (HOLDLOCK) AS t
       USING (SELECT CAST(? AS NVARCHAR(300)) AS bucket_key) AS s ON t.bucket_key = s.bucket_key
       WHEN MATCHED AND t.reset_at <= ? THEN UPDATE SET hit_count = 1, reset_at = ?
       WHEN MATCHED THEN UPDATE SET hit_count = t.hit_count + 1
       WHEN NOT MATCHED THEN INSERT (bucket_key, hit_count, reset_at) VALUES (s.bucket_key, 1, ?)
       OUTPUT inserted.hit_count, inserted.reset_at;`,
      [key, nowMs, resetAt, resetAt]
    );
  } else {
    row = await db.queryOne<{ hit_count: number; reset_at: number }>(
      `INSERT INTO rate_limit_buckets (bucket_key, hit_count, reset_at) VALUES (?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         hit_count = CASE WHEN rate_limit_buckets.reset_at <= ? THEN 1 ELSE rate_limit_buckets.hit_count + 1 END,
         reset_at = CASE WHEN rate_limit_buckets.reset_at <= ? THEN excluded.reset_at ELSE rate_limit_buckets.reset_at END
       RETURNING hit_count, reset_at`,
      [key, resetAt, nowMs, nowMs]
    );
  }
  if (nowMs - lastDbSweepAt > 5 * 60_000) {
    lastDbSweepAt = nowMs;
    await db.execute('DELETE FROM rate_limit_buckets WHERE reset_at <= ?', [nowMs]).catch(() => undefined);
  }
  if (!row) throw new Error('rate limit store returned no row');
  return { count: Number(row.hit_count), resetAt: Number(row.reset_at) };
}

/** Express may report a proxied client as "1.2.3.4:51234" when IIS ARR includes the port; drop it. */
export function normalizeClientIpKey(raw: string | undefined | null): string {
  const value = String(raw || '').trim();
  const v4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(value);
  if (v4WithPort) return v4WithPort[1];
  const v6WithPort = /^\[([0-9a-f:.]+)\]:\d+$/i.exec(value);
  if (v6WithPort) return v6WithPort[1];
  return value || 'unknown';
}

export function createScopedRateLimiter(options: RateLimiterOptions) {
  const store = new Map<string, RateBucket>();
  activeLimiterStores.push(store);

  const sweepExpired = (nowMs: number) => {
    if (store.size < MAX_BUCKETS_PER_LIMITER) return;
    for (const [key, bucket] of store.entries()) {
      if (bucket.resetAt <= nowMs) {
        store.delete(key);
      }
    }
    // Hard cap safety: evict oldest entries if under severe cardinality pressure
    if (store.size >= MAX_BUCKETS_PER_LIMITER) {
      const overflow = store.size - Math.floor(MAX_BUCKETS_PER_LIMITER * 0.8);
      let removed = 0;
      for (const key of store.keys()) {
        store.delete(key);
        removed++;
        if (removed >= overflow) break;
      }
    }
  };

  return (req: Request, res: Response, next: NextFunction) => {
    if (process.env.ASSETPLUS_DISABLE_RATE_LIMIT === 'true') {
      return next();
    }

    const nowMs = Date.now();
    const rawKey = options.keyGenerator
      ? options.keyGenerator(req)
      : normalizeClientIpKey(req.ip || req.socket.remoteAddress);
    if (!rawKey) return next();

    const key = `${options.name}:${rawKey}`;

    const hitMemory = (): RateBucket => {
      sweepExpired(nowMs);
      let b = store.get(key);
      if (!b || b.resetAt <= nowMs) {
        b = { count: 0, resetAt: nowMs + options.windowMs };
        store.set(key, b);
      }
      b.count += 1;
      return b;
    };

    const respond = (bucket: RateBucket) => {
    const remaining = Math.max(0, options.maxRequests - bucket.count);
    const resetSeconds = Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000));

    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));

    if (bucket.count > options.maxRequests) {
      res.setHeader('Retry-After', String(resetSeconds));
      return res.status(429).json({
        error:
          options.message ||
          'Too many requests. Please wait before trying again.',
        retryAfterSeconds: resetSeconds,
      });
    }

    return next();
    };

    if (resolveRateLimitStoreMode() === 'database') {
      hitDatabaseBucket(key, options.windowMs, nowMs)
        .catch((err) => {
          if (!dbStoreWarned) {
            dbStoreWarned = true;
            console.warn(`[RateLimit] Shared database store unavailable, using in-memory limits: ${err?.message || err}`);
          }
          return hitMemory();
        })
        .then((bucket) => {
          respond(bucket);
        })
        .catch(next);
      return;
    }
    return respond(hitMemory());
  };
}

export function configureTrustProxy(app: Express): void {
  const configured = process.env.ASSETPLUS_TRUST_PROXY?.trim();
  if (!configured) {
    // Trust only loopback reverse proxies (e.g., local nginx / IIS ARR on 127.0.0.1 or ::1).
    // Direct external clients cannot spoof X-Forwarded-For.
    app.set('trust proxy', 'loopback');
    return;
  }
  if (configured === 'false' || configured === '0') {
    app.set('trust proxy', false);
    return;
  }
  if (configured === 'true') {
    app.set('trust proxy', 1);
    return;
  }
  const asNum = Number(configured);
  if (Number.isInteger(asNum) && asNum >= 1 && asNum <= 10) {
    app.set('trust proxy', asNum);
    return;
  }
  // Allow explicit proxy subnet / named value (e.g., 'loopback, linklocal, uniquelocal')
  app.set('trust proxy', configured);
}

export function securityHeadersMiddleware(req: Request, res: Response, next: NextFunction): void {
  const isProduction = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
  // Rely strictly on Express req.secure (only honors X-Forwarded-Proto when trust proxy trusts the peer)
  const isHttps = Boolean(req.secure);

  // Universal defensive headers
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  // camera=(self): the barcode scanner (CameraBarcodeScannerModal) needs the camera on this origin
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

  if (isProduction) {
    const customAncestors = process.env.ASSETPLUS_FRAME_ANCESTORS?.trim();
    const frameAncestors = customAncestors || "'self'";
    if (!customAncestors) {
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    }
    // same-origin-allow-popups preserves window.opener for OIDC popup flows while isolating cross-origin browsing contexts
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        `frame-ancestors ${frameAncestors}`,
      ].join('; ')
    );
    if (isHttps) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
  } else {
    // Development / preview mode: compatible with Vite module transforms and hosted iframe preview,
    // while retaining object-src/base-uri/form-action protections.
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "img-src 'self' data: blob: https:",
        "font-src 'self' data: https:",
        "connect-src 'self' ws: wss: https:",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join('; ')
    );
  }

  // Prevent proxy or browser caching of sensitive auth, admin, and provisioning API payloads
  const lowerPath = req.path.toLowerCase();
  if (
    lowerPath.startsWith('/api/auth/') ||
    lowerPath.startsWith('/api/admin/') ||
    lowerPath.startsWith('/api/provisioning') ||
    lowerPath.startsWith('/api/master/users')
  ) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
  }

  next();
}

export function registerSecurityMiddleware(app: Express): void {
  app.disable('x-powered-by');
  configureTrustProxy(app);
  app.use(securityHeadersMiddleware);

  const authWindowMs = Math.max(
    10_000,
    Number(process.env.ASSETPLUS_AUTH_RATE_LIMIT_WINDOW_MS || 15 * 60_000)
  );
  const loginIpMax = Math.max(5, Number(process.env.ASSETPLUS_LOGIN_RATE_LIMIT_IP_MAX || 25));
  const loginAccountMax = Math.max(
    5,
    Number(process.env.ASSETPLUS_LOGIN_RATE_LIMIT_ACCOUNT_MAX || 12)
  );

  // 1. Login endpoint: both per-IP and per-target-identity rate limits
  const loginIpLimiter = createScopedRateLimiter({
    name: 'auth_login_ip',
    windowMs: authWindowMs,
    maxRequests: loginIpMax,
    message: 'Too many sign-in attempts from this network address. Please try again later.',
  });

  const loginAccountLimiter = createScopedRateLimiter({
    name: 'auth_login_account',
    windowMs: authWindowMs,
    maxRequests: loginAccountMax,
    keyGenerator: (req) => {
      const rawUser = req.body?.username;
      if (typeof rawUser !== 'string' || !rawUser.trim()) return null;
      return rawUser.trim().toLowerCase().slice(0, 128);
    },
    message: 'Too many sign-in attempts for this account. Please try again later.',
  });

  app.post('/api/auth/login', loginIpLimiter, loginAccountLimiter);
  app.post('/api/auth/local/emergency-login', loginIpLimiter, loginAccountLimiter);
  app.post('/api/auth/iis/login', loginIpLimiter);
  // A-03: second-factor steps share the sign-in IP budget; each challenge also allows only 5 attempts
  app.post('/api/auth/mfa/challenge/verify', loginIpLimiter);
  app.post('/api/auth/mfa/challenge/enroll/start', loginIpLimiter);
  app.post('/api/auth/mfa/challenge/enroll/confirm', loginIpLimiter);
  app.post('/api/auth/password-reset/redeem', loginIpLimiter);
  app.post('/api/auth/switch-user', loginIpLimiter);

  const oidcFlowLimiter = createScopedRateLimiter({
    name: 'auth_oidc_flow',
    windowMs: authWindowMs,
    maxRequests: Math.max(30, loginIpMax * 2),
    message: 'Too many enterprise identity provider sign-in requests. Please try again later.',
  });
  app.post('/api/auth/oidc/:providerId/start', oidcFlowLimiter);
  app.get('/api/auth/oidc/:providerId/callback', oidcFlowLimiter);
  app.get('/api/auth/oidc/:providerId/callback/', oidcFlowLimiter);
  app.post('/api/auth/oidc/exchange', oidcFlowLimiter);

  // 2. Password modification & account unlock endpoints
  const passwordOpsLimiter = createScopedRateLimiter({
    name: 'auth_password_ops',
    windowMs: authWindowMs,
    maxRequests: 30,
    message: 'Too many credential management requests. Please wait before retrying.',
  });
  app.post('/api/auth/change-password', passwordOpsLimiter);
  app.post('/api/auth/forgot-password-request', loginIpLimiter, passwordOpsLimiter);
  app.post('/api/master/users', passwordOpsLimiter);
  app.put('/api/master/users/:id', passwordOpsLimiter);
  app.post('/api/master/users/:id/unlock', passwordOpsLimiter);
  app.post('/api/admin/demo/reset-password', passwordOpsLimiter);

  // 3. Provisioning setup & recovery endpoints (strict brute-force ceiling across all setup/recovery actions)
  const provisioningLimiter = createScopedRateLimiter({
    name: 'provisioning_auth',
    windowMs: authWindowMs,
    maxRequests: 25,
    message: 'Too many setup or recovery authorization attempts. Please try again later.',
  });
  app.use('/api/provisioning/setup', provisioningLimiter);
  app.use('/api/provisioning/recovery', provisioningLimiter);

  // 4. Sensitive admin security & session control endpoints
  const adminSecurityLimiter = createScopedRateLimiter({
    name: 'admin_security_ops',
    windowMs: authWindowMs,
    maxRequests: 60,
    message: 'Too many administrative security operations. Please wait before retrying.',
  });
  app.use('/api/admin/sessions', adminSecurityLimiter);
  app.use('/api/admin/security', adminSecurityLimiter);
}

const DATA_EXPORT_PATH_REGEX =
  /^\/(reports\/audit-pack\/(export\.xlsx|manifest\.json)|.*\/export(\.(csv|xlsx))?|.*\/export-[a-z0-9-]+\.(csv|xlsx))$/i;

/**
 * Per-user (fallback IP) rate limiter for bulk CSV/Excel/Audit-Pack downloads.
 * Skips template CSV downloads so master-data import templates remain unrestricted.
 */
export function createDataExportRateLimitMiddleware(options?: {
  windowMs?: number;
  maxRequests?: number;
}) {
  const windowMs = Math.max(
    10_000,
    options?.windowMs ?? Number(process.env.ASSETPLUS_EXPORT_RATE_LIMIT_WINDOW_MS || 15 * 60_000)
  );
  const maxRequests = Math.max(
    3,
    options?.maxRequests ?? Number(process.env.ASSETPLUS_EXPORT_RATE_LIMIT_MAX || 45)
  );
  const limiter = createScopedRateLimiter({
    name: 'data_export',
    windowMs,
    maxRequests,
    keyGenerator: (req) => {
      if (req.user?.id) return `user:${req.user.id}`;
      return normalizeClientIpKey(req.ip || req.socket.remoteAddress);
    },
    message: 'Too many data export requests. Please wait a few minutes before exporting again.',
  });

  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET') return next();
    const p = req.path || '';
    if (/template\.csv$/i.test(p)) return next();
    if (!DATA_EXPORT_PATH_REGEX.test(p)) return next();
    return limiter(req, res, next);
  };
}
