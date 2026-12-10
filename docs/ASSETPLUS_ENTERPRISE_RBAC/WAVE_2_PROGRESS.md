# AssetPlus Enterprise RBAC — Wave 2 Implementation Progress (Wave 2A–2E)

**Date:** 29 November 2026  
**Scope:** Coordinated implementation and acceptance of Wave 2A through Wave 2G (Enterprise RBAC Programme)  
**Status:** **ACCEPTED & COMPLETE** — Wave 2F/2G Final Verification, Demo Environment Generation, Secure Full Backup & Acceptance Complete (Stopped prior to Wave 3)

---

## 1. Pre-Implementation Checkpoints & Data Preservation

- **Recoverable Source Checkpoint:** `recovery-checkpoints/source-checkpoint-20261128-pre-wave2-rbac.tar.gz` (outside `public/` and distributable archives).
- **Consistent Operational DB Backup:** `recovery-checkpoints/db-backup-20261128-pre-wave2-rbac.sqlite` (`PRAGMA integrity_check = ok`, zero FK violations).
- **Operational Database (`data/inasset.db`):** Preserved untouched without reset, demo regeneration, vault reinitialization, or encryption key rotation. Read-only verification confirmed `integrity_check = ok`, `0` foreign key violations, latest migration `2026.11.008`, and existing `admin` account active.
- **Historical Migrations:** Migrations `2026.01.001` through `2026.11.007` remain unmodified with intact SHA-256 checksums.

---

## 2. Sub-Wave Delivery Summary

| Sub-Wave | Scope | Status | Key Artifacts |
| --- | --- | --- | --- |
| **Wave 2A** | Normalized RBAC Schema, Catalogue, Templates & Conservative Legacy Migration | Completed | `server/database/versionedMigrations.ts` (`2026.11.008` SQLite + MSSQL parity), `server/rbac/types.ts`, `server/rbac/permissionCatalogue.ts` (142 permissions / 19 modules), `server/rbac/roleTemplates.ts` (15 built-in templates), `server/rbac/rbacSeedAndMigration.ts` |
| **Wave 2B** | Centralized Deny-by-Default Authorization Engine, Route Registry & Domain Cutover | Completed | `server/rbac/authorizationEngine.ts`, `server/rbac/routeAuthorizationRegistry.ts` (`apiRbacGuard`), `server/middleware/authMiddleware.ts`, `server/authHelpers.ts`, `server.ts`, all domain route files cut over with zero legacy `users.role_code` authorization checks, live RBAC re-validation on `executeScheduledReport` |
| **Wave 2C** | Enterprise Authorization Management UI (Integrated into Administration Workspace) | Completed | `src/types/inasset.ts`, `src/lib/api.ts` (`X-AssetPlus-Company-Id`), `src/lib/rbacClient.ts`, `src/lib/hubApps.ts`, `src/components/rbac/EnterpriseRbacPanels.tsx`, `src/components/RbacManagementTab.tsx`, `src/pages/UsersAndAccessView.tsx` (6 governance tabs), permission-aware `Sidebar.tsx`, `InAssetAppHeader.tsx`, `InAssetUserMenu.tsx` |
| **Wave 2D** | Maker-Checker Segregation of Duties & Audited Workflow Delegations | Completed | `assertMakerCheckerSeparation()` enforced on Financial Year Close (`/api/closes/:id/approve`) and Procurement (`/api/platform/procurement/:id/transition`), blocking multi-role self-approval and implicit `GLOBAL_ADMIN` bypass; explicit audited `workflow.override.execute` break-glass support; time-limited, scope-limited `rbac_workflow_delegations` lifecycle |
| **Wave 2E** | Multi-Company Anti-Mixing, Site-Level SQL Isolation, Custodian Self-Scope & Scoped Admin Ceilings | Completed | Strict per-scope permission evaluation (`evaluatePermission`, `buildScopedSqlFilter`), Site-level SQL filtering on Assets & EAM Work Orders, fail-closed `SELF` ownership enforcement (`assets.self.read` + financial redaction on custodian detail), `COMPANY_ADMIN`/`SITE_ADMIN` delegation ceilings, transactional last-Global-Admin lockout protection |

---

## 3. Minimum Necessary Validation Executed (Batch 6)

1. **Isolated Enterprise RBAC Test Suite (`server/wave2EnterpriseRbac.test.ts`):** **7 / 7 passed** in isolated `os.tmpdir()` databases covering:
   - Migration `2026.11.008` SQLite/MSSQL parity, integrity, and idempotent seeding of 15 roles & 142 permissions.
   - Conservative legacy migration and zero permissive fallback to `users.role_code` after assignment revocation.
   - Multi-company anti-mixing (`FINANCE_MANAGER` in Company A + `VIEWER` in Company B) and Site-level SQL isolation on Assets & EAM Work Orders.
   - Employee/Custodian self-only resource isolation (`assets.self.read` fail-closed on non-owned records + financial redaction).
   - Scoped Admin ceilings (`COMPANY_ADMIN` blocked from global roles, cross-company grants, self-escalation, and `CRITICAL` permissions) + last-Global-Admin revocation/deactivation protection.
   - Maker-Checker Segregation of Duties (multi-role & implicit `GLOBAL_ADMIN` blocked, explicit `workflow.override.execute` audited override, and time/scope-limited workflow delegations + immediate revocation).
   - Deny-by-default rejection of unregistered `/api/*` endpoints (`RBAC_ROUTE_UNREGISTERED`), live RBAC re-validation on background scheduled reports (`SCHEDULED_REPORT_RBAC_DENIED`), and independent installation/provisioning lifecycle boundary.
2. **Database Migration Integrity Suite (`server/dbMigration.test.ts`):** **13 / 13 passed** confirming zero regressions on fresh installs, upgrades, checksum verification, dialect parity, and fail-closed provider isolation.
3. **Permission Code Cross-Check:** Automated backend audit confirmed **0** invalid or mismatched permission code references against `PERMISSION_CATALOGUE`.
4. **Build & Static Analysis:** Full TypeScript lint (`lint_applet`) and production bundle build (`compile_applet`) verified clean with 0 errors.

---

## 4. Wave 2F / 2G Final Verification & Acceptance Sign-Off (Completed 29 November 2026)

- **Consolidated Regression Verification:** All **14 / 14** isolated automated test suites (**70 / 70** tests) passing across Wave 1 + Wave 2 + startup remediation (`server/wave2fgAcceptance.test.ts` and all 13 pre-existing suites).
- **Defects Resolved During Verification:** Conservative legacy role migration honoring `app_access_json`, `IT_ASSET_MANAGER` audit evidence pack read permission, pre-Wave-2 backup restore Enterprise RBAC seeding + authorization cache invalidation, and document upload/download domain + site + custodian self-ownership enforcement.
- **Operational Demonstration Environment & Backup:** Populated `data/inasset.db` with `2` companies (`APEX-MFG`, `APEX-TECH`), `550` assets, `13` Enterprise RBAC demo accounts (`admin` preserved untouched), and deep-verified full backup `data/backups/AssetPlus_Wave2FG_Operational_Full_2026-11-29.inasset-backup`.
- **Acceptance Report:** See `docs/ASSETPLUS_ENTERPRISE_RBAC/WAVE_2FG_FINAL_ACCEPTANCE_REPORT.md` for full evidence and transparent environment boundaries. Execution stops here prior to Wave 3.
