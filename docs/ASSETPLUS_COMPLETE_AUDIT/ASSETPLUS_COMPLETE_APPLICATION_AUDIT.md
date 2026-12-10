# AssetPlus Enterprise Edition — Complete Application Audit & Master Synthesis

**Audit Date:** 2026-11-26  
**Application Identity:** AssetPlus Enterprise Edition (Standalone Enterprise Fixed Asset, ITAM, EAM & Financial Accounting Application)  
**Audit Posture:** Zero-destruction, evidence-backed engineering assessment. Existing `admin` credentials (`id=1`), migration history (3 migrations), and locked secret vault artifacts (`data/secrets-vault.enc.json`, `data/secrets-keyring.manifest.json`) were preserved byte-for-byte.

---

## 1. Master Audit Document Index (All 20 Deliverables)

All 20 audit documents live in `docs/ASSETPLUS_COMPLETE_AUDIT/` and are packaged cleanly (zero credentials, zero keys, zero databases) in `docs/ASSETPLUS_COMPLETE_AUDIT_2026-11-26.zip`.

| # | Document | Focus Area |
| :-: | :--- | :--- |
| 1 | `ASSETPLUS_COMPLETE_APPLICATION_AUDIT.md` *(this document)* | Master consolidated synthesis across all audit domains |
| 2 | `ASSETPLUS_EXECUTIVE_STATUS.md` | Executive readiness verdict, 48-capability scorecard, Go/No-Go gate |
| 3 | `ASSETPLUS_MODULE_INVENTORY.md` | Full inventory of all business, ITAM, EAM, financial, and platform modules |
| 4 | `ASSETPLUS_FEATURE_STATUS_MATRIX.md` | Granular status matrix across all 48 enumerated capabilities |
| 5 | `ASSETPLUS_BUSINESS_WORKFLOWS.md` | End-to-end lifecycle, procurement, Maker-Checker, close, disposal, buyback, and verification workflows |
| 6 | `ASSETPLUS_UI_SCREEN_INVENTORY.md` | Inventory of all 29 React screens across 6 workspaces |
| 7 | `ASSETPLUS_UI_UX_DESIGN_AUDIT.md` | Visual polish, dark-mode gaps (`5/29`), branding leaks (`590`), iframe safety (`0` `window.alert/confirm/open`) |
| 8 | `ASSETPLUS_TECHNICAL_ARCHITECTURE.md` | Dual-provider architecture (`IDatabaseProvider`), Express/Vite stack, startup lifecycle, secret vault |
| 9 | `ASSETPLUS_DATABASE_SCHEMA.md` | Complete 69-table SQLite/SQL Server schema audit, migration checksums, FK integrity, constraint defects |
| 10 | `ASSETPLUS_API_CATALOGUE.md` | Full catalogue of all 258 Express endpoints across 22 route modules |
| 11 | `ASSETPLUS_SECURITY_AUDIT.md` | Auth, password policy, sessions, RBAC, tenant isolation, CVEs (`bun audit`), secret vault, HTTP headers |
| 12 | `ASSETPLUS_ROLE_PERMISSION_MATRIX.md` | Role hierarchy, `app_access` scopes, company scoping, Maker-Checker enforcement, RBAC gaps |
| 13 | `ASSETPLUS_ENTERPRISE_PROVISIONING_STATUS.md` | Exact completion state of Phase 5A installation lifecycle, provisioning APIs, recovery boundaries, UI gap |
| 14 | `ASSETPLUS_DEMO_DATA_INVENTORY.md` | Complete synthetic dataset inventory (2 companies, 550 assets, 11 demo users, idempotency, backups) |
| 15 | `ASSETPLUS_FUNCTIONAL_TEST_REPORT.md` | Isolated HTTP E2E results (88/88 functional & isolation checks + live security probe outcomes) |
| 16 | `ASSETPLUS_QA_REGRESSION_REPORT.md` | Exact pass/fail/skip results for all 14 automated suites, `compile_applet`, `lint_applet`, and `bun audit` |
| 17 | `ASSETPLUS_KNOWN_DEFECTS.md` | Complete defect register (`DEF-01` through `DEF-17`) with severity, root cause, file locations, and fixes |
| 18 | `ASSETPLUS_PENDING_REQUIREMENTS.md` | Unbuilt/partial functional, enterprise, and integration requirements backlog |
| 19 | `ASSETPLUS_DEVELOPMENT_ROADMAP.md` | Phased remediation and delivery roadmap (Waves 1–4) |
| 20 | `ASSETPLUS_DEPLOYMENT_READINESS.md` | Production Go/No-Go checklist, IIS/Windows/Linux deployment gates, SQL Server & vault prerequisites |

