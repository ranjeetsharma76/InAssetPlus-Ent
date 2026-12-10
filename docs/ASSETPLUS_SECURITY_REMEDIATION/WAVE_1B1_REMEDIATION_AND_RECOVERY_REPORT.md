# AssetPlus Enterprise Edition — Wave 1B.1 Remediation & Recovery Architecture Report

**Date:** 2026-11-27  
**Application:** AssetPlus Enterprise Edition (Standalone)  
**Scope:** Wave 1B.1 Remediation + Independent Source Review Findings (`DEF-05` [P0], `DEF-04`, `DEF-06`, `DEF-09` targeted fix, `NEW-01`, `NEW-02`)  
**Wave Boundary:** **STOPPED AFTER WAVE 1B.1** (Phase 5B UI, Enterprise RBAC redesign, full production IIS packaging/deployment, and Wave 2 branding/dark-mode were intentionally NOT started).

---

## 1. Summary of Wave 1B.1 Fixes Implemented & Verified

### 1.1 DEF-05 (Elevated to P0) — Safe, Staged, Transactional Point-in-Time Restore
**Root Causes Eliminated in `server/routes/adminBackupRoutes.ts`:**
- Previously deleted operational table rows before copying backup records, disabled foreign keys without verification, swallowed per-table errors, preserved pre-restore sessions in `user_sessions`, swallowed outer restore execution errors, defaulted missing `PRAGMA integrity_check` results to `'ok'`, failed on `.inasset-backup` (`.tar.gz`) archives, and returned `success: true` even when restoration failed.

**Remediation (`server/services/backupRestoreService.ts`, `server/routes/adminBackupRoutes.ts`, `server.ts`):**
1. **Fail-Closed Pre-Restore Validation (Before Any Live Mutation):**
   - Verifies backup path confinement inside `BACKUPS_DIR` and validates the file's SHA-256 digest against the registered backup record using timing-safe comparison (`400 BACKUP_CHECKSUM_MISMATCH` on tamper).
   - Supports both raw SQLite snapshots (`.inasset-db` / `.db`) and full compressed archives (`.inasset-backup` / `.tar.gz`).
   - Inspects `.tar.gz` manifests before extraction and rejects absolute paths, `..` traversal (tar-slip), NUL bytes, symlinks, hardlinks, device nodes, and excessive entry counts (`>50,000`), followed by a post-extraction realpath confinement walk inside an isolated `0700` staging directory.
   - Opens the staged SQLite snapshot read-only and verifies:
     - Explicit `PRAGMA integrity_check` returns exactly one row with `integrity_check === 'ok'` (never defaulted).
     - Explicit `PRAGMA foreign_key_check` returns `0` violations.
     - Required core tables (`users`, `companies`, `assets`, `schema_migrations`, `system_security_settings`, `audit_logs`, `user_sessions`) exist.
     - At least one active `Administrator` account exists in the staged backup.
     - Every staged table and column is compatible with the live schema.
2. **Maintenance Mode & Concurrency Exclusivity:**
   - Rejects concurrent restore attempts with HTTP `409` (`RESTORE_IN_PROGRESS`).
   - Mounts `createRestoreLockMiddleware()` in `server.ts` returning HTTP `503` on business API routes while a restore executes.
   - Activates `emergency_maintenance_mode = 1` prior to mutating live state (restored automatically on rollback).
3. **Mandatory Verified Pre-Restore Safety Snapshot:**
   - Generates `PRE_RESTORE_SAFETY_<timestamp>.inasset-db` via `VACUUM INTO`, explicitly verifies `PRAGMA integrity_check === 'ok'` on the safety snapshot itself, and registers it in the preserved `backups` catalog before modifying operational tables.
4. **Atomic Transactional Restore + Strict Session Invalidation:**
   - Executes all table clears and parameterized row inserts inside a single `BEGIN IMMEDIATE ... COMMIT` transaction with `PRAGMA defer_foreign_keys = ON` and ZERO swallowed table errors.
   - Explicitly clears `user_sessions` (`DELETE FROM "user_sessions"`) and clears browser auth cookies (`InAsset.Auth.SessionToken`, `InAsset.Auth.UserId`) so every user—including the restoring administrator—must re-authenticate cleanly after restore.
   - Runs in-transaction `PRAGMA foreign_key_check` prior to `COMMIT` and records `RESTORE_EXECUTED` audit telemetry.
