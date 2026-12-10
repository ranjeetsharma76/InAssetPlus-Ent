# AssetPlus Enterprise Edition — Authentication Security Architecture

**Document Scope:** Wave 1A Remediation (`DEF-01`, `DEF-02`, `DEF-10`, `DEF-11`)  
**Updated:** 2026-11-27  
**Application:** AssetPlus Enterprise Edition (Standalone)

---

## 1. Password Storage & Verification Standard (`DEF-01`)

### Eliminated Legacy Surfaces
- Removed the legacy `'pbkdf2_test_hash'` backdoor branch from `verifyPassword()` in `server/middleware/authMiddleware.ts`.
- Removed the unsalted SHA-256 hex fallback verification path from `verifyPassword()`.
- Replaced dead `'pbkdf2_test_hash'` string literals in legacy optional seeder `server/db.ts` with non-verifiable `DISABLED_RESET_REQUIRED$<random-hex>` placeholders.
- Eliminated hardcoded test passwords and `'pbkdf2_test_hash'` insertions from legacy integration tests (`server/closeIntegrity.test.ts`, `server/consumerIntegration.test.ts`, `server/profileRevisionApi.test.ts`) and from the Add User modal (`src/components/RbacManagementTab.tsx`).

### Enforced Cryptographic Verification
- **Algorithm:** Node.js `crypto.scryptSync` with 16-byte random salt (`crypto.randomBytes(16).toString('hex')`) and 64-byte derived key (`128` hex characters).
- **Stored Format:** Strictly `scrypt$<32-hex-salt>$<128-hex-key>`.
- **Comparison:** Length-checked constant-time comparison via `crypto.timingSafeEqual`.
- **Format Classification (`classifyPasswordHashFormat`):** Classifies credentials internally as `scrypt`, `legacy_pbkdf2_placeholder`, `legacy_unsalted_sha256`, `directory_managed`, or `unknown` without ever exposing hash material over HTTP. Any non-`scrypt` hash fails authentication unconditionally (`false`).
- **Active DB Verification:** Confirmed operational `data/inasset.db` `users` (`id=1`, `username='admin'`) uses salted `scrypt$`, with zero legacy `'pbkdf2_test_hash'` or unsalted SHA-256 rows.

---

## 2. Failed-Login Tracking, Temporary Account Lockout & Anti-Enumeration (`DEF-02`)

Implemented in `server/routes/authRoutes.ts` (`POST /api/auth/login` and `POST /api/master/users/:id/unlock`):

| Control | Behavior |
| :--- | :--- |
| **Policy Source** | Reads `max_failed_logins` (default `5`, bounded `3–20`) and `lockout_duration_minutes` (default `15`, bounded `1–1440`) from `system_security_settings`. |
| **Pre-Verification Lockout Check** | Evaluates `users.locked_until > now` before verifying password. Active lockout rejects even a valid password with HTTP `401`. |
| **No Infinite Lockout Extension** | Failed probes against an already-locked account are audited (`LOGIN_BLOCKED_LOCKED`) without extending `locked_until`, preventing permanent DoS by external attackers. |
| **Automatic Lockout Expiry** | Once `now >= locked_until`, expired lockout state is cleared so legitimate login can succeed after cooldown; failed attempts start a fresh lockout cycle. |
| **Atomic Counter Increment** | Failed password verification atomically increments `failed_login_count`; when `nextFailedCount >= maxFailedLogins`, sets `locked_until = now + lockout_duration_minutes` and logs `ACCOUNT_LOCKED`. |
| **Reset on Success** | Successful authentication resets `failed_login_count = 0` and `locked_until = NULL`, and logs `LOGIN_SUCCESS`. |
| **Anti-Enumeration & Constant-Time Padding** | Unknown username, inactive user, directory-only user, locked user, and wrong-password responses all return the identical HTTP `401` generic message (`Invalid credentials or account temporarily unavailable.`) and execute a dummy `scryptSync` computation when password verification is skipped to reduce timing side-channels. |
| **Authorized Administrative Unlock** | `POST /api/master/users/:id/unlock` (Administrator-only, CSRF-protected) clears `failed_login_count` and `locked_until` immediately and writes an `ACCOUNT_UNLOCKED` audit log entry. |