*Operational tracking logs also maintained:* `docs/ASSETPLUS_COMPLETE_AUDIT/AUDIT_PROGRESS.md` and `docs/ENTERPRISE_PROVISIONING_PROGRESS.md`.

---

## 2. Architecture & Codebase Snapshot

- **Frontend:** React 19 + TypeScript 5.8 + Tailwind CSS + Vite 6 SPA; 29 routed views organized across 6 workspaces (Core Fixed Assets, ITAM, EAM, Financials & Close, Governance/Admin, Employee Portal).
- **Backend:** Node.js + Express 4 (`server.ts`, port 3000) serving 258 REST endpoints across 22 route files, mounting Vite middleware in development and static `dist/` in production.
- **Database Layer:** Clean, provider-abstracted `IDatabaseProvider` supporting SQLite (WAL mode, `better-sqlite3`) and SQL Server (`mssql`) with 69 tables and 3 checksummed migrations. Zero unguarded SQLite-only SQL leaks found in business route modules (the sole SQLite-specific `VACUUM INTO` / `ATTACH` branch in `adminBackupRoutes.ts` is explicitly dialect-gated).
- **Security & Secrets Layer:** Envelope encryption service (`server/secrets/`) using AES-256-GCM with AAD tamper detection, DEK/RMK rotation, and DPAPI/local key protectors. The existing empty locked vault (`data/secrets-vault.enc.json` & `data/secrets-keyring.manifest.json`) remains fail-closed and completely untouched.
- **Phase 5A Provisioning Foundation:** Backend lifecycle state machine (`installationLifecycle.ts`), atomic setup/recovery service (`provisioningService.ts`), and `/api/provisioning/*` routes are implemented and verified (`6/6` automated tests passing). Frontend Setup/Recovery Wizard screens remain to be built (`DEF-08`).

---

## 3. Consolidated Findings Across All Audit Pillars

### 3.1 Functional & Domain Completeness (`33/48` Working, `10/48` Partial, `5/48` Missing/Blocked)
- **Strengths:** Mature fixed-asset register, rich ITAM (hardware, licenses, allocations, incidents, workflows) and EAM (industrial assets, PM work orders, spare parts, meter readings, RMA/recalls), accurate segmented depreciation engine (`AccumDep + NBV === Cost` verified exact), Maker-Checker separation (maker self-approval blocked with `403`; independent checker approved `200`), multi-company isolation (`18/18` cross-tenant probes blocked with `403`), physical verification campaigns, disposals, and employee buyback portal.
- **Key Functional Caveats:**
  - `asset_financial_profiles` uses `UNIQUE(asset_id, profile_revision)` without `financial_book_id` (`DEF-06`), constraining true parallel multi-book revisions on the same asset.
  - Backup restore handles raw `.db` SQLite files but silently fails on `.inasset-backup` (`.tar.gz`) archives (`DEF-05`).
  - Income Tax block opening WDV uses simplified assumptions (`DEF-16`), and outbound notifications are synthetic log entries rather than live SMTP/Graph Mail (`DEF-17`).

