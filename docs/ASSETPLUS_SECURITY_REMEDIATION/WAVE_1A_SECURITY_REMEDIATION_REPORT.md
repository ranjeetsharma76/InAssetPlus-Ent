# AssetPlus Enterprise Edition — Wave 1A Security Remediation Consolidated Report

**Date:** 2026-11-27  
**Application:** AssetPlus Enterprise Edition (Standalone)  
**Wave Scope:** Wave 1A — Critical Security, Authentication, Session & Authorization Remediation (`DEF-01`, `DEF-02`, `DEF-03`, `DEF-07`, `DEF-09`, `DEF-10`, `DEF-11`, `DEF-12`, `DEF-15`, Audit Reconciliation A–D)  
**Wave Boundary:** **STOPPED after Wave 1A** (Wave 1B and Wave 2 intentionally untouched)

---

## 1. Executive Summary
Wave 1A remediated the highest-risk authentication, session-storage, account-lockout, password-policy, domain-authorization, administrator-scoping, rate-limiting/header, and legacy-test defects identified in the 2026-11-26 audit while preserving the existing operational `admin` account, historical database migrations, and operational secret vault untouched. All **13 executable automated test suites** (`110 / 110` tests, including the new isolated `wave1aSecurity.test.ts` suite and all 3 resolved legacy financial integration suites) pass (`exit 0`), `tsc --noEmit` passes (`exit 0`), and `vite build` passes (`exit 0`). Live Microsoft SQL Server validation remains **Infrastructure-Blocked** (`6 / 6` skipped) due to the absence of a live SQL Server instance in this environment.

## 2. Preservation & Recovery Checkpoints
- **Pre-Wave-1A Source Checkpoint:** `recovery-checkpoints/source-checkpoint-20261127-pre-wave1a.tar.gz` (`16,793,187` bytes, SHA-256 `0dff3ca436487f39b6889d206d31fa39a4c7ed71ded3e081895f6d45396f2e34`).
- **Post-Wave-1A Source Checkpoint:** `recovery-checkpoints/source-checkpoint-20261127-post-wave1a.tar.gz` (`16,836,253` bytes, SHA-256 `5cd862e3e975da74d8cd5b7a42ae44c9add9f7cbe38c8ed7f4e19ccd737ec2ae`).
- **Pre-Wave-1A Database Backup:** `data/backups/pre-wave1a-backup-20261127.db` (`749,568` bytes via `VACUUM INTO`, `PRAGMA integrity_check = ok`, SHA-256 `1f9b39ee2f8228996bc71b390448dc2f00d6ff4e2720af94c97c334e3d408b45`).
- **Operational DB Final Check (`data/inasset.db`):** `PRAGMA integrity_check = ok`, `0` FK violations, `4` applied migrations (`2026.01.001`, `2026.11.002`, `2026.11.003`, `2026.11.004`), `admin` (`id=1`, `role_code='Administrator'`, `company_id=NULL`, `auth_provider='LOCAL'`, salted `scrypt$`) preserved unchanged.
- **Secret Vault Final Check (Read-Only):** `data/secrets-vault.enc.json` and `data/secrets-keyring.manifest.json` byte-for-byte unchanged (`vaultShaMatch: true`, `keyringShaMatch: true`, `HEALTHY / UNLOCKED`, `0` secrets).
- **Container Recreation Baseline Note:** Because gitignored runtime files under `data/` and `recovery-checkpoints/` were not persisted across the 2026-11-27 preview container rebuild, prior Nov 26 demo data (`550` assets) and backups were not present at the start of Wave 1A. Per strict Wave 1A boundaries, demo data was **not** regenerated into operational `data/inasset.db`.

