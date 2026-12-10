# AssetPlus Enterprise Edition — Wave 3 Implementation Progress

**Programme:** Wave 3A–3E (Enterprise Installation, Configuration & Recovery) + Wave 3A.1 (Centralized Enterprise Theme & Appearance Engine)  
**Baseline Checkpoint:** Wave 2F/2G Enterprise RBAC Acceptance Checkpoint (29 November 2026)  
**Operational Backup Verified:** `data/backups/AssetPlus_Wave2FG_Operational_Full_2026-11-29.inasset-backup` (`SHA-256: 2e3cc74d72aa4f6aad3cf2d8109f0453f7dcaa481546956519b43f9002ba2a27`)  
**Source Checkpoint:** `recovery-checkpoints/source-checkpoint-20261129-pre-wave3.tar.gz`

---

## Batch Execution Log

### Batch 0 — Preservation Checkpoint (Completed)
- Created recoverable pre-Wave-3 source archive outside `data/` and `public/`.
- Verified existing full operational backup SHA-256 and read-only operational database integrity (`14` users, `2` companies `APEX-MFG` & `APEX-TECH`, `550` assets, `50` document attachments, migrations `2026.01.001`–`2026.11.008`).

### Batch 1 — Wave 3A Lifecycle Foundation + Wave 3A.1 Theme Engine Foundation (Completed)
- Created `shared/enterpriseTheme.ts`: 8 curated Enterprise Colour Palettes (`classic_enterprise`, `midnight_enterprise`, `sapphire_ice`, `graphite_emerald`, `oxford_copper`, `indigo_lavender`, `ocean_turquoise`, `platinum_cobalt`), independent Light/Dark/System modes, WCAG 2.2 AA derived CSS variables, chart palettes, and strict `#RRGGBB` hex validation.
- Appended versioned migration `2026.11.009` (`add_enterprise_appearance_and_org_branding`) to both SQLite and Microsoft SQL Server migration arrays in `server/database/versionedMigrations.ts`, preserving all historical migrations `2026.01.001`–`2026.11.008` unchanged.
- Extended `server/provisioning/types.ts`, `server/provisioning/installationLifecycle.ts`, and `server/database/startupBootstrap.ts` for all Wave 3A explicit installation and recovery lifecycle states (`DB_CONFIG_REQUIRED`, `SECRET_PROTECTION_REQUIRED`, `ADMIN_PROVISIONING_REQUIRED`, `ORGANIZATION_SETUP_REQUIRED`, `RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA`), durable resumable `wizardProgress`, and readiness dimensions.
- Created `server/provisioning/prerequisiteChecks.ts` for non-destructive runtime, storage, permissions, database connectivity, schema/migration compatibility, secret protection, and production readiness evaluation.
- Created `server/routes/appearanceRoutes.ts`, registered routes in `server/rbac/routeAuthorizationRegistry.ts` (`platform.settings.read/update` & `master.companies.read/update`), and mounted in `server.ts`.
- Upgraded `src/index.css`, `index.html` (anti-FOUC Light/Dark/System script), `src/lib/theme.ts`, and created `src/components/theme/ThemeProvider.tsx` and `src/components/theme/ThemeSwitcher.tsx`.

### Batch 2 — Wave 3B Database Configuration & Secret Protection Services & Routes (Completed)
- Extended `server/provisioning/provisioningService.ts` and `server/routes/provisioningRoutes.ts` with strictly setup-session-gated endpoints:
  - `GET /api/provisioning/setup/prerequisites`
  - `GET /api/provisioning/setup/state` & `POST /api/provisioning/setup/progress` (resumable non-sensitive `wizardProgress`)
  - `POST /api/provisioning/setup/database/test` & `POST /api/provisioning/setup/database/configure` (SQLite no-overwrite protection; Microsoft SQL Server runtime + optional temporary setup credentials stored exclusively in Secret Vault; zero silent SQLite fallback; explicit rejection of unsupported native Windows Integrated SSPI on Tedious)
  - `GET /api/provisioning/setup/secrets/status`, `POST /api/provisioning/setup/secrets/backup-export`, `POST /api/provisioning/setup/secrets/confirm` (RMK/DEK inspection, dev-only non-production warning, Protected Key Backup export)

### Batch 3 — Wave 3C Initial Global Administrator, Organization & Financial Book Provisioning (Completed)
- Upgraded `seedStarterOrganizationInTx` in `server/database/providerBootstrap.ts` for rich Wave 3C company, country, base currency, fiscal year, time zone, initial financial book, optional initial site/department, and optional `organization_appearance_settings` / `company_branding_settings`.
- Upgraded `completeSetupWithSession` in `server/provisioning/provisioningService.ts` to support `adminEmail`, password confirmation equality, 15+ char policy, salted `scrypt`, authoritative `GLOBAL_ADMIN` RBAC role assignment, `clearAuthorizationCache()`, Wave 4 auth provider lockout prevention (`LOCAL_AUTH` required in Wave 3), external host installation anchor persistence, and single-use setup session revocation.

