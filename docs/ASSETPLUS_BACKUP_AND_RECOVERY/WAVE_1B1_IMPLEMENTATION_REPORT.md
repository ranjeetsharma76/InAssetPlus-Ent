# AssetPlus Enterprise Edition — Wave 1B.1 Implementation Report

**Application:** AssetPlus Enterprise Edition (Standalone)  
**Date:** 2026-11-27  
**Defects Addressed:** `DEF-05` (P0), `DEF-09` (Targeted), `NEW-01` (P1), `NEW-02` (P1)  
**Related Integrated Closures:** `DEF-04` (P1 — see `SPREADSHEET_ENGINE_MIGRATION_REPORT.md`), `DEF-06` (P1 — see `MULTI_BOOK_FINANCIAL_VALIDATION_REPORT.md`)

---

## 1. Executive Summary

Wave 1B.1 replaced the unsafe table-by-table deletion restore routine (`DEF-05`, elevated to P0 after independent source review) with a fail-closed, staged, transactionally recoverable SQLite restoration engine (`server/services/backupRestoreService.ts`), hardened backup archive creation and download (`server/routes/adminBackupRoutes.ts`), closed unfiltered domain authorization and governance tenant isolation gaps (`DEF-09`), quarantined the obsolete 12 November 2026 IIS deployment package (`NEW-01`), and removed internal engineering artifacts from publicly served static directories (`NEW-02`).

During integrated Wave 1B/1C closure validation, five additional `DEF-05` hardening enhancements were implemented and verified by automated acceptance tests:
1. Archive manifest v2 validation (`format_version: 2`, `db_filename`, timing-safe `db_sha256`, `schema_version`, `includes_database_blobs`, `excluded_recovery_layers`).
2. Staged schema migration upgrade for older supported SQLite databases (`2026.11.003`, `2026.11.004`) with historical migration checksum verification and fail-closed rejection of tampered or unrecognized schemas.
3. Automatic quarantine of restored legacy non-`scrypt$` local user credentials (`is_active = 0`, locked hash sentinel) and mandatory verification that at least one active Administrator with valid salted `scrypt$` credentials exists before committing restoration.
4. Background scheduler suspension and safe resumption registry (`alertEngine`, `reportGovernance`) preventing concurrent DB ticks during restoration.
5. Atomic `0o600` durable recovery marker (`.restore-in-progress.json`) enabling deterministic post-crash detection of interrupted filesystem swaps.

---

## 2. Modified & Created Files

### `DEF-05` — Safe Backup & Restoration
- `server/services/backupRestoreService.ts`: Staged extraction, tar-slip/symlink/device entry blocking, manifest v2 verification, staged SQLite `integrity_check` & `foreign_key_check`, historical migration validation + staged `runPendingMigrations` upgrade, legacy credential quarantine + admin lockout guard, pre-restore `VACUUM INTO` safety snapshot, maintenance-mode lock middleware (`createRestoreLockMiddleware`), scheduler participant registry (`registerRestoreSchedulerParticipant`), transactional SQLite `ATTACH` + `DELETE`/`INSERT` restore with automatic rollback, mandatory `user_sessions` invalidation, filesystem `asset-documents` swap with rollback on failure, and durable `.restore-in-progress.json` crash marker.
- `server/routes/adminBackupRoutes.ts`: Consistent `VACUUM INTO` backup generation (`DB_ONLY` `.inasset-db` and `FULL` `.inasset-backup` tar.gz with manifest v2), SHA-256 verification endpoint, authenticated `nosniff` archive download endpoint (`GET /api/admin/backups/:id/download`), Administrator re-authentication (`admin_password`) and DB-independent recovery authorization support.
- `server/services/alertEngine.ts` & `server/services/reportGovernanceService.ts`: Registered with `registerRestoreSchedulerParticipant()` and guarded scheduled ticks against `isRestoreInProgress()`.

### `DEF-09` — Domain Authorization & Governance Company Isolation
- `server/routes/reportRoutes.ts`, `server/routes/reportGovernanceRoutes.ts`, `server/services/reportGovernanceService.ts`: Enforced strict `ITAM` / `EAM` domain filtering even when callers omit explicit domain filters, and enforced company tenant scoping on audit-pack previews, exports, and employee clearance certificates.

### `NEW-01` — Obsolete IIS Package Quarantine
- Moved `inasset-iis-publish.tar.gz` (dated 12 November 2026, predating Wave 1A security remediation) out of repository root to `archive/obsolete-packages/inasset-iis-publish.tar.gz` with explicit `archive/obsolete-packages/OBSOLETE_DO_NOT_DEPLOY.md` notice.

### `NEW-02` — Public Engineering Artifact Exposure Remediation
- Moved internal engineering prompts, documentation ZIPs, and screenshots out of `public/assets/aistudio/` into `docs/internal-engineering-archive/`.
- Hardened static file middleware in `server.ts` to deny `/assets/aistudio`, `.zip`, `.tar`, `.tar.gz`, `.db`, `.sqlite`, `.md`, and hidden files while continuing to serve legitimate branding assets (`/favicon.ico`, `/inteva-logo*.png`, `/wallpapers/*`).
- Verified `npm run build` output (`dist/`) contains zero internal engineering artifacts.

---

## 3. Verification Summary

- `server/wave1b1Remediation.test.ts`: **8/8 PASS** (exit `0`, `4,129 ms`).
- `server/wave1b1cClosureAcceptance.test.ts`: **5/5 PASS** (exit `0`, `5,236 ms`).
- `server/wave1aSecurity.test.ts`: **3/3 PASS** (exit `0`, `4,337 ms`).
- `tsc --noEmit` (`lint_applet`): **PASS** (exit `0`).
- `npm run build` (`compile_applet`): **PASS** (exit `0`).