## 3. Audit Discrepancy Reconciliation (A, B, C, D)
Full evidence in `AUDIT_RECONCILIATION_REPORT.md`:
- **A (`33/10/5` vs `36/8/4`):** Reconciled exact 48-row matrix (`36` Working / `8` Partial / `4` Missing or Blocked) and reclassified honestly by verification depth: `16` full runtime-verified, `16` API-only GET verified, `2` static-only, `0` UI-only, `10` partial/caveated, `3` missing, `1` infra-blocked (`= 48`).
- **B (`88` vs `92` HTTP checks):** Category 1–6 exact sum is `92` (`6+11+46+18+5+6`); `QA_REGRESSION_REPORT.md` transcribed Category 6 as `2+`. Total unique Nov 26 HTTP checks = `105` (`101` passed, `4` failed).
- **C (Vault `LOCKED` vs `HEALTHY/UNLOCKED`):** Read-only inspection verified the live container vault is `HEALTHY / UNLOCKED` (`0` secrets, `linux_os_keystore`, `STARTUP_UNLOCK SUCCESS`).
- **D (Sensitive Values in Historical Audit Docs):** Preserved `docs/ASSETPLUS_COMPLETE_AUDIT_2026-11-26.zip` untouched as a restricted historical artifact; sanitized the 4 affected live Markdown files under `docs/ASSETPLUS_COMPLETE_AUDIT/` (`ASSETPLUS_KNOWN_DEFECTS.md`, `ASSETPLUS_SECURITY_AUDIT.md`, `ASSETPLUS_ENTERPRISE_PROVISIONING_STATUS.md`, `AUDIT_PROGRESS.md`) without erasing historical defect findings.

## 4. DEF-01 — Removal of Legacy Password Bypass & Unsalted Hashing
- Deleted `'pbkdf2_test_hash'` and unsalted SHA-256 fallback branches from `verifyPassword()` in `server/middleware/authMiddleware.ts`.
- Enforced strict salted `scrypt$<32-hex>$<128-hex>` verification via `crypto.timingSafeEqual`.
- Replaced residual `'pbkdf2_test_hash'` placeholders in `server/db.ts` and `server/closeIntegrity.test.ts` and removed hardcoded default password pre-fill in `src/components/RbacManagementTab.tsx`.
- **Status:** **Remediated and verified.**

## 5. DEF-03 — Elimination of Plaintext Session Token Exposure & Digest Storage
- Added versioned migration **`2026.11.004`** (`harden_session_token_digest_storage`) for both **SQLite** and **SQL Server** in `server/database/versionedMigrations.ts`, preserving all historical checksums (`2026.01.001`–`2026.11.003`).
- Stores only `sha256$<64-hex>` digests (`session_token_hash` & `session_token`) plus non-authenticating `session_public_id` (`sid_<24-hex>`) and `absolute_expires_at`; scrubs and revokes any legacy plaintext rows during migration.
- Replaced `SELECT s.*` in `GET /api/admin/sessions` (`server/routes/adminBackupRoutes.ts`) with explicit non-authenticating metadata projection; revocation operates strictly by numeric session `id`; updated `src/types/inasset.ts` and `src/pages/SecurityAuditView.tsx`.
- **Status:** **Remediated and verified.**

## 6. DEF-02 — Failed-Login Tracking, Account Lockout & Anti-Enumeration
- Enforced `max_failed_logins` and `lockout_duration_minutes` from `system_security_settings` in `server/routes/authRoutes.ts`.
- Pre-verification `locked_until` guard rejects valid passwords while locked, prevents infinite lockout extension on repeated probes, resets automatically upon cooldown expiry, and resets counters upon valid login.
- Unified HTTP `401` anti-enumeration error message with constant-time dummy `scryptSync` padding on skipped checks.
- Added Admin-only `POST /api/master/users/:id/unlock` with `ACCOUNT_UNLOCKED` audit logging alongside `LOGIN_FAILED`, `ACCOUNT_LOCKED`, `LOGIN_BLOCKED_LOCKED`, and `LOGIN_SUCCESS`.
- **Status:** **Remediated and verified.**

## 7. DEF-07 — Server-Side Idle & Absolute Session Lifetime
- Replaced the hardcoded 7-day login TTL with policy-driven sliding idle expiration (`system_security_settings.session_timeout_minutes`, default `60`, Admin-validated range `1–1440`) and bounded absolute lifetime (`absolute_expires_at`, default `12h` cap, bounded `1–24h`).
- Enforced per-request against DB-backed `user_sessions` in `sessionHydrationMiddleware` (multi-instance safe) with 30-second write-throttled sliding refresh and immediate `401` rejection + cookie clear on expiry.
- **Status:** **Remediated and verified.**

## 8. DEF-10 — Consistent Password Policy Enforcement
- Created shared validator `server/security/passwordPolicy.ts` (`getSecurityPolicySettings`, `validatePasswordAgainstPolicy`).
- Enforced consistently across `POST /api/master/users`, `PUT /api/master/users/:id`, new self-service `POST /api/auth/change-password`, and dev-only `POST /api/demo/reset-password` (floor `12`).
- Preserves existing `password_hash` when password is omitted on `PUT`, skips local password complexity for non-`LOCAL` directory accounts, and invalidates sessions on credential change.
- **Status:** **Remediated and verified.**

