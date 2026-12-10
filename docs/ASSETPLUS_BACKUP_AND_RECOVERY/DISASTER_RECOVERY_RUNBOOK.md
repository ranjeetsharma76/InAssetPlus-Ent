# AssetPlus Enterprise Edition — Disaster Recovery Runbook

**Application:** AssetPlus Enterprise Edition (Standalone)  
**Date:** 2026-11-27  
**Audience:** System Administrators, Infrastructure Operations, Database Administrators

---

## 1. Recovery Layers Overview

A complete AssetPlus Enterprise Edition recovery requires coordinating **five distinct persistence layers**:
1. **Operational Database:** SQLite (`data/inasset.db`, including `asset_document_blobs`) or Microsoft SQL Server database.
2. **Filesystem Asset Documents:** `data/asset-documents/` (included in `FULL` `.inasset-backup` archives; excluded in `DB_ONLY` `.inasset-db`).
3. **Encrypted Runtime Configuration & Lifecycle Metadata:** `data/db-runtime-config.enc.json` and `data/installation-state.json`.
4. **Secret Vault & Keyring Manifest:** `data/secrets-vault.enc.json` and `data/secrets-keyring.manifest.json`.
5. **Independent Protected Key Backup:** Passphrase-protected RMK/DEK key backup artifact exported via Secret Management (stored offline/separately from the vault).

> **CRITICAL:** Never regenerate encryption keys or delete a locked Secret Vault if secrets are required. Restoring an application `.inasset-backup` archive does **NOT** restore the Secret Vault or Protected Key Backup.

---

## 2. Scenario A — Standard SQLite Restoration via UI / API

### Pre-Flight Checklist
1. Confirm the target backup archive is listed in **Admin -> Backup & Restore** and click **Verify** (`POST /api/admin/backups/:id/verify`) to validate SHA-256 and archive integrity.
2. Confirm you have the current Administrator password (required for re-authentication).
3. Notify active users that the application will briefly enter maintenance mode (`HTTP 503`) and invalidate all active sessions upon completion.

### Execution Steps
1. Open **Admin Workspace -> Backup & Restore** (`admin-backup`).
2. Select the verified backup row in **Backup History** and click **Restore**.
3. Enter your Administrator password and confirm the restoration dialog.
4. Wait for the response:
   - `success: true`: Database restored, post-restore `PRAGMA integrity_check = ok` and `foreign_key_check = 0` passed, background schedulers resumed, and all active sessions invalidated.
   - `success: false, rolledBack: true`: An error occurred and the system automatically restored the pre-restore safety snapshot. Review the error message; operational data remains intact.
5. Sign in again using valid Administrator credentials.
6. If restoring an older supported database (`2026.11.003` or `2026.11.004`), check `migrationsUpgraded` and `legacyCredentialsQuarantined` in the restore summary; reset passwords for any quarantined legacy local accounts before re-enabling them.

---

## 3. Scenario B — Recovery After Abrupt Process Crash Mid-Restore

If the host crashes or the Node.js process receives `SIGKILL` during the filesystem swap window after SQLite commit:
1. Check for the presence of `data/.restore-in-progress.json` (permissions `0o600`).
2. Inspect its JSON fields:
   - `phase`: `'APPLYING_DATABASE'` or `'SWAPPING_DOCUMENTS'`
   - `safetyFilePath`: Path to the verified pre-restore `VACUUM INTO` SQLite snapshot inside `data/backups/`
   - `docsBackupSwapDir`: Path to the preserved pre-restore `asset-documents` swap directory (if `FULL` restore)
3. **To roll back cleanly to pre-restore state:**
   - Stop the AssetPlus server process.
   - Copy `safetyFilePath` over `data/inasset.db` and remove stale `data/inasset.db-wal` and `data/inasset.db-shm`.
   - If `docsBackupSwapDir` exists, move it back to `data/asset-documents/`.
   - Remove `data/.restore-in-progress.json`.
   - Start AssetPlus and run `PRAGMA integrity_check;` and `PRAGMA foreign_key_check;`.
4. **To finish forward recovery:**
   - Extract `asset-documents/` from the verified `.inasset-backup` archive into `data/asset-documents/` (after confirming tar entry safety), remove `data/.restore-in-progress.json`, and restart AssetPlus.

---

## 4. Scenario C — Missing or Wiped Operational Database (`RECOVERY_REQUIRED_MISSING_DB`)

When `data/installation-state.json` records a previously provisioned instance but `data/inasset.db` is missing or contains zero users:
- AssetPlus automatically enters `RECOVERY_REQUIRED_MISSING_DB` (fail-closed; business APIs return `503`; automatic re-provisioning is blocked).
- **Path 1 (Reattach / Restore):** Restore the verified `.inasset-db` (or extract the SQLite DB from `.inasset-backup`) to `data/inasset.db`, restore `data/asset-documents/`, verify integrity (`PRAGMA integrity_check = ok`), and restart the server.
- **Path 2 (Authorized Fresh Reprovision):** Only when intentionally rebuilding a clean environment, provide explicit `AUTHORIZE_FRESH_REPROVISION` confirmation along with a separate setup credential as enforced by Phase 5A recovery guardrails.

---

## 5. Scenario D — Cross-Server Rebuild with Secret Vault Recovery

1. Provision the new host OS and deploy the verified AssetPlus Enterprise Edition release build (never use obsolete archives in `archive/obsolete-packages/`).
2. Restore the Secret Vault artifacts (`data/secrets-vault.enc.json`, `data/secrets-keyring.manifest.json`) and execute Protected Key Backup restore using the offline recovery passphrase (see `docs/SECRET_MANAGEMENT_OPERATIONS.md`).
3. Restore `data/db-runtime-config.enc.json` and `data/installation-state.json`.
4. Restore the database (`data/inasset.db` for SQLite or native `.bak` restore for Microsoft SQL Server) and `data/asset-documents/`.
5. Start AssetPlus, verify Secret Vault status is healthy/unlocked, sign in as Administrator, and confirm record counts and financial close hashes.
