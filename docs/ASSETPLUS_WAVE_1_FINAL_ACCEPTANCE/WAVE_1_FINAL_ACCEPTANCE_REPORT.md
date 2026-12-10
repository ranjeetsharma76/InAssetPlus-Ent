# AssetPlus Enterprise Edition — Wave 1 Final Acceptance Report

**Date:** 28 November 2026  
**Scope:** Completion of all remaining Wave 1 implementation workstreams (Batches 1–6) **plus** Wave 1D/1E independent source-review remediations and complete 20-file regression reconciliation.  
**Target Readiness Gate:** Wave 1 Final Acceptance Completed — Ready for Wave 2 (Enterprise RBAC & Enterprise Authentication). **Work stopped cleanly at Wave 1 gate; Wave 2 not started.**

---

## 1. Executive Summary

All six ordered Wave 1 implementation batches and all five Wave 1D/1E independent source-review remediation workstreams have been completed and verified while preserving existing operational data, the `admin` account, secret vault custody, and all historical database migration checksums (`2026.01.001`–`2026.11.006`).

Key outcomes:
- **Crash-Safe Backup & Interrupted Restoration Recovery (Wave 1B.1 + Wave 1D/1E):** Durable `.restore-in-progress.json` metadata (`docsBackupSwapDir`, `stagedDocsTempDir`, `dbCommitted`, `includesDocuments`) is persisted *before* irreversible filesystem renames; rollback artifacts and recovery markers are retained until **all** SQLite integrity, foreign-key, and attachment consistency checks pass; repeatable crash-safe `ROLLBACK` and `COMPLETE_FORWARD` recovery is verified across 5 crash-point scenarios; schedulers stay suspended throughout recovery; and missing/corrupted/orphaned attachments, deep archive checks, audited no-cache exports, and separated recovery layers are enforced.
- **Production Startup Full Data-Directory Loss Fail-Closed Guard (Wave 1B.1 + Wave 1D/1E):** In `NODE_ENV=production`, loss of the **entire** runtime `data/` directory fails closed (`RECOVERY_REQUIRED_MISSING_DB`) without creating `data/`, SQLite files, administrators, or encryption keys. Independent out-of-`data/` host anchor (`host-installation-anchor.json`) and external keystore checks block silent re-initialization even if `INASSET_ALLOW_NEW_PRODUCTION_INSTALL=true` is set; brand-new production initialization succeeds only with explicit host authorization and zero prior evidence.
- **Spreadsheet Engine Hardening (Wave 1B.2):** Confirmed `exceljs@4.4.0` as the latest published release without forcing incompatible overrides on transitive `uuid@8.3.2`; resolved CSV UTF-8 BOM stripping, multi-sheet Excel worksheet name deduplication, and `richText` hyperlink extraction while preserving `docs/STAGE2_ASSET_IMPORT_BACKLOG.md` untouched.
- **Multi-Book Financial Management & Workflows (Wave 1C.3 + Batch 4):** Company-scoped Financial Book Management APIs and UI with primary designation, historical-record immutability (`409 BOOK_IMMUTABLE_WITH_HISTORY`), initial Revision 1 per-book asset profile creation, book-scoped depreciation summaries, CSV/XLSX register and schedule exports, book-scoped financial year closes, book-scoped GL posting batches, and cross-company tenant isolation.
- **Multi-Book Disposal Accounting with Balanced GL Postings & Currency Consistency (Batch 5 + Wave 1D/1E):** Forward-only migration `2026.11.007` adds `asset_disposal_gl_entries` and FX metadata columns. Every `POSTED` entry in `asset_disposal_book_entries` now creates balanced double-entry GL postings (`SUM(debit) === SUM(credit)` asserted fail-closed inside the disposal transaction). Cross-currency disposals fail closed with HTTP `422` unless explicit `book_fx_rates` are provided (never silently relabelling amounts across currencies); profile-vs-book currency mismatches are rejected; period locks are enforced across all affected books including inactive books with historical profiles; and `DisposalModal.tsx` formats each book in its own currency and blocks submission on mismatch.
- **Income Tax Depreciation Calculation (`DEF-16` + Wave 1D/1E):** `GET /api/financials/tax-depreciation` strictly isolates blocks per legal entity `(company_id, block_id)` even on unscoped Administrator queries (`companySchedules`), anchors Section 43(1) tax cost basis to original acquisition cost / earliest profile Rev 1 (immune to book-only revaluations/revisions) and earliest put-to-use date, computes deterministic Section 32 / 43(6)(c) opening WDV roll-forwards with the inclusive 180-day half-year boundary, handles Section 50(2) block cessation (`block_ceased_sec50_2`, `short_term_capital_loss_sec50`, `short_term_capital_gain_sec50`), and explicitly discloses 6 `unsupportedScenarios` (no claim of full Indian Income Tax statutory compliance).

---

## 2. Schema Evolution & Operational Preservation Verification

