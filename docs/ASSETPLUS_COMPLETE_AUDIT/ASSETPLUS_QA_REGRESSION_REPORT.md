# AssetPlus Enterprise Edition — QA & Automated Regression Test Report

**Audit Date:** 2026-11-26  
**Target Build:** AssetPlus Enterprise Edition (React 19 + Vite 6 + Express 4 + TypeScript 5.8 + Dual SQLite/SQL Server Provider)  
**Test Execution Environment:** Containerized Linux runtime (`bun` / `tsx`, Node.js test runner), SQLite WAL operational database preserved untouched; isolated functional/security HTTP tests executed against a temporary copy of `data/backups/demo-env-backup-20261126.db`.

---

## 1. Executive QA Verdict

| Verification Gate | Result | Summary |
| :--- | :--- | :--- |
| **Production Build (`compile_applet` / `vite build`)** | **PASS (Exit 0)** | Clean frontend bundle and TypeScript compilation after resolving 6 strict TypeScript issues (including latent `SecretManagementStatus.totalSecrets` bug). |
| **Static Type Check (`lint_applet` / `tsc --noEmit`)** | **PASS (Exit 0)** | Zero TypeScript errors across client, server, provisioning, secret management, and demo generator modules. |
| **Core Unit & Architecture Suites (9 active files)** | **52 / 52 PASS** | 100% pass rate across Phase 3, Phase 4, Phase 5A provisioning, migrations, secret vault, depreciation math, and valuation suites. |
| **Isolated Live HTTP Functional, RBAC & Tenant E2E** | **88 / 88 PASS** | 11/11 demo logins, 46/46 domain GET endpoints, 18/18 cross-company isolation checks, 6/6 unauth rejections, 5/5 backup/demo admin controls, 2+ write/Maker-Checker/logout checks. |
| **Demo Data Idempotency & Integrity** | **PASS** | Dual-run idempotency diff = `NONE`; `PRAGMA integrity_check = ok`; `PRAGMA foreign_key_check = 0`; `admin` + vault cryptographic checksums unchanged. |
| **Dependency Security Audit (`bun audit`)** | **FAIL (2 HIGH)** | Direct dependency `xlsx@0.18.5` carries 2 HIGH advisories (`GHSA-4r6h-8v6p-xvw6` Prototype Pollution, `GHSA-5pgg-2g8v-p4x9` ReDoS). |
| **Legacy Pre-Existing Integration Suites (3 files)** | **3 / 3 FAIL (`DEF-15`)** | `closeIntegrity.test.ts`, `consumerIntegration.test.ts`, `profileRevisionApi.test.ts` fail trying to log into the live DB with removed legacy hardcoded passwords (`admin`, `finance_maker`). |
| **SQL Server Integration Suites (2 files)** | **6 SKIPPED (Infra-Blocked)** | `mssqlIntegration.test.ts` (5 tests) and `dbMigration.mssql.test.ts` (1 test) skipped because no live SQL Server instance is provisioned in this container. |
| **Headless Browser / Visual UI E2E** | **NOT EXECUTED** | No Playwright/Cypress runner executed against a live browser viewport; all 29 UI screens were audited via static code/route/theme inspection. |

---

## 2. Build, Typecheck & Dependency Audit Evidence

| Command / Tool | Exit Code | Outcome | Key Findings |
| :--- | :---: | :---: | :--- |
| `compile_applet` (`vite build`) | `0` | **PASS** | Production client bundle compiled cleanly. |
| `lint_applet` (`tsc --noEmit`) | `0` | **PASS** | Initially reported 6 TypeScript errors (`SqlParam[]` in `demoDataGenerator.ts`, literal union cast in `installationLifecycle.ts`, and `storedSecretsCount` vs `totalSecrets` in `startupBootstrap.ts`, `provisioningService.ts`, `phase5aProvisioning.test.ts`). All 6 were fixed and re-verified to exit `0`. |
| `bun audit` | `1` | **2 HIGH CVEs** | `xlsx@0.18.5`: (1) Prototype Pollution (`<0.19.3`, `GHSA-4r6h-8v6p-xvw6`), (2) Regular Expression Denial of Service (`<0.20.2`, `GHSA-5pgg-2g8v-p4x9`). Tracked as `DEF-04`. Zero other advisories across the dependency tree. |

---

## 3. Complete Automated Test Suite Matrix (All 14 Test Files)