## 9. DEF-09 — Immediate ITAM/EAM Authorization Boundary Hardening
- Tightened `apiAppEntitlementGuard` in `server/middleware/authMiddleware.ts`: `/api/itam/*` strictly requires `'itam'`; `/api/eam/*` strictly requires `'eam'`.
- Hardened `server/routes/documentRoutes.ts` (`POST /api/documents/upload`, `GET /api/documents/:id/download`) to verify linked asset domain (`ITAM`/`EAM`/`GENERAL`) and assigned-employee custody for portal-only users.
- Added `assertDomainReportAccess()` in `server/routes/reportRoutes.ts` across PO, Age, Location reports and CSV/XLSX exports to block cross-domain `?asset_domain=` requests (`403`).
- **Status:** **Partially remediated** (immediate Wave 1A gaps closed & verified; fine-grained permission-code, site-level, and default unfiltered report scoping deferred to dedicated Enterprise RBAC phase).

## 10. DEF-11 — Administrator & Company Assignment Safety
- Enforced Global `Administrator` (`company_id IS NULL`) rule in `POST /api/master/users` and `PUT /api/master/users/:id` — explicitly rejects non-null `company_id` for `Administrator` (`400`) and requires a valid active `company_id` for all non-Admin roles (`400`).
- Blocked Admin self-demotion and self-deactivation (`400`); revoked target user sessions on role/company/active-state changes.
- Fixed `src/components/RbacManagementTab.tsx` to submit `company_id: null` for `Administrator` and removed default password pre-fill.
- **Status:** **Partially remediated** (immediate safety defects closed & verified; CompanyAdmin and multi-company non-Admin assignments deferred to Enterprise RBAC).

