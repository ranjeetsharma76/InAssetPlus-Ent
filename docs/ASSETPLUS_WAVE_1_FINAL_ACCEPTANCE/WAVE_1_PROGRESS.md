# AssetPlus Enterprise Edition — Wave 1 Remaining Implementation & Independent Review Progress

**Checkpoint Base:** Wave 1B/1C Integrated Remediation Closure (27 November 2026)  
**Pre-Implementation Source Checkpoint:** `recovery-checkpoints/source-checkpoint-20261127-pre-wave1-remaining.tar.gz`  
**Pre-Implementation DB Backup:** `recovery-checkpoints/db-backup-20261127-pre-wave1-remaining.sqlite` (`PRAGMA integrity_check = ok`, 0 FK violations)  
**Final Completion Status:** **ALL WAVE 1 BATCHES + WAVE 1D/1E INDEPENDENT REVIEW REMEDIATION COMPLETED & VERIFIED**

| Batch | Scope | Status | Verification |
| :--- | :--- | :--- | :--- |
| **Batch 1** | Remaining Wave 1B.1 Backup & Recovery | **COMPLETED** | `server/wave1RemainingBatch1.test.ts` (PASS, 4 internal groups) + `server/wave1b1cClosureAcceptance.test.ts` (5/5 PASS) |
| **Batch 2** | Remaining Wave 1B.2 Spreadsheet Compatibility | **COMPLETED** | `exceljs@4.4.0` confirmed latest registry release; CSV BOM stripping, multi-sheet collision deduplication & richText hyperlink edge cases fixed; `docs/STAGE2_ASSET_IMPORT_BACKLOG.md` preserved untouched |
| **Batch 3** | Wave 1C.3 Multi-Book Financial Frontend & Book Management | **COMPLETED** | `server/wave1RemainingBatches3To6.test.ts` (Batch 3 PASS) + `server/dbMigration.test.ts` (13/13 PASS) |
| **Batch 4** | Remaining Book-Specific Financial Workflows | **COMPLETED** | `server/wave1RemainingBatches3To6.test.ts` (Batch 4 PASS) + book-scoped profiles, summaries, CSV/XLSX register & schedule exports, closes & GL posting batches |
| **Batch 5** | Multi-Book Disposal Accounting | **COMPLETED** | `server/wave1RemainingBatches3To6.test.ts` (Batch 5 PASS) + multi-book preview, cross-book period-lock blocking, atomic per-book entries (`asset_disposal_book_entries`) & book-scoped exports |
| **Batch 6** | Remaining Financial Calculation Corrections (`DEF-16`) | **COMPLETED** | `server/wave1RemainingBatches3To6.test.ts` (Batch 6 `DEF-16` PASS) |
| **Wave 1D/1E** | Independent Source Review Remediation & Full 20-File Regression Reconciliation | **COMPLETED** | `server/wave1d1eVerification.test.ts` (4/4 PASS) + full 20-file inventory (`18/18` applicable files PASS = `80/80` TAP cases, `2/2` live MSSQL files SKIPPED = `6` skipped TAP cases) + `tsc --noEmit` & production build clean |

## Completed Implementation Notes

### Batch 1 — Remaining Wave 1B.1 Backup & Recovery
- Startup detection of `.restore-in-progress.json` added in `server/database/startupBootstrap.ts` and exposed via `/api/health`; holds `businessApiReady = false` (`503 INTERRUPTED_RESTORE_RECOVERY_REQUIRED`) and keeps background schedulers paused until reconciled.
- Added `recoverInterruptedRestore({ action: 'ROLLBACK' | 'COMPLETE_FORWARD' })`, `verifyAttachmentConsistency`, `verifyBackupArchiveDeep`, and `getRecoveryLayerSeparationSummary` in `server/services/backupRestoreService.ts`.
- Added Administrator endpoints `GET /api/admin/backups/recovery-status`, `POST /api/admin/backups/recovery-reconcile`, `GET /api/admin/backups/attachment-consistency`, deep archive checks in `POST /api/admin/backups/:id/verify`, and audited no-cache external export headers in `GET /api/admin/backups/:id/download`.
- Added production runtime data-loss safeguards in `server/secrets/secretManagementService.ts` and `server/provisioning/installationLifecycle.ts`.