Every test file in `/server/*.test.ts` was executed with bounded timeouts and exact exit-code/duration capture:

| # | Test Suite File | Command Executed | Exit Code | Duration | Passed | Failed | Skipped | Status & Notes |
| :-: | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| 1 | `server/phase5aProvisioning.test.ts` | `timeout 30 npx tsx --test server/phase5aProvisioning.test.ts` | `0` | `4,293 ms` | 6 | 0 | 0 | **PASS** — Lifecycle state machine, disposable dev vs enterprise mode, missing DB block, locked vault block, single-use credential consumption, atomic setup/recovery. Re-verified after `totalSecrets` fix. |
| 2 | `server/phase3ProviderParity.test.ts` | `npx tsx --test server/phase3ProviderParity.test.ts` | `0` | `15,106 ms` | 10 | 0 | 0 | **PASS** — SQLite provider parity, transactions, parameter binding, schema helpers. |
| 3 | `server/phase3Recovery.test.ts` | `npx tsx --test server/phase3Recovery.test.ts` | `0` | `1,990 ms` | 4 | 0 | 0 | **PASS** — Recovery and backup verification paths. |
| 4 | `server/phase4LazyProvider.test.ts` | `npx tsx --test server/phase4LazyProvider.test.ts` | `0` | `5,444 ms` | 4 | 0 | 0 | **PASS** — Lazy provider resolution and lifecycle decoupling. |
| 5 | `server/phase4StartupDecoupling.test.ts` | `npx tsx --test server/phase4StartupDecoupling.test.ts` | `0` | `6,934 ms` | 5 | 0 | 0 | **PASS** — Startup bootstrap, degraded/recovery gating (`503`), health endpoints. *(Note: must execute without `INASSET_SKIP_AUTO_START=true` in env so spawned child server binds normally.)* |
| 6 | `server/dbMigration.test.ts` | `npx tsx --test server/dbMigration.test.ts` | `0` | `3,240 ms` | 13 | 0 | 0 | **PASS** — Migration ordering, SHA-256 checksum enforcement, idempotency, failure rollback. |
| 7 | `server/secretManagement.test.ts` | `npx tsx --test server/secretManagement.test.ts` | `0` | `1,567 ms` | 8 | 0 | 0 | **PASS** — AES-256-GCM envelope encryption, AAD tamper detection, DEK/RMK rotation, encrypted recovery bundle validation, fail-closed locked vault behavior. |
| 8 | `server/valuationService.test.ts` | `npx tsx --test server/valuationService.test.ts` | `0` | `27,335 ms` | 1 | 0 | 0 | **PASS** — Enterprise valuation engine accuracy across asset profiles and books. |
| 9 | `server/depreciationEngine.segmented.test.ts` | `npx tsx --test server/depreciationEngine.segmented.test.ts` | `0` | `904 ms` | 1 | 0 | 0 | **PASS** — Segmented SLM/WDV/DDB/SYD/UOP depreciation math, mid-year revisions, residual floors. |
| 10 | `server/mssqlIntegration.test.ts` | `npx tsx --test server/mssqlIntegration.test.ts` | `0` | `1,828 ms` | 0 | 0 | 5 | **INFRASTRUCTURE-BLOCKED (SKIPPED)** — No reachable SQL Server instance (`SQLSERVER_TEST_HOST` unset). **Not claimed as passing.** |
| 11 | `server/dbMigration.mssql.test.ts` | `npx tsx --test server/dbMigration.mssql.test.ts` | `0` | `1,833 ms` | 0 | 0 | 1 | **INFRASTRUCTURE-BLOCKED (SKIPPED)** — No reachable SQL Server instance. **Not claimed as passing.** |
| 12 | `server/closeIntegrity.test.ts` | `npx tsx --test server/closeIntegrity.test.ts` | `1` | `2,950 ms` | 0 | 1 | 0 | **FAIL (`DEF-15`)** — `Login failed for admin`: legacy test connects to live DB with removed legacy hardcoded password instead of provisioning an isolated temporary DB. |
| 13 | `server/consumerIntegration.test.ts` | `npx tsx --test server/consumerIntegration.test.ts` | `1` | `2,760 ms` | 0 | 1 | 0 | **FAIL (`DEF-15`)** — `Login failed for finance_maker`: expects removed legacy `db.ts` fixture user against live DB. |
| 14 | `server/profileRevisionApi.test.ts` | `npx tsx --test server/profileRevisionApi.test.ts` | `1` | `2,917 ms` | 0 | 1 | 0 | **FAIL (`DEF-15`)** — `Login failed for finance_maker`: expects removed legacy `db.ts` fixture user against live DB. |

