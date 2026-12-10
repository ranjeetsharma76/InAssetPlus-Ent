# AssetPlus Enterprise Edition — Security & Access Control Audit

**Audit Date:** 2026-11-26  
**Methodology:** Source code security review across authentication, session handling, RBAC, tenant isolation, backup/restore, provisioning, vault protection, and dependency scanning (`bun audit`), combined with live empirical HTTP testing on an isolated database copy.

---

## 1. Verified Security Controls (Passed)
- **Authentication Gate (`apiAuthGuard`):** `6/6` unauthenticated probes against business, financial, backup, audit, and demo endpoints strictly returned HTTP `401`.
- **Cross-Company Tenant Isolation:** `18/18` cross-company probes (`APEX-MFG` vs `APEX-TECH` across assets, asset detail, CSV exports, documents download/delete, financial calculations, FY closes, disposals, ITAM software/licenses, EAM assets/work orders, contracts, PO reports, and employee clearance sheets) were strictly rejected (`403`, `0` cross-tenant rows leaked).
- **Password Hashing:** New and demo accounts use per-user 16-byte random salt `scrypt` (`64`-byte derived key) verified via `crypto.timingSafeEqual`; Phase 5A enforces a 15-character minimum password policy for initial Administrator provisioning.
- **Session Revocation:** `POST /api/auth/logout` revokes `user_sessions.revoked_at` immediately; subsequent requests with the revoked token return `401`.
- **Maker-Checker Enforcement:** Financial Year Close self-approval is strictly blocked (`403 CRITICAL MAKER-CHECKER VIOLATION`); independent Checker approval succeeds (`200`).
- **Backup Path Confinement & Access Control:** `GET /api/admin/backups/:id/download` enforces `Administrator` role (`200` Admin, `401` Unauth, `403` Viewer), confines paths to `BACKUPS_DIR`, and sets `X-Content-Type-Options: nosniff`.
- **CSRF Defense:** Cookie-only state-changing requests require `X-Requested-With` or same-origin `Origin` header.
- **Phase 5A Provisioning & Fail-Closed Vault:** Setup and recovery credentials are separate, single-use, TTL-bounded, replay-blocked across restarts, and strictly isolated from `user_sessions`; missing DB and locked vault states fail closed (`503`).

---

## 2. Verified Security Findings (Prioritized P0–P2)

### [P0 / Critical] SEC-01: Legacy Hardcoded Password Backdoor Retained in `verifyPassword()`
- **Location:** `server/middleware/authMiddleware.ts:44-52`
- **Finding:** `if (storedHash === 'pbkdf2_test_hash')` accepted four hardcoded legacy bypass passwords (`[REDACTED_LEGACY_PASSWORD_LITERALS]`). While freshly provisioned and demo accounts use `scrypt$`, any legacy migrated or manually inserted row containing `'pbkdf2_test_hash'` would allow immediate authentication with well-known passwords.
- **Remediation:** Remove the `'pbkdf2_test_hash'` branch completely and force password reset for any legacy accounts.

### [P1 / High] SEC-02: Account Lockout Policy Configured But Not Enforced
- **Location:** `server/routes/authRoutes.ts:95-122`
- **Empirical Proof:** `system_security_settings.max_failed_logins = 5`. Live isolated testing submitted `6` consecutive wrong passwords for `demo.viewer` (all `401`), followed by the valid password which immediately returned **`200 OK`**. `failed_login_count` increments, but `locked_until` is never set or checked.
- **Remediation:** Enforce `locked_until` check prior to password verification and lock account for `lockout_duration_minutes` once `failed_login_count >= max_failed_logins`.

### [P1 / High] SEC-03: Raw Plaintext Session Tokens Exposed in Admin Sessions Endpoint
- **Location:** `server/routes/adminBackupRoutes.ts:910-929` (`GET /api/admin/sessions`)
- **Empirical Proof:** Verified live: `GET /api/admin/sessions` executes `SELECT s.*` and returns full raw `session_token` (`sess_...`) values for all active users in JSON. Any Administrator response log, browser cache, or compromised admin view could hijack any active user session.
- **Remediation:** Omit `session_token` from `GET /api/admin/sessions` (return masked suffix or session ID only) and store SHA-256 hashes of session tokens in `user_sessions`.

### [P1 / High] SEC-04: High-Severity Advisories in Direct Dependency `xlsx@0.18.5`
- **Location:** `package.json` / `bun.lock` (`xlsx@0.18.5`)
- **Empirical Proof (`bun audit`):**
  1. `GHSA-4r6h-8v6p-xvw6` — High: Prototype Pollution in SheetJS (`<0.19.3`)
  2. `GHSA-5pgg-2g8v-p4x9` — High: Regular Expression Denial of Service (ReDoS) (`<0.20.2`)
- **Remediation:** Replace `xlsx@0.18.5` with `exceljs` (or verified patched SheetJS release) for workbook generation and parsing.

### [P1 / High] SEC-05: Configurable Session Timeout Ignored (Hardcoded 7-Day TTL)
- **Location:** `server/routes/authRoutes.ts:137`
- **Finding:** `system_security_settings.session_timeout_minutes` (default `60`) is persisted and editable in Security Audit UI, yet `/api/auth/login` hardcodes `expiresAt = Date.now() + 7 * 86400000` (7 days) with no idle timeout enforcement.
- **Remediation:** Enforce `session_timeout_minutes` for sliding idle expiration in `sessionHydrationMiddleware` and bounded absolute session lifetime.

### [P2 / Medium] SEC-06: Cross-Domain App Entitlement Bleed (`operations` Unlocks Both `ITAM` and `EAM`)
- **Location:** `server/middleware/authMiddleware.ts:336-340`
- **Empirical Proof:** `demo.itmanager` (`app_access: ['itam', 'operations', 'portal']`) requested `GET /api/eam/work-orders` and received **`200 OK`** because `/api/eam/*` accepts `['eam', 'operations']`.
- **Remediation:** Require explicit `'eam'` entitlement for `/api/eam/*` and `'itam'` for `/api/itam/*`, keeping `'operations'` strictly for cross-domain shared registers/dashboards.

### [P2 / Medium] SEC-07: Password Complexity Policy Not Enforced on User Update (`PUT /api/master/users/:id`)
- **Location:** `server/routes/authRoutes.ts:395-398`
- **Finding:** `POST /api/master/users` checks `min_password_length`, but `PUT /api/master/users/:id` hashes any non-empty `password` string without checking `min_password_length` or `require_special_char`.
- **Remediation:** Apply a shared password policy validator (`min_password_length`, `require_special_char`) across both user creation and password updates.

### [P2 / Medium] SEC-08: Missing Login Rate Limiting & Security Headers
- **Location:** `server.ts`
- **Finding:** No per-IP / per-account rate limiting middleware on `/api/auth/login`, and no global HTTP security headers middleware (`Strict-Transport-Security`, `X-Frame-Options` / CSP `frame-ancestors`, `X-Content-Type-Options` globally).
- **Remediation:** Add bounded rate limiting on auth/provisioning endpoints and standard HTTP security response headers compatible with enterprise reverse proxies/IIS.
