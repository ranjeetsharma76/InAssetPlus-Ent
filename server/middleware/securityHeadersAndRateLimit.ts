/**
 * AssetPlus Enterprise Edition — HTTP Security Headers & Scoped Auth Rate Limiting (DEF-12)
 *
 * Design principles:
 * - Safe with reverse proxies (IIS ARR / nginx): defaults Express `trust proxy` to `'loopback'`
 *   so arbitrary user-supplied X-Forwarded-For headers from untrusted clients cannot spoof IP identity.
 * - Memory-bounded in-process rate limiter for single-node deployments (with documented
 *   external Redis/SQL store requirement for multi-node horizontal scale).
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
      : req.ip || req.socket.remoteAddress || 'unknown';
    if (!rawKey) return next();

    const key = `${options.name}:${rawKey}`;
    sweepExpired(nowMs);

    let bucket = store.get(key);
    if (!bucket || bucket.resetAt <= nowMs) {
      bucket = { count: 0, resetAt: nowMs + options.windowMs };
      store.set(key, bucket);
    }

    bucket.count += 1;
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
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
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