### Migrations Added in Wave 1 (`2026.11.006` & `2026.11.007`)
- **`2026.11.006`** (`add_multibook_primary_flag_and_disposal_book_entries`) — SQLite & MSSQL parity: adds `is_primary`/`description` to `financial_books` and creates `asset_disposal_book_entries` with deterministic backfill.
- **`2026.11.007`** (`add_disposal_gl_entries_and_fx_metadata`) — SQLite & MSSQL parity: creates `asset_disposal_gl_entries` for balanced double-entry disposal GL lines and adds FX conversion metadata columns (`proceeds_currency_code`, `book_currency_code`, `fx_rate_applied`, `proceeds_in_book_currency`) to `asset_disposal_book_entries`.
- **Historical Checksum Integrity:** Migrations `2026.01.001` through `2026.11.006` were preserved byte-for-byte; all historical SHA-256 checksums match identically.

### Operational Environment & Custody Verification (Read-Only Inspection)
- Direct read-only SQLite inspection (`new DatabaseSync('data/inasset.db', { readOnly: true })`, without importing `server.ts` or starting schedulers) confirmed:
  - `PRAGMA integrity_check` = `ok`
  - `PRAGMA foreign_key_check` = `0` violations
  - Applied migrations: `2026.01.001`, `2026.11.002`, `2026.11.003`, `2026.11.004`, `2026.11.005`, `2026.11.006`, `2026.11.007`
  - Existing Administrator account (`id: 1`, `username: 'admin'`, `role_code: 'Administrator'`, `is_active: 1`) preserved
  - Operational secret vault (`data/secrets-vault.enc.json`), keyring manifest, and installation state preserved untouched
- All automated test suites execute inside ephemeral `os.tmpdir()` directories and clean up on teardown.

---

## 3. Verification & Complete 20-File Regression Evidence

See **`WAVE_1_CONSOLIDATED_REGRESSION_REPORT.md`** for the exact per-file table, durations, exit codes, and arithmetic reconciliation of the earlier `29/29` 8-file subset count.

### Summary of Complete Repository Test Inventory (20 Files)
- **Applicable (Non-MSSQL) Suites:** **18 / 18 PASS** (`80` passing TAP test cases, `0` failed, `0` timeouts), including the new Wave 1D/1E suite `server/wave1d1eVerification.test.ts` (`4/4 PASS`).
- **Live SQL Server (MSSQL) Suites:** **2 / 2 SKIPPED cleanly (`EXIT_CODE=0`)** (`server/dbMigration.mssql.test.ts` = 1 skipped, `server/mssqlIntegration.test.ts` = 5 skipped; `6` skipped TAP cases total due to absence of a live SQL Server instance in this sandbox).
- **Grand Total Across All 20 Files (Non-Overlapping):** `86` TAP test cases (`80` pass, `0` fail, `6` skipped).

### Build & Type Safety Verification
- **TypeScript (`npm run lint` / `tsc --noEmit`):** **PASS (0 errors)** across all client (`src/`) and server (`server/`) TypeScript modules.
- **Production Bundle (`npm run build` — Vite client + esbuild server):** **PASS**.
- **Production Dependency Audit (`npm audit --omit=dev`):** `0` advisories on `exceljs@4.4.0` production tree; no new runtime dependencies added in Batches 3–6 or Wave 1D/1E.

---

## 4. Key Code Artifacts Modified / Created in Wave 1D/1E

- **Backend:**
  - `server/database/versionedMigrations.ts` (Migration `2026.11.007` for SQLite & MSSQL)
  - `server/services/backupRestoreService.ts` (crash-safe pre-rename metadata persistence, post-validation marker/rollback retention, repeatable recovery & test hooks)
  - `server/routes/disposalBuybackRoutes.ts` (balanced `asset_disposal_gl_entries` posting, fail-closed FX/currency consistency enforcement, inactive-book period-lock check, hydrated GL response)
  - `server/routes/financialRoutes.ts` (strict per-entity `(company_id, block_id)` tax isolation, Section 43(1) historical cost basis, Section 50(2) block cessation, explicit `unsupportedScenarios`)
  - `server/provisioning/installationLifecycle.ts`, `server/secrets/secretManagementService.ts`, `server/database/startupBootstrap.ts`, `.env.example` (full `data/` loss fail-closed production startup, out-of-`data/` host anchor, external keystore evidence detection, Stage 1/2B fresh-boot coordination)
- **Frontend:**
  - `src/components/DisposalModal.tsx` (per-book currency formatting, `any_currency_mismatch` warning banner, `FX Required` / `FX Mismatch` badges, submit lock on currency mismatch)
- **Automated Tests:**
  - `server/wave1d1eVerification.test.ts` (new — 4 end-to-end Wave 1D/1E test groups)
  - `server/phase5aProvisioning.test.ts` (fixed missing `INASSET_SKIP_AUTO_START='true'` isolation guard)
  - `server/phase3Recovery.test.ts`, `server/phase4StartupDecoupling.test.ts`, `server/wave1b1Remediation.test.ts`, `server/wave1b1cClosureAcceptance.test.ts` (reconciled expectations for migration `2026.11.007` and Wave 1C multi-book call sites)
