# AssetPlus Enterprise Edition — Wave 4 Progress & Implementation Summary

**Date:** 1 December 2026  
**Scope:** Wave 4A–4F (Central Enterprise Authentication Architecture, Local Authentication, IIS Windows Authentication, Microsoft Entra ID OIDC, AD FS OIDC, External Identity Mapping & Administration UI)  
**Baseline Checkpoint:** Wave 3 Provisionally Accepted (1 December 2026)

---

## 1. Preservation Checkpoint & Pre-Wave-4 Backup

- **Source Checkpoint:** `recovery-checkpoints/source-checkpoint-20261201-pre-wave4.tar.gz`  
  - SHA-256: `de2da5e70a4899133e398e79bb88d17f03a36cd14c85aa3692a4a2b8e4dce5b4`
- **Database Backup:** `data/backups/AssetPlus_PreWave4_Current_2026-12-01.inasset-db`  
  - SHA-256: `fb856e9d6a0a9625f4de927186ae771f8904def8bead8aada3bc07b1e1416e22`
- **Preserved Assets:** Existing `admin` account and scrypt credentials, operational database records, Enterprise RBAC (15 roles / granular permissions), Installation Wizard & Recovery Console, 8 colour palettes & Light/Dark/System theme engine, Secret Vault key custody, and historical migrations `2026.01.001` through `2026.11.010`.

---

## 2. Schema Migration `2026.11.011`

Implemented additive, dual-dialect migration **`2026.11.011`** (`add_enterprise_authentication_and_identity_mapping`) in `server/database/versionedMigrations.ts` for both SQLite and Microsoft SQL Server:

- `auth_provider_configs` — Central configuration & honest verification status for the four canonical providers (`LOCAL_AUTH`, `IIS_WINDOWS_AUTH`, `MICROSOFT_ENTRA_OIDC`, `ADFS_OIDC`).
- `user_external_identities` — Normalized external identity links keyed by `(provider_id, issuer_or_tenant, external_subject)` with a filtered unique index preventing duplicate active mappings.
- `pending_external_identities` — Explicit administrator review queue for verified but unmapped external identities.
- `auth_oidc_transactions` — Server-side single-use `state` hash, `nonce`, and PKCE verifier tracking for OIDC Authorization Code Flow replay defense.
- Additive columns: `users.is_emergency_admin`, `user_sessions.auth_provider`, `user_sessions.external_identity_id`, `user_sessions.is_emergency_session`.

---

## 3. Implemented Authentication Providers & Security Controls

| Provider | Protocol / Library | Runtime Status in Container | Key Controls Implemented |
|---|---|---|---|
| **Local Authentication** (`LOCAL_AUTH`) | Salted `scrypt` (`server/routes/authRoutes.ts`) | **Enabled (`LIVE_VERIFIED`)** | Preserved credentials, lockout policy, session rotation on login, protected local emergency admin (`POST /api/auth/local/emergency-login`), admin lockout prevention, no automatic fallback on external IdP failure, legacy unverified `ACTIVE_DIRECTORY` password path rejected. |
| **IIS Windows Authentication** (`IIS_WINDOWS_AUTH`) | Trusted IIS reverse proxy (`server/auth/iisWindowsAuthService.ts`) | **Disabled (`INFRASTRUCTURE_BLOCKED` on Linux)** | Explicit enablement gate, trusted proxy IP/named-pipe channel (ignores spoofable `X-Forwarded-For`), Vault-encrypted HMAC-SHA256 (±120s anti-replay) or timing-safe shared secret, domain-qualified identity normalization, `allowedDomains`, deployment guide at `docs/ASSETPLUS_ENTERPRISE_AUTHENTICATION/IIS_WINDOWS_AUTH_DEPLOYMENT.md`. |
| **Microsoft Entra ID** (`MICROSOFT_ENTRA_OIDC`) | OIDC (`openid-client` v6 + `jose` v6, `server/auth/oidcService.ts`) | **Disabled (`DISABLED`)** | Organizational Tenant ID allowlist (rejects `common`/`consumers`/`organizations` & unexpected `tid`), HTTPS + SSRF validation, OIDC discovery, Authorization Code + PKCE (`S256`), single-use `state`/`nonce`, JWKS signature verification & signing-key rotation, Vault client secret, discards access/refresh tokens, optional RP-initiated logout. |
| **AD FS** (`ADFS_OIDC`) | Shared OIDC engine (`server/auth/oidcService.ts`) | **Disabled (`DISABLED`)** | Reuses unified OIDC stack (no second protocol engine, no SAML/LDAP password auth), strict HTTPS & TLS certificate validation, OIDC discovery, configurable PKCE & immutable subject claim (`sub`/`objectguid`/`upn`), prerequisites guide at `docs/ASSETPLUS_ENTERPRISE_AUTHENTICATION/ADFS_OIDC_PREREQUISITES.md`. |

