# AssetPlus Enterprise Edition — Persistence Configuration & Deployment Guidance

**Scope:** Phase 5A Secure Enterprise Installation, Recovery & Persistent Storage Architecture  
**Supported Configuration Mechanisms:** `INASSET_DATA_DIR`, `INASSET_DB_PATH`, `INASSET_INSTALLATION_STATE_PATH`  
**Security Note:** Never commit databases, encrypted runtime configs, secret vaults, key material, or operational backups into source control.

---

## 1. Required Persistent Artifacts & Storage Layout

All stateful runtime artifacts resolve under `INASSET_DATA_DIR` (default: `<app-root>/data`) unless individually overridden. In production deployments, `INASSET_DATA_DIR` **must** point to a durable volume, dedicated local disk, or network/shared persistent storage mounted outside ephemeral container layers.

| Artifact | Default Location (`INASSET_DATA_DIR`) | Purpose & Operational Criticality | Backup & Custody Requirement |
|---|---|---|---|
| **SQLite Database & Runtime Files** | `inasset.db`, `inasset.db-wal`, `inasset.db-shm` (or explicit `INASSET_DB_PATH`) | Primary relational store when `activeProvider === 'sqlite'`. WAL (`-wal`) and shared-memory (`-shm`) sidecars hold uncommitted transactions and must stay co-located on the same POSIX/NTFS filesystem. | Quiesced/atomic SQLite backup (never copy only `inasset.db` without checkpointing WAL). Never store on ephemeral container layers. |
| **Encrypted Runtime Database Config** | `db-runtime.enc.json` | Stores active database provider (`sqlite` vs `mssql`), document storage mode (`filesystem` vs `mssql_blob`), cutover history, and vault reference pointer (`db.mssql.primary`). | Persist across upgrades and restarts; required even when external SQL Server is active so startup knows `activeProvider === 'mssql'`. |
| **Secret Vault & Keyring Manifest** | `secrets-vault.enc.json`, `secrets-keyring.manifest.json`, `secrets-audit.json` | Two-level RMK/DEK AES-256-GCM encrypted credential vault, wrapped DEKs, canary integrity envelope, and hash-chained key audit log. | Persist alongside `db-runtime.enc.json`. **Key protector custody** (Azure Key Vault Managed Identity, Windows DPAPI service identity, or orchestrator-mounted `INDOZUKI_MASTER_KEY_FILE`) must persist independently of container restarts. |
| **Documents & Attachments** | `asset-documents/` (when `documentStorageMode === 'filesystem'`) | Uploaded invoices, AMC contracts, disposal certificates, and verification evidence files. | Persist on durable volume or migrate to SQL Server `asset_document_blobs` (`mssql_blob` mode). |
| **Database Backups** | `backups/` | Operational SQLite snapshots created via Admin Backup & Restore. | Replicate off-host / to object storage; do not rely solely on the same host disk. |
| **Protected Key Backups** | Exported offline (never auto-stored next to vault) | Passphrase-protected (14+ chars, 3 character classes) encrypted RMK recovery bundles required to unlock the Secret Vault after host replacement, service-account change, or container key loss. | Store the encrypted bundle and its passphrase in **separate** offline/enterprise secret repositories. |
| **Installation Lifecycle Metadata** | `installation-state.json` (or `INASSET_INSTALLATION_STATE_PATH`) | Durable Phase 5A installation identity, lifecycle state (`PROVISIONED`, `NEW_UNPROVISIONED`, `INTERRUPTED_INSTALLATION`, `RECOVERY_REQUIRED_*`), enabled auth providers, consumed single-use credential digests, and recovery audit history. | **Must persist independently of the database file** so database loss triggers fail-closed `RECOVERY_REQUIRED_MISSING_DB` rather than unrestricted first-run provisioning. |

---

## 2. Supported Configuration Variables

- `INASSET_DATA_DIR`: Absolute path to the persistent application data root (e.g., `D:\ProgramData\AssetPlus\Data` on Windows/IIS or `/var/lib/assetplus/data` on Linux/containers).
- `INASSET_DB_PATH`: Optional explicit path for the SQLite database file (defaults to `<INASSET_DATA_DIR>/inasset.db`). Retain on SQLite deployments where database files reside on a dedicated disk separate from attachments/backups.
- `INASSET_INSTALLATION_STATE_PATH`: Optional explicit path for `installation-state.json` (defaults to `<INASSET_DATA_DIR>/installation-state.json`).
- **Initial Administrator Bootstrap (15+ char minimum policy, salted scrypt):**
  - `INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE` (preferred for containers/Kubernetes/Vault Agent) or `INDOZUKI_INITIAL_ADMIN_PASSWORD`.
  - `INDOZUKI_INITIAL_ADMIN_USERNAME` (default: `admin`).
  - `INDOZUKI_SEED_STARTER_ORG=true` (optional development/testing opt-in only; defaults to `false`).
  - **Important Process-Env vs Persistent-Secret Distinction:** After successful initial administrator creation, the application immediately removes `INDOZUKI_INITIAL_ADMIN_PASSWORD` from the active Node.js `process.env` and durably records the consumed credential digest so it cannot be reused automatically. However, clearing `process.env` does **not** delete persistent deployment secrets (IIS appSettings, systemd EnvironmentFile, Kubernetes Secret, Cloud Run secret env var, or mounted `INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE`). Operators must remove or unmount the persistent host secret after initial provisioning completes.
