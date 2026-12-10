# AssetPlus Enterprise Edition — Phase 3 Recovery & Phase 4 Progress Record

**Date:** 25 November 2026  
**Scope:** Phase 3 Recovery, Regression Closure, and Phase 4 (4A, 4B, 4C) Database Independence  
**Final Status:** COMPLETED & VERIFIED (Local SQLite Runtime + Mocked SQL Server; Live SQL Server Validation Infrastructure-Blocked)  
**Security Note:** This record contains zero credentials, secrets, session tokens, or encryption key material.

---

## Checkpoint 0 — Preservation Safeguards & Source Recovery Checkpoint
- **Status:** COMPLETED & VERIFIED
- **Checkpoint Archive:** `recovery-checkpoints/source-checkpoint-20261125-0101.tar.gz` (211 source/config files, 4.8 MB)
- **SHA-256:** `2c3a8db5dfec092ae2474b1043416481f3637439569a8fc3b54e0098dead7236`
- **Exclusions Verified:** Zero `data/`, `.env*`, vault/keyring, `node_modules/`, or `dist/` files included.
- **Operational State Verified:** `data/inasset.db` (671,744 bytes, 2 companies, 5 users, 20 assets, 3 applied migrations) and active Secret Vault preserved untouched.

## Checkpoint 1 — Disposal / Buyback Valuation Provider Leak Closure
- **Status:** COMPLETED & VERIFIED
- **Changes:**
  - `server/routes/disposalBuybackRoutes.ts`: Updated `POST /api/disposals` (transaction-scoped `tx`), `GET /api/assets/:id/card`, and `GET /api/buyback/evaluate/:assetId` to call `loadValuationContextForAssetsAsync([id], executor, { companyId })` and pass explicit `profiles`, `disposal`, and `adjustments`.
  - Audited all other `valuationService.ts` callers (`yearCloseRoutes.ts`, `financialRoutes.ts`, `assetRoutes.ts`, `verificationRoutes.ts`, `reportGovernanceService.ts`); all already supply hydrated context.
- **Verification:** `server/phase3Recovery.test.ts` (3/3 Step-2 tests PASS).

## Checkpoint 2 — Bulk Asset Import Schema Alignment
- **Status:** COMPLETED & VERIFIED
- **Changes:**
  - `server/assetImportService.ts`: Aligned preview and execution with active SQLite/MSSQL schema (`assets`, `asset_financial_profiles`, `asset_custody_events`, `asset_number_sequences`, `audit_logs`); mapped `Main/Sub/Phy Location` → `current_location_text` and `WorkingStatus` → `condition_code` + `status`; explicitly rejected planned-but-unimplemented Stage-2 fields rather than silently discarding; enforced `Viewer` 403 block, `assertTenantAccess()`, `buildUpsertSql`, and atomic rollback.
- **Verification:** `server/phase3Recovery.test.ts` (isolated execution test PASS) + authenticated HTTP smoke (`POST /api/assets/import-preview`, `POST /api/assets/import-csv` PASS).

## Checkpoint 3 — Phase 3 Regression Closure & Authenticated HTTP Smoke
- **Status:** COMPLETED & VERIFIED
- **Bounded Test Batches (Final Run):**
  - **Batch A** (`phase3ProviderParity.test.ts`, `phase3Recovery.test.ts`, `phase4LazyProvider.test.ts`, `phase4StartupDecoupling.test.ts`): **23/23 PASS**, exit `0`, `16946 ms`
  - **Batch B** (`dbMigration.test.ts`, `secretManagement.test.ts`): **21/21 PASS**, exit `0`, `4297 ms`
  - **Batch C** (`valuationService.test.ts`, `depreciationEngine.segmented.test.ts`): **2/2 suites PASS**, exit `0`, `4212 ms`
  - **Batch D** (`consumerIntegration.test.ts`, `profileRevisionApi.test.ts`): **2/2 suites PASS**, exit `0`, `11144 ms`
  - **Batch E** (`mssqlIntegration.test.ts`, `dbMigration.mssql.test.ts`): **6/6 SKIPPED cleanly** (no live SQL Server env vars), exit `0`, `3284 ms`
  - **Diagnostic** (`closeIntegrity.test.ts`): **14/15 PASS**; line 701 pre-existing fixture drift (`expected 13, got 20` Company 1 snapshots from ITAM/EAM seed expansion), left untouched.
- **Authenticated HTTP Smoke Suite (Isolated Temp DB):** Verified `HTTP 200` across Master Data, Assets & Card, Verification, Disposal & Buyback, Asset Import Preview & CSV Execution, Admin Backup & Security Status, and Financial/Valuation.

## Checkpoint 4 — Phase 4A: Path Constants & Lazy Provider Initialization
- **Status:** COMPLETED & VERIFIED
- **Changes:**
  - Created `server/database/paths.ts` and `server/database/sqliteConnection.ts`.
  - Updated 8 constant-only importers from `server/db.ts` to `server/database/paths.ts`.
  - Refactored `server/database/providerRegistry.ts` to lazily open SQLite only when selected, enforce fail-closed `UNINITIALIZED` / `MSSQL_UNAVAILABLE` states without opening SQLite, and dispose pools cleanly in `shutdownDatabaseProviders()`.

## Checkpoint 5 — Phase 4B: Valuation Service Database Independence
- **Status:** COMPLETED & VERIFIED
- **Changes:**
  - Removed eager `server/db.ts` import from `server/valuationService.ts`.
  - Added fail-closed `requireLegacySqliteSyncDb()` guard across all 8 legacy synchronous SQLite paths (throws `DatabaseProviderUnavailableError` when non-SQLite provider is active).
  - Added optional `{ companyId }` tenant scoping to `loadValuationContextForAssetsAsync()`.

