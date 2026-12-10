# AssetPlus Enterprise Edition — Updated Defect Status Register (Post Wave 1B/1C Closure)

**Application:** AssetPlus Enterprise Edition (Standalone)  
**Date:** 2026-11-27  
**Baseline:** Complete Application Audit (2026-11-26) + Independent Source Review (2026-11-27)

---

## 1. Wave 1A, Wave 1B, and Wave 1C Closed Defects

| Defect ID | Severity | Wave | Summary | Status | Verification Evidence |
|---|---|---|---|---|---|
| **DEF-01** | P0 | Wave 1A | Hardcoded/legacy weak password verification (`pbkdf2_test_hash` / plaintext fallback) | **CLOSED** | `wave1aSecurity.test.ts` (Tests 1, 3) + `DEF-05` legacy restore quarantine (`wave1b1cClosureAcceptance.test.ts` Test 5D) |
| **DEF-02** | P0 | Wave 1A | Unauthenticated / weak-auth administrative & operational routes | **CLOSED** | `wave1aSecurity.test.ts` (Test 3) |
| **DEF-03** | P0 | Wave 1A | Plaintext session tokens in `user_sessions` (migration `2026.11.004`) | **CLOSED** | `wave1aSecurity.test.ts` (Tests 2, 3) + restore session wipe |
| **DEF-04** | P1 | Wave 1B.2 (Closed in 1B/1C) | Vulnerable `xlsx@0.18.5` dependency & spreadsheet parsing/export hardening | **CLOSED** | Replaced with `exceljs`; zero `xlsx` refs; 0 high/critical `bun audit` advisories; zip-bomb + formula/precision/leading-zero + 5,000-row + 14 HTTP `.xlsx` exports verified (`wave1b1Remediation.test.ts` Test 5, `wave1b1cClosureAcceptance.test.ts` Test 3) |
| **DEF-05** | P0 (Elevated) | Wave 1B.1 (Hardened in 1B/1C) | Unsafe table-deletion database restore, swallowed errors, FK disablement, preserved sessions, false `success: true` | **CLOSED** | Staged validation, manifest v2 `db_sha256`, tar-slip/symlink rejection, `VACUUM INTO` safety snapshot, transactional apply + rollback, mandatory session invalidation, older DB upgrade (`2026.11.003`->`2026.11.005`), legacy credential quarantine, scheduler pause/resume, crash marker (`wave1b1Remediation.test.ts` Tests 1–4, `wave1b1cClosureAcceptance.test.ts` Test 5) |
| **DEF-06** | P1 | Wave 1C (Closed in 1B/1C) | `asset_financial_profiles` `UNIQUE(asset_id, profile_revision)` blocked multi-book profiles; runtime valuation/close/register routes merged books or risked duplicate rows | **CLOSED (Schema + Core Multi-Book Backend APIs)** | Migration `2026.11.005` (`UNIQUE(asset_id, financial_book_id, profile_revision)`) + `PRIMARY_BOOK_PROFILE_JOIN_SQL` + book-isolated `valuationService.ts`, `financialRoutes.ts`, `yearCloseRoutes.ts` (`wave1b1Remediation.test.ts` Test 6, `wave1b1cClosureAcceptance.test.ts` Tests 1–2, `closeIntegrity.test.ts` 15/15). *Residual UI/single-book workflows (`asset_disposals`, Indian Tax Block report, frontend book selector) explicitly documented.* |
| **DEF-07** | P1 | Wave 1A | Missing rate limiting / lockout & security headers | **CLOSED** | `wave1aSecurity.test.ts` (Test 3) |
| **DEF-09** | P1 | Wave 1A + 1B.1 | Cross-domain (ITAM/EAM) and cross-company report/governance leakage | **CLOSED** | Unfiltered domain reports & governance audit packs/clearance certificates strictly enforce domain & company scoping (`wave1aSecurity.test.ts`, `wave1b1Remediation.test.ts` Test 7, `wave1b1cClosureAcceptance.test.ts` Test 4) |
| **DEF-10** | P1 | Wave 1A | Audit logging & security event coverage gaps | **CLOSED** | `wave1aSecurity.test.ts` (Test 3) |
| **DEF-11** | P1 | Wave 1A | Error leakage & unsafe static/cookie configuration | **CLOSED** | `wave1aSecurity.test.ts` (Test 3) |
| **DEF-12** | P1 | Wave 1A | Formula injection in CSV/spreadsheet exports | **CLOSED** | Neutralized across CSV & ExcelJS exports while preserving negative numbers (`wave1aSecurity.test.ts`, `wave1b1cClosureAcceptance.test.ts` Test 3B) |
| **NEW-01** | P1 | Wave 1B.1 | Obsolete 12 Nov 2026 `inasset-iis-publish.tar.gz` pre-Wave-1A package in root | **CLOSED (Quarantined)** | Moved to `archive/obsolete-packages/inasset-iis-publish.tar.gz` with `OBSOLETE_DO_NOT_DEPLOY.md`; fresh production packaging tracked as deferred workstream (`wave1b1Remediation.test.ts` Test 8, `wave1b1cClosureAcceptance.test.ts` Test 4) |
| **NEW-02** | P1 | Wave 1B.1 | Internal engineering prompts, ZIPs & screenshots served under `public/assets/aistudio/` | **CLOSED** | Relocated to `docs/internal-engineering-archive/`; static middleware blocks restricted paths/extensions; `dist/` verified clean; legitimate branding assets preserved (`wave1b1Remediation.test.ts` Test 8, `wave1b1cClosureAcceptance.test.ts` Test 4) |

---

## 2. Deferred / Outstanding Workstreams (Explicitly Out of Wave 1B/1C Scope)

| Item | Priority | Target Wave / Stream | Current Status |
|---|---|---|---|
| **Enterprise RBAC Enforcement & Permission Matrix (`DEF-08` / Wave 2 RBAC)** | P1 | Wave 2 | **OPEN (Deferred)** — Not started in Wave 1B/1C per scope boundary |
| **Enterprise IdP / SSO Authentication (OIDC / SAML / AD)** | P1 | Wave 2 | **OPEN (Deferred)** — Local `scrypt$` auth hardened; IdP integration deferred |
| **Phase 5B First-Run Provisioning & Recovery UI** | P1 | Phase 5B | **OPEN (Deferred)** — Backend Phase 5A guardrails verified (6/6 passing) |
| **Live Microsoft SQL Server Integration & Migration Verification** | P1 | Infrastructure / Release Gate | **BLOCKED (Infrastructure)** — 2 live MSSQL test suites (6 tests) skipped in container due to missing live SQL Server (`MSSQL_TEST_SERVER`, `MSSQL_TEST_USER`, `MSSQL_TEST_PASSWORD`) |
| **Fresh Production Deployment Packaging (Windows IIS / Linux)** | P1 | Release Packaging | **OPEN (Deferred)** — Obsolete 12 Nov 2026 package quarantined; fresh post-remediation packaging required before go-live |
| **Multi-Book Frontend UI Selector & Single-Book Financial Extensions** | P2 | Future Financial Enhancement | **OPEN (Documented Limitation)** — Frontend book picker, multi-book `asset_disposals` ledger, and Indian Income Tax block-vs-book reconciliation |
| **Transitive Moderate Advisory (`exceljs > uuid@8.3.2`)** | P3 (Moderate) | Dependency Hygiene | **MONITORED** — 0 High / 0 Critical advisories; upstream `exceljs` transitive dependency |
