# AssetPlus Enterprise Edition — Feature Status Matrix

**Audit Date:** 2026-11-26  
**Completion Enumeration Basis:** 48 discrete functional and technical capabilities evaluated across 16 domains. Percentages below are derived directly from this enumerated denominator (`N = 48`).

## Summary Scorecard (`N = 48` Enumerated Capabilities)
- **Fully Working (Verified):** `33 / 48` (**68.8%**)
- **Partially Implemented / Working with Caveats:** `10 / 48` (**20.8%**)
- **Missing / Deferred / Infrastructure-Blocked:** `5 / 48` (**10.4%**)

---

## Capability-by-Capability Matrix

| ID | Domain | Capability | Status | Evidence & Notes |
| :---: | :--- | :--- | :--- | :--- |
| F-01 | Auth | Local salted-`scrypt` authentication & cookie/Bearer sessions | **Working** | 11/11 demo logins verified; `admin` preserved |
| F-02 | Auth | Immediate logout & session revocation | **Working** | Verified: token returns `401` immediately after logout |
| F-03 | Auth | Account lockout (`max_failed_logins` / `locked_until`) | **Partial (Defect)** | Setting exists in DB/UI; **NOT enforced** in `/api/auth/login` (6 failures still allowed login) |
| F-04 | Auth | Configurable session timeout (`session_timeout_minutes`) | **Partial (Defect)** | Setting exists in DB/UI; login hardcodes 7-day TTL |
| F-05 | Auth | Enterprise SSO / External IdP (IIS Windows Auth, Entra ID OIDC, AD FS OIDC) | **Missing** | Declared in Phase 5A metadata; no live OIDC/IIS auth handlers implemented yet |
| F-06 | RBAC | Multi-company tenant isolation for single-company users | **Working** | 18/18 cross-company tests (`APEX-MFG` vs `APEX-TECH`) strictly blocked (`403`, 0 leaks) |
| F-07 | RBAC | Centralized read-only `Viewer` mutation block | **Working** | Verified across assets, ITAM, admin endpoints (`403`) |
| F-08 | RBAC | Granular enterprise roles (Company Admin, Auditor, Maintenance, Approver, Multi-Company User) | **Partial** | DB CHECK limits `users.role_code` to 4 roles; single scalar `company_id` FK |
| F-09 | RBAC | Strict `ITAM` vs `EAM` app entitlement isolation when `operations` is assigned | **Partial (Defect)** | `operations` unlocks both `/api/itam/*` and `/api/eam/*` in `authMiddleware.ts` |
| F-10 | Provisioning | Phase 5A durable installation lifecycle & missing-DB/locked-vault fail-closed | **Working** | 6/6 automated tests pass (`phase5aProvisioning.test.ts`, 4293 ms) |
| F-11 | Provisioning | Phase 5A 15-char initial admin policy & non-replayable setup/recovery tokens | **Working** | Verified in `providerBootstrap.ts` & `provisioningService.ts` |
| F-12 | Provisioning | Frontend Guided First-Run Setup Wizard & Recovery Console UI | **Missing** | Backend `/api/provisioning/*` complete; no React screens yet (Phase 5B) |
| F-13 | Master Data | Companies, Sites, Departments, Categories, Classes, Vendors, Employees CRUD & CSV import/export | **Working** | 46 endpoints; verified with 2 companies, 8 sites, 15 depts, 100 employees, 20 vendors |
| F-14 | Master Data | Normalized `locations`, `cost_centers`, `gl_accounts` master tables | **Missing** | Deferred in `STAGE2_ASSET_IMPORT_BACKLOG.md`; locations are text + stockrooms |
| F-15 | Core Assets | Asset register CRUD, numbering sequences, QR/card print, search/filter, CSV export | **Working** | Verified with 550 seeded assets + isolated `POST /api/assets` test |
| F-16 | Core Assets | Bulk CSV asset import with validation | **Working** | Implemented in `assetImportService.ts` & `BulkAssetImportModal.tsx` |
| F-17 | Core Assets | Custody tracking (`ISSUE`, `TRANSFER`, `RETURN`, `ACKNOWLEDGE`) & inter-site movement | **Working** | 45 custody events + 20 movement logs seeded & verified |
| F-18 | Core Assets | Asset catalog & benchmark specifications | **Working** | `/api/catalog` verified (`200`) |
| F-19 | ITAM | Hardware profiles (OS, IP/MAC, CPU/RAM/Storage, MDM compliance) | **Working** | 150 hardware profiles verified via `/api/itam/hardware` (`200`) |
| F-20 | ITAM | Software license inventory, seat allocation & idle license reclamation | **Working** | 30 licenses & 60 allocations verified via `/api/itam/software` (`200`) |
| F-21 | ITAM | IT incidents & onboarding/offboarding lifecycle workflows | **Working** | 18 incidents & 10 workflows verified (`200`) |
| F-22 | EAM | Plant/machinery profiles & parent-child asset hierarchies | **Working** | 100 EAM profiles & hierarchies verified via `/api/eam/assets` (`200`) |
| F-23 | EAM | Work orders (`PREVENTIVE`, `CORRECTIVE`, `CALIBRATION`, `SAFETY_INSPECTION`) | **Working** | 50 work orders verified via `/api/eam/work-orders` (`200`) |
| F-24 | EAM | MRO spare parts inventory, reorder alerts & work-order part consumption | **Working** | 20 spare parts & 30 deductions verified via `/api/eam/spare-parts` (`200`) |
| F-25 | EAM | Meter readings & OEM RMA / manufacturer recall tracking | **Working** | 40 meter logs & 6 RMAs verified (`200`) |
| F-26 | Platform | Contracts, renewals, AMC renewals, stockrooms & procurement requests | **Working** | Verified via `/api/platform/*` (`200`) |
| F-27 | Platform | Executive cross-domain rollup dashboard | **Working** | Verified via `/api/platform/executive-rollup` (`200`) |
| F-28 | Financials | Single authoritative SLM & WDV depreciation engine (segmented revisions, AwayFromZero rounding) | **Working** | Verified via `depreciationEngine.segmented.test.ts` & live API accounting equation check |
| F-29 | Financials | Parallel multi-book depreciation profiles per asset (`STATUTORY`, `INCOME_TAX`, `MANAGEMENT`) | **Partial (Schema Limit)** | 6 books created; `UNIQUE(asset_id, profile_revision)` blocks >1 book profile per asset |
| F-30 | Financials | Indian Income Tax Act Section 32 block WDV calculations | **Working** | Verified via `/api/financials/tax-blocks` (`200`) |
| F-31 | Financials | Financial Year Close with strict Maker-Checker enforcement, immutable snapshots & posting batches | **Working** | Verified: Maker submit (`200`), self-approve blocked (`403`), Checker approve (`200`) |
| F-32 | Financials | Financial adjustments (`IMPAIRMENT`, `TRUE_UP`) & reconciliation views | **Working** | Seeded & verified in FY 2025-26 close |
| F-33 | Disposals | Asset disposal (`SALE`, `SCRAP`, `WRITE_OFF`, `DONATION`, `LOST_THEFT`, `BUYBACK`) & gain/loss P&L | **Working** | 18 approved disposals verified via `/api/disposals` (`200`) |
| F-34 | Buyback | Employee IT asset buyback policy, eligibility engine, valuation tiers & retirement workflow | **Working** | Verified via `/api/buyback/eligible-assets`, `/evaluate/:id`, `/policies`, `/history` (`200`) |
| F-35 | Verification | Physical verification policies, campaigns, scan logging & discrepancy resolution | **Working** | 5 campaigns, 120 campaign assets, 78 scans, 14 discrepancies verified (`200`) |
| F-36 | Portal | Employee self-service assigned assets, verification self-confirmation & clearance CSV | **Working** | Verified as `demo.employee` via `/api/verification/my-assets` (`200`) |
| F-37 | Alerts | Unified alert engine, SLA breach escalation, triage drawer, snooze & scheduler | **Working** | Verified via `/api/alerts/unified`, `/badge-summary`, `/maintenance-lifecycle` (`200`) |
| F-38 | Budgets | ITAM/EAM CAPEX & OPEX budget targets, monthly forecast items & variance analytics | **Working** | Verified via `/api/budget/forecast`, `/targets`, `/items` (`200`) |
| F-39 | Documents | Asset document upload/download, SHA-256 verification & BLOB/disk storage | **Working** | 50 documents verified with cross-tenant protection (`403`) |
| F-40 | Reports | Operational PO, age, location reports, scheduled report governance & audit packs | **Working** | Verified (`200`); note `xlsx@0.18.5` export dependency has 2 high advisories |
| F-41 | Admin Security | Tamper-evident SHA-256 audit log chain, CSV export & emergency maintenance lockout | **Working** | Implemented in `adminBackupRoutes.ts` |
| F-42 | Admin Security | Active sessions viewer & session kill-switch | **Partial (Security Defect)** | Works functionally, but `GET /api/admin/sessions` returns raw plaintext `session_token` |
| F-43 | Admin Vault | Encrypted secret vault (AES-256-GCM envelope, RMK/DEK rotation, audit ledger) | **Working** | Verified via `secretManagement.test.ts`; live vault preserved untouched |
| F-44 | Admin Backup | SQLite `VACUUM INTO` backup generation, SHA-256 verification & admin-only download | **Working** | Verified: Admin `200`, Unauth `401`, Viewer `403`, checksum match `true` |
| F-45 | Admin Backup | Point-in-time restore from `.inasset-backup` (`.tar.gz` full archive with documents) | **Partial (Defect)** | `.inasset-db` restore works; `.inasset-backup` `.tar.gz` fails silently on `ATTACH DATABASE` |
| F-46 | DB Portability | Provider abstraction (`IDatabaseProvider`) & SQLite zero-leakage in routes | **Working** | Verified via static SQL scan & Phase 3/4 automated tests |
| F-47 | DB Portability | Live Microsoft SQL Server end-to-end execution & migration cutover | **Infrastructure-Blocked** | Code complete (`mssqlProvider.ts`, `migrationEngine.ts`); no live MSSQL instance in container |
| F-48 | Branding & UI | Consistent AssetPlus Enterprise Edition branding & complete dark-mode parity | **Partial** | 590 legacy `InAsset`/`INDOZUKI`/`Inteva` refs; 5/29 pages missing `dark:` classes; no headless browser verification |
