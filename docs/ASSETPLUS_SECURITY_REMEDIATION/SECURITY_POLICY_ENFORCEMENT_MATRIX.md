# AssetPlus Enterprise Edition — Security Policy Enforcement Matrix

**Document Scope:** Wave 1A Verification of Configured vs Enforced Security Controls  
**Updated:** 2026-11-27  
**Application:** AssetPlus Enterprise Edition (Standalone)

---

## 1. `system_security_settings` Enforcement Matrix

| Setting Column | Allowed Range | Default | Enforcement Location(s) | Pre-Wave-1A Status | Post-Wave-1A Status | Verification Evidence |
| :--- | :---: | :---: | :--- | :---: | :---: | :--- |
| `session_timeout_minutes` | `1` – `1440` | `60` | `server/routes/authRoutes.ts` (login), `server/middleware/authMiddleware.ts` (per-request idle check + sliding window), `server/routes/adminBackupRoutes.ts` (range validation) | Ignored (hardcoded 7 days) | **Enforced server-side** (sliding idle + bounded absolute cap) | `wave1aSecurity.test.ts` (idle expiry `401`, absolute expiry `401`, initial TTL `~60m`) |
| `min_password_length` | `8` – `128` | `8` | `server/security/passwordPolicy.ts`, `POST /api/master/users`, `PUT /api/master/users/:id`, `POST /api/auth/change-password`, `POST /api/demo/reset-password` | `POST` only (omitted on `PUT`) | **Enforced consistently** on all local password paths | `wave1aSecurity.test.ts` (`POST`, `PUT`, self-change reject weak passwords with `400`) |
| `require_special_char` | `0` / `1` | `1` | `server/security/passwordPolicy.ts`, all local create/update/reset/self-change paths | Inconsistent | **Enforced consistently** on all local password paths | `wave1aSecurity.test.ts` (missing special char rejected `400`) |
| `max_failed_logins` | `3` – `20` | `5` | `server/routes/authRoutes.ts` (`POST /api/auth/login`) | Counter incremented, never locked | **Enforced server-side** (locks account when threshold reached) | `wave1aSecurity.test.ts` (`3` failures lock `viewer_c1`; valid password blocked `401`) |
| `lockout_duration_minutes` | `1` – `1440` | `15` | `server/routes/authRoutes.ts` (`POST /api/auth/login`, `POST /api/master/users/:id/unlock`) | Unused | **Enforced server-side** with automatic expiry & Admin unlock | `wave1aSecurity.test.ts` (no infinite extension, automatic expiry allows login, Admin unlock clears immediately) |
| Initial Admin Bootstrap Policy (Phase 5A) | `>= 15` chars | `15` | `server/database/providerBootstrap.ts` | Enforced | **Preserved & Verified** | `phase5aProvisioning.test.ts` (`6/6` PASS) |

---

## 2. Rate Limiting & HTTP Security Headers Matrix (`DEF-12`)

Implemented in `server/middleware/securityHeadersAndRateLimit.ts` and mounted in `server.ts`:

