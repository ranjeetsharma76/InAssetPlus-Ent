# AssetPlus Enterprise Edition — Wave 5 Database Migration Centre Progress

**Last Updated:** 2026-12-07  
**Current Wave 5 Status:** **COMPLETE — BATCHES 1, 2 & 3 OF 3 IMPLEMENTED & VERIFIED (Wave 5A–5F)**  
**Preserved Baseline:** Active Inteva India operational database (`550` assets, untouched), administrator credentials, Secret Vault encryption keys, historical schema migrations (`2026.11.001`–`2026.11.012`), Batch 1 safeguards (`5/5` passing), Batch 2 execution & reconciliation (`2/2` passing), Batch 3 cutover/recovery & UI integration (`2/2` passing), and existing SQLite→SQL Server migration manager (`13/13` passing).

---

## 1. Completed in Batch 1 (Wave 5A Runtime Integration & Wave 5B)

- **Wave 5A (`migrationTypes.ts`, `migrationJobStore.ts`, `migrationEngine.ts`, `dbMigrationRoutes.ts`):** 13-state validated durable `EnterpriseMigrationJob` lifecycle (`data/migration-jobs/enterprise-jobs/<jobId>.json`, mode `0o600`, atomic temp+rename), exclusive execution locking, duplicate prevention, automatic interruption detection (`RECOVERY_REQUIRED`), and out-of-band sanitized audit logging.
- **Wave 5B:** Supported pathways (`SQLITE_TO_MSSQL`, `MSSQL_TO_SQLITE`, `SQLITE_TO_SQLITE_RELOCATE`), authorized SQLite path confinement, overlap/active-DB/populated-destination overwrite guards, `schema_migrations` version ledger enforcement, integrity/FK/business-key/attachment/vault readiness assessment, and Global-Admin RBAC enforcement.

---

## 2. Completed in Batch 2 (Wave 5C Checkpointed Execution & Wave 5D Deterministic Reconciliation)

- **Wave 5C (`server/migration/enterpriseExecutor.ts`):** Consistent read-only `VACUUM INTO` recovery checkpoints with SHA-256 and integrity/FK validation, isolated staging dry-run (`DRY_RUN -> READY`), commit-before-checkpoint batched transfer across supported pathways, restart-safe deduplicated resume without duplicates, exclusion of transient security tables (`user_sessions`, `auth_oidc_transactions`, `schema_migration_locks`), and preservation of historical audit logs, password hashes, RBAC, external identities, and attachments.
- **Wave 5D (`server/migration/enterpriseReconciler.ts`):** Exact `BigInt` scaled 4dp monetary comparisons across 14 financial metrics, GL debit/credit balance, canonical per-table SHA-256 row digests, PK/FK integrity, organizational & domain asset counts, security/identity preservation, SHA-256 attachment verification, separation of `expectedExclusions` vs `unexpectedDiscrepancies`, and live source drift detection.

---

## 3. Completed in Batch 3 (Wave 5E Controlled Cutover/Recovery & Wave 5F Database Migration Centre UI)

