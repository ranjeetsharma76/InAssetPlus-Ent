# AssetPlus Enterprise Edition — Prioritized Development Roadmap

**Prepared:** 2026-11-26  
**Objective:** Move AssetPlus Enterprise Edition from a strong feature-complete internal/demo platform to a hardened, multi-tenant, production-ready enterprise release.

---

## Wave 1 — Immediate Security & Reliability Hardening (P0 & P1 — Target: 1–2 Sprints)
1. **Remove `pbkdf2_test_hash` legacy backdoor** (`DEF-01`, P0).
2. **Enforce Account Lockout & Configurable Session Timeout** (`DEF-02`, `DEF-07`, P1) + password complexity check on `PUT /api/master/users/:id` (`DEF-10`).
3. **Eliminate Plaintext Session Token Exposure** in `GET /api/admin/sessions` and hash stored session tokens (`DEF-03`, P1).
4. **Replace `xlsx@0.18.5`** with `exceljs` or patched library to clear both HIGH security advisories (`DEF-04`, P1).
5. **Fix `.inasset-backup` (`.tar.gz`) Restore Path** with atomic extraction, integrity verification, and fail-closed error handling (`DEF-05`, P1).
6. **Add Auth Rate Limiting & HTTP Security Headers** (`DEF-12`, P2) and fix `operations` vs `itam`/`eam` entitlement separation (`DEF-09`, P2).

## Wave 2 — Phase 5B Enterprise Provisioning UI & External Identity (P1 — Target: 2 Sprints)
1. **Build Guided First-Run Setup Wizard UI & Recovery Console UI** consuming `/api/provisioning/*` (`DEF-08`).
2. **Implement Live Enterprise IdP Flows:** `IIS_WINDOWS_AUTH`, `MICROSOFT_ENTRA_OIDC`, and `ADFS_OIDC`.
3. **Vault Key Custody & Cloud KMS / DPAPI Recovery Tooling** to eliminate single-host key loss risk.
4. **Live Microsoft SQL Server Verification:** Provision a CI/staging SQL Server instance and execute `mssqlIntegration.test.ts`, `dbMigration.mssql.test.ts`, and full SQLite-to-MSSQL cutover rehearsal.

## Wave 3 — Enterprise Financial & RBAC Schema Evolution (P1–P2 — Target: 2–3 Sprints)
1. **Multi-Book Financial Profiles Migration (`2026.12.004`):** Update `asset_financial_profiles` uniqueness to `(asset_id, financial_book_id, profile_revision)` (`DEF-06`).
2. **Granular RBAC & Multi-Company Membership:** Introduce `user_company_roles` and first-class Company Administrator, Global Read-Only Auditor, Verification Officer, Maintenance Manager, IT Asset Manager, and HR/Workflow Approver roles.
3. **Normalized Master Data (`STAGE2_ASSET_IMPORT_BACKLOG.md`):** Add `locations`, `cost_centers`, and `gl_accounts` tables and wire into Asset Register, Bulk Import, and Posting Batches.
4. **Income Tax Opening Block Balance Ledger** replacing the simplified initial baseline (`DEF-16`).

## Wave 4 — Branding, UI Polish & Enterprise Integrations (P2–P3 — Target: 2 Sprints)
1. **Complete AssetPlus Enterprise Edition Branding Cleanup** across all 29 pages, modals, exports, and default domains (`DEF-13`).
2. **Dark Mode Parity & Automated Browser QA:** Add `dark:` tokens to the 5 remaining views (`DEF-14`) and establish a Playwright E2E + axe-core WCAG 2.1 AA visual/accessibility pipeline.
3. **Real Notification & Automation Connectors:** SMTP/Graph Mail delivery (vault-backed), automated EAM PM work-order scheduler, MDM/Intune discovery sync, and ERP GL export adapters.
4. **Isolate & Stabilize Legacy Test Suites:** Ensure every test suite runs cleanly against isolated temp databases with deterministic fixtures.