5. **Post-Restore Verification, Recoverable Document Swap & Tested Automatic Rollback:**
   - Verifies explicit post-restore `PRAGMA integrity_check === 'ok'`, `PRAGMA foreign_key_check` (`0` violations), and `0` active sessions.
   - Swaps `asset-documents/` recoverably for `.inasset-backup` archives.
   - Automatically rolls back both documents and the live database (from the pre-restore safety snapshot) on any mid-transaction or post-commit failure, records `RESTORE_FAILED_ROLLED_BACK`, and returns HTTP `400`/`500` with `success: false` and `rolledBack: true`. Never returns `success: true` after any failed step.
   - Remains fail-closed (`501 RESTORE_UNSUPPORTED_FOR_DIALECT`) for Microsoft SQL Server.

### 1.2 DEF-04 (P1) — Replace Vulnerable `xlsx@0.18.5` with `exceljs`
- Removed `xlsx@0.18.5` (2 HIGH advisories: Prototype Pollution & ReDoS) from `package.json` and lockfile.
- Installed `exceljs` and migrated all 3 server spreadsheet modules (`server/utils/exportHelpers.ts`, `server/services/reportGovernanceService.ts`, `server/assetImportService.ts`), updating all 13 async call sites across route handlers.
- Added spreadsheet formula-injection neutralization (`=`, `+`, `-`, `@`, `\t`, `\r` prefixing on non-numeric strings), prototype-pollution key filtering (`__proto__`, `constructor`, `prototype`), OOXML ZIP signature validation (`PK\x03\x04`), explicit rejection of unsupported legacy binary `.xls` payloads, and row/size caps (`25,000` rows / `10 MB`).
- Verified `0` HIGH or CRITICAL advisories via `bun audit`.

### 1.3 DEF-06 (P1) — Multi-Book `asset_financial_profiles` Uniqueness (`2026.11.005`)
- Added non-destructive versioned migration `2026.11.005` (`fix_financial_profile_multibook_uniqueness`) for both SQLite and Microsoft SQL Server in `server/database/versionedMigrations.ts`.
- Preserved all historical migration checksums (`2026.01.001`–`2026.11.004`).
- SQLite upgrade follows SQLite's documented 12-step table-rebuild procedure (`PRAGMA foreign_keys = OFF` outside transaction -> create new table with `UNIQUE(asset_id, financial_book_id, profile_revision)` -> copy all rows -> drop old -> rename -> recreate indexes -> verify `PRAGMA foreign_key_check === 0` inside transaction -> re-enable `PRAGMA foreign_keys = ON` in `finally`).
- SQL Server migration idempotently drops `UQ_asset_financial_profiles_asset_id_profile_revision`, adds `UQ_asset_financial_profiles_asset_book_revision`, and creates `idx_afp_asset_book_rev`.

### 1.4 DEF-09 (Retained as `Partially remediated`) — Targeted Unfiltered Report/Export Hardening
- Replaced `assertDomainReportAccess()` (which previously returned early on `null` domain filters) in `server/routes/reportRoutes.ts` with `resolveAllowedReportDomains()`, and added `resolveGovernanceDomainScope()` in `server/routes/reportGovernanceRoutes.ts`.
- Unfiltered report and export requests (`/api/reports/po`, `/po/items`, `/age`, `/location`, `/export.csv`, `/export.xlsx`, sign-off certificates, audit-pack preview/export/manifest, and scheduled report downloads) now automatically restrict ITAM-only users to ITAM/general scope and EAM-only users to EAM/general scope while keeping `Administrator`, `Finance`, and dual-domain users unrestricted within their tenant company.
- Retained `DEF-09` as **`Partially remediated`** pending the dedicated Enterprise RBAC workstream (granular permission matrices, scoped Company Administrators, and multi-company non-Admin access).

### 1.5 NEW-01 — Obsolete IIS Deployment Package Quarantined
- Moved `inasset-iis-publish.tar.gz` (internal files dated 12 November 2026, predating Wave 1A security fixes and bundling `dist/assets/aistudio/`) out of the workspace root to `archive/obsolete-packages/inasset-iis-publish.tar.gz`.
- Added `archive/obsolete-packages/OBSOLETE_DO_NOT_DEPLOY.md` explicitly marking the package obsolete and unsuitable for production deployment.
- Recorded fresh production packaging (`npm run build`), IIS/reverse-proxy packaging, and clean-environment deployment verification as outstanding requirements for the Production Packaging workstream.

