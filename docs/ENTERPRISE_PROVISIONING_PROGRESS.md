# AssetPlus Enterprise Edition — Enterprise Provisioning Progress (Phase 5A)

**Date:** 2026-11-26
**Phase:** Phase 5A — Secure Enterprise Installation & Recovery Foundation
**Status:** Backend Foundation Complete & Verified (6/6 Automated Tests Passing); Guided Setup/Recovery UI Pending Phase 5B

---

## 1. Completed Phase 5A Capabilities

1. **Durable Installation Lifecycle State (`server/provisioning/installationLifecycle.ts`):**
   - Persists installation metadata to `data/installation-state.json` (atomic writes with `0o600` permissions) via `INSTALLATION_STATE_PATH`.
   - Distinguishes genuinely new installation (`NEW_UNINITIALIZED`), authorized disposable development installation (`DISPOSABLE_DEV`), active provisioned installation (`PROVISIONED`), missing or wiped database after prior provisioning (`RECOVERY_REQUIRED_MISSING_DB`), unavailable vault key material (`RECOVERY_REQUIRED_VAULT_LOCKED`), and interrupted setup (`RECOVERY_REQUIRED_INTERRUPTED`).
   - Pre-bootstrap inspection executes BEFORE SQLite opens `data/inasset.db` so a missing DB file on a previously provisioned host cannot silently trigger unrestricted first-run reprovisioning.

2. **Host-Authorized Setup & Recovery Control Plane (`server/provisioning/provisioningService.ts`, `server/routes/provisioningRoutes.ts`):**
   - Separate short-lived, single-use setup and recovery credentials (`INDOZUKI_SETUP_TOKEN` / `_FILE` and `INDOZUKI_RECOVERY_TOKEN` / `_FILE`, or host-issued tokens) verified with domain-separated SHA-256 digests and `crypto.timingSafeEqual`.
   - Consumed credential digests are persisted durably in `installation-state.json` to block replay across restarts.
   - Restricted provisioning sessions (`prov_setup_*` and `prov_recov_*`) are strictly isolated from `user_sessions` and ordinary business APIs in `server/middleware/authMiddleware.ts`.
   - Supported recovery actions: `VERIFY_AND_REATTACH_DATABASE`, `RESUME_INTERRUPTED_SETUP`, `AUTHORIZE_FRESH_REPROVISION`, and `ABORT_RECOVERY`.

3. **Hardened Initial Administrator Provisioning (`server/database/providerBootstrap.ts`):**
   - Enforces a minimum 15-character password policy (`INITIAL_ADMIN_MIN_PASSWORD_LENGTH = 15`), rejects predictable/demo passwords, and stores salted `scrypt` hashes.
   - Supports host-supplied `INDOZUKI_INITIAL_ADMIN_PASSWORD` and `INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE`.
   - Clears `process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD` after consumption and emits an operator cleanup advisory distinguishing process-level clearing from persistent host secrets/files.
   - Preserves existing administrators and prevents replay of consumed bootstrap credentials.

4. **Startup Readiness Gate & Scheduler Safety (`server/database/startupBootstrap.ts`, `server.ts`, `server/services/alertEngine.ts`, `server/services/reportGovernanceService.ts`):**
   - Blocks ordinary `/api/*` business endpoints with HTTP `503` until installation state reaches `PROVISIONED` (while allowing `/api/health` and `/api/provisioning/*`).
   - Prevents alert and report schedulers from starting before `isBusinessApiReady()` and cleanly stops them before closing database providers on `SIGTERM`/`SIGINT`.

5. **Enterprise Authentication Provider Registry (`server/provisioning/types.ts`):**
   - Retains the 4 agreed providers in installation metadata: `IIS_WINDOWS_AUTH`, `MICROSOFT_ENTRA_OIDC`, `ADFS_OIDC`, and `LOCAL_AUTH`.

---

## 2. Automated Verification Evidence

- **Command:** `INASSET_SKIP_AUTO_START=true INASSET_DISABLE_VITE=true ./node_modules/.bin/tsx --test server/phase5aProvisioning.test.ts`
- **Result:** **6/6 PASS**, 0 failures, duration `4293 ms`, exit code `0`.

---

## 3. Remaining Phase 5B / Post-5A Work

- Frontend Setup Wizard & Recovery Console UI wired to `/api/provisioning/*`.
- Live protocol implementations for `IIS_WINDOWS_AUTH`, `MICROSOFT_ENTRA_OIDC`, and `ADFS_OIDC`.
- Dedicated operator CLI / host-secret rotation tooling for vault key-protector backup and recovery.
