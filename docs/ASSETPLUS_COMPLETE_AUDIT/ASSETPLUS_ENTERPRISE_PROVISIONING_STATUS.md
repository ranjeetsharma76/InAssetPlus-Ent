# AssetPlus Enterprise Edition — Enterprise Provisioning Status (Phase 5A)

**Audit Date:** 2026-11-26  
**Overall Phase 5A Status:** **Backend Control Plane Complete & Verified (`6/6` automated tests PASS); Frontend Setup/Recovery UI Pending Phase 5B.**

---

## 1. Completed Phase 5A Controls (Verified)

| Requirement | Implementation File(s) | Verification Status |
| :--- | :--- | :--- |
| Durable installation lifecycle state (`installation-state.json`, atomic `0o600` writes) | `server/provisioning/installationLifecycle.ts`, `server/database/paths.ts` | **PASS** (Live host state `PROVISIONED`; 6/6 tests pass) |
| Distinguish New, Disposable Dev, Provisioned, Missing DB, Locked Vault, Interrupted Setup | `server/provisioning/installationLifecycle.ts`, `server/database/startupBootstrap.ts` | **PASS** (Pre-bootstrap check runs before SQLite opens DB) |
| Missing/wiped DB after prior provisioning fails closed (`RECOVERY_REQUIRED_MISSING_DB`) | `server/provisioning/installationLifecycle.ts` | **PASS** (Tests 2 & 6 in `phase5aProvisioning.test.ts`) |
| Locked secret vault fails closed (`RECOVERY_REQUIRED_VAULT_LOCKED`) without modifying vault artifacts | `server/database/startupBootstrap.ts` | **PASS** (Test 4 in `phase5aProvisioning.test.ts`) |
| Separate short-lived, single-use Setup & Recovery credentials with durable replay ledger | `server/provisioning/provisioningService.ts` | **PASS** (Domain-separated SHA-256 + `timingSafeEqual` + restart replay check) |
| Restricted setup/recovery sessions (`prov_setup_*`, `prov_recov_*`) isolated from `user_sessions` | `server/middleware/authMiddleware.ts`, `server/routes/provisioningRoutes.ts` | **PASS** (Test 3 in `phase5aProvisioning.test.ts`) |
| 15-character initial Administrator password policy + salted `scrypt` + secret-file support | `server/database/providerBootstrap.ts` | **PASS** (Test 1; env clearing + persistent-secret cleanup advisory verified) |
| Startup readiness gate blocks ordinary business `/api/*` with HTTP `503` before `PROVISIONED` | `server/database/startupBootstrap.ts`, `server.ts` | **PASS** (Allows `/api/health` and `/api/provisioning/*` only) |
| Background schedulers (`alertEngine`, `reportGovernanceService`) gated on `isBusinessApiReady()` & stopped cleanly on shutdown | `server/services/alertEngine.ts`, `server/services/reportGovernanceService.ts`, `server.ts` | **PASS** (Test 5 in `phase5aProvisioning.test.ts`) |
| 4 Agreed Auth Providers registered in installation metadata | `server/provisioning/types.ts` | **PASS** (`IIS_WINDOWS_AUTH`, `MICROSOFT_ENTRA_OIDC`, `ADFS_OIDC`, `LOCAL_AUTH`) |

---

## 2. Live Environment Verification Snapshot
- **Installation ID:** `[REDACTED_INSTALLATION_ID]`
- **Lifecycle State:** `PROVISIONED` (`environmentMode: STANDARD`, `installationOrigin: HOST_BOOTSTRAP`)
- **Initial Admin Preserved:** `admin` (`id=1`, credential digest verified unchanged)
- **Secret Vault:** `[REDACTED_VAULT_ID]` (`0` entries, unlocked/healthy; artifact checksums verified unchanged)
- **Automated Suite:** `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true ./node_modules/.bin/tsx --test server/phase5aProvisioning.test.ts` -> **6/6 PASS** (`4293 ms`, exit `0`).

---

## 3. Remaining Work for Phase 5B (Enterprise Provisioning UI & External Auth)
1. **Frontend Setup Wizard UI:** Interactive React flow reading `/api/provisioning/status`, exchanging Setup token via `/api/provisioning/setup/session`, and completing provisioning via `/api/provisioning/setup/complete`.
2. **Frontend Recovery Console UI:** Guided diagnostics and explicit recovery actions (`VERIFY_AND_REATTACH_DATABASE`, `RESUME_INTERRUPTED_SETUP`, `AUTHORIZE_FRESH_REPROVISION`, `ABORT_RECOVERY`) when server reports `RECOVERY_REQUIRED_*`.
3. **External Auth Protocol Implementations:** Live authentication handlers for `IIS_WINDOWS_AUTH` (trusted reverse-proxy header validation), `MICROSOFT_ENTRA_OIDC` (PKCE + JWKS validation), and `ADFS_OIDC`.
4. **Vault Key Recovery Runbook & Tooling:** Operator backup/escrow workflow for `.indozuki-keystore` / external KMS key protector so container recreations cannot orphan encrypted vaults.
