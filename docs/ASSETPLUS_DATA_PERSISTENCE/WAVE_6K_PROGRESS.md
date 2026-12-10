# AssetPlus Enterprise Edition — Wave 6K: Permanent Data Persistence, Backup & Recovery Remediation

**Status:** Complete & Verified (Ready for User Review — Wave 7 Not Started)  
**Date:** 2026-12-08  
**Scope:** Critical operational remediation for ephemeral container data loss, centralized persistent runtime storage, secure Restore from Local Computer (Administration + Recovery Console), automated scheduled backups with last-verified retention safeguards, and honest Storage Health diagnostics.

---

## 1. Confirmed Root Cause of Repeated Data Loss

### Infrastructure Cause (Primary)
- In Google AI Studio preview containers, `/app/applet` and `/app/applet/data` reside on **ephemeral container overlay storage**.
- Whenever the AI Studio workspace container is recreated, recycled, or idle-reset, all local SQLite database files (`inasset.db`, WAL/SHM journals), document attachments, backup archives, installation state, and Secret Vault files stored inside the container filesystem are destroyed by the host platform.
- No separate persistent volume mount is exposed inside the AI Studio preview container; therefore, **permanent cross-container persistence cannot be guaranteed inside Google AI Studio itself** and must be achieved by running AssetPlus on a persistent Windows or Linux host/server with an external or durable `INASSET_DATA_DIR` (or Microsoft SQL Server) plus downloadable external backup copies.

### Application & Operational Gaps Remediated in Wave 6K
1. **No Restore from Local Computer:** `Administration → Backup & Restore` and the Enterprise Recovery Console only restored archives already present on the server filesystem, leaving administrators unable to upload `.inasset-backup` files saved on their local Windows computer after a container reset or server rebuild.
2. **Stale Static Storage Paths:** Startup/runtime path constants were previously resolved only once at module import time rather than dynamically honoring `INASSET_DATA_DIR`, and lacked startup filesystem readiness, permission, and storage-classification checks.
3. **Unscheduled Automated Backups:** `backup_schedules` existed in the schema, but no active background scheduler executed due schedules, auto-verified archives, pruned old copies safely while protecting the last verified copy, or raised failure alerts.
4. **Archive Decompression-Bomb & Recovery-DB Restore Hardening:** Streaming uploads needed configurable size and uncompressed-extraction caps, and Missing-DB Recovery Console restores needed nullable pre-restore safety snapshot `created_by_user_id` handling when restoring onto a newly initialized empty SQLite placeholder.

---

## 2. Centralized Persistent Runtime Storage (`INASSET_DATA_DIR`)

All runtime operational artifacts now resolve dynamically through `server/database/paths.ts` (`resolveRuntimeStoragePaths()`):

| Runtime Component | Resolved Location under `INASSET_DATA_DIR` |
|---|---|
| SQLite Database & Journals | `<INASSET_DATA_DIR>/inasset.db` (+ `-wal`, `-shm`) |
| Document Attachments | `<INASSET_DATA_DIR>/asset-documents/` |
| Backup Archives & Safety Snapshots | `<INASSET_DATA_DIR>/backups/` |
| Isolated Upload Staging | `<INASSET_DATA_DIR>/staging-uploads/` |
| Recovery Checkpoints & Markers | `<INASSET_DATA_DIR>/recovery/` & `<INASSET_DATA_DIR>/restore-in-progress.json` |
| Runtime & Installation State | `<INASSET_DATA_DIR>/runtime-config.json` & `installation-state.json` |
| Secret Vault & Key Custody | `<INASSET_DATA_DIR>/secret-vault.enc.json` & `vault-keyring.json` |
| Out-of-Band Migration State | `<INASSET_DATA_DIR>/migration-jobs/` & `cutover-state.json` |
| Durable Scheduler Telemetry | `<INASSET_DATA_DIR>/scheduler-state.json` |