## 11. DEF-12 — Reverse-Proxy-Safe Rate Limiting & HTTP Security Headers
- Created `server/middleware/securityHeadersAndRateLimit.ts` and mounted via `registerSecurityMiddleware(app)` in `server.ts`.
- Disabled `x-powered-by`, configured `trust proxy` to `'loopback'` (overridable via `ASSETPLUS_TRUST_PROXY`), applied defensive security headers (`X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, dev/iframe-safe + production strict CSP/HSTS/X-Frame-Options, `Cache-Control: no-store` on auth/provisioning/admin security APIs).
- Added memory-bounded IP and account-identity rate limiters (`429` + `Retry-After`) on login, password operations, provisioning, and admin security endpoints.
- **Status:** **Partially remediated** (complete for single-node IIS/VM deployments; multi-node distributed store / WAF coordination remains an Enterprise Infra item).

## 12. DEF-15 — Legacy Integration Test Remediation
- Created isolated deterministic fixture `server/testFixtures/legacyFinancialFixture.ts` using `bootstrapApplicationDatabase()` and ephemeral salted `scrypt$` passwords (zero operational DB dependency, zero hardcoded passwords).
- Migrated `profileRevisionApi.test.ts` (`13/13` PASS), `consumerIntegration.test.ts` (`7/7` PASS), and `closeIntegrity.test.ts` (`15/15` PASS) while preserving 100% of original business & security assertions.
- Also decoupled `dbMigration.test.ts` Test 8, `phase3ProviderParity.test.ts` Tests 6–8, and `valuationService.test.ts` from operational `data/inasset.db` row counts.
- **Status:** **Remediated and verified.**

## 13. Demo Credential Handoff Security Posture
- Confirmed `.gitignore` excludes `data/` and `data/.demo-credentials.local.json`.
- Confirmed via HTTP probe that `/data/.demo-credentials.local.json` is never served over HTTP.
- Confirmed `server/routes/demoRoutes.ts` enforces `Administrator` auth, production environment guard, shared password policy (min 12), and session revocation on password reset.

## 14. Phase 5A Safeguard Verification
- Re-executed `server/phase5aProvisioning.test.ts` (`6/6` PASS) confirming durable installation lifecycle state, missing/wiped DB fail-closed recovery, setup/recovery separation, replay ledger, locked-vault preservation, 15-character initial admin policy, and scheduler readiness gating remain 100% intact.

## 15. Database Schema & Migration Parity (SQLite & SQL Server)
- Migration `2026.11.004` implemented for both `SQLITE_MIGRATIONS` and `MSSQL_MIGRATIONS`.
- Historical checksums (`2026.01.001`, `2026.11.002`, `2026.11.003`) untouched.
- SQLite upgrade + idempotency verified live in `wave1aSecurity.test.ts`; MSSQL T-SQL DDL and mocked 4-migration execution verified in `dbMigration.test.ts` (`13/13` PASS) and `phase4StartupDecoupling.test.ts` (`5/5` PASS). Live SQL Server execution remains **Infrastructure-Blocked**.

## 16. Automated Regression Test Results
- **Executable Automated Suites:** `13 / 13` suites passed (`110 / 110` tests, `0` failures) — see exact per-suite breakdown in `SECURITY_REGRESSION_TEST_REPORT.md`.
- **Live SQL Server Suites:** `6 / 6` skipped (**Infrastructure-Blocked** — not claimed as passed).

## 17. Build & Static Typecheck Verification
- `compile_applet` (`vite build`): **PASS** (exit `0`).
- `lint_applet` (`tsc --noEmit`): **PASS** (exit `0`).

## 18. Files Modified & Created in Wave 1A
- **Created:** `server/security/passwordPolicy.ts`, `server/middleware/securityHeadersAndRateLimit.ts`, `server/wave1aSecurity.test.ts`, `server/testFixtures/legacyFinancialFixture.ts`, plus 10 documents in `docs/ASSETPLUS_SECURITY_REMEDIATION/`.
- **Modified (App & Migrations):** `server.ts`, `server/database/versionedMigrations.ts`, `server/middleware/authMiddleware.ts`, `server/routes/authRoutes.ts`, `server/routes/adminBackupRoutes.ts`, `server/routes/documentRoutes.ts`, `server/routes/reportRoutes.ts`, `server/routes/demoRoutes.ts`, `server/db.ts`, `src/types/inasset.ts`, `src/pages/SecurityAuditView.tsx`, `src/components/RbacManagementTab.tsx`.
- **Modified (Tests):** `server/profileRevisionApi.test.ts`, `server/consumerIntegration.test.ts`, `server/closeIntegrity.test.ts`, `server/dbMigration.test.ts`, `server/phase4StartupDecoupling.test.ts`, `server/phase3ProviderParity.test.ts`, `server/valuationService.test.ts`.
- **Sanitized (Historical Audit Live Copies):** 4 files in `docs/ASSETPLUS_COMPLETE_AUDIT/`.

## 19. Updated Defect Status Summary (`DEF-01`–`DEF-17`)
- **Remediated and verified (6):** `DEF-01`, `DEF-02`, `DEF-03`, `DEF-07`, `DEF-10`, `DEF-15`.
- **Partially remediated (3):** `DEF-09` (immediate ITAM/EAM/doc/report gaps fixed; Enterprise RBAC pending), `DEF-11` (global Admin/company safety fixed; CompanyAdmin/multi-company pending), `DEF-12` (single-node rate limiting & headers fixed; distributed multi-node store pending).
- **Deferred with justification (8):** `DEF-04`, `DEF-05`, `DEF-06`, `DEF-08` (Wave 1B); `DEF-13`, `DEF-14`, `DEF-16`, `DEF-17` (Wave 2+).
- **Infrastructure-blocked (1 validation track):** Live Microsoft SQL Server integration & cutover tests (`6` tests skipped).

## 20. Explicitly Out of Scope / Pending Next Waves (Stopped After Wave 1A)
- **Wave 1B (Next Authorized Wave):** `DEF-04` (`xlsx@0.18.5` replacement), `DEF-05` (`.tar.gz` backup restore fix), `DEF-06` (multi-book `asset_financial_profiles` uniqueness migration), `DEF-08` (Phase 5B Setup Wizard & Recovery Console React UI).
- **Future Enterprise Waves:** Full Enterprise RBAC (`ENTERPRISE_RBAC_PENDING_REQUIREMENTS.md`), live external SSO/IdP handlers (`IIS_WINDOWS_AUTH`, `MICROSOFT_ENTRA_OIDC`, `ADFS_OIDC`), live SQL Server validation, Wave 2 branding/dark-mode polish (`DEF-13`, `DEF-14`).

## 21. Documentation Suite & Sanitized Archive Sign-Off
All 10 structured Markdown reports are saved under `docs/ASSETPLUS_SECURITY_REMEDIATION/` and packaged into `docs/ASSETPLUS_SECURITY_REMEDIATION_2026-11-27.zip` after automated verification confirming `0` passwords, `0` legacy bypass literals, `0` hashes/fingerprints, `0` tokens, `0` encryption keys, `0` internal installation/vault IDs, and `0` database files.