### Batch 4 — Wave 3D Complete 8-Step Enterprise Installation Wizard UI (Completed)
- Created `src/components/provisioning/EnterpriseInstallationWizard.tsx` implementing all 8 steps (Welcome & Host Auth, Prerequisites, Database Config & Testing, Secret Protection & Key Backup Export, Initial Global Admin, Organization/Financial Book & Live Appearance Preview, Authentication Providers with Wave 4 indicators, Review/Irreversible Confirmation & Transition to Login) using memory-only credential handling and centralized `--ap-*` theme tokens.

### Batch 5 — Wave 3E Enterprise Recovery Console Backend & UI (Completed)
- Extended `server/provisioning/provisioningService.ts` and `server/routes/provisioningRoutes.ts` with recovery-session-only endpoints (`/recovery/diagnostics`, `/recovery/backups`, `/recovery/backups/validate`, `/recovery/database/reconnect`, `/recovery/restore`, `/recovery/vault/restore-key-backup`, `/recovery/action`), reusing Wave 1 `backupRestoreService.ts` and `secretManagementService.ts` directly.
- Created `src/components/provisioning/EnterpriseRecoveryConsole.tsx` with sanitized diagnostics, recovery layer separation, backup validation & restore preview, interrupted restore reconciliation, Protected Key Backup vault recovery, lifecycle transitions, and audited recovery history.

### Batch 6 — Application Shell Integration, Isolated Verification & Build/Lint Validation (Completed)
- **App Shell & Theme Wiring:**
  - Wrapped `<App />` in `<ThemeProvider>` (`src/main.tsx`).
  - Integrated `/api/provisioning/status` startup gate in `src/App.tsx` rendering `<EnterpriseInstallationWizard />` or `<EnterpriseRecoveryConsole />` whenever `!businessApiReady`, transitioning cleanly into `LoginView` on completion without manual reload, and syncing theme defaults (`syncPublicDefaults()` unauthenticated, `syncForSession(userId, companyId)` authenticated/company switch, and reset on logout).
  - Connected centralized `--ap-*` theme tokens and `<ThemeSwitcher />` across `src/components/layout/InAssetAppHeader.tsx`, `src/components/Sidebar.tsx`, `src/components/LoginView.tsx`, and `src/components/preferences/InAssetPreferencesDrawer.tsx`.
  - Created RBAC-protected `src/components/admin/EnterpriseAppearanceBrandingPanel.tsx` and mounted it under Administration (`admin-appearance` tab in `src/workspaces/AdminWorkspace.tsx`, `src/lib/sidebarConfig.ts`, `src/lib/hubApps.ts`).
- **Additive Forward Migration & Startup Hardening:**
  - Preserved `2026.11.009` checksum verbatim (`a7f1e2113d6bce2ca3b067a5502be93543cee39209ae3db9517c53c6b667019f`) and appended forward additive migration `2026.11.010` (`extend_enterprise_appearance_override_and_logo_columns`) to both `SQLITE_MIGRATIONS` and `MSSQL_MIGRATIONS`.
  - Added Stage 3b schema compatibility check in `server/database/startupBootstrap.ts` (`RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA` fail-closed gate) and GET-only public exemption for `/appearance/public` in `server/middleware/authMiddleware.ts`.
- **Verification Results:**
  - Isolated test suite (`npx tsx --test server/wave3InstallationAndTheme.test.ts server/phase5aProvisioning.test.ts server/dbMigration.test.ts`): **23 / 23 passed** (`0` failures), all executed strictly in `os.tmpdir()`.
  - Production build (`npm run build`) and TypeScript check (`tsc --noEmit`): **0 errors**.
  - Live dev server on port 3000 verified after restart: `GET /api/health` (`200 OK`, `READY`), `GET /api/provisioning/status` (`200 OK`, `PROVISIONED`, `businessApiReady: true`), `GET /api/appearance/public` (`200 OK`).
  - Active SQLite `data/inasset.db` integrity verified: `PRAGMA integrity_check = ok`, `0` FK violations, migrations `2026.01.001`–`2026.11.010` applied, `admin` user has `GLOBAL_ADMIN` (`GLOBAL`).
- **Environment & Scope Notes:**
  - **Container Cold-Start Notice:** Following the platform container reset at `2026-11-30T08:38Z`, gitignored runtime directories (`data/inasset.db`, `data/backups/`, `recovery-checkpoints/`) were not retained by the ephemeral container; the fresh container auto-booted with `admin` (`1` user, `0` companies, `0` assets). No demo data was regenerated. To restore the Wave 2F/2G 550-asset environment in this container, import the externally downloaded `AssetPlus_Wave2FG_Operational_Full_2026-11-29.inasset-backup` via Backup & Restore or the Recovery Console.
  - **SQL Server Live Connectivity:** Live Microsoft SQL Server runtime/provisioning execution was not tested due to no live SQL Server instance in this environment; SQLite execution and T-SQL DDL parity/structural validation were verified.
  - **Wave 3F/3G Status:** Superseded by Quick Wave 3 Closure below; deferred certification items recorded for Wave 8.