| Control | Scope / Endpoint(s) | Default Limit / Value | Environment Override | Verified Behavior |
| :--- | :--- | :--- | :--- | :--- |
| **`x-powered-by`** | Global Express app | Disabled (`app.disable('x-powered-by')`) | — | Header absent on all responses |
| **`trust proxy`** | Global Express app | `'loopback'` (prevents spoofed `X-Forwarded-For` from untrusted clients while supporting local IIS/Nginx reverse proxy) | `ASSETPLUS_TRUST_PROXY` (`false`, `loopback`, hop count, CIDR list) | Verified with spoofed `X-Forwarded-For` header test |
| **`X-Content-Type-Options`** | Global | `nosniff` | — | Verified (`nosniff`) |
| **`Referrer-Policy`** | Global | `strict-origin-when-cross-origin` | — | Verified |
| **`Permissions-Policy`** | Global | `camera=(), microphone=(), geolocation=(), payment=(), usb=()` | — | Applied globally |
| **`Content-Security-Policy`** | Global | Dev: Vite/preview-compatible baseline (`object-src 'none'; base-uri 'self'; form-action 'self'`); Production: strict CSP with `frame-ancestors 'none'` (configurable) | `ASSETPLUS_FRAME_ANCESTORS` | Verified (`object-src 'none'` present; Vite dev UI unaffected) |
| **`X-Frame-Options`** | Production (`NODE_ENV=production`) | `DENY` (omitted in dev preview iframe unless explicitly set) | `ASSETPLUS_X_FRAME_OPTIONS` | Safe for AI Studio iframe in dev; hardened in production |
| **`Strict-Transport-Security`** | Production HTTPS (`req.secure` or forwarded `https`) | `max-age=31536000; includeSubDomains` | `ASSETPLUS_HSTS_MAX_AGE` | Emitted only over HTTPS in production |
| **`Cache-Control`** | `/api/auth/*`, `/api/provisioning/*`, `/api/admin/sessions*`, `/api/admin/security*` | `no-store, no-cache, must-revalidate, private` + `Pragma: no-cache` | — | Verified on login & `/api/provisioning/status` |
| **Login IP Rate Limiter** | `POST /api/auth/login` | `20` requests / `15` min per client IP | `ASSETPLUS_LOGIN_RATE_LIMIT_IP_MAX`, `ASSETPLUS_LOGIN_RATE_LIMIT_WINDOW_MS` | Returns HTTP `429` + `Retry-After` + `RateLimit-*` headers |
| **Login Account Rate Limiter** | `POST /api/auth/login` | `10` requests / `15` min per `(IP, username)` or normalized username | `ASSETPLUS_LOGIN_RATE_LIMIT_ACCOUNT_MAX` | Verified `429` + `Retry-After` even when `X-Forwarded-For` is rotated |
| **Password Operation Rate Limiter** | `POST /api/auth/change-password`, `POST /api/demo/reset-password` | `10` requests / `15` min per IP | — | Protects credential mutation endpoints |
| **Provisioning Rate Limiter** | `POST /api/provisioning/*` (setup/recovery authorize/session/complete/action) | `12` requests / `15` min per IP | `ASSETPLUS_PROVISIONING_RATE_LIMIT_MAX` | Protects single-use bootstrap/recovery credentials from brute force |
| **Admin Security Rate Limiter** | `POST /api/admin/sessions*`, `PUT /api/admin/security/settings`, `POST /api/master/users/:id/unlock` | `30` requests / `5` min per IP | — | Bounds high-privilege security mutations |

**Architecture Limitation Note (Honest Disclosure):** Rate-limiter buckets use a bounded in-memory sliding store (`MAX_BUCKETS = 10_000` with periodic pruning) suitable for single-node IIS/VM deployments. Multi-node load-balanced deployments require either reverse-proxy/WAF rate limiting or a shared distributed store (e.g., Redis) in a future enterprise infrastructure wave.

---

## 3. Demo Credential Handoff Security Posture

- **`.gitignore` Verification:** `data/.demo-credentials.local.json` and `data/` runtime artifacts are gitignored.
- **Static HTTP Exposure Check:** Verified via isolated HTTP probe (`GET /data/.demo-credentials.local.json` does NOT return `200` / file contents; Express never mounts `data/` as static assets).
- **Production Guard (`server/routes/demoRoutes.ts`):** Demo generation, credential reset, and cleanup routes strictly require `Administrator` authentication AND block execution in `NODE_ENV=production` unless explicit `ASSETPLUS_ALLOW_DEMO_IN_PRODUCTION=true` opt-in is set.
- **Password Policy Alignment:** `POST /api/demo/reset-password` enforces the shared password policy (`minLengthOverride: 12`, special character check), revokes all sessions of the target demo user, and writes a `DEMO_PASSWORD_RESET` audit log entry.
- **Active Container State:** `data/.demo-credentials.local.json` is not currently present on disk following the 2026-11-27 container recreation, and demo data was strictly NOT regenerated during Wave 1A.
