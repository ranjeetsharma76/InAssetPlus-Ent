# AssetPlus Enterprise Edition — Backup and Restore Architecture

**Application:** AssetPlus Enterprise Edition (Standalone)  
**Date:** 2026-11-27  
**Primary Modules:** `server/services/backupRestoreService.ts`, `server/routes/adminBackupRoutes.ts`, `server/services/alertEngine.ts`, `server/services/reportGovernanceService.ts`

---

## 1. Architectural Scope & Provider Boundaries

AssetPlus Enterprise Edition currently implements in-app backup and restoration exclusively for the **SQLite operational provider**. When the active provider is Microsoft SQL Server (`dialect === 'mssql'`), backup and restore routes fail closed with an explicit message directing administrators to use native SQL Server backup/restore tooling (`.bak` / point-in-time recovery) paired with Secret Vault Protected Key Backup.

### What Is Included vs. Excluded in Application Backups

| Recovery Layer | DB-Only (`.inasset-db`) | Full Archive (`.inasset-backup`) | Restoration Behavior |
|---|---|---|---|
| Operational SQLite Database (all 69 tables) | **Included** | **Included** | Restored transactionally inside SQLite (`BEGIN IMMEDIATE` ... `COMMIT` / `ROLLBACK`) |
| Database-Resident Document Blobs (`asset_document_blobs`) | **Included** | **Included** | Restored atomically as part of the SQLite database tables |
| Filesystem Asset Documents (`data/asset-documents/`) | Excluded | **Included** | Swapped via staged directory rename after DB commit, with automatic rollback if swap fails |
| Encrypted Runtime Configuration (`data/db-runtime-config.enc.json`) | **Excluded** | **Excluded** | Preserved untouched on host; must be backed up independently |
| Installation Lifecycle Metadata (`data/installation-state.json`) | **Excluded** | **Excluded** | Preserved untouched on host; prevents unintended re-provisioning drift |
| Secret Vault & Keyring (`data/secrets-vault.enc.json`, `data/secrets-keyring.manifest.json`) | **Excluded** | **Excluded** | Preserved untouched; NEVER overwritten by DB restore |
| Independent Protected Key Backup (RMK/DEK recovery artifact) | **Excluded** | **Excluded** | Managed exclusively via Secret Management Protected Key Backup workflow |

---

## 2. Consistent Backup Generation Pipeline (`POST /api/admin/backups/generate`)

1. **Authorization:** Requires authenticated `Administrator` session (`role_code === 'Administrator'`).
2. **Consistent Snapshot:** Executes `VACUUM INTO '<temp-sqlite-path>'` on the active SQLite provider. Unlike raw file copy (`fs.copyFileSync`), `VACUUM INTO` captures a complete, transactionally consistent snapshot including uncheckpointed WAL pages.
3. **Snapshot Integrity Check:** Opens the newly created snapshot read-only and verifies `PRAGMA integrity_check = ok` and `PRAGMA foreign_key_check` returns `0` violations.
4. **Packaging:**
   - `DB_ONLY`: Moves verified snapshot to `data/backups/<name>.inasset-db`.
   - `FULL`: Writes a `manifest_<timestamp>.json` (format version `2`) containing `db_filename`, `db_sha256`, `schema_version`, `includes_documents`, `includes_database_blobs: true`, and `excluded_recovery_layers`, then packages the DB, manifest, and `asset-documents/` (if present) into `data/backups/<name>.inasset-backup` (`.tar.gz`).
5. **Cataloging & Digest:** Computes SHA-256 over the final artifact and inserts metadata into the `backups` table.

---

## 3. Staged, Fail-Closed Restoration Pipeline (`POST /api/admin/backups/restore`)

```
[Admin Auth + Re-Auth Password / DB-Independent Recovery Auth]
        │
        ▼
[1. Acquire Exclusive Restore Lock -> HTTP 503 Maintenance Mode for non-admin APIs]
[2. Suspend Registered Background Schedulers (alertEngine, reportGovernance) & await settle]
[3. Validate Artifact Path Containment & Cataloged SHA-256 (timing-safe)]
[4. Stage Extraction (for .inasset-backup): Reject path traversal, symlinks, devices,
    invalid manifest v2, mismatched db_sha256]
[5. Stage SQLite Validation:
    - PRAGMA integrity_check = ok
    - PRAGMA foreign_key_check = 0
    - Verify required tables & historical schema_migrations checksums
    - Upgrade older supported DBs (e.g., 2026.11.003 / 2026.11.004) in staging via runPendingMigrations()
    - Quarantine legacy non-scrypt$ local credentials (is_active=0 + locked sentinel)
    - Verify >= 1 active Administrator with valid scrypt$ hash remains
    - Re-run integrity_check & foreign_key_check]
[6. Pre-Restore Safety Snapshot: VACUUM INTO pre-restore safety file]
[7. Write Durable 0o600 Crash Marker (.restore-in-progress.json -> phase: APPLYING_DATABASE)]
[8. Transactional SQLite Apply (PRAGMA foreign_keys = OFF only inside isolated transaction,
    PRAGMA defer_foreign_keys = ON, clear + copy tables, wipe user_sessions completely,
    verify PRAGMA foreign_key_check = 0 BEFORE COMMIT, COMMIT or ROLLBACK)]
[9. Update Crash Marker -> phase: SWAPPING_DOCUMENTS (if FULL archive)]
[10. Swap data/asset-documents/ via staged rename; if swap fails -> restore previous docs
     AND roll back operational SQLite DB from pre-restore safety snapshot]
[11. Post-Restore Integrity & FK Verification on Live DB]
[12. Clear Crash Marker, Resume Registered Schedulers, Release Maintenance Lock]
```

---

## 4. Honest Atomicity Boundary & Crash/Interruption Behavior

- **Within SQLite:** Database restoration is genuinely transactional — any error during table copy, schema mismatch, or pre-commit `PRAGMA foreign_key_check` triggers an immediate `ROLLBACK`, leaving the live operational database untouched.
- **Across SQLite + Filesystem (`data/asset-documents/`):** A SQLite transaction cannot natively wrap OS filesystem directory renames into a single kernel-level atomic commit.
  - **Handled runtime failures:** If filesystem swap fails after DB commit, `backupRestoreService.ts` automatically reverses any partial directory rename AND restores the operational SQLite database from the pre-restore `VACUUM INTO` safety snapshot, returning `success: false, rolledBack: true`.
  - **Abrupt process termination / power loss / container kill between Steps 8 and 10:** If the Node.js process is hard-killed (`SIGKILL`) immediately after SQLite commits but before filesystem swap completes, the durable `0o600` journal file `data/.restore-in-progress.json` remains on disk recording `phase: 'SWAPPING_DOCUMENTS'`, `safetyFilePath`, and `docsBackupSwapDir`. Administrators can detect this state via `getInterruptedRestoreMarker()` and reconcile manually from the preserved safety snapshot and swap directory as documented in `DISASTER_RECOVERY_RUNBOOK.md`.
