# AssetPlus Enterprise Edition — Backup, Restore & Full Regression QA Report

**Application:** AssetPlus Enterprise Edition (Standalone)  
**Date:** 2026-11-27  
**Environment:** Isolated ephemeral SQLite temp databases & temp directories (operational `data/inasset.db` and `data/secrets-vault.enc.json` strictly untouched)

---

## 1. `DEF-05` Acceptance Criteria Verification Matrix

| Requirement | Status | Automated Test Evidence |
|---|---|---|
| Consistent SQLite backup creation (`VACUUM INTO`) | **PASS** | `wave1b1Remediation.test.ts` (Tests 1–2), `wave1b1cClosureAcceptance.test.ts` (Test 5A) |
| Database-only (`.inasset-db`) restoration | **PASS** | `wave1b1Remediation.test.ts` (Test 1), `wave1b1cClosureAcceptance.test.ts` (Test 5D) |
| Full supported archive (`.inasset-backup`) restoration | **PASS** | `wave1b1Remediation.test.ts` (Test 2), `wave1b1cClosureAcceptance.test.ts` (Test 5C) |
| Archive manifest v2 & `db_sha256` validation (and tampered rejection) | **PASS** | `wave1b1cClosureAcceptance.test.ts` (Tests 5A, 5B) |
| Malicious archive entry rejection (tar-slip `..`, absolute paths, symlinks) | **PASS** | `wave1b1Remediation.test.ts` (Test 3) |
| Tampered SHA-256, corrupt SQLite, incomplete schema fail-closed rejection | **PASS** | `wave1b1Remediation.test.ts` (Test 3) |
| Transactional DB rollback on mid-tx and post-commit failure (never `success: true`) | **PASS** | `wave1b1Remediation.test.ts` (Test 4) |
| Foreign key enforcement & post-restore `PRAGMA integrity_check` | **PASS** | `wave1b1Remediation.test.ts` (Tests 1, 2, 4), `wave1b1cClosureAcceptance.test.ts` (Test 5C, 5D) |
| Mandatory session invalidation (`user_sessions` wiped) post-restore | **PASS** | `wave1b1Remediation.test.ts` (Test 1), `wave1b1cClosureAcceptance.test.ts` (Test 5D) |
| Rejection of unauthorized / non-admin / bad-password restoration | **PASS** | `wave1b1Remediation.test.ts` (Test 1, 3) |
| Older supported DB (`2026.11.003`) upgrade through `2026.11.004` + `2026.11.005` | **PASS** | `wave1b1cClosureAcceptance.test.ts` (Test 5D) |
| Legacy non-`scrypt$` credential quarantine & old plaintext session wipe | **PASS** | `wave1b1cClosureAcceptance.test.ts` (Test 5D) |
| Background scheduler suspension & safe resumption (`alertEngine`, `reportGovernance`) | **PASS** | `wave1b1cClosureAcceptance.test.ts` (Test 5C) |
| DB-resident document blobs (`asset_document_blobs`) + FS `asset-documents/` restoration | **PASS** | `wave1b1cClosureAcceptance.test.ts` (Test 5C) |
| External archive download endpoint (`nosniff`, SHA-256 match) | **PASS** | `wave1b1cClosureAcceptance.test.ts` (Test 5A) |
| Abrupt process crash mid-filesystem-swap durable marker detection | **PASS** | `wave1b1cClosureAcceptance.test.ts` (Test 5E) |
| DB-independent recovery authorization & missing-DB fail-closed flow | **PASS** | `phase5aProvisioning.test.ts` (Tests 2, 6), `adminBackupRoutes.ts` |

---

## 2. Complete Automated Regression Test Results (All 17 Test Files)

### Executable Local & Isolated Integration Suites (15 / 15 PASSED — 0 Failed, 0 Skipped)

