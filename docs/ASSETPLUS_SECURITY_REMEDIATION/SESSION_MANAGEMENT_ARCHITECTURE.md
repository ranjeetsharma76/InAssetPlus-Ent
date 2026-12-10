# AssetPlus Enterprise Edition — Session Management Architecture

**Document Scope:** Wave 1A Remediation (`DEF-03`, `DEF-07`)  
**Updated:** 2026-11-27  
**Application:** AssetPlus Enterprise Edition (Standalone)

---

## 1. Cryptographic Token Digest Storage (`DEF-03`)

### Threat Addressed
Prior to Wave 1A, raw bearer tokens (`sess_<64-hex>`) were stored directly in `user_sessions.session_token` and serialized verbatim in `GET /api/admin/sessions` (`SELECT s.*`). Any administrator view, browser cache, proxy log, or read-only database dump could replay active sessions across all accounts.

### Remediated Architecture
1. **Token Generation (`POST /api/auth/login`):**
   - Generates a 256-bit random bearer token (`sess_${crypto.randomBytes(32).toString('hex')}`) returned **once** to the authenticating client (JSON `sessionToken` + `HttpOnly`, `SameSite=Lax` cookie `inasset_session`, with `Secure` enabled in production).
   - Generates a separate non-authenticating display identifier (`sid_${crypto.randomBytes(12).toString('hex')}`) stored in `user_sessions.session_public_id`.
2. **One-Way Storage (`hashSessionToken`):**
   - Computes `sha256$<64-hex-digest>` using `crypto.createHash('sha256')`.
   - Stores ONLY the SHA-256 digest in both `user_sessions.session_token_hash` and `user_sessions.session_token` (retaining legacy `NOT NULL UNIQUE` compatibility while ensuring zero raw bearer tokens exist anywhere at rest in SQLite or SQL Server).
3. **Request Hydration (`sessionHydrationMiddleware`):**
   - Extracts bearer token from `Authorization: Bearer <token>` or cookie `inasset_session`.
   - Hashes the presented token via `hashSessionToken()` and queries `user_sessions` by `session_token_hash = ?` (never comparing plaintext).
   - Never attaches raw bearer tokens to `req`, `res.locals`, audit logs, or error payloads; attaches only `req.sessionId` (numeric DB PK) and `req.sessionPublicId` (`sid_...`).
4. **Admin Session Management (`GET /api/admin/sessions` & Revocation):**
   - Explicit column projection strictly omits `session_token` and `session_token_hash`.
   - Returns only non-authenticating metadata: `id`, `session_public_id`, `user_id`, `username`, `display_name`, `role_code`, `company_id`, `ip_address`, `user_agent`, `created_at`, `last_seen_at`, `expires_at`, `absolute_expires_at`, `revoked_at`, computed `status` (`ACTIVE`, `EXPIRED`, `REVOKED`), and `is_current`.
   - Revocation endpoints (`POST /api/admin/sessions/:id/revoke` and `POST /api/admin/sessions/revoke-all-others`) operate strictly by numeric session `id`.

---

## 2. Versioned Schema Migration `2026.11.004` (SQLite & SQL Server)

Implemented in `server/database/versionedMigrations.ts` for **both** `SQLITE_MIGRATIONS` and `MSSQL_MIGRATIONS` while preserving all historical checksums (`2026.01.001`, `2026.11.002`, `2026.11.003`):

- **Schema Additions on `user_sessions`:**
  - `session_token_hash` (`TEXT` on SQLite / `NVARCHAR(128)` on SQL Server)
  - `session_public_id` (`TEXT` on SQLite / `NVARCHAR(64)` on SQL Server)
  - `absolute_expires_at` (`TEXT` on SQLite / `NVARCHAR(64)` on SQL Server)
  - Unique indexes on `session_token_hash` and `session_public_id` (filtered `WHERE ... IS NOT NULL` on SQL Server).
- **Non-Destructive Legacy Scrubbing:**
  - Any pre-existing unhashed rows (`session_token` not prefixed with `sha256$`) are immediately marked `revoked_at = COALESCE(revoked_at, <now>)`, assigned a deterministic non-authenticating `sid_legacy_<id>`, and their raw `session_token` value is overwritten with `revoked_legacy_<id>`.
  - Verified in automated test `DEF-03 migration` (`server/wave1aSecurity.test.ts`): pre-004 plaintext session row is scrubbed, revoked, and idempotent re-run applies `0` pending migrations.

---

## 3. Server-Side Idle & Absolute Session Lifetime Enforcement (`DEF-07`)

### Policy Controls
- **Idle Timeout (`session_timeout_minutes`):** Read dynamically from `system_security_settings` (default `60` minutes; Admin-editable range `1–1440` minutes via `PUT /api/admin/security/settings`).
- **Absolute Lifetime Cap (`absolute_expires_at`):** Bounded ceiling computed on session creation (`computeAbsoluteSessionHours()`: default `12` hours, bounded between `1` and `24` hours via `ASSETPLUS_ABSOLUTE_SESSION_HOURS`, and always `>= idleTimeoutMinutes`).

### Per-Request Server-Side Validation (Multi-Instance Safe)
Because validation is backed entirely by `user_sessions` in the shared database (`IDatabaseProvider`) rather than in-process memory:
1. On every authenticated request, `sessionHydrationMiddleware` checks:
   - `revoked_at IS NULL`
   - `user.is_active === 1`
   - `now <= expires_at` (idle expiration)
   - `now - last_seen_at <= session_timeout_minutes * 60_000` (live policy change takes effect immediately even on existing sessions)
   - `now <= absolute_expires_at` (hard absolute ceiling cannot be extended by sliding activity)
2. Expired sessions are rejected immediately with HTTP `401` (`Session expired due to inactivity or maximum session lifetime. Please sign in again.`) and the stale cookie is cleared.
3. Active sessions slide `last_seen_at = now` and `expires_at = min(now + idleMs, absolute_expires_at)` with 30-second write throttling to avoid unnecessary write contention while keeping multi-instance state consistent.

---

## 4. Session Isolation & Revocation Triggers

| Event | Action |
| :--- | :--- |
| User Logout (`POST /api/auth/logout`) | Marks current session `revoked_at = now` by `session_token_hash` and clears cookie. |
| Admin Revoke Single Session | Marks target session `revoked_at = now` by numeric `id`; audits `SESSION_REVOKED`. |
| Admin Revoke All Other Sessions | Revokes all active sessions where `id != req.sessionId`; audits `SESSIONS_REVOKED_ALL_OTHERS`. |
| Self-Service Password Change (`POST /api/auth/change-password`) | Revokes all other sessions of the user while preserving current session. |
| Admin Password Reset / Role Change / Company Change / Deactivation | Revokes **all** active sessions of the target user immediately. |
| Phase 5A Provisioning Sessions (`prov_setup_*`, `prov_recov_*`) | Stored exclusively in isolated `installation-state.json` / provisioning service; strictly rejected on ordinary business APIs and never mixed with `user_sessions`. |
