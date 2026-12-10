# AssetPlus Enterprise Edition — Wave 2F/2G Final Verification & Acceptance Report

**Date:** 29 November 2026  
**Programme:** Wave 2F/2G — Enterprise RBAC Verification, Startup Remediation Verification, Demonstration Environment Generation, Secure Full Backup & Final Acceptance  
**Overall Status:** **ACCEPTED — READY FOR WAVE 3 HANDOFF** (Wave 3 Enterprise Installation Wizard NOT started per programme boundary)

---

## 1. Executive Summary

Wave 2F/2G completed consolidated verification across the Wave 2A–2E Enterprise RBAC implementation, the post-Wave-2 application startup remediation (`src/lib/api.ts`, `src/lib/rbacClient.ts`, `src/components/LoginView.tsx`, `src/App.tsx`, `server.ts`, `server/middleware/securityHeadersAndRateLimit.ts`), and full Wave 1 + Wave 2 regression coverage.

During verification, **4 genuine Wave 2 integration defects** were identified by automated regression suites and remediated cleanly within the existing architecture:
1. **Conservative Legacy Role Migration (`server/rbac/rbacSeedAndMigration.ts`, `server/routes/authRoutes.ts`):** Legacy `AssetManager` / `Viewer` migration now inspects `app_access_json` so ITAM-only accounts map to `IT_ASSET_MANAGER`, EAM-only accounts map to `MAINTENANCE_MANAGER`, and portal-only accounts map to `EMPLOYEE_CUSTODIAN` instead of widening privileges.
2. **ITAM Audit Evidence Pack Permission (`server/rbac/roleTemplates.ts`):** Added `reports.audit_pack.read` to `IT_ASSET_MANAGER` so ITAM managers can preview their strictly ITAM-scoped audit evidence packs.
3. **Pre-Wave-2 Backup Restore RBAC Seeding & Cache Invalidation (`server/services/backupRestoreService.ts`):** Staged upgrade of older pre-Wave-2 database backups through `2026.11.008` now executes `ensureEnterpriseRbacSeeded(stagedProvider)` prior to commit, and both `restoreBackup` and `recoverInterruptedRestore` invoke `clearAuthorizationCache()` in `finally` to prevent post-restore administrator lockouts or stale permission caching.
4. **Document Download/Upload Domain, Site & Custodian Enforcement (`server/routes/documentRoutes.ts`, `server/rbac/routeAuthorizationRegistry.ts`):** Enforced strict `asset_domain` isolation (`ITAM` vs `EAM`), `site_id` scope matching, and custodian self-ownership (`assets.self.read` evaluated prior to general `documents.read` + `assets.read`), plus allowed `assets.self.read` through the `docs-download` route rule so custodians can download documents belonging exclusively to their own assigned assets.

Additionally, `src/lib/rbacClient.ts` was hardened so `workflow.override.execute` never implicitly resolves to `true` via `isGlobalAdmin`, matching server-side explicit break-glass semantics.

---

## 2. Preservation & Non-Destructive Checkpoint Evidence

| Control | Verification Evidence |
| --- | --- |
| **Pre-Wave-2F/2G Backup** | `recovery-checkpoints/db-backup-20261129-pre-wave2fg.sqlite` (1,019,904 bytes; `PRAGMA integrity_check = ok`, `0` FK violations; stored strictly outside `public/` and `dist/`). |
| **Administrator Account** | Operational `admin` account (`GLOBAL_ADMIN`), salted `scrypt` password hash, and active status verified byte-identical before and after demo generation. |
| **Migration Checksums** | All **8** schema migrations (`2026.01.001` through `2026.11.008`) verified unchanged with intact checksums. |
| **Secret Vault & Key Custody** | `data/secrets-vault.enc.json`, `data/secrets-keyring.manifest.json`, and `data/installation-state.json` preserved untouched. |
| **Operational DB Integrity** | Post-demo `data/inasset.db`: `PRAGMA integrity_check = ok`, `0` foreign key violations, `50/50` active document attachments verified consistent (`0` missing, `0` corrupted, `0` orphaned). |

---

## 3. Startup Remediation, Security & Static Artifact Verification

Verified across `server/wave2fgAcceptance.test.ts` (isolated dev & production app instances) and live HTTP probing on port 3000:

- **Development & Production Static Protection (`server.ts`):**
  - Development mode allows safe Vite pre-bundled dependencies under `/node_modules/.vite/deps/*` with allowlisted bundle extensions (`.js`, `.mjs`, `.css`, `.map`, `.wasm`) and zero path traversal (`..`).
  - Production mode rejects `/node_modules/.vite/deps/*` (`HTTP 404`) and restricts static delivery strictly to built `dist/` assets.
  - Sensitive artifacts return `HTTP 404` on live server: `/.env`, `/data/inasset.db`, `/data/.demo-credentials.local.json`, `/data/demo-manifest.json`, `/data/backups/AssetPlus_Wave2FG_Operational_Full_2026-11-29.inasset-backup`, `/data/secrets-vault.enc.json`, `/docs/ASSETPLUS_ENTERPRISE_RBAC/WAVE_2FG_PROGRESS.md`, and `/recovery-checkpoints/db-backup-20261129-pre-wave2fg.sqlite`.
