# AssetPlus Enterprise Edition — Known Defects & Issues Register

**Audit Date:** 2026-11-26  
**Classification:** P0 (Release Blocker / Critical Security or Data Integrity), P1 (High Priority / Major Functional or Security Gap), P2 (Medium / Operational or UX Polish), P3 (Low / Backlog Enhancement).

---

## Defect Register

| ID | Severity | Area | Summary | Exact Location & Evidence | Recommended Fix |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **DEF-01** | **P0** | Security / Auth | Legacy hardcoded password backdoor (`pbkdf2_test_hash`) still active in `verifyPassword()` | `server/middleware/authMiddleware.ts:44-52` accepted four well-known legacy bypass strings (`[REDACTED_LEGACY_PASSWORD_LITERALS]`) | Delete legacy backdoor branch immediately; enforce salted `scrypt` only |
| **DEF-02** | **P1** | Security / Auth | Account lockout (`max_failed_logins` / `locked_until`) configured in UI/DB but never enforced on login | `server/routes/authRoutes.ts:95-122`; verified live: 6 consecutive failures followed by valid login returned `200` | Check `locked_until` before password check; set `locked_until` when `failed_login_count >= max_failed_logins` |
| **DEF-03** | **P1** | Security / Sessions | `GET /api/admin/sessions` exposes raw plaintext `session_token` (`sess_...`) for all active users | `server/routes/adminBackupRoutes.ts:910-929`; verified live (`exposesRawSessionTokenInAdminSessions: true`) | Strip `session_token` from response JSON; hash stored session tokens with SHA-256 |
| **DEF-04** | **P1** | Security / Supply Chain | Direct dependency `xlsx@0.18.5` has 2 HIGH CVEs (Prototype Pollution & ReDoS) | `package.json`, `bun.lock`; `bun audit` reports `GHSA-4r6h-8v6p-xvw6` & `GHSA-5pgg-2g8v-p4x9` | Replace `xlsx@0.18.5` with `exceljs` or patched spreadsheet library |
| **DEF-05** | **P1** | Backup / Recovery | Point-in-time restore fails silently on `.inasset-backup` (`.tar.gz` full backups with documents) | `server/routes/adminBackupRoutes.ts:350-377` runs `ATTACH DATABASE` directly on `.tar.gz` and swallows exception in `catch` | Extract `.tar.gz` to temp dir, locate `.db`, validate `integrity_check`, restore tables & documents atomically, fail loudly on error |
| **DEF-06** | **P1** | Schema / Financials | Multi-book financial profiles blocked by `UNIQUE(asset_id, profile_revision)` omitting `financial_book_id` | `server/database/baselineSchema.ts` (`asset_financial_profiles`) | Add versioned migration changing unique constraint to `UNIQUE(asset_id, financial_book_id, profile_revision)` |
| **DEF-07** | **P1** | Security / Sessions | `system_security_settings.session_timeout_minutes` ignored; login hardcodes 7-day session TTL | `server/routes/authRoutes.ts:137` (`7 * 86400000`) | Enforce sliding idle timeout & bounded absolute lifetime from `system_security_settings` |
| **DEF-08** | **P1** | Provisioning UX | Phase 5A `/api/provisioning/*` backend ready, but no React Setup Wizard or Recovery Console UI exists | `src/App.tsx`, `src/components/LoginView.tsx` | Build Phase 5B Setup Wizard & Recovery Diagnostics UI for `503` non-provisioned states |
| **DEF-09** | **P2** | RBAC / App Scope | `operations` hub entitlement grants access to both `/api/itam/*` and `/api/eam/*` | `server/middleware/authMiddleware.ts:336-340`; verified live (`demo.itmanager` got `200` on `/api/eam/work-orders`) | Require strict `itam` for `/api/itam/*` and `eam` for `/api/eam/*`; keep `operations` for shared cross-domain endpoints |
| **DEF-10** | **P2** | Security / Auth | Password complexity policy (`min_password_length`, `require_special_char`) not enforced on `PUT /api/master/users/:id` | `server/routes/authRoutes.ts:395-398` | Route both `POST` and `PUT` through a shared password policy validator |
| **DEF-11** | **P2** | Auth / User Mgmt | Creating an Administrator via `POST /api/master/users` with null `company_id` silently assigns `company_id = 1` | `server/routes/authRoutes.ts:299` (`company_id ? Number(company_id) : 1`) | Allow `NULL` `company_id` for `Administrator` role and validate non-null for non-Admin roles |
| **DEF-12** | **P2** | Security / Hardening | Missing login rate limiting & standard HTTP security headers (`HSTS`, CSP, `X-Frame-Options`) | `server.ts` | Add rate limiter on `/api/auth/login` & `/api/provisioning/*`, plus security headers middleware |
| **DEF-13** | **P2** | Branding | 590 legacy `InAsset`, `INDOZUKI`, and `Inteva` (`intevaproducts.com`) strings remain across UI, defaults & exports | `server/routes/authRoutes.ts:250`, `src/lib/hubApps.ts`, all 29 pages | Standardize user-visible branding & export filenames to `AssetPlus Enterprise Edition` (keep env var backward compatibility aliases) |
| **DEF-14** | **P2** | UI / Theme | 5 of 29 pages lack Tailwind `dark:` styling classes | `AlertsRemindersView`, `AssetLifecycleView`, `DisposalRetirementView`, `FinanceDisposalBuybackView`, `SecretManagementView` | Add complete `dark:` tokens across all 5 views |
| **DEF-15** | **P2** | QA / Legacy Tests | Pre-existing legacy test suites relying on un-isolated `data/inasset.db` or legacy fixtures fail under Phase 5A clean-bootstrap rules | Recorded in `ASSETPLUS_QA_REGRESSION_REPORT.md` (exact test outputs & root causes) | Refactor legacy tests (`closeIntegrity.test.ts`, etc.) to use isolated temp DBs and explicit fixtures |
| **DEF-16** | **P3** | Financials / Tax | Income Tax block opening WDV uses simplified initial baseline in `financialRoutes.ts:663` | `server/routes/financialRoutes.ts:663` | Add explicit FY-opening tax block balance ledger table (`income_tax_block_balances`) |
| **DEF-17** | **P3** | Notifications | `transfer_notification_logs` logs synthetic `'DELIVERED'` status without real SMTP/email dispatch | `server/routes/assetRoutes.ts` | Integrate configurable SMTP/Graph Mail provider backed by Secret Vault credentials |

---

## Wave 1A Remediation Addendum (2026-11-27)
- Legacy password literals in `DEF-01` were redacted in this live copy on 2026-11-27 as part of Audit Reconciliation 3D while preserving the historical audit record and keeping the original `docs/ASSETPLUS_COMPLETE_AUDIT_2026-11-26.zip` intact as a restricted historical artifact.
- For authoritative post-Wave-1A remediation status across `DEF-01` through `DEF-17`, see `docs/ASSETPLUS_SECURITY_REMEDIATION/UPDATED_DEFECT_STATUS_REGISTER.md` and `docs/ASSETPLUS_SECURITY_REMEDIATION/WAVE_1A_SECURITY_REMEDIATION_REPORT.md`.