### Wave 5E — Controlled Cutover, Rollback & Recovery (`server/migration/enterpriseCutover.ts`)
- **Strict Cutover Preconditions:** Permitted ONLY from `CUTOVER_READY` with valid SHA-256 recovery checkpoint, passing Wave 5D reconciliation with zero unexpected discrepancies, verified attachments, healthy Secret Vault, exact destination identity confirmation, and explicit Global Administrator password re-authentication (`scrypt` constant-time verification).
- **Durable Maintenance Write Barrier:** `createMigrationCutoverBarrierMiddleware` mounted on `/api` in `server.ts` enforces out-of-band `cutover-state.json` maintenance mode and `RECOVERY_REQUIRED` blocks (`503`), drains in-flight API write requests, pauses background alert/report schedulers, and prevents concurrent cutover.
- **Post-Barrier Revalidation:** Revalidates live source business content fingerprint (excluding `DB_MIGRATION` orchestration audit rows so self-logging never triggers false drift while real mutations are always caught) and destination reconciliation strictly AFTER engaging the write barrier; aborts safely on drift (`409 SOURCE_DRIFT_DETECTED`) preserving untouched source.
- **Provider Switch & Cache/Session Invalidation:** Switches active provider via `providerRegistry.ts` + encrypted `db-runtime.enc.json` (`activeSqlitePath` / MSSQL profile), invalidates `user_sessions`, `auth_oidc_transactions`, and `clearAuthorizationCache()`, verifies destination startup health, `schema_migrations`, vault readiness, and approving Global Admin access before reopening traffic.
- **Safe Pre-Write Rollback vs Post-Write Protection:** Persists `destinationWritesEnabled` independently in `cutover-state.json`. Permits safe rollback to untouched source BEFORE destination writes are enabled; PROHIBITS automatic rollback (`409 ROLLBACK_BLOCKED_DESTINATION_WRITES_ENABLED`) once destination writes are enabled or detected, requiring explicit post-write reconciliation and authorized recovery confirmation.
- **Recovery Console Integration (`server/provisioning/`):** Added `RESOLVE_INTERRUPTED_MIGRATION_CUTOVER` action (`ROLLBACK_TO_SOURCE` | `COMPLETE_TO_DESTINATION`), surfaced `migrationCutoverState` and `interruptedMigrationCutoverPending` in diagnostics and `/api/provisioning/status`, and integrated Recovery Console authorization cleanly.
- **Legacy Bypass Prevention (`server/routes/dbMigrationRoutes.ts` & `routeAuthorizationRegistry.ts`):** Locked down legacy `POST /api/admin/db-migration/cutover`, `POST /api/admin/db-migration/rollback`, and live `mode: 'mssql'` `POST /api/admin/db-migration/jobs` (`409 LEGACY_*_BYPASS_BLOCKED`); registered `/admin/db-migration/enterprise/*` in centralized RBAC.

### Wave 5F — Database Migration Centre UI (`src/pages/DatabaseMigrationView.tsx`, `src/components/admin/DbMigrationTypes.ts`)
- Upgraded the existing Administration Workspace view to the complete 10-stage Enterprise Database Migration Centre (Overview, Source/Destination Configuration, Connection & Compatibility, Pre-migration Assessment, Isolated Dry Run, Recovery Checkpoint, Execution & Progress, Reconciliation Review, Explicit Cutover Approval, Completion/Recovery & History).
- Consumes centralized theme engine semantic classes (all 8 colour palettes + Light/Dark/System modes) and `InAssetPageHeader`.
- Deterministic `computeMigrationActionAvailability` disables premature/unsafe actions by backend state, RBAC entitlement, dry-run flag, and pre-write/post-write/recovery phase; supports sanitized JSON/CSV report export and redacts sensitive error text.

---

## 4. Verification Evidence (Batch 3 Closure)

- `npx tsx --test server/wave5Batch3Migration.test.ts server/wave5Batch1Migration.test.ts` — **7/7 PASSED** (Batch 3: **2/2**, Batch 1: **5/5**):
  - **Check 1 (Cutover & Recovery):** Premature cutover rejected, unauthorized & wrong-password cutover rejected, post-barrier source drift rejected preserving original source, clean cutover with session/OIDC/RBAC invalidation & persisted config, safe pre-write rollback, automatic rollback blocked after `enableDestinationBusinessWrites`, authorized post-write recovery rollback, and interrupted cutover -> `RECOVERY_REQUIRED` -> `503` write barrier -> Recovery Console resolution.
  - **Check 2 (Migration Centre Integration):** Global Admin RBAC (`401`/`403`), legacy bypass blocking (`409 LEGACY_*_BYPASS_BLOCKED`), enterprise API contracts & pathway status clarity, and deterministic UI state gating across all lifecycle/recovery states.
- TypeScript validation (`npm run lint` / `tsc --noEmit`) and production build (`npm run build`) verified cleanly with zero errors.

---

## 5. Deferred to Wave 8 (Live Infrastructure, Browser E2E & Full Regression)

- **Live Microsoft SQL Server Certification:** End-to-end live SQL Server transfer, reconciliation, cutover, and rollback have **not** been executed against a live Microsoft SQL Server instance in this environment (no live SQL Server host present); scheduled for Wave 8.
- **Live Browser E2E & Full Wave 1–5 Regression:** Full headless/browser UI walkthrough across all themes and complete Wave 1–5 regression suite execution are deferred to Wave 8.
- **Next Wave:** Wave 5 is closed. Do **not** begin Wave 6 until explicitly instructed.