---

## 3. Password Policy Enforcement Across All Local Credential Paths (`DEF-10`)

Centralized in `server/security/passwordPolicy.ts` (`getSecurityPolicySettings`, `validatePasswordAgainstPolicy`):

| Path | Policy Enforced | Session Invalidation on Change | Audit Event |
| :--- | :--- | :--- | :--- |
| `POST /api/master/users` (`LOCAL`) | `min_password_length` (effective floor `>= 8`), `require_special_char`, `max <= 128` | N/A (new user) | `USER_CREATED` |
| `PUT /api/master/users/:id` (`LOCAL`, non-empty `password`) | Same shared validator | Revokes **all** active sessions of the target user | `PASSWORD_RESET_BY_ADMIN` |
| `PUT /api/master/users/:id` (`password` omitted or blank) | Skipped; existing `password_hash` preserved untouched | Only if role, `company_id`, or `is_active` changed | `USER_UPDATED` |
| `POST /api/auth/change-password` (`LOCAL`, self-service) | Verifies `current_password` first, rejects password reuse, validates `new_password` against shared policy | Revokes **all other** sessions of the user while preserving current session | `PASSWORD_CHANGED_SELF` |
| `POST /api/demo/reset-password` (dev-only) | Shared policy with `minLengthOverride: 12` | Revokes all sessions of the target demo account | `DEMO_PASSWORD_RESET` |
| Initial Admin Provisioning (`Phase 5A`) | Dedicated stricter `>= 15`-character policy (`providerBootstrap.ts`) | N/A | Provisioning audit |
| Non-`LOCAL` accounts (`ACTIVE_DIRECTORY`, `SSO`, `IIS_WINDOWS_AUTH`, `MICROSOFT_ENTRA_OIDC`, `ADFS_OIDC`) | Local password policy skipped; stored with non-verifiable `DIRECTORY_MANAGED$...` placeholder so local password login is always rejected | Revoked on role/status change | `USER_CREATED` / `USER_UPDATED` |

---

## 4. Administrator & Company Assignment Integrity (`DEF-11`)

- **Global Administrator Rule:** `Administrator` accounts MUST have `company_id = NULL`. `POST /api/master/users` and `PUT /api/master/users/:id` explicitly reject any attempt to assign a non-null `company_id` to an `Administrator` with HTTP `400`.
- **Tenant-Scoped Non-Administrator Rule:** `Finance`, `AssetManager`, and `Viewer` accounts MUST supply an explicit `company_id` referencing an existing active company (`companies.is_active = 1`). Missing, null, invalid, or inactive `company_id` is rejected with HTTP `400`.
- **Self-Lockout Prevention:** An Administrator cannot demote their own `role_code` or set their own `is_active = 0` via `PUT /api/master/users/:id` (HTTP `400`).
- **Frontend Alignment (`src/components/RbacManagementTab.tsx`):** Removed hardcoded initial password pre-fill and ensured the create-user payload sends `company_id: null` when `role_code === 'Administrator'`.
- **Privilege-Change Revocation:** Changing a user's `role_code`, `company_id`, `is_active`, or `app_access` immediately revokes all active sessions for that user.

---

## 5. Authentication Provider Scope Note
Phase 5A preserves the four agreed enterprise provider identifiers (`LOCAL_AUTH`, `IIS_WINDOWS_AUTH`, `MICROSOFT_ENTRA_OIDC`, `ADFS_OIDC`) in durable installation metadata. Wave 1A hardens `LOCAL_AUTH`; live external IdP protocol flows (IIS Windows Auth header trust, Entra ID OIDC PKCE/JWKS, AD FS OIDC) remain deferred to a dedicated post-Wave-1A phase.