### Fail-Closed Validation & Honest Classification
- `validateRuntimeDataDirectory()` validates directory existence, non-file path, read/write/rename probe readiness, and disk space before opening the database.
- **Zero Silent Fallback:** When `INASSET_DATA_DIR` is explicitly configured and unavailable, unwritable, or blocked by an invalid path, startup fails closed (`RECOVERY_REQUIRED_PROVIDER_UNAVAILABLE`) rather than silently falling back to a temporary or workspace directory.
- **Storage Classification:** Classifies storage honestly as:
  - `EPHEMERAL_CONTAINER` (e.g., AI Studio `/app/applet/data`, `/tmp`, container workspace) — surfaced via a prominent warning banner in `Administration → Backup & Restore` and `/api/health`.
  - `PERSISTENT_LOCAL` (explicitly configured host directory such as `C:\AssetPlusData` or `/var/lib/assetplus`).
  - `PERSISTENT_EXTERNAL` (explicit external/network mount or remote Microsoft SQL Server).

---

## 3. Recommended Persistent Deployment Setup

### Persistent Windows Host (PowerShell)
```powershell
$env:NODE_ENV = "production"
$env:INASSET_DATA_DIR = "C:\ProgramData\AssetPlus\data"
$env:INASSET_MAX_BACKUP_UPLOAD_MB = "512"
$env:INASSET_MAX_BACKUP_UNCOMPRESSED_MB = "2048"
npm run build
npm run start
```

### Persistent Linux Host (systemd / bash)
```bash
export NODE_ENV=production
export INASSET_DATA_DIR=/var/lib/assetplus
export INASSET_MAX_BACKUP_UPLOAD_MB=512
export INASSET_MAX_BACKUP_UNCOMPRESSED_MB=2048
npm run build
npm run start
```

*Keep `INASSET_DATA_DIR` strictly outside the source repository and `dist/` build output so upgrades never touch operational data.*

---

## 4. Restore from Local Computer (Admin UI & Recovery Console)

### Unified Pipeline (Reusing Wave 1 `executeSafePointInTimeRestore`)
1. **Browser File Selector & Drag-and-Drop:** Supports `.inasset-backup` and `.inasset-db` files selected directly from the administrator's local computer (Windows/macOS/Linux) with real-time XHR upload progress. No server-side path assumption.
2. **Bounded Streamed Upload & Isolation:**
   - Admin endpoint: `POST /api/admin/backups/upload-stage` (Platform RBAC `ADMIN_MANAGE`, same-origin/CSRF `X-Requested-With`, bounded stream capped by `INASSET_MAX_BACKUP_UPLOAD_MB`, default 512 MB).
   - Recovery Console endpoint: `POST /api/provisioning/recovery/backups/upload` (Recovery session token + CSRF check).
   - Files are streamed into isolated `<INASSET_DATA_DIR>/staging-uploads/<uuid>/` with automatic expiry cleanup and immediate cleanup on rejection or cancellation.