## Checkpoint 6 — Phase 4C: Startup, Schema & Bootstrap Decoupling
- **Status:** COMPLETED & VERIFIED
- **Changes:**
  - Created `server/database/providerBootstrap.ts` (provider-neutral idempotent baseline reference & initial Administrator seeder via `IDatabaseProvider`).
  - Created `server/database/startupBootstrap.ts` (ordered Secret Vault → Runtime Config → Provider Activation & Migrations → Baseline Seeding → Readiness Gate, concurrency-serialized, dynamic SQLite legacy upgrade strictly in pre-migration SQLite branch).
  - Updated `server/verificationRoutes.ts` (removed obsolete `_legacyDb` parameter).
  - Refactored `server.ts` (zero eager `server/db.ts` / `server/itamEamSchema.ts` imports, `/api/health`, startup readiness gate HTTP 503 before `READY`, schedulers started only when `READY`, graceful `SIGTERM`/`SIGINT` shutdown).
- **Build & Type Check:** `tsc --noEmit` (`lint_applet`) PASS; Vite production build (`compile_applet`) PASS.
- **Known Limitations:** Live Microsoft SQL Server end-to-end validation is infrastructure-blocked (no live SQL Server instance in environment). MSSQL backup/restore endpoints intentionally remain HTTP 501 Unsupported.

---

## Checkpoint 7 — Final Regression Closure & Enterprise Provisioning Readiness
- **Status:** COMPLETED & VERIFIED (All local regressions closed; live SQL Server validation remains infrastructure-blocked; full Enterprise Installation Wizard not yet started)
- **Source Recovery Checkpoint:** `recovery-checkpoints/source-checkpoint-20261125-0256.tar.gz` (8 files, 34,405 bytes, SHA-256 `a07fac2dcf39c23692cd4ac585a6a84ba0c3a5fd043b62a27ab94b2d327dbf2d`). Previous checkpoint `source-checkpoint-20261125-0101.tar.gz` preserved intact.
- **Financial Close Integrity Closure (`closeIntegrity.test.ts`):**
  - Independently verified root cause of line 701 (`expected 13, actual 20`): genuine fixture drift caused by 7 valid Company 1 ITAM/EAM assets (`IDs 14–20`, `EAM-PUN-BLD-001` through `EAM-BLR-SAF-007`) added by `server/itamEamSchema.ts` after the test fixture was originally authored. Zero financial calculation, tenant isolation, or duplicate-generation defects existed.
  - Added defense-in-depth `{ companyId: Number(close.company_id) }` scoping to `loadValuationContextForAssetsAsync()` in `server/routes/yearCloseRoutes.ts`.
  - Updated `server/closeIntegrity.test.ts` with isolated temporary `INASSET_DATA_DIR` + ephemeral `INDOZUKI_MASTER_KEY` and independent eligibility derivation asserting exact asset-ID set equality, zero duplicates, strict Company 1 tenant isolation, GL balance, and duplicate approval idempotency. Result: **15/15 PASS** (exit `0`, `5,249 ms`).
- **Initial Administrator & Bootstrap Hardening:**
  - `server/database/providerBootstrap.ts`: Eliminated hardcoded predictable `'InAsset@2026'` fallback password; added `validateInitialAdminPassword()` rejecting weak/known demo passwords; separated mandatory system baseline (`currency_codes`, `system_security_settings`) from opt-in starter organization data (`seedStarterOrganization`, default `false`) and explicit-only initial admin creation (`INDOZUKI_INITIAL_ADMIN_PASSWORD`).
  - `server/database/startupBootstrap.ts` & `server.ts`: Added `InstallationMode` (`EXISTING_PROVISIONED` | `FRESH_PROVISIONED` | `PROVISIONING_REQUIRED` | `UNAVAILABLE`) distinguishing legacy populated SQLite databases from genuinely unprovisioned fresh installations; surfaced non-sensitive provisioning flags on `GET /api/health`.
  - `server/routes/authRoutes.ts`: Removed silent `'InAsset@2026'` default on `POST /api/master/users`; `LOCAL` user creation now strictly requires an explicit password meeting policy (`HTTP 400` if omitted/short).
- **Stage-2 Bulk Asset Import Backlog Preserved:** Created `docs/STAGE2_ASSET_IMPORT_BACKLOG.md` documenting all 18 deferred Stage-2 fields/tables without adding unrequested schemas.
- **Final Bounded Regression Validation:**
  - `server/closeIntegrity.test.ts`: **15/15 PASS**, exit `0`, `5,249 ms`
  - `phase3ProviderParity.test.ts` + `phase3Recovery.test.ts` + `phase4LazyProvider.test.ts` + `phase4StartupDecoupling.test.ts`: **23/23 PASS**, exit `0`, `15,694 ms`
  - `dbMigration.test.ts` + `secretManagement.test.ts`: **21/21 PASS**, exit `0`, `3,893 ms`
  - `valuationService.test.ts` + `depreciationEngine.segmented.test.ts`: **2/2 suites PASS**, exit `0`, `3,849 ms`
  - `consumerIntegration.test.ts` + `profileRevisionApi.test.ts`: **2/2 suites PASS**, exit `0`, `11,077 ms`
  - `mssqlIntegration.test.ts` + `dbMigration.mssql.test.ts`: **0 passed, 6/6 SKIPPED cleanly** (infrastructure-blocked — no live SQL Server env vars), exit `0`, `6,849 ms`
  - TypeScript (`tsc --noEmit`): **PASS** (0 errors); Vite Production Build (`compile_applet`): **PASS**.
- **Operational Data & Vault Preservation Verified:** `data/inasset.db` remains untouched (`671,744` bytes, 2 companies, 5 users, 20 assets, 3 migrations with unchanged checksums); active Secret Vault preserved untouched.

