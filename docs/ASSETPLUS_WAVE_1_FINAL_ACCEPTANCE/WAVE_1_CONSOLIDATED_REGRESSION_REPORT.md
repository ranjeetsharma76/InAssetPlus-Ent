# AssetPlus Enterprise Edition — Wave 1 Consolidated Regression Report

**Date:** 28 November 2026  
**Scope:** Complete repository test discovery, non-overlapping per-file execution results, reconciliation of the prior 29/29 subset count, test-drift fixes, and explicit live SQL Server deferrals.

---

## 1. Executive Summary & Totals

| Metric | Count |
| :--- | :---: |
| **Total Test Files Discovered** (`*.test.ts`, excluding `node_modules` / `dist`) | **20** (19 pre-existing + 1 new Wave 1D/1E suite) |
| **Applicable (Non-MSSQL) Test Files Executed** | **18 / 18 PASS** (`0` failures, `0` timeouts) |
| **Live SQL Server (MSSQL) Test Files** | **2 / 2 SKIPPED cleanly** (`EXIT_CODE=0`, no live MSSQL host in sandbox) |
| **Total TAP Test Cases (All 20 Files, Non-Overlapping)** | **86** (`80` pass, `0` fail, `6` skipped) |
| **TypeScript Static Check (`npm run lint` / `tsc --noEmit`)** | **PASS** (`0` errors) |
| **Production Build (`npm run build` — Vite + esbuild server bundle)** | **PASS** |

> **Important Counting Convention:** Under Node's built-in `node:test` runner (`npx tsx --test`), files using `test(...)` report one TAP case per `test(...)` block, whereas top-level script-style assertion suites (which execute multiple internal checks and exit 0 on success) are reported as `1` TAP case by `node:test`. Both the exact TAP case count and the runner style are disclosed per file below so totals are strictly non-overlapping.

---

## 2. Complete 20-File Execution Inventory

| # | Test File | Runner Style | TAP Tests | Pass | Fail | Skipped | Duration (ms) | Exit Code | Status |
| :---: | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| 1 | `server/closeIntegrity.test.ts` | Script-style | 1 | 1 | 0 | 0 | 3,536 | 0 | **PASS** |
| 2 | `server/consumerIntegration.test.ts` | Script-style | 1 | 1 | 0 | 0 | 6,287 | 0 | **PASS** |
| 3 | `server/dbMigration.mssql.test.ts` | `node:test` (Live MSSQL) | 1 | 0 | 0 | 1 | 1,817 | 0 | **SKIPPED (ENV)** |
| 4 | `server/dbMigration.test.ts` | `node:test` | 13 | 13 | 0 | 0 | 2,063 | 0 | **PASS** |
| 5 | `server/depreciationEngine.segmented.test.ts` | Script-style | 1 | 1 | 0 | 0 | 572 | 0 | **PASS** |
| 6 | `server/mssqlIntegration.test.ts` | `node:test` (Live MSSQL) | 5 | 0 | 0 | 5 | 1,687 | 0 | **SKIPPED (ENV)** |
| 7 | `server/phase3ProviderParity.test.ts` | `node:test` | 10 | 10 | 0 | 0 | 3,331 | 0 | **PASS** |
| 8 | `server/phase3Recovery.test.ts` | `node:test` | 4 | 4 | 0 | 0 | 2,728 | 0 | **PASS** |
| 9 | `server/phase4LazyProvider.test.ts` | `node:test` | 4 | 4 | 0 | 0 | 6,009 | 0 | **PASS** |
| 10 | `server/phase4StartupDecoupling.test.ts` | `node:test` | 5 | 5 | 0 | 0 | 7,738 | 0 | **PASS** |
| 11 | `server/phase5aProvisioning.test.ts` | `node:test` | 6 | 6 | 0 | 0 | 4,867 | 0 | **PASS** |
| 12 | `server/profileRevisionApi.test.ts` | Script-style | 1 | 1 | 0 | 0 | 3,571 | 0 | **PASS** |
| 13 | `server/secretManagement.test.ts` | `node:test` | 8 | 8 | 0 | 0 | 1,128 | 0 | **PASS** |
| 14 | `server/valuationService.test.ts` | Script-style | 1 | 1 | 0 | 0 | 2,396 | 0 | **PASS** |
| 15 | `server/wave1aSecurity.test.ts` | `node:test` | 3 | 3 | 0 | 0 | 4,782 | 0 | **PASS** |
| 16 | `server/wave1b1cClosureAcceptance.test.ts` | `node:test` | 5 | 5 | 0 | 0 | 5,538 | 0 | **PASS** |
| 17 | `server/wave1b1Remediation.test.ts` | `node:test` | 8 | 8 | 0 | 0 | 4,464 | 0 | **PASS** |
| 18 | `server/wave1d1eVerification.test.ts` | `node:test` (New Wave 1D/1E) | 4 | 4 | 0 | 0 | 3,739 | 0 | **PASS** |
| 19 | `server/wave1RemainingBatch1.test.ts` | Script-style (4 internal groups) | 1 | 1 | 0 | 0 | 1,901 | 0 | **PASS** |
| 20 | `server/wave1RemainingBatches3To6.test.ts` | `node:test` | 4 | 4 | 0 | 0 | 2,887 | 0 | **PASS** |
| **TOTAL** | **20 Files (18 Pass, 2 Skipped, 0 Fail)** | — | **86** | **80** | **0** | **6** | **71,041** | **0** | **18/18 PASS, 2/2 SKIPPED** |

---

## 3. Reconciliation of Prior `29/29` Report Count

