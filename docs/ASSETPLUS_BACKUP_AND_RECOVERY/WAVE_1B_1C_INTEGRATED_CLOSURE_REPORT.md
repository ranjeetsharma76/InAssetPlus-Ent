# AssetPlus Enterprise Edition — Wave 1B / 1C Integrated Remediation Closure Report

**Application:** AssetPlus Enterprise Edition (Standalone)  
**Date:** 2026-11-27  
**Scope Closed:** `DEF-04`, `DEF-05` (P0), `DEF-06`, `DEF-09`, `NEW-01`, `NEW-02`  
**Scope Preserved Untouched (Deferred):** Wave 2 Enterprise RBAC (`DEF-08`), Enterprise IdP/SSO, Phase 5B Provisioning UI, Live SQL Server Verification, Fresh Production Deployment Packaging

---

## 1. Executive Closure Summary

All in-scope remediation items for Wave 1B.1, Wave 1B.2, and Wave 1C have been validated, hardened where runtime gaps were identified, and proven via automated regression testing across **15/15 executable test suites (`0` failures)**, clean TypeScript compilation (`tsc --noEmit` exit `0`), and a clean production build (`npm run build` exit `0`).

Operational data (`data/inasset.db`), the Administrator account (`admin`, salted `scrypt$`), all 5 schema migrations (`2026.01.001`–`2026.11.005`), the Secret Vault (`data/secrets-vault.enc.json` and `data/secrets-keyring.manifest.json`), and `server/demo/demoDataGenerator.ts` were preserved completely untouched throughout closure.

---

## 2. Defect-by-Defect Closure Matrix

| Defect | Priority | Status | Core Remediation & Runtime Fixes | Primary Test Evidence |
|---|---|---|---|---|
| **DEF-05** | P0 | **CLOSED** | Replaced unsafe table-deletion restore with staged validation, manifest v2 (`db_sha256`), tar-slip/symlink blocking, `VACUUM INTO` safety snapshot, maintenance-mode lock (`503`), scheduler pause/resume (`alertEngine`, `reportGovernance`), transactional apply + rollback, mandatory session wipe, older DB upgrade (`2026.11.003`->`2026.11.005`), legacy credential quarantine, and durable `.restore-in-progress.json` crash marker | `wave1b1Remediation.test.ts` (Tests 1–4), `wave1b1cClosureAcceptance.test.ts` (Test 5) |
| **DEF-04** | P1 | **CLOSED** | Replaced `xlsx@0.18.5` with `exceljs`; `0` `xlsx` refs; `0` High/Critical `bun audit` advisories (1 moderate upstream transitive `exceljs > uuid@8.3.2`); hardened uncached formula/error cells; added pure-Node OOXML ZIP bomb decompression guard; verified 5,000-row benchmark, Stage-2 backlog preservation, and all 14 HTTP `.xlsx` exports | `wave1b1Remediation.test.ts` (Test 5), `wave1b1cClosureAcceptance.test.ts` (Test 3) |
| **DEF-06** | P1 | **CLOSED (Schema + Core Multi-Book Backend APIs)** | Verified `2026.11.005` pre-upgrade integrity; fixed cross-book valuation merging in `valuationService.ts`; eliminated Cartesian duplicate rows via ANSI `PRIMARY_BOOK_PROFILE_JOIN_SQL`; added validated `financial_book_id` scoping + `403` tenant isolation across `financialRoutes.ts` and `yearCloseRoutes.ts` (including fixing hardcoded `financial_book_id = 1` in `POST /api/closes`). *Single-book `asset_disposals`, Indian Tax Block report, and frontend book selector documented honestly.* | `wave1b1Remediation.test.ts` (Test 6), `wave1b1cClosureAcceptance.test.ts` (Tests 1–2), `closeIntegrity.test.ts` (15/15) |
| **DEF-09** | P1 | **CLOSED** | Enforced strict ITAM/EAM domain filtering on unfiltered reports & governance audit packs, and strict company isolation on audit packs & employee clearance certificates (`/api/reports/signoff/clearance/:employeeId`) | `wave1aSecurity.test.ts`, `wave1b1Remediation.test.ts` (Test 7), `wave1b1cClosureAcceptance.test.ts` (Test 4) |
| **NEW-01** | P1 | **CLOSED (Quarantined)** | Obsolete 12 Nov 2026 `inasset-iis-publish.tar.gz` removed from root and quarantined under `archive/obsolete-packages/` with `OBSOLETE_DO_NOT_DEPLOY.md`; fresh production packaging recorded as deferred release gate | `wave1b1Remediation.test.ts` (Test 8), `wave1b1cClosureAcceptance.test.ts` (Test 4) |
| **NEW-02** | P1 | **CLOSED** | Internal engineering prompts, ZIPs, and screenshots relocated from `public/assets/aistudio/` to `docs/internal-engineering-archive/`; Express static middleware hardened; `dist/` verified clean while retaining `/favicon.ico`, `/inteva-logo*.png`, and `/wallpapers/*` | `wave1b1Remediation.test.ts` (Test 8), `wave1b1cClosureAcceptance.test.ts` (Test 4) |