---

## 4. Identity Mapping, Administration UI, Login & Installation Wizard

- **Identity Mapping (`server/auth/identityMappingService.ts`):** Maps verified external identities strictly by `(provider_id, issuer_or_tenant, external_subject)` — never mutable email/display name alone. Blocks duplicate/conflicting active links (`409`), enforces RBAC scope ceilings (`403`), immediately revokes active sessions on identity revocation or provider disablement, blocks disabled internal accounts, and queues unmapped external logins for explicit administrator approval or denial (never auto-creates accounts or elevates privileges; group-to-role mapping disabled by default).
- **Administration UI (`src/components/admin/EnterpriseAuthAdminPanel.tsx`):** Integrated into **Administration → Users & Access → Directory & SSO Federation** with 4-provider management, write-only Vault secret input, copyable OIDC redirect URIs, discovery/readiness testing, Emergency Administrator designation, External Identity Mappings table, and Pending Access Review queue.
- **Login Screen (`src/components/LoginView.tsx`):** Dynamically loads `/api/auth/providers`, displays only enabled providers, supports popup + redirect OIDC sign-in with single-use `/api/auth/oidc/exchange`, IIS Windows sign-in trigger, and protected Emergency Administrator recovery when Local Authentication is disabled.
- **Installation Wizard (`src/components/provisioning/EnterpriseInstallationWizard.tsx` & `server/provisioning/provisioningService.ts`):** Step 7 reflects all 4 Wave 4 providers while requiring `LOCAL_AUTH` during initial installation and designating the initial Global Administrator as a protected emergency administrator to prevent setup lockout.

---

## 5. Verification Summary

- **Focused Wave 4 Test Suite (`npx tsx --test server/wave4EnterpriseAuth.test.ts`):** **6 / 6 passed** in isolated temporary environments (migration parity + SSRF rejection, Local Auth + session rotation + Emergency Admin, IIS Windows Auth anti-spoofing + HMAC Vault proof + pending queue + disabled user rejection, Microsoft Entra ID OIDC simulated IdP with PKCE + replay + wrong `tid`/`nonce`/`aud`/`exp` + JWKS signing-key rotation + token discard, AD FS OIDC simulated IdP via shared engine + scoped RBAC enforcement, identity mapping conflicts + unauthorized linking prevention + immediate revocation + admin lockout protection).
- **Dependency Audit (`bun audit`):** `0` vulnerabilities in newly added `openid-client` and `jose` packages.
- **TypeScript & Production Build:** `tsc --noEmit` (`lint_applet`) passed with `0` errors; `compile_applet` succeeded cleanly.
- **Live Server & Operational DB Smoke Check:**
  - `GET /api/health` -> `200 OK` (`startupState: "READY"`, `businessApiReady: true`)
  - `GET /api/auth/providers` -> `200 OK` (`LOCAL_AUTH` enabled & `LIVE_VERIFIED`)
  - `GET /api/admin/auth/providers` (unauthenticated) -> `401 Unauthorized`
  - `data/inasset.db` -> `PRAGMA integrity_check = ok`, `0` foreign key violations, `11` migrations (`2026.01.001`–`2026.11.011`), `4` canonical `auth_provider_configs` rows seeded, existing `admin` user and Enterprise RBAC roles/permissions intact.

---

## 6. External Infrastructure Limitations (Deferred to Target Enterprise Environment / Wave 8)

The following live external integrations are NOT present in this Linux development container and were validated via isolated/simulated protocol harnesses rather than live external servers:

1. **Live Windows Server / IIS Integrated Windows Authentication** (Kerberos/NTLM & Active Directory domain controller).
2. **Live Microsoft Entra ID Tenant** (real Azure App Registration & organizational tenant sign-in).
3. **Live On-Premises AD FS 2016/2019/2022 Server** (enterprise internal PKI CA & federation server).
4. **Live Microsoft SQL Server Instance** (MSSQL migration `2026.11.011` parity verified structurally; live MSSQL execution deferred to SQL Server target testing).

---

## 7. Quick Wave 4 Closure (2 December 2026)

**Status:** **PROVISIONALLY ACCEPTED — DEVELOPMENT READY**  
**Readiness for Wave 5 (Database Migration Centre):** **READY TO PROCEED**

