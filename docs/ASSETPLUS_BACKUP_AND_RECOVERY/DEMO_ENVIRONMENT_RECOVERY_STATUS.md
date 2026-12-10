# AssetPlus Enterprise Edition — Demo Environment Recovery Status & Vault History Reconciliation

**Application:** AssetPlus Enterprise Edition (Standalone)  
**Date:** 2026-11-27

---

## 1. Current Operational Database Inventory (`data/inasset.db`)

Inspected read-only (and snapshotted via `VACUUM INTO` to `recovery-checkpoints/db-backup-20261127-pre-wave1b1c-closure.sqlite`, `761,856` bytes):

- **SQLite Integrity:** `PRAGMA integrity_check = ok`
- **Foreign Key Integrity:** `PRAGMA foreign_key_check` -> `0` violations
- **Table Count:** `69` tables
- **Applied Migrations (`5`):** `2026.01.001`, `2026.11.002`, `2026.11.003`, `2026.11.004`, `2026.11.005`
- **Non-Empty Operational Tables:**
  - `users`: `1` (`admin`, `Administrator`, `company_id = NULL`, `is_active = 1`, salted `scrypt$` hash)
  - `user_sessions`: `3`
  - `system_security_settings`: `1`
  - `schema_migrations`: `5`
  - `currency_codes`: `4`
  - `audit_logs`: `1`
  - `alert_evaluation_runs`: `22`
- **Core Business Tables:** `companies: 0`, `assets: 0`, `employees: 0`, `sites: 0`, `financial_books: 0`, `backups: 0`

---

## 2. Demo Backup Availability & Recoverability Assessment

- **Historical Demo Snapshot (`demo-env-backup-20261126.db`):** Referenced in `docs/ASSETPLUS_COMPLETE_AUDIT/AUDIT_PROGRESS.md` from `2026-11-26` (when the 550-asset enterprise demonstration dataset was populated).
- **Current Availability on Disk:** **NOT PRESENT.** Forensic filesystem search confirmed `demo-env-backup-20261126.db` does not exist anywhere in the current workspace or `data/backups/`. The only historical backup file in `data/backups/` (`pre-wave1a-backup-20261127.db`) was created on `2026-11-27` after the container reset and contains only the clean 1-user baseline database (`0` companies, `0` assets).
- **Recoverability Conclusion:** The original 550-asset demonstration environment from `2026-11-26` **cannot be recovered from artifacts currently available in this container**.
- **Demo Generator Status:** The controlled demonstration data generator (`server/demo/demoDataGenerator.ts`, `133 KB`) is fully preserved intact in source control. Per Wave 1B/1C closure instructions, it was **NOT** executed and the operational database was **NOT** reset or modified.

---

## 3. Forensic Reconciliation of Secret Vault History (Locked -> Healthy Transition)

Earlier audit records (`2026-11-26`) noted a locked/unreadable vault state in an earlier container session, whereas the current environment reports a healthy, unlocked Secret Vault. Forensic inspection of the container's runtime state files resolves this conclusively:

1. `docs/ASSETPLUS_COMPLETE_AUDIT/AUDIT_PROGRESS.md` records an earlier admin creation timestamp of `2026-11-26T13:40:49.388Z` inside a previous container lifecycle.
2. In the current container, `data/secrets-audit.json` begins with a `GENESIS` entry (`prevHash: GENESIS`) of event type `AUTO_PROVISION` at **`2026-11-27T09:12:22.502Z`**.
3. `data/installation-state.json` records `HOST_BOOTSTRAP` at **`2026-11-27T09:12:22.607Z`**.
4. **Conclusion:** The ephemeral container `data/` directory was cleared by a container lifecycle reset prior to `2026-11-27T09:12:22Z`. On clean startup with no orphaned vault files present, `secretManagementService` legitimately auto-provisioned a fresh healthy Secret Vault (`0` stored secrets, `RMK v1`, `DEK v1`, `linux_os_keystore`). No manual key regeneration or destructive vault reinitialization occurred during remediation.

### Current Secret Vault Verification
- `data/secrets-vault.enc.json` SHA-256: `6a1f1c56b7ff6eaf0a47c8f37b75fd2423372df496db67c51459a822dfdbac39` (unchanged across closure).
- `data/secrets-keyring.manifest.json` SHA-256: `1b3e7b8a972e198adc197ee9053004d9eb01061a479ecadb2b1359a82932821a` (unchanged across closure).
- Status: **Healthy / Unlocked**, zero modification performed.