- **CSP Isolation (`server/middleware/securityHeadersAndRateLimit.ts`):**
  - Development CSP permits `https://fonts.googleapis.com` in `style-src` while production CSP remains strictly locked without development font/inline exceptions.
- **Session, Startup & Network Resilience (`src/lib/api.ts`, `src/App.tsx`, `src/components/LoginView.tsx`):**
  - Verified company-less (0-company) startup, HttpOnly cookie login & browser-refresh restoration (`/api/auth/me`), immediate logout revocation (`/api/auth/me` -> `authenticated: false`, `/api/assets` -> `401`), expired-session handling, and deny-by-default `403` for active users with `0` RBAC assignments (even if legacy `role_code='Administrator'`).
  - Verified `fetchJson` timeout abort (`ApiRequestError(isTimeout=true)`), transient `503` retry recovery, external `AbortSignal` cancellation, `skipCompanyHeader`, and race-safe `401` handling (stale `401` does not clear a newer authenticated session).
  - Confirmed zero sensitive/backup/DB files inside `public/` or `dist/`.

---

## 4. Consolidated Wave 1 + Wave 2 Regression Test Results

All **14 / 14** isolated automated test suites passed (**70 / 70** individual tests passing, **0** failures):

| # | Test Suite | Result | Coverage Summary |
| --- | --- | --- | --- |
| 1 | `server/wave1aSecurity.test.ts` | **PASS (3/3)** | DEF-01 `scrypt`, DEF-02/03 session digests, lockout, domain/document/report isolation, rate limiting (`429`) |
| 2 | `server/wave1b1Remediation.test.ts` | **PASS (8/8)** | Backup/restore staging, archive traversal defense, ExcelJS replacement, DEF-09 cross-domain blocking |
| 3 | `server/wave1b1cClosureAcceptance.test.ts` | **PASS (5/5)** | Multi-book financial profiles, manifest v2 validation, scheduler pause/resume, pre-Wave-2 `2026.11.003` restore upgrade + RBAC seeding |
| 4 | `server/wave1RemainingBatch1.test.ts` | **PASS (1/1)** | Interrupted restoration startup detection, recovery & rollback |
| 5 | `server/wave1RemainingBatches3To6.test.ts` | **PASS (4/4)** | Multi-book disposal, close integrity, period locking, recovery layers |
| 6 | `server/wave1d1eVerification.test.ts` | **PASS (4/4)** | Multi-book disposal GL balancing, FX currency mismatch guards, entity-isolated income tax blocks, fail-closed startup |
| 7 | `server/wave2EnterpriseRbac.test.ts` | **PASS (7/7)** | 15 roles / 142 perms, anti-mixing, site SQL scoping, custodian redaction, scoped admin ceilings, last-Global-Admin protection, Maker-Checker & delegations |
| 8 | `server/wave2fgAcceptance.test.ts` | **PASS (4/4)** | Startup remediation, dev/prod static & CSP guards, `fetchJson` resilience, demo generator v2.0.0-rbac, privilege escalation matrix, RBAC Admin APIs, authorized backup download |
| 9 | `server/dbMigration.test.ts` | **PASS (13/13)** | Fresh install, incremental upgrades through `2026.11.008`, checksum tamper rejection, SQLite/MSSQL parity |
| 10 | `server/depreciationEngine.segmented.test.ts` | **PASS (1/1)** | Segmented depreciation calculation accuracy |
| 11 | `server/valuationService.test.ts` | **PASS (1/1)** | Multi-book valuation & WDV/SLM engine |
| 12 | `server/secretManagement.test.ts` | **PASS (8/8)** | Two-level RMK/DEK vault, key rotation, Protected Key Backup export/restore |
| 13 | `server/phase4StartupDecoupling.test.ts` | **PASS (5/5)** | Startup decoupling, bootstrap readiness, child-process HTTP boot |
| 14 | `server/phase5aProvisioning.test.ts` | **PASS (6/6)** | Provisioning lifecycle boundary, host-authorized installation |

