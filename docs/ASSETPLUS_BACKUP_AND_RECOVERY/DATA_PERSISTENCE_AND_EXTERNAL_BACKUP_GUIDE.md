# AssetPlus Enterprise Edition — Data Persistence & External Backup Guide

**Application:** AssetPlus Enterprise Edition (Standalone)  
**Date:** 2026-11-27

---

## 1. Honest Persistence Status in the AI Studio Preview Container

> **IMPORTANT OPERATIONAL DISCLOSURE:**  
> In the current AI Studio preview runtime, **no external cloud storage bucket (GCS/S3/Azure Blob), automated off-host replication, or persistent external database server is configured.** All runtime artifacts under `data/` (`inasset.db`, `backups/`, `asset-documents/`, `secrets-vault.enc.json`, `installation-state.json`) reside inside the ephemeral container filesystem and **will be lost if the container environment resets** (as forensically confirmed on `2026-11-27T09:12:22Z`).

To preserve data across container resets or host rebuilds, administrators MUST explicitly export backups **outside the container** to their local workstation or enterprise storage.

---

## 2. Exact UI Steps to Generate and Download an External Backup Archive

Verified directly against `src/pages/BackupRestoreView.tsx` and `server/routes/adminBackupRoutes.ts`:

1. **Sign in as an Administrator** (`role_code === 'Administrator'`).
2. **Navigate to Backup & Restore:**
   - Open the left navigation bar -> **Admin Workspace** -> **Backup & Restore** (`admin-backup`), **OR**
   - Press the Command Palette shortcut and select **Backup & Restore**.
3. **Create a Consistent Snapshot:**
   - Under the **On-Demand Snapshot** card, enter a descriptive backup name (or keep the default timestamped name).
   - Select **Full Backup (Database + Asset Documents)** (`scope: 'FULL'`, `includes_documents: 1`) for complete `.inasset-backup` export, or **Database Only** (`scope: 'DB_ONLY'`) for `.inasset-db`.
   - Click **Generate Backup** (calls `POST /api/admin/backups/generate`, running consistent `VACUUM INTO` + integrity verification + manifest v2 packaging).
4. **Verify Integrity Before Export:**
   - Click **Verify** on the generated backup row in **Backup History** (calls `POST /api/admin/backups/:id/verify`), confirming `PRAGMA integrity_check = ok` and SHA-256 digest match.
5. **Download to External Storage:**
   - Click **Download Latest Archive** in the summary card, **OR** click the **Download** icon on any row in the **Backup History** table (calls `GET /api/admin/backups/:id/download` with `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`).
6. **Confirm Digest Off-Host:**
   - Save the downloaded `.inasset-backup` file to durable off-host storage (encrypted local disk, SharePoint/OneDrive enterprise vault, or object storage).
   - Verify the local SHA-256 checksum (`sha256sum <file>` or PowerShell `Get-FileHash -Algorithm SHA256 <file>`) matches the `sha256_hash` recorded in Backup History.

---

## 3. Five-Layer Enterprise Persistence Checklist

For production deployments (Windows Server / IIS or Linux/Container with external persistent volumes or SQL Server), configure external backup retention across **all five layers**:

| Layer | Files / System | Included in UI `.inasset-backup`? | Recommended External Backup Mechanism |
|---|---|---|---|
| **1. Operational Database** | SQLite `data/inasset.db` (incl. `asset_document_blobs`) OR Microsoft SQL Server DB | Yes (SQLite only) | UI/API `.inasset-backup` download (SQLite) or native SQL Server Full + Diff + Transaction Log backups (`.bak`/`.trn`) |
| **2. Filesystem Attachments** | `data/asset-documents/` | Yes (when `FULL` scope selected) | Included in `.inasset-backup`; for SQL Server deployments, store in `asset_document_blobs` or replicate shared document volume |
| **3. Encrypted Runtime Config & Lifecycle** | `data/db-runtime-config.enc.json`, `data/installation-state.json` | **No** (excluded by design) | Host configuration backup / persistent volume snapshot |
| **4. Secret Vault & Keyring Manifest** | `data/secrets-vault.enc.json`, `data/secrets-keyring.manifest.json`, `data/secrets-audit.json` | **No** (excluded by design) | Host persistent volume backup + audit archive |
| **5. Protected Key Backup (RMK/DEK)** | Offline key recovery bundle exported via **Admin -> Secret Management** | **No** (strictly separated) | Store offline in enterprise HSM / Azure Key Vault / password manager **separately** from database and vault backups |

---

## 4. Database Attachments vs. Filesystem Attachments

- **Database-Resident Document Blobs (`asset_document_blobs`):** Restored automatically in **both** `DB_ONLY` (`.inasset-db`) and `FULL` (`.inasset-backup`) restores.
- **Filesystem Documents (`data/asset-documents/`):** Restored **only** when using a `FULL` (`.inasset-backup`) archive generated with `includes_documents: 1`.