### Batch 2 — Remaining Wave 1B.2 Spreadsheet Compatibility
- Verified `exceljs@4.4.0` is the latest published version on npm and no incompatible overrides were forced for its upstream `uuid@8.3.2` transitive dependency (preserving CommonJS compatibility).
- Fixed UTF-8 BOM stripping in `parseCsv` (`server/utils/exportHelpers.ts`), guaranteed unique sanitized worksheet names for multi-sheet Excel workbooks in `appendAutoSizedExcelSheet`, and handled formatted `richText` hyperlink objects inside `extractExcelCellValue` (`server/assetImportService.ts`). Preserved `docs/STAGE2_ASSET_IMPORT_BACKLOG.md` untouched.

### Batch 3 — Wave 1C.3 Multi-Book Financial Frontend & Book Management
- Appended forward-only migration `2026.11.006` (`add_multibook_primary_flag_and_disposal_book_entries`) to both `SQLITE_MIGRATIONS` and `MSSQL_MIGRATIONS` in `server/database/versionedMigrations.ts`, preserving all historical migration checksums (`2026.01.001`–`2026.11.005`).
- Implemented company-scoped Financial Book Management APIs (`GET/POST /api/financial-books`, `PUT /api/financial-books/:id` with `409 BOOK_IMMUTABLE_WITH_HISTORY` protection once historical records exist, `POST /api/financial-books/:id/set-primary`, `DELETE /api/financial-books/:id` blocking primary/historical books).
- Created reusable `src/components/FinancialBookSelector.tsx` and `src/pages/FinancialBooksManagementView.tsx`, wired into the Finance workspace (`fin-books`), and integrated active-book clarity across Financial Overview, Book Schedules, Asset Detail, Financial Year Close, Financial Reports/Exports, and Reconciliation views.

### Batch 4 — Remaining Book-Specific Financial Workflows
- Implemented `GET /api/financials/asset/:id/profiles`, initial Revision 1 profile creation per book (`POST /api/financials/asset/:id/profile`), book-scoped GL posting batches (`GET /api/financials/posting-batches?financial_book_id=`), book-scoped single-asset schedule exports (`/api/financials/export-schedule.{xlsx,csv}?financial_book_id=`), book-scoped depreciation summaries & register exports, and book-scoped year closes (`GET /api/closes?financial_book_id=`).
- Wired `AssetDetailView.tsx`, `FinancialCentreView.tsx`, `EnterpriseFinanceDashboardView.tsx`, `FinancialYearCloseView.tsx`, and `FinanceReconciliationView.tsx` with strict cross-company book isolation.

### Batch 5 — Multi-Book Disposal Accounting
- Extended `executeAssetDisposal` in `server/routes/disposalBuybackRoutes.ts` to validate period locks across **all** affected financial books, record a single physical `asset_disposals` event, and atomically write per-book financial entries into `asset_disposal_book_entries`.
- Added `GET /api/disposals/preview/:assetId`, `GET /api/disposals/:id/book-entries`, book-scoped `GET /api/disposals?financial_book_id=` overlays, and book-scoped disposal exports (`/api/disposals/export.{xlsx,csv}?financial_book_id=`).
- Wired `DisposalModal.tsx` and `DisposalsView.tsx`.

### Batch 6 — Remaining Financial Calculation Corrections (`DEF-16`)
- Fixed `DEF-16` in `GET /api/financials/tax-depreciation` (`server/routes/financialRoutes.ts`) to compute deterministic year-by-year Indian Income Tax Act Section 32 & Section 43(6)(c) block-of-assets opening WDV roll-forward and corrected the inclusive 180-day half-year boundary.