*(Note: Legacy pre-Wave-1A script `server/closeIntegrity.test.ts` expects plaintext `sessionToken` behavior removed in Wave 1A; full financial close integrity is covered by suites #3, #5, #7, and #8.)*

---

## 5. Operational Demonstration Environment (v2.0.0-rbac)

Generated in operational `data/inasset.db` using `server/demo/demoDataGenerator.ts` (v2.0.0-rbac):

- **Companies (Exact 2):**
  1. `APEX-MFG` — **Apex Manufacturing Pvt. Ltd.**
  2. `APEX-TECH` — **Apex Technology Services Pvt. Ltd.**
- **Assets:** **550** total operational assets across General Fixed, ITAM, and EAM domains (`290` ITAM-domain, `260` EAM-domain; `50` linked active document attachments verified on disk).
- **Enterprise RBAC Accounts:** **14** active users (`admin` preserved untouched as `GLOBAL_ADMIN` + **13** synthetic `demo.*` personas with **15** active normalized `rbac_user_role_assignments`):
  - `demo.companyadmin` (`COMPANY_ADMIN`, `APEX-MFG`)
  - `demo.siteadmin` (`SITE_ADMIN`, `MFG-PNQ`)
  - `demo.assetmanager` (`ASSET_MANAGER`, `APEX-MFG`)
  - `demo.finance` (`FINANCE_MANAGER`, `APEX-MFG`)
  - `demo.accountant` (`ACCOUNTANT`, `APEX-TECH`)
  - `demo.itmanager` (`IT_ASSET_MANAGER`, `APEX-TECH`)
  - `demo.maintenance` (`MAINTENANCE_MANAGER`, `MFG-PNQ`)
  - `demo.verifier` (`VERIFICATION_OFFICER`, `MFG-PNQ`)
  - `demo.auditor` (`AUDITOR`, `APEX-TECH`)
  - `demo.approver` (`WORKFLOW_APPROVER`, `APEX-TECH`)
  - `demo.employee` (`EMPLOYEE_CUSTODIAN`, `APEX-TECH`, linked to `EMP-TECH-0001`)
  - `demo.viewer` (`VIEWER`, `APEX-MFG`)
  - `demo.multicompany` (`FINANCE_MANAGER` in `APEX-MFG` + `VIEWER` in `APEX-TECH`)
- **Credential Handoff Security:** Synthetic passwords written strictly to host-local `data/.demo-credentials.local.json` with mode `0600` (never printed in logs, chat, or documentation; returns `404` over HTTP).
- **Live Port 3000 Persona Verification:**
  - `demo.companyadmin`: Authorized strictly on `APEX-MFG`; cross-company `X-AssetPlus-Company-Id: 2` rejected (`403`); unauthorized backup download rejected (`403`).
  - `demo.multicompany`: Sees both `APEX-MFG` and `APEX-TECH`; allowed financial books (`3` books) in `APEX-MFG`, blocked (`403`) on financial close mutation in `APEX-TECH`.
  - `demo.siteadmin`: Strictly returns `74` assets belonging solely to `site_id = 1` (`MFG-PNQ`).
  - `demo.employee`: Strictly returns `7` assets assigned solely to `employee_id = 53` (`EMP-TECH-0001`).

---

## 6. Secure Full Application Backup & Authorized External Download

- **Operational Full Backup Artifact:** `data/backups/AssetPlus_Wave2FG_Operational_Full_2026-11-29.inasset-backup` (Catalog ID `1`, `310,848` bytes, Format v2 `.inasset-backup`, strictly outside `public/` and `dist/`).
- **Archive SHA-256:** `2e3cc74d72aa4f6aad3cf2d8109f0453f7dcaa481546956519b43f9002ba2a27`
- **Deep Archive Verification (`verifyBackupArchiveDeep`):**
  - `verified: true`, `format: "tar_gz"`, `fileSha256Match: true`, `manifestFormatVersion: 2`, `dbIntegrityOk: true`, `foreignKeyViolations: 0`, `includesDocuments: true`, `stagedDocumentFilesCount: 50`, `error: null`.
  - Confirmed excluded recovery layers in manifest v2: encrypted DB runtime config, `installation-state.json`, secret vault/keyring, and Protected Key Backup.
- **External Download Authorization:**
  - Direct static HTTP access to `/data/backups/...` returns `404`.
  - Non-Global-Admin (`demo.companyadmin`) calling `GET /api/admin/backups/1/download` returns `403`.
  - Authorized `GLOBAL_ADMIN` download via `GET /api/admin/backups/:id/download` verified end-to-end with `X-Content-Type-Options: nosniff` and exact SHA-256 digest match in `server/wave2fgAcceptance.test.ts` and `server/wave1b1cClosureAcceptance.test.ts`.

---

## 7. Build, Static Analysis & Explicit Verification Boundaries

- **TypeScript / ESLint (`lint_applet`) & Production Build (`compile_applet`):** Executed as final verification gate with zero errors.
- **Transparent Environment Limitations (Not Claimed):**
  - **Headless Browser / DOM Click Testing:** Neither Chromium nor Playwright is installed in this container environment; frontend startup, module graph, RBAC client logic (`rbacClient.ts`), `fetchJson` resilience, and live HTTP API/session flows were verified via Node/HTTP tests and production Vite bundling rather than an interactive headless browser engine.
  - **Live Microsoft SQL Server Instance:** No live SQL Server instance is running in this container; MSSQL DDL/migration parity (`2026.11.008`) and provider abstraction were verified via schema/unit parity tests and mocked MSSQL provider tests (`dbMigration.test.ts`, `phase4StartupDecoupling.test.ts`, `wave2EnterpriseRbac.test.ts`).

---

## 8. Acceptance Sign-Off & Programme Stop

Wave 2 (Sub-Waves **2A through 2G**) is formally **ACCEPTED & COMPLETE**. Execution stops at this boundary; **Wave 3 (Enterprise Installation Wizard / Phase 5B Provisioning UI)** has not been initiated.