### 3.2 Security & Access Control Audit
- **Verified Controls:** Salted `scrypt` hashing for active accounts, parameterized SQL across routes and demo generator, unauthenticated API rejection (`6/6` `401`), strict cross-company isolation (`18/18` `403`), Maker-Checker self-approval block (`403`), immediate session revocation on logout (`401`), Admin-only authenticated backup download (`401` unauth / `403` viewer / `200` admin), and fail-closed locked secret vault.
- **Critical & High Security Findings:**
  - **`DEF-01` (P0):** Legacy `pbkdf2_test_hash` check in `server/middleware/authMiddleware.ts:44-52` must be removed immediately.
  - **`DEF-02` (P1):** Login lockout (`max_failed_logins`) is stored in settings but not enforced in `authRoutes.ts` (proven empirically: 6 failed logins + valid password still returned `200`).
  - **`DEF-03` (P1):** `GET /api/admin/sessions` returns plaintext `session_token` values instead of masked identifiers.
  - **`DEF-04` (P1):** `xlsx@0.18.5` carries 2 HIGH CVEs (`GHSA-4r6h-8v6p-xvw6` Prototype Pollution, `GHSA-5pgg-2g8v-p4x9` ReDoS).
  - **`DEF-07` (P1):** `session_timeout_minutes` setting is ignored in favor of a hardcoded 7-day token lifetime.
  - **`DEF-09`–`DEF-12` (P2):** Shared `operations` entitlement lets ITAM managers read `/api/eam/work-orders`; password policy is bypassed on `PUT /api/master/users/:id`; newly created Admins default to `company_id = 1`; login rate limiting and standard HTTP security headers (CSP, HSTS, X-Frame-Options/frame-ancestors) are missing.

### 3.3 UI/UX & Branding Audit
- **Strengths:** Clean modular React layout across 29 screens and 6 workspaces; zero iframe-hostile `window.alert`, `window.confirm`, or `window.open` calls detected across the codebase.
- **Gaps:** 5 of 29 screens lack Tailwind `dark:` classes (`DEF-14`), 590 legacy branding references (`InAsset`, `INDOZUKI`, `Inteva`) remain in UI strings/config/docs (`DEF-13`), Phase 5A Setup/Recovery screens are not yet built (`DEF-08`), and visual rendering was audited statically rather than in a headless browser.

### 3.4 Build, TypeScript, Automated Tests & Demo Data Verification
- **TypeScript & Build Fixes Applied During Audit:** Fixed 6 TypeScript errors caught by `lint_applet` (`tsc --noEmit`), including a real runtime bug where `startupBootstrap.ts`, `provisioningService.ts`, and `phase5aProvisioning.test.ts` read non-existent `status.storedSecretsCount` instead of `status.totalSecrets`. Both `compile_applet` and `lint_applet` now pass cleanly (exit `0`).
- **Automated Regression Results:** `52/52` tests PASS across 9 modern unit/architecture suites; `3` legacy pre-hardening suites fail due to removed hardcoded credentials (`DEF-15`); `6` SQL Server tests are skipped (infrastructure-blocked, no live SQL Server).
- **Controlled Demo Generator:** Implemented in `server/demo/demoDataGenerator.ts` + Admin-only `server/routes/demoRoutes.ts` (dev-only unless `INDOZUKI_ENABLE_DEMO_GENERATOR=true`). Verified idempotent across double execution (`IDEMPOTENCY_DIFFS: NONE`), `PRAGMA integrity_check = ok`, `FK_VIOLATIONS = 0`, 550 assets, 12 users (1 preserved `admin` + 11 `demo.*`), and backed up to `data/backups/demo-env-backup-20261126.db`.

---

## 4. Phased Remediation Summary

1. **Wave 1 — Security & Production Blockers (Mandatory Before Go-Live):** Eliminate `DEF-01` through `DEF-08` (remove legacy auth bypass, enforce lockout & session timeouts, redact session tokens, replace/upgrade `xlsx`, fix `.tar.gz` backup restore, fix multi-book unique constraint, ship React Phase 5A Setup/Recovery UI).
2. **Wave 2 — Governance, RBAC, UX Polish & Test Isolation:** Separate ITAM/EAM RBAC permissions (`DEF-09`), enforce password policy on update (`DEF-10`), fix Admin default `company_id` (`DEF-11`), add rate limiting & security headers (`DEF-12`), complete AssetPlus rebranding (`DEF-13`) and dark-mode parity (`DEF-14`), isolate the 3 legacy test suites (`DEF-15`).
3. **Wave 3 — Live SQL Server Verification & Enterprise Integrations:** Execute SQL Server integration & migration suites against a real SQL Server staging host, add live SMTP/Graph mail delivery (`DEF-17`), refine IT Tax block opening WDV (`DEF-16`), and add Playwright UI smoke tests.
4. **Wave 4 — Operational Vault Recovery & Production Cutover:** Execute formal recovery decision for the locked secret vault, validate Windows DPAPI / IIS deployment checklist (`ASSETPLUS_DEPLOYMENT_READINESS.md`), and obtain final Go-Live sign-off.