### Wave 1D/1E — Independent Source Review Remediation & Full Regression Reconciliation
1. **Crash-Safe Interrupted Restoration Recovery (`server/services/backupRestoreService.ts`):**
   - Persists durable recovery metadata (`docsBackupSwapDir`, `stagedDocsTempDir`, `dbCommitted`, `includesDocuments`) *before* irreversible filesystem swaps.
   - Retains rollback artifacts and `.restore-in-progress.json` until **all** post-restore SQLite integrity, foreign-key, and attachment consistency checks succeed.
   - Verified repeatable crash-safe `ROLLBACK` and `COMPLETE_FORWARD` across 5 crash-point scenarios (`BEFORE_MARKER_AFTER_DB_COMMIT`, `DURING_DOCS_RENAME`, `DURING_RECOVERY_ROLLBACK`, `DURING_RECOVERY_COMPLETE_FORWARD`, and post-commit missing attachment blocking).
2. **Balanced Multi-Book Disposal GL Postings & Currency Consistency (`2026.11.007`, `server/routes/disposalBuybackRoutes.ts`, `src/components/DisposalModal.tsx`):**
   - Appended forward-only migration `2026.11.007` (`add_disposal_gl_entries_and_fx_metadata`) to both `SQLITE_MIGRATIONS` and `MSSQL_MIGRATIONS` (all historical checksums `2026.01.001`–`2026.11.006` preserved).
   - Every `POSTED` entry in `asset_disposal_book_entries` now creates balanced double-entry GL lines in `asset_disposal_gl_entries` (DR === CR asserted fail-closed inside the disposal transaction; hydrated in `GET /api/disposals/:id/book-entries`).
   - Prevents silent cross-currency relabelling: fails closed with HTTP `422` when a book's currency differs from disposal proceeds currency unless explicit `book_fx_rates` are supplied, guards against profile-vs-book currency mismatches, enforces period locks even on inactive books with historical profiles, and updates `DisposalModal.tsx` to render per-book currencies and block submission on currency mismatch.
3. **Income Tax Entity Isolation, Cost Basis & Section 50(2) Cessation (`server/routes/financialRoutes.ts`):**
   - Isolates tax blocks strictly per legal entity `(company_id, block_id)` even when an Administrator queries without `company_id` (returns `companySchedules` alongside per-entity block rows; never merges separate legal entities).
   - Anchors Section 43(1) tax cost basis to original acquisition cost / earliest profile Rev 1 (immune to subsequent book-only revaluations/revisions) and earliest put-to-use date.
   - Computes Section 50(2) block cessation (`block_ceased_sec50_2`, `short_term_capital_loss_sec50`, `short_term_capital_gain_sec50`) and returns 6 explicit `unsupportedScenarios` (no over-claiming full statutory compliance).
4. **Production Startup Full Data-Directory Loss Fail-Closed Guard (`server/provisioning/installationLifecycle.ts`, `server/secrets/secretManagementService.ts`, `server/database/startupBootstrap.ts`):**
   - Fails closed in `NODE_ENV=production` when the entire runtime `data/` directory is lost (without creating `data/`, SQLite DB, or encryption keys).
   - Persists an out-of-`data/` host anchor (`host-installation-anchor.json`) and detects external keystore evidence (which block even `INASSET_ALLOW_NEW_PRODUCTION_INSTALL=true`).
   - Permits brand-new production initialization only with explicit host authorization (`INASSET_ALLOW_NEW_PRODUCTION_INSTALL=true`) and zero prior evidence.
5. **Complete 20-File Regression Reconciliation (`WAVE_1_CONSOLIDATED_REGRESSION_REPORT.md`):**
   - Executed all 20 discovered test files (`18/18` applicable files PASS = `80/80` TAP cases, `2/2` live MSSQL files safely SKIPPED = `6` skipped TAP cases), reconciled the earlier `29/29` 8-file subset count, and fixed auto-start isolation in `server/phase5aProvisioning.test.ts`.