---

## 3. Operational State, Demo Recovery & External Persistence Summary

- **Operational DB (`data/inasset.db`):** `69` tables, `5` migrations (`2026.01.001`–`2026.11.005`), `PRAGMA integrity_check = ok`, `0` FK violations, `users: 1` (`admin`, active, `scrypt$`), `user_sessions: 3`, `system_security_settings: 1`, `currency_codes: 4`, `audit_logs: 1`, `alert_evaluation_runs: 22`, `companies: 0`, `assets: 0`, `employees: 0`, `backups: 0`.
- **Demo Backup Availability:** `demo-env-backup-20261126.db` is **not present** on disk following the container lifecycle reset at `2026-11-27T09:12:22Z`; the original 550-asset demo environment cannot be recovered from available container artifacts. `server/demo/demoDataGenerator.ts` (`133 KB`) remains intact in source.
- **Secret Vault History:** Forensic audit of `data/secrets-audit.json` (`AUTO_PROVISION` at `2026-11-27T09:12:22.502Z`, `prevHash: GENESIS`) and `data/installation-state.json` (`HOST_BOOTSTRAP` at `2026-11-27T09:12:22.607Z`) confirms the healthy vault was cleanly auto-provisioned after container reset — zero manual key regeneration occurred. Vault SHA-256 digests remained identical throughout closure.
- **External Backup Persistence:** No external cloud bucket or persistent remote database is configured in this AI Studio container. Administrators can export verified `.inasset-backup` archives locally via **Admin Workspace -> Backup & Restore -> Generate Backup -> Verify -> Download Latest Archive / Download icon** (`GET /api/admin/backups/:id/download`), and must separately retain encrypted runtime config, installation state, Secret Vault, and offline Protected Key Backup for full disaster recovery.

---

## 4. Production Readiness Blockers Remaining Outside Wave 1B/1C

1. **Wave 2 Enterprise RBAC & Granular Permission Enforcement (`DEF-08`)** — Not started (deferred).
2. **Enterprise Identity Provider / SSO Authentication (OIDC / SAML / AD)** — Not started (deferred).
3. **Phase 5B First-Run Provisioning & Recovery UI** — Not started (deferred).
4. **Live Microsoft SQL Server Verification** — `server/dbMigration.mssql.test.ts` (1 test) and `server/mssqlIntegration.test.ts` (5 tests) remain **infrastructure-blocked** until executed against a provisioned SQL Server test instance (`MSSQL_TEST_SERVER`, `MSSQL_TEST_USER`, `MSSQL_TEST_PASSWORD`).
5. **Fresh Production Deployment Packaging** — Must build and verify a clean post-remediation IIS/Linux release artifact before production cutover.

---

## 5. Complete Documentation Package Index (`ASSETPLUS_WAVE_1B_1C_CLOSURE.zip`)

1. `WAVE_1B1_PROGRESS.md`
2. `WAVE_1B1_IMPLEMENTATION_REPORT.md`
3. `BACKUP_AND_RESTORE_ARCHITECTURE.md`
4. `BACKUP_ARCHIVE_FORMAT_SPECIFICATION.md`
5. `BACKUP_RESTORE_SECURITY_REPORT.md`
6. `DISASTER_RECOVERY_RUNBOOK.md`
7. `DATA_PERSISTENCE_AND_EXTERNAL_BACKUP_GUIDE.md`
8. `BACKUP_RESTORE_QA_REPORT.md`
9. `DEMO_ENVIRONMENT_RECOVERY_STATUS.md`
10. `UPDATED_DEFECT_STATUS_REGISTER.md`
11. `SPREADSHEET_ENGINE_MIGRATION_REPORT.md`
12. `MULTI_BOOK_FINANCIAL_VALIDATION_REPORT.md`
13. `WAVE_1B_1C_INTEGRATED_CLOSURE_REPORT.md`