**Aggregate Automated Test Totals:**
- **52 Passed** (across 9 isolated/modern test suites)
- **3 Failed** (3 legacy pre-hardening suites broken by removal of hardcoded demo passwords — `DEF-15`)
- **6 Skipped / Infrastructure-Blocked** (2 SQL Server suites awaiting live SQL Server host)

---

## 4. Isolated End-to-End HTTP Functional, RBAC & Security Harness Results

An isolated Express instance was booted on an ephemeral local port against a temporary copy of `data/backups/demo-env-backup-20261126.db` (zero writes to operational `data/inasset.db`):

| Test Category | Verified Checks | Result | Notable Evidence |
| :--- | :---: | :---: | :--- |
| Unauthenticated API Protection | 6 / 6 | **PASS** | All protected endpoints (`/api/assets`, `/api/financials/summary`, `/api/admin/backups`, `/api/admin/sessions`, `/api/itam/licenses`, `/api/eam/work-orders`) return HTTP `401`. |
| Demo Account Authentication & `/api/auth/me` | 11 / 11 | **PASS** | Every synthetic `demo.*` account authenticates cleanly via `POST /api/auth/login` (salted `scrypt`) and returns accurate role, `company_id`, and `app_access` scopes. |
| Domain GET Coverage across All Modules | 46 / 46 | **PASS** | Core Assets, Master Data, Catalog, ITAM, EAM, Contracts, Financials, Depreciation, Close, Disposals, Buyback, Verification, Alerts, Budgets, Reports, Employee Portal all return HTTP `200` with populated demo data. |
| Multi-Company Tenant Isolation (`APEX-MFG` vs `APEX-TECH`) | 18 / 18 | **PASS** | Company-scoped users requesting cross-company asset IDs, work orders, licenses, or company filters receive HTTP `403` with **0 cross-tenant leaks**. |
| Backup Integrity & Admin-Only Download | 5 / 5 | **PASS** | Verify endpoint returns `200 (valid: true)`; Admin download returns `200`; Unauth returns `401`; Viewer returns `403`; Admin demo status returns `200`. |
| Live Write, Math & Maker-Checker Separation | 6 / 6 | **PASS** | Created EAM asset (`201`); verified `AccumDep + NBV === AcquisitionCost` exact; Maker submitted financial approval (`200`); Maker self-approval blocked (`403`); Independent Checker (`demo.approver`) approved (`200`); Logout revoked session immediately (`401`). |
| Live Security Policy Probes (Empirical Defects) | 3 / 3 confirmed | **DEFECTS CONFIRMED** | Confirmed empirically: (1) Account lockout NOT enforced (`DEF-02`: 6 failed attempts followed by valid login returned `200`), (2) `GET /api/admin/sessions` leaks raw `session_token` (`DEF-03`), (3) `operations` entitlement grants `demo.itmanager` read access to `/api/eam/work-orders` (`DEF-09`). |

---

## 5. Regression Remediation Priorities

1. **Migrate the 3 Legacy Integration Suites (`DEF-15`):** Update `closeIntegrity.test.ts`, `consumerIntegration.test.ts`, and `profileRevisionApi.test.ts` to spin up isolated temporary SQLite databases with ephemeral test users (matching the `phase5aProvisioning.test.ts` pattern) so they never touch operational `data/inasset.db` or depend on hardcoded passwords.
2. **Add Security Regression Tests alongside P0/P1 Fixes:** Add automated tests verifying removal of the `pbkdf2_test_hash` bypass (`DEF-01`), lockout enforcement (`DEF-02`), session token redaction (`DEF-03`), session timeout enforcement (`DEF-07`), and `.tar.gz` backup restore (`DEF-05`).
3. **Provision CI SQL Server Target:** Run `mssqlIntegration.test.ts` and `dbMigration.mssql.test.ts` against a real SQL Server container/staging instance before authorizing any SQL Server production deployment.
4. **Add Headless Browser Smoke Suite:** Introduce a minimal Playwright smoke check covering Login, Dashboard, Asset Detail, Financial Depreciation, and Dark Mode rendering across all 29 screens.