The earlier Wave 1 report cited `29/29` passing tests because only an **8-file subset** of the 19 pre-existing test files was passed to `npx tsx --test`:

- `server/wave1RemainingBatch1.test.ts` (1 TAP case)
- `server/wave1RemainingBatches3To6.test.ts` (4 TAP cases)
- `server/wave1b1cClosureAcceptance.test.ts` (5 TAP cases)
- `server/dbMigration.test.ts` (13 TAP cases)
- `server/wave1aSecurity.test.ts` (3 TAP cases)
- `server/valuationService.test.ts` (1 TAP case)
- `server/depreciationEngine.segmented.test.ts` (1 TAP case)
- `server/closeIntegrity.test.ts` (1 TAP case)

**Exact arithmetic reconciliation:** `1 + 4 + 5 + 13 + 3 + 1 + 1 + 1 = 29` TAP cases across 8 files.

The remaining **11 pre-existing test files** were omitted from that earlier command (`consumerIntegration.test.ts`, `dbMigration.mssql.test.ts`, `mssqlIntegration.test.ts`, `phase3ProviderParity.test.ts`, `phase3Recovery.test.ts`, `phase4LazyProvider.test.ts`, `phase4StartupDecoupling.test.ts`, `phase5aProvisioning.test.ts`, `profileRevisionApi.test.ts`, `secretManagement.test.ts`, and `wave1b1Remediation.test.ts`). Executing the complete 20-file inventory (including the new Wave 1D/1E suite `server/wave1d1eVerification.test.ts`) surfaced and resolved **5 concrete test-drift / isolation issues** documented in Section 4.

---

## 4. Defects & Test-Drift Issues Found During Full-Inventory Execution

1. **Swapped Bind Parameters in Disposal GL Posting (`server/routes/disposalBuybackRoutes.ts`) — Application Defect Fixed:**
   - Caught immediately by `server/wave1d1eVerification.test.ts` (Test 2A): `INSERT INTO asset_disposal_gl_entries` passed `[asset.id, bId]` instead of `[bId, asset.id]` for `(financial_book_id, asset_id)`, triggering a SQLite foreign-key violation. Corrected and verified with balanced DR === CR GL postings.
2. **Stage 1 Fresh Vault vs. Stage 2B Missing-DB Guard Collision (`server/secrets/secretManagementService.ts`, `server/provisioning/installationLifecycle.ts`, `server/database/startupBootstrap.ts`) — Application Defect Fixed:**
   - Caught by `server/wave1d1eVerification.test.ts` (Test 4C): on an explicitly host-authorized first-time production boot (`INASSET_ALLOW_NEW_PRODUCTION_INSTALL=true`), Stage 1 created `secrets-keyring.manifest.json` before Stage 2B evaluated pre-bootstrap evidence, causing Stage 2B to mistake the fresh Stage 1 vault for a prior installation missing its SQLite DB. Fixed via `wasProvisionedFreshInCurrentProcess()` while preserving strict fail-closed rejection whenever any external keystore anchor, host installation anchor, or backup file exists.
3. **`server/phase5aProvisioning.test.ts` Auto-Start Isolation Leak — Test Isolation Fixed:**
   - Static top-level `import { createApp } from '../server.ts'` ran without `INASSET_SKIP_AUTO_START='true'`, causing `server.ts` to auto-start in the background, attempt port 3000 binding (`EADDRINUSE`), launch Vite/schedulers, and leave open handles that caused a 25-second timeout (`EXIT_CODE=124`) despite all 6 tests passing. Updated to set `process.env.INASSET_SKIP_AUTO_START = 'true'` before dynamically importing `../server.ts` (matching all 7 other HTTP integration test files). Now completes cleanly in `4,867 ms` with `EXIT_CODE=0`.
4. **`server/phase3Recovery.test.ts` Static Call-Site Audit Drift — Test Expectation Updated:**
   - Static audit asserted exactly `6` `resolveAssetValuationAsOf` call sites in `server/routes/disposalBuybackRoutes.ts`; Wave 1C multi-book preview and disposal added 2 additional call sites (now `8` total, all verified to pass explicit `profiles`, `disposal`, and `adjustments`). Updated expected count to `8`.
5. **Migration Count Updates for Forward-Only Migration `2026.11.007` — Test Expectations Updated:**
   - Updated `server/wave1b1cClosureAcceptance.test.ts` (`2026.11.007` / 7 migrations), `server/phase4StartupDecoupling.test.ts` (7 MSSQL migrations), and `server/wave1b1Remediation.test.ts` (filter `<= '2026.11.004'` prior to staged upgrade check) after appending migration `2026.11.007` (`add_disposal_gl_entries_and_fx_metadata`).

---

## 5. Live SQL Server (MSSQL) Deferred Verification

Two test files target a live Microsoft SQL Server instance and cannot execute against a real database inside this sandbox:

- `server/dbMigration.mssql.test.ts` (`1` skipped, `EXIT_CODE=0`) — skips safely when `MSSQL_TEST_SERVER`, `MSSQL_TEST_USER`, and `MSSQL_TEST_PASSWORD` are unset.
- `server/mssqlIntegration.test.ts` (`5` skipped, `EXIT_CODE=0`) — skips all 5 live integration tests cleanly when SQL Server environment variables are unset.

Static parity of all 7 SQL Server migrations (`2026.01.001` through `2026.11.007`) is verified by `server/dbMigration.test.ts` (`13/13 PASS`) and `server/phase4StartupDecoupling.test.ts` (`5/5 PASS`). Live staging execution against SQL Server remains explicitly tracked as deferred in `WAVE_1_REMAINING_RISKS_AND_BACKLOG.md`.