3. **Deep Security & Integrity Validation (Zero Trust on Uploaded Input):**
   - Rejects corrupted archives, invalid formats, path traversal (`..`, absolute paths), symlinks/hardlinks/special tar entries, and decompression bombs (`INASSET_MAX_BACKUP_UNCOMPRESSED_MB`, default 2048 MB).
   - Verifies archive SHA-256, embedded SQLite `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, required core tables, migration checksum authenticity, attachment manifest/checksum integrity, and presence of at least one active Administrator with hardened credentials.
4. **Full Restore Preview & Explicit Authorization:**
   - Displays archive metadata, SHA-256, schema version & compatibility status (`CURRENT`, `OLDER_SUPPORTED_UPGRADEABLE`, `INCOMPATIBLE_NEWER`, `TAMPERED_OR_INVALID`), exact forward migrations queued, live-vs-restored record impact counts (companies, sites, assets, employees, financial profiles/transactions, GL entries, users, active admins, RBAC assignments, documents), Vault key-custody compatibility, and the **Identity Restoration Policy**.
   - Requires explicit destructive confirmation checkbox + administrator password reauthentication (in Admin UI) or Recovery Console session confirmation (`CONFIRM_RECOVERY_RESTORE` + operational reason).
5. **Older-Backup Compatibility (e.g., `AssetPlus_Inteva_India_Demo_Full.inasset-backup`):**
   - Older supported schemas (including pre-Wave-6 archives) are upgraded cleanly inside an isolated staged copy via additive versioned migrations (`2026.12.001` through `2026.12.006`) before transactional activation, preserving original historical records and attachments.
   - Pre-restore safety snapshot is automatically created before replacing live data; all active user sessions are invalidated upon completion so administrators sign in with restored credentials.

---

## 5. Automated Scheduled Backups, Retention & Schema Additive Migration

- **Additive Dual-Dialect Migration `2026.12.006`:** Appended cleanly to both `SQLITE_MIGRATIONS` and `MSSQL_MIGRATIONS` (all historical `2026.01.001`–`2026.12.005` checksums preserved untouched):
  - Adds `retention_days`, `destination_dir`, `last_verified_at`, `last_error`, `consecutive_failures` to `backup_schedules`.
  - Adds `verification_status`, `last_verified_at`, `source_origin` to `backups`.
- **Background Scheduler (`server/services/backupSchedulerService.ts`):**
  - Registered with the unified restore/migration maintenance barrier so scheduled runs pause safely during restores or migrations.
  - Produces consistent SQLite `VACUUM INTO` snapshots + full `.inasset-backup` archives with per-document SHA-256 checksums, automatically runs deep post-creation verification, and persists durable telemetry to `<INASSET_DATA_DIR>/scheduler-state.json`.
  - **Last-Verified Backup Protection:** Retention pruning (`retention_count` and `retention_days`) AND manual `DELETE /api/admin/backups/:id` refuse to remove the last verified recoverable backup (`409 LAST_VERIFIED_BACKUP_PROTECTED`).
  - **Failure Alerts:** Failed scheduled backups record `last_error`/`consecutive_failures` and emit a critical `BACKUP_SCHEDULE_FAILED` event through the Wave 6I automation/notification pipeline.
  - **Protected Key Backup Separation:** Vault encryption keys remain strictly separate from operational `.inasset-backup` archives and can be exported/restored explicitly via Protected Key Backup & Recovery.

---

## 6. Focused Verification Results (`server/wave6KPersistenceAndRestore.test.ts`)

Both isolated verification checks executed against temporary `INASSET_DATA_DIR` sandboxes without touching the operational database or regenerating demo data:

| Check | Scope Verified | Result |
|---|---|---|
| **Check 1: Local Backup Upload & Restore** | Storage Health API; streamed HTTP upload of an older pre-Wave-6 (`2026.11.012`) `.inasset-backup` archive; full Restore Preview showing `OLDER_SUPPORTED_UPGRADEABLE` + queued Wave 6A–6K migrations (`2026.12.001`–`2026.12.006`); rejection + staging cleanup for corrupted, path-traversal (`../`), symlink, and decompression-bomb archives; password-reauthenticated restore; post-restore DB integrity (`PRAGMA integrity_check` + `foreign_key_check`), forward-migrated schema (`2026.12.006`), restored company/asset/financial profile/user/attachment parity, session invalidation, and restored admin login; interrupted-restore marker blocking. | **PASS** (1,967 ms) |
| **Check 2: Persistence, Scheduler & Missing-DB Recovery** | Fail-closed validation when configured `INASSET_DATA_DIR` is unavailable (no silent fallback); full persistence across process shutdown & restart with isolated `INASSET_DATA_DIR` (database records, attachments, admin login, and Secret Vault unseal); automated scheduled backup creation + post-creation deep verification; retention pruning and HTTP `DELETE` (`409 LAST_VERIFIED_BACKUP_PROTECTED`) preserving the last verified copy; scheduled backup failure recording + Wave 6I `BACKUP_SCHEDULE_FAILED` alert; production missing-DB fail-closed `RECOVERY_REQUIRED_MISSING_DB` (no unauthorized empty DB recreation); Recovery Console local backup upload, preview, confirmed restore, and full post-recovery data + attachment verification. | **PASS** (1,618 ms) |

> **Honest Persistence Boundary:** Check 2 verifies full persistence across **application process restarts** when backed by a persistent `INASSET_DATA_DIR`. Inside Google AI Studio's preview environment, **container recreation** still wipes container-local files; durable external host storage (`INASSET_DATA_DIR` on Windows/Linux or Microsoft SQL Server) plus downloaded local backup copies are required for permanent retention.

---

## 7. Build, Lint & Security Verification

- Targeted Wave 6K security review confirmed parameterized queries, safe tar/path confinement, CSRF & platform RBAC enforcement, bounded streamed uploads, and zero raw HTML injection in modified UI views.
- TypeScript build (`compile_applet`) and static lint (`lint_applet`) executed cleanly.