### 1.6 NEW-02 — Public Engineering Artifact Exposure Closed
- Verified zero frontend (`src/`, `index.html`) or backend references to `/assets/aistudio/*`.
- Moved all 13 internal engineering files (`InAssetMgmt_Document_Pack_2026-11-03_b495432e.zip`, prompt transcripts, and screenshots) out of `public/assets/aistudio/` into `docs/internal-engineering-archive/aistudio/` and removed `public/assets/`.
- Added `blockRestrictedStaticArtifacts` middleware in `server.ts` ahead of static serving, returning `404` for dotfiles, `/assets/aistudio/*`, internal directories (`/docs`, `/archive`, `/data`, `/recovery-checkpoints`, `/server`, `/scripts`), and restricted archive/database/markdown/key/vault extensions.
- Verified clean `dist/` output after `npm run build` (zero `aistudio/`, `.zip`, `.db`, or audit `.md` files).

---

## 2. Recovery Architecture & Scope Separation (Critical Operational Notice)

**A source code export ZIP is NOT a complete application recovery backup.**

The exported application source ZIP contains only application source code, migration definitions, tests, and sanitized engineering documentation. It intentionally excludes operational databases, demonstration data, runtime backups, historical recovery checkpoints, uploaded asset attachments, local environment configuration, the encrypted secret vault, and protected encryption keys.

Production disaster recovery for AssetPlus Enterprise Edition requires five distinct, separately governed recovery layers:

| Recovery Layer | What It Covers | Authoritative Artifacts | Recovery Procedure |
| :--- | :--- | :--- | :--- |
| **1. Source & Build Recovery** | Application source code, versioned schema migrations, tests, and reproducible build artifacts | Git repository / release tags / verified source checkpoints (`recovery-checkpoints/source-checkpoint-*.tar.gz`) | Re-build from clean source (`npm ci && npm run build`); never deploy obsolete archives such as the 12 Nov 2026 IIS package (`NEW-01`). |
| **2. Database Recovery** | Operational business tables, financial ledger, depreciation schedules, audit logs, and `schema_migrations` | **SQLite:** verified `.inasset-db` snapshots (`VACUUM INTO`) or embedded DB inside `.inasset-backup`. **SQL Server:** native `BACKUP DATABASE` / point-in-time transaction log backups or managed cloud snapshots. | **SQLite:** staged, transactional `POST /api/admin/backups/restore` (validates SHA-256, integrity, FKs, invalidates all sessions, creates pre-restore safety snapshot, rolls back on failure). **SQL Server:** native `RESTORE DATABASE` / DBA runbook followed by migration checksum verification. |
| **3. Attachment & Document Recovery** | Uploaded invoices, warranty proofs, compliance certificates, and disposal documents | `data/asset-documents/` directory (bundled inside `.inasset-backup` full archives) or database-resident `asset_document_blobs` | Restored together with DB via `.inasset-backup` staged document swap (with automatic rollback on failure) or synchronized from enterprise file/object backup storage matching the DB restore timestamp. |
| **4. Configuration & Environment Recovery** | Active database provider selection, installation lifecycle state, reverse-proxy trust, and runtime settings | `data/runtime-db-config.json`, `data/installation-state.json`, deployment environment variables / IIS `web.config` | Restore sanitized runtime config files (non-secret routing metadata) and re-apply deployment environment variables from secret-free configuration management. |
| **5. Protected Key & Secret Vault Recovery** | Encrypted secret vault and its root/data encryption key material (DB credentials, SMTP/IdP secrets) | `data/secrets-vault.enc.json`, `data/secrets-keyring.manifest.json`, Protected Key Backup bundle, and platform key protector (Windows DPAPI / Azure Key Vault / orchestrator secret file) | **Never stored in source exports or ordinary DB backups.** Recover using the dedicated Secret Management Protected Key Backup & Cross-Server DR Restore workflow (verified in `server/secretManagement.test.ts`), then verify vault status is `HEALTHY / UNLOCKED` before opening business traffic. |