### Confirmed Material Security Defects Fixed Prior to Closure
1. **IIS HMAC Proof Single-Use Replay Protection (`server/auth/iisWindowsAuthService.ts`):** Added a bounded TTL replay cache rejecting exact replay of verified HMAC proofs within the ±120s window and added optional `x-assetplus-iis-proxy-nonce` binding.
2. **IIS `shared_secret` Transport Isolation (`server/auth/authProviderService.ts`, `server/auth/iisWindowsAuthService.ts`):** Restricted `shared_secret` proxy mode strictly to local loopback / IIS named-pipe (or TLS-encrypted) transport, rejecting non-loopback proxy IPs in configuration validation (`400`) and unencrypted non-loopback runtime requests (`403`).
3. **OIDC JWKS Fetch SSRF & Redirect Hardening (`server/auth/oidcService.ts`):** Routed all OIDC JWKS fetches and signing-key rotation refreshes strictly through `safeOidcFetch` (`validateOidcEndpointUrl` + DNS resolution check + `redirect: 'error'`) instead of direct `createRemoteJWKSet` HTTP fetches.
4. **External Identity Anti-Takeover & Scope Isolation (`server/auth/identityMappingService.ts`, `server/routes/enterpriseAuthRoutes.ts`, `server/rbac/routeAuthorizationRegistry.ts`):** Enforced strict company-subset and RBAC hierarchy-rank ceilings on external identity linking/revocation (blocking cross-company and vertical privilege escalation), scoped `GET /api/admin/auth/identities` to authorized non-Global-Admin users, restricted `pending-identities` to platform administrators, and enforced explicit Global Admin verification on emergency administrator designation.

### Test 1 — Authentication & Application Smoke Test (PASS)
- **Live Server & Health (port 3000):** `GET /api/health` (`200 OK`, `startupState: READY`, `vaultState: HEALTHY`), `GET /api/auth/providers` (`200 OK`, `LOCAL_AUTH` enabled & `LIVE_VERIFIED`).
- **Administrator Credentials, Login, Logout & Emergency Admin:** Operational `admin` account (`GLOBAL_ADMIN`, active, intact salted `scrypt` hash) verified preserved without modification; isolated tests verified login, session rotation, explicit logout immediate revocation (`401`), Emergency Admin lockout enforcement, and strict isolation from Recovery Console endpoints (`401`).
- **RBAC, Disabled Providers & Lockout Prevention:** Unauthorized requests to `/api/admin/auth/providers`, `/api/admin/auth/identities`, `/api/admin/auth/pending-identities`, and `/api/provisioning/recovery/diagnostics` returned `401`; disabled providers (`IIS_WINDOWS_AUTH`, `MICROSOFT_ENTRA_OIDC`, `ADFS_OIDC`) returned `403`; company isolation and admin lockout safeguards verified in isolated tests.
- **Database Integrity & Migrations (read-only):** `data/inasset.db` `PRAGMA integrity_check = ok`, `0` foreign-key violations, `11` migrations (`2026.01.001`–`2026.11.011`) valid, `4` canonical `auth_provider_configs` rows intact.

### Test 2 — Enterprise Authentication Security Smoke Test (PASS — 7/7 Isolated Suites)
- **Suite (`npx tsx --test server/wave4EnterpriseAuth.test.ts` — 7/7 PASS, 0 failures):** Verified IIS spoofed header rejection, HMAC proof replay & identity-substitution rejection, `shared_secret` non-loopback rejection, OIDC invalid `state`/`nonce`/`iss`/`aud`/`tid`/expired token rejection, callback and exchange-ticket single-use replay protection, JWKS signing-key rotation, OIDC SSRF/redirect/DNS endpoint blocking, unmapped identity denial (`403`), cross-company & vertical identity-takeover prevention (`403`), disabled-account and revoked-link rejection, immediate session invalidation on provider disablement or identity revocation, zero API exposure of Vault secrets, and zero silent fallback to Local Authentication.
- **TypeScript & Build:** `tsc --noEmit` (`0` errors) and production build (`compile_applet`) succeeded cleanly.

### Deferred Certification Requirements (Wave 8 Production Certification)
- **Live IIS / Active Directory Integration:** End-to-end Kerberos/NTLM sign-in behind Windows Server IIS ARR/iisnode with live header-stripping validation.
- **Live Microsoft Entra ID Tenant:** Real Azure App Registration, organizational tenant sign-in, signing-key rotation, and RP-initiated logout verification.
- **Live On-Premises AD FS Server:** Real AD FS 2016/2019/2022 Application Group sign-in over enterprise PKI HTTPS with strict TLS verification.
- **Live Microsoft SQL Server Execution:** Executing migration `2026.11.011` and Wave 4 authentication queries against a real SQL Server instance.
- **Headless Browser E2E Certification:** Interactive browser testing of the Directory & SSO Federation UI, popup/redirect OIDC sign-in flow, Emergency Administrator recovery flow, and Installation Wizard Step 7.

