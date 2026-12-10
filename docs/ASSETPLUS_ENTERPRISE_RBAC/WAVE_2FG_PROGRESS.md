# AssetPlus Enterprise Edition — Wave 2F/2G Verification & Acceptance Progress

**Date:** 29 November 2026  
**Programme:** Wave 2F/2G Consolidated Verification, Demo Generation, Secure Backup & Final Acceptance  

## Execution Batch Log

- **Batch 1 (Completed):**
  - Created consistent pre-Wave-2F/2G SQLite backup at `recovery-checkpoints/db-backup-20261129-pre-wave2fg.sqlite` (`PRAGMA integrity_check = ok`, `0` FK violations).
  - Preserved operational database `data/inasset.db` (`admin` account, migrations through `2026.11.008`, vault & encryption keys untouched).
  - Adapted `server/demo/demoDataGenerator.ts` (v2.0.0-rbac) to Wave 2 Enterprise RBAC:
    - All 13 enterprise demo personas receive normalized `rbac_user_role_assignments` across `COMPANY`, `SITE`, `SELF` (`EMPLOYEE_CUSTODIAN`), and multi-company anti-mixing (`demo.multicompany`) scopes via idempotent `assignRoleToUserInTx`.
    - Primary statutory financial books (`MFG-STAT`, `TECH-STAT`) set `is_primary = 1`.
    - Added optional test-safe path overrides (`manifestPath`, `credentialsHandoffPath`, `docsDir`) and `clearAuthorizationCache()` on commit.
  - Hardened `src/lib/rbacClient.ts` so `hasPermission(..., 'workflow.override.execute')` requires explicit permission grant rather than implicit `isGlobalAdmin` shortcut.
- **Batch 2 (Completed):**
  - Created and executed consolidated Wave 2F/2G + startup-remediation acceptance test suite `server/wave2fgAcceptance.test.ts`: **4 / 4 passed** in isolated `os.tmpdir()` databases covering dev/prod static blocking & CSP isolation, company-less startup, login/refresh/logout & expired sessions, unassigned user deny-by-default, `fetchJson` timeout/retry/abort/race-safe-401, demo generator v2.0.0-rbac (2 companies, 550 assets, 13 RBAC personas, idempotency), company/site/custodian isolation, multi-company anti-mixing, privilege escalation blocking, Maker-Checker on FY close, workflow delegation lifecycle, RBAC admin APIs, and full backup generation + SHA-256 verified authorized download.
- **Batch 3 (Completed):**
  - Executed consolidated Wave 1 + Wave 2 regression testing across all **14 / 14** isolated automated test suites (**70 / 70 tests passing**):
    - `server/wave1aSecurity.test.ts` (3/3), `server/wave1b1Remediation.test.ts` (8/8), `server/wave1b1cClosureAcceptance.test.ts` (5/5), `server/wave1RemainingBatch1.test.ts` (1/1), `server/wave1RemainingBatches3To6.test.ts` (4/4), `server/wave1d1eVerification.test.ts` (4/4), `server/wave2EnterpriseRbac.test.ts` (7/7), `server/wave2fgAcceptance.test.ts` (4/4), `server/dbMigration.test.ts` (13/13), `server/depreciationEngine.segmented.test.ts` (1/1), `server/valuationService.test.ts` (1/1), `server/secretManagement.test.ts` (8/8), `server/phase4StartupDecoupling.test.ts` (5/5), `server/phase5aProvisioning.test.ts` (6/6).
  - Caught and remediated **4 real Wave 2 integration defects**:
    1. `server/rbac/rbacSeedAndMigration.ts` & `server/routes/authRoutes.ts`: Conservative legacy role migration now respects `app_access_json` so ITAM-only / EAM-only `AssetManager` accounts map to `IT_ASSET_MANAGER` / `MAINTENANCE_MANAGER` (and portal-only `Viewer` maps to `EMPLOYEE_CUSTODIAN`) instead of widening privileges.
    2. `server/rbac/roleTemplates.ts`: Granted `reports.audit_pack.read` to `IT_ASSET_MANAGER` for domain-scoped audit pack preview.
    3. `server/services/backupRestoreService.ts`: Staged upgrade of pre-Wave-2 backups through `2026.11.008` now calls `ensureEnterpriseRbacSeeded(stagedProvider)` before commit, and both `restoreBackup` and `recoverInterruptedRestore` call `clearAuthorizationCache()` in `finally` to prevent post-restore admin lockout or stale permission caching.
    4. `server/routes/documentRoutes.ts` & `server/rbac/routeAuthorizationRegistry.ts`: Enforced asset domain isolation (`ITAM` vs `EAM`), site-level scope (`site_id`), and strict custodian self-ownership (`assets.self.read` checked before general `documents.read + assets.read`) on document upload/download.
- **Batch 4 (Completed):**
  - Generated operational 2-company (`APEX-MFG`, `APEX-TECH`), 550-asset, 13-persona Enterprise RBAC demo environment in `data/inasset.db` (total `14` active users, `15` active RBAC assignments, `50/50` verified document attachments, `PRAGMA integrity_check = ok`, `0` FK violations, `admin` & all `8` migrations through `2026.11.008` byte-identical, `data/.demo-credentials.local.json` mode `0600`).
  - Restarted live dev server on port 3000 and verified live `/api/health`, SPA shell, `/src/main.tsx`, `404` blocking of all restricted static paths (`/.env`, `/data/*`, `/docs/*`, `/recovery-checkpoints/*`), and live persona isolation (`demo.companyadmin`, `demo.multicompany`, `demo.siteadmin` = 74 site-1 assets, `demo.employee` = 7 self-owned assets, logout revocation -> `401`).
  - Created and deep-verified operational full backup archive `data/backups/AssetPlus_Wave2FG_Operational_Full_2026-11-29.inasset-backup` (`310,848` bytes, SHA-256 `2e3cc74d72aa4f6aad3cf2d8109f0453f7dcaa481546956519b43f9002ba2a27`, manifest v2, `dbIntegrityOk: true`, `0` FK violations, `50` staged documents, zero sensitive files in `public/` or `dist/`).
- **Batch 5 (Completed):**
  - Final `compile_applet` and `lint_applet` verification gate clean (`0` errors).
  - Published `docs/ASSETPLUS_ENTERPRISE_RBAC/WAVE_2FG_FINAL_ACCEPTANCE_REPORT.md` and updated `WAVE_2_PROGRESS.md`.
  - **Status: WAVE 2F/2G ACCEPTED & COMPLETE — STOPPED PRIOR TO WAVE 3.**