- **Separate Setup & Recovery Host Authorization (short-lived, single-use, min 24 chars):**
  - Setup: `INDOZUKI_SETUP_BOOTSTRAP_TOKEN` / `INDOZUKI_SETUP_BOOTSTRAP_TOKEN_FILE` (`INDOZUKI_SETUP_TOKEN_TTL_SECONDS`, `INDOZUKI_SETUP_TOKEN_EXPIRES_AT`).
  - Recovery: `INDOZUKI_RECOVERY_AUTH_TOKEN` / `INDOZUKI_RECOVERY_AUTH_TOKEN_FILE` (`INDOZUKI_RECOVERY_TOKEN_TTL_SECONDS`, `INDOZUKI_RECOVERY_TOKEN_EXPIRES_AT`).

---

## 3. Disposable AI Studio Development vs. Persistent Production Deployments

| Dimension | Disposable AI Studio / Ephemeral Dev Container | Persistent Enterprise Production (IIS / VM / Kubernetes) |
|---|---|---|
| **Filesystem Durability** | Container filesystem and local keystores outside the workspace may be wiped on container recreation. | `INASSET_DATA_DIR` and external key custody are mounted on durable, backed-up storage. |
| **Database Lifecycle** | Fresh disposable SQLite DB allowed when explicitly authorized (`INDOZUKI_DEV_DISPOSABLE_INSTALL=true`, non-production only). | Missing or wiped DB after `PROVISIONED` triggers fail-closed `RECOVERY_REQUIRED_MISSING_DB`; never auto-reprovisions. |
| **Secret Vault Key Custody** | Local non-production keystore (`.indozuki-keystore/`) is lost if container layer resets, causing the existing vault to lock safely (`LOCKED_RECOVERY_REQUIRED`). | Production requires Azure Key Vault Managed Identity, Windows DPAPI under a dedicated service account + Protected Key Backup, or orchestrator-managed `INDOZUKI_MASTER_KEY_FILE`. |
| **Starter Org Fixtures** | Optional via `INDOZUKI_SEED_STARTER_ORG=true` for dev testing. | Disabled by default (`false`); real legal entities provisioned via setup/admin. |
| **Source Control Hygiene** | `.gitignore` excludes `data/*.db*`, `data/installation-state.json`, `data/db-runtime.enc.json`, `data/backups/`, `data/asset-documents/`, and `.indozuki-keystore/`. | Strict CI/CD secret scanning; zero runtime DBs, vaults, keys, or backups in Git. |

---

## 4. Why External SQL Server Alone Does NOT Make the Application Stateless

Switching `activeProvider` to Microsoft SQL Server (`mssql`) moves relational business tables out of SQLite, **but the application host is NOT completely stateless** unless the following non-SQL-Server artifacts are also externalized or persistently mounted:

1. **Encrypted Runtime Configuration (`db-runtime.enc.json`):** Tells startup to activate `mssql` instead of defaulting to `sqlite`, stores document storage mode, and tracks cutover history.
2. **Secret Vault & Key Custody (`secrets-vault.enc.json`, `secrets-keyring.manifest.json`, `secrets-audit.json` + Protector):** Holds the encrypted SQL Server credentials (`db.mssql.primary`) and integration secrets. Without persistent vault files **and** durable key custody (Azure Key Vault Managed Identity, `INDOZUKI_MASTER_KEY_FILE`, or Windows DPAPI + Protected Key Backup), the application cannot unseal SQL Server credentials on restart and will enter fail-closed `RECOVERY_REQUIRED_VAULT_LOCKED`.
3. **Installation Lifecycle Metadata (`installation-state.json`):** Tracks whether the installation is `PROVISIONED`, records enabled authentication providers (IIS Windows Auth, Microsoft Entra ID OIDC, AD FS OIDC, Local Auth), prevents replay of single-use setup/recovery credentials across restarts, and audits recovery events.
4. **Documents & Attachments (`asset-documents/`):** Unless `documentStorageMode` is migrated to `mssql_blob` (`asset_document_blobs`), uploaded documents remain on the local filesystem and must be persisted on shared/durable storage.
5. **Protected Key Backups & Operational Backups:** Must be stored offline / in durable enterprise backup storage outside the application host.

---

## 5. Locked Secret Vault Recovery Requirement (Fail-Closed Policy)

If the Secret Vault enters `LOCKED_RECOVERY_REQUIRED` because its original key protector was lost (for example, after container recreation or Windows service-account change):

- The application **never** automatically reinitializes the vault, **never** generates replacement keys, **never** modifies existing encrypted vault artifacts, and **never** disables fail-closed protection.
- Supplying a different `INDOZUKI_MASTER_KEY` will **not** unlock a vault sealed under a different Root Master Key.
- Recovery must be performed explicitly as a separate operational step: either restore from a valid **Protected Key Backup** (when the vault contains secrets) or execute an explicitly audited empty-vault re-initialization only after verifying zero stored secrets and zero unmigrated legacy profiles.
