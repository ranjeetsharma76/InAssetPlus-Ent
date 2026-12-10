# Enterprise Secret Management — Deployment & Recovery Operations Guide

This application uses a **two-level envelope encryption hierarchy** (`AES-256-GCM` with authenticated associated data):

1. **Root Master Key (RMK — 256-bit CSPRNG, auto-generated):** Protected by the active platform protector and strictly used to wrap/unwrap Data Encryption Keys.
2. **Data Encryption Keys (DEK v1..vN — 256-bit CSPRNG, auto-generated):** Stored wrapped under the RMK inside `data/secrets-keyring.manifest.json` and used to encrypt database, SMTP, LDAP, API, and custom credentials in `data/secrets-vault.enc.json`.

**Zero Manual Key Generation:** Normal installation never requires administrators to generate random encryption keys or paste keys into environment variables. Legacy plaintext `data/.inasset-config.key` fallback is retired in production.

---

## 1. Windows Server Deployments (DPAPI)

### Recommended Configuration
- Run the application under a dedicated Windows service identity (for example, `NT SERVICE\IndozukiInAsset` or an Active Directory Group Managed Service Account `CORP\gMSA-InAsset$`).
- Leave `INDOZUKI_DPAPI_SCOPE` at its default (`CurrentUser`). The selected scope is persisted inside `data/secrets-keyring.manifest.json` so environment drift cannot cause silent scope mismatches on restart.
- Optional native DPAPI binding (`@primno/dpapi` or `win-dpapi`) is used automatically when installed, avoiding PowerShell process spawning; if absent, isolated stdin-only `ProtectedData` is used without ever passing key material on command-line arguments.
- Restrictive NTFS ACLs are enforced automatically via `icacls` on `%ProgramData%\INDOZUKI\KeyStore` and each sealed `.dpapi` blob (inheritance disabled; `Users`, `Everyone`, and `Authenticated Users` removed; access granted strictly to `SYSTEM` and the dedicated service identity).

### Service-Account Change Procedure (`CurrentUser` Scope)
Because `CurrentUser` DPAPI keys are cryptographically bound to the Windows service identity, changing the service logon account without a backup will lock the vault safely (`LOCKED_RECOVERY_REQUIRED`):
1. Open **Admin → Security → Secret Management → Backup & Disaster Recovery**.
2. Export a passphrase-protected **Recovery Bundle** (minimum 14 characters, 3 character classes) and run **Validate Backup (Dry-Run)** to verify integrity and passphrase.
3. Store the bundle file and passphrase in separate offline locations.
4. Change the Windows Service logon account (and update `INDOZUKI_WINDOWS_SERVICE_IDENTITY` if configured).
5. Restart the service. The application starts in fail-closed **Locked Recovery Mode** (never regenerating keys).
6. Upload the Recovery Bundle and restore with `RESTORE` confirmation. The RMK is re-sealed under the new service account and NTFS ACLs are re-applied automatically.
7. Run **Encryption Self-Test** to confirm 100% decryption parity.

### Server Replacement / OS Rebuild Procedure
1. Export and dry-run validate a **Protected Recovery Bundle** on the source server.
2. Install the application on the replacement Windows Server under its dedicated service identity.
3. Restore the operational database along with `data/secrets-vault.enc.json`, `data/secrets-keyring.manifest.json`, and `data/secrets-audit.json`. **Do not** copy `.dpapi` files from the old host.
4. Start the service (enters fail-closed `LOCKED_RECOVERY_REQUIRED`).
5. Restore the Recovery Bundle in **Admin → Security → Secret Management** to seal the RMK under the replacement server's DPAPI identity and enforce NTFS ACLs.
6. Run **Encryption Self-Test** and export a fresh Recovery Bundle.

---

## 2. Azure Deployments (Azure Key Vault + Managed Identity)

### Configuration
- Assign a System-Assigned or User-Assigned Managed Identity to the Azure App Service, Container App, AKS Pod, or Azure VM with `Key Vault Crypto User` (or `wrapKey` / `unwrapKey` key permissions) on the target Key Vault key.
- Configure only:
  - `AZURE_KEY_VAULT_URL="https://<vault-name>.vault.azure.net"`
  - `AZURE_KEY_VAULT_KEY_NAME="<rsa-kek-name>"`
  - Optional: `AZURE_CLIENT_ID` (only if using a User-Assigned Managed Identity).
  - Omit `AZURE_KEY_VAULT_KEY_VERSION` so RMK rotations automatically wrap under the latest Key Vault key version.

### Portable Manifest, Multi-Instance Sharing & Server Replacement
- The RSA-OAEP-256 wrapped RMK is stored **portably inside `data/secrets-keyring.manifest.json`** (`sealedRef: "akv-manifest://rmk-vN"`). Zero host-local RMK files are written.
- Multiple application instances sharing persistent storage (`data/`) unlock the same vault concurrently using Managed Identity.
- Replacing a server or scaling out instances requires **zero manual copying of host-specific RMK files**.
- When secrets or keys are rotated on one instance (or after Azure Key Vault KEK rotation + RMK rewrap), sibling instances automatically detect manifest/vault digest changes, invalidate cached OAuth tokens and in-memory keys, and re-unseal the latest key version (or can be triggered immediately via `POST /api/admin/secrets/refresh-cache`).

---

## 3. Linux & Container Deployments

### Production Requirements
- Ephemeral paths (`/etc`, `/tmp`, `/var/tmp`, `/dev/shm`) are **prohibited** for persistent key custody.
- Machine-ID / hostname software sealing is **not** treated as production-grade and is **blocked** when `NODE_ENV=production`.
- If no production protector is configured in production on Linux/containers, the service **fails safely** (`PREREQUISITE_REQUIRED`) and explains the missing prerequisite instead of generating an unrecoverable key.

### Supported Production Protectors on Linux / Containers
1. **Azure Key Vault KMS (Managed Identity or Service Principal):** `AZURE_KEY_VAULT_URL` + `AZURE_KEY_VAULT_KEY_NAME`.
2. **Orchestrator-Mounted Secret File (Recommended for Kubernetes / Docker Swarm / Vault Agent):** Set `INDOZUKI_MASTER_KEY_FILE` (e.g., `/run/secrets/indozuki_master_key`). Wrapped RMK is stored portably in the keyring manifest; container recreation and horizontal scaling work with zero local keystore files.
3. **Orchestrator-Injected Secret:** Set `INDOZUKI_MASTER_KEY` via Kubernetes Secret, Cloud Run Secret Manager, or systemd `EnvironmentFile`. Wrapped RMK is stored portably in the keyring manifest.
4. **Bare-Metal / VM Linux `systemd-creds`:** Available only on non-container hosts with an explicit persistent non-ephemeral `INDOZUKI_KEYSTORE_DIR`.

### Non-Production / Local Preview Mode
When `NODE_ENV !== 'production'` and no external KMS/orchestrator is attached, the service uses a clearly flagged non-production persistent keystore (`.indozuki-keystore/`, strictly outside `data/`, never `/etc` or `/tmp`) anchored to a persistent 256-bit custody anchor so local restarts and container recreations do not cause key loss. The Admin UI displays a non-production custody advisory until a production protector is configured.