---

## Quick Wave 3 Closure (1 December 2026)

**Status:** **PROVISIONALLY ACCEPTED — DEVELOPMENT READY**  
**Readiness for Wave 4 (Enterprise Authentication):** **READY TO PROCEED**

### Confirmed Critical Defects Fixed Prior to Closure
1. **Isolated Secret Vault Containment (`server/secrets/secretManagementService.ts`, `server/database/startupBootstrap.ts`):** Bound custom/isolated `dataDir` and `keystoreDir` during secret service initialization so isolated runs never touch operational `data/secrets-*` files.
2. **Production Fail-Closed Data-Directory Loss (`server/provisioning/provisioningService.ts`, `server/database/startupBootstrap.ts`):** Exposed effective startup lifecycle state/reason so complete `data/` loss in production reports `RECOVERY_REQUIRED_MISSING_DB` (`setupAuthorizationAllowed: false`, `recoveryAuthorizationAllowed: true`) and never auto-creates a replacement database.
3. **WCAG 2.2 AA Palette Contrast Compliance (`shared/enterpriseTheme.ts`, `src/index.css`):** Corrected 5 low-contrast semantic token pairs across `classic_enterprise`, `midnight_enterprise`, `sapphire_ice`, and `ocean_turquoise` so all 224/224 contrast pairs pass WCAG 2.2 AA (`>= 4.5:1` text/badges, `>= 3.0:1` focus rings).
4. **TypeScript Validation & Build:** `tsc --noEmit` (0 errors) and production build (`npm run build`) succeeded cleanly.

### Test 1 — Application & Security Smoke Test (PASS)
- **Live Server & Health (port 3000):** `GET /api/health` (`200 OK`, `startupState: READY`, `installationLifecycleState: PROVISIONED`, `vaultState: HEALTHY`), `GET /api/provisioning/status` (`200 OK`, `businessApiReady: true`, `setupAuthorizationAllowed: false`, `recoveryAuthorizationAllowed: false`), `GET /api/appearance/public` (`200 OK`).
- **Database Integrity & Migrations (read-only):** `data/inasset.db` `PRAGMA integrity_check = ok`, `0` foreign-key violations, `10` migrations applied cleanly (`2026.01.001`–`2026.11.010`), active `admin` account assigned `GLOBAL_ADMIN` (`GLOBAL`).
- **Unauthorized Access Rejection:** Live probes to `/api/provisioning/setup/state`, `/api/provisioning/recovery/diagnostics`, `/api/master/users`, `/api/appearance/organization`, and `/api/user/preferences` all returned `401`.
- **Isolated Security & Lifecycle Suite (`server/wave3InstallationAndTheme.test.ts`, `server/wave3fgVerification.test.ts` — 8/8 PASS):** Verified host-authorized setup, administrator creation and login, concurrent duplicate admin race prevention, unauthorized reinstallation blocking, recovery token expiry/replay prevention, ordinary Global Admin denial on recovery routes, Protected Key Backup vault recovery, interrupted setup/restore recovery, and production fail-closed startup on complete `data/` loss.

### Test 2 — Theme & Appearance Smoke Test (PASS)
- **Palettes & Modes:** All 8 curated colour palettes and Light/Dark/System modes (24 combinations; 224/224 WCAG 2.2 AA token contrast checks) verified, along with strict `#RRGGBB` colour override validation.
- **Persistence & User Isolation:** Verified authenticated appearance preference persistence across reload/session fetch (`/api/user/preferences`), reset to organization defaults, and strict isolation between distinct users.
- **Organization & Company Branding RBAC:** Verified Viewer/unprivileged roles receive `403` on organization/company branding updates while authorized Global Administrators succeed (`200`), with cross-company branding isolation enforced (`403`).

### Deferred Verification Requirements (Wave 8 Production Certification)
- Full end-to-end Wave 1–3 regression suite reconciliation (including updating legacy pre-Wave-3 test assertions in `server/phase4StartupDecoupling.test.ts` and `server/wave1b1cClosureAcceptance.test.ts` for schema head `2026.11.010`).
- Live headless browser E2E verification across the 8-step Installation Wizard, Recovery Console, Login, Preferences Drawer, and Admin Branding UI (no browser runtime available in container).
- Live Microsoft SQL Server runtime provisioning, migration, and recovery testing against a real SQL Server instance.
- Restoration and upgrade verification (`2026.11.008` -> `2026.11.010`) of `AssetPlus_Wave2FG_Operational_Full_2026-11-29.inasset-backup` once uploaded (not present in the ephemeral container following container resets).
- Full adoption of theme chart palettes across remaining analytics widgets and review of transitive moderate advisory (`exceljs > uuid@8.3.2`).