| # | Test Suite | Exact Command | Exit Code | Passed | Failed | Skipped | Infra-Blocked | Duration |
|---|---|---|---:|---:|---:|---:|---:|---:|
| 1 | `server/wave1aSecurity.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx --test server/wave1aSecurity.test.ts` | `0` | `3` | `0` | `0` | `0` | `4,337 ms` |
| 2 | `server/wave1b1Remediation.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx --test server/wave1b1Remediation.test.ts` | `0` | `8` | `0` | `0` | `0` | `4,129 ms` |
| 3 | `server/wave1b1cClosureAcceptance.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx --test server/wave1b1cClosureAcceptance.test.ts` | `0` | `5` | `0` | `0` | `0` | `5,236 ms` |
| 4 | `server/depreciationEngine.segmented.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx server/depreciationEngine.segmented.test.ts` | `0` | `13` (Golden + 12) | `0` | `0` | `0` | `1,378 ms` |
| 5 | `server/valuationService.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx server/valuationService.test.ts` | `0` | `10` | `0` | `0` | `0` | `2,996 ms` |
| 6 | `server/closeIntegrity.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx server/closeIntegrity.test.ts` | `0` | `15` | `0` | `0` | `0` | `4,730 ms` |
| 7 | `server/profileRevisionApi.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx server/profileRevisionApi.test.ts` | `0` | `13` | `0` | `0` | `0` | `3,558 ms` |
| 8 | `server/consumerIntegration.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx server/consumerIntegration.test.ts` | `0` | `7` | `0` | `0` | `0` | `6,413 ms` |
| 9 | `server/dbMigration.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx --test server/dbMigration.test.ts` | `0` | `13` | `0` | `0` | `0` | `2,027 ms` |
| 10 | `server/secretManagement.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx --test server/secretManagement.test.ts` | `0` | `8` | `0` | `0` | `0` | `799 ms` |
| 11 | `server/phase3ProviderParity.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx --test server/phase3ProviderParity.test.ts` | `0` | `10` | `0` | `0` | `0` | `3,173 ms` |
| 12 | `server/phase3Recovery.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx --test server/phase3Recovery.test.ts` | `0` | `4` | `0` | `0` | `0` | `1,833 ms` |
| 13 | `server/phase4LazyProvider.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx --test server/phase4LazyProvider.test.ts` | `0` | `4` | `0` | `0` | `0` | `4,939 ms` |
| 14 | `server/phase5aProvisioning.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx --test server/phase5aProvisioning.test.ts` | `0` | `6` | `0` | `0` | `0` | `4,573 ms` |
| 15 | `server/phase4StartupDecoupling.test.ts` | `npx tsx --test server/phase4StartupDecoupling.test.ts` | `0` | `5` | `0` | `0` | `0` | `11,062 ms` |

### Live Microsoft SQL Server Suites (2 / 2 Infrastructure-Blocked — Not Executed Against Live Engine)

| # | Test Suite | Exact Command | Exit Code | Passed | Failed | Skipped | Infra-Blocked | Reason |
|---|---|---|---:|---:|---:|---:|---:|---|
| 16 | `server/dbMigration.mssql.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx --test server/dbMigration.mssql.test.ts` | `0` | `0` | `0` | `1` | `1` | Missing `MSSQL_TEST_SERVER`, `MSSQL_TEST_USER`, `MSSQL_TEST_PASSWORD` (no live SQL Server in container) |
| 17 | `server/mssqlIntegration.test.ts` | `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true npx tsx --test server/mssqlIntegration.test.ts` | `0` | `0` | `0` | `5` | `5` | Missing `MSSQL_TEST_SERVER`, `MSSQL_TEST_USER`, `MSSQL_TEST_PASSWORD` (no live SQL Server in container) |

---

## 3. Static Typecheck, Production Build & Operational Integrity Verification

- **TypeScript (`tsc --noEmit` / `lint_applet`):** Exit `0` (zero errors).
- **Production Build (`npm run build` / `compile_applet`):** Exit `0` (succeeded; `dist/` contains zero `aistudio/`, `.zip`, `.db`, `.md`, or `.tar.gz` files).
- **Operational DB (`data/inasset.db`):** `PRAGMA integrity_check = ok`, `0` FK violations, `admin` intact (`scrypt$`), all 5 migrations intact (`2026.01.001`–`2026.11.005`).
- **Operational Secret Vault:** SHA-256 hashes verified unchanged before and after the entire test and build run.
