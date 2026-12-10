# AssetPlus Enterprise Edition — Executive Status & Functional Readiness Assessment

**Assessment Date:** 2026-11-26  
**Application:** AssetPlus Enterprise Edition (Standalone Enterprise Asset Management, ITAM, EAM & Fixed Asset Financial Accounting Platform)  
**Assessment Scope:** Full-stack source audit, 69-table database audit, 258-route API audit, 29-screen UI audit, controlled multi-company demo data generation (550 assets / 11 demo users), isolated E2E functional & security verification, and QA regression execution.

---

## 1. Executive Verdict

| Dimension | Verdict | Rationale |
| :--- | :---: | :--- |
| **Development & Interactive Demo Readiness** | **READY** | Clean production build (`vite build`) and TypeScript check (`tsc --noEmit`), 550 realistic multi-company assets across 2 companies, 11 role-differentiated demo accounts, 46/46 core domain endpoints verified `200 OK`, and 18/18 tenant isolation checks passing. |
| **Enterprise Production Deployment Readiness** | **NO-GO (Conditional)** | **Blocked by 1 P0 and 7 P1 defects** — most urgently an active legacy password-hash bypass (`DEF-01`), unenforced account lockout (`DEF-02`), plaintext session token exposure to admins (`DEF-03`), two HIGH CVEs in `xlsx@0.18.5` (`DEF-04`), broken `.tar.gz` backup restore (`DEF-05`), missing Phase 5A browser Setup/Recovery UI (`DEF-08`), and unverified live SQL Server execution. |
| **Estimated Remediation Effort to Production Go-Live** | **Wave 1 (1–2 weeks)** | Closing all P0/P1 security, backup, and schema blockers is well-scoped and requires no architectural rewrite or ORM migration. |

---

## 2. Capability Readiness Scorecard (`N = 48` Enumerated Capabilities)

| Status Category | Count | Share | Summary of Capabilities |
| :--- | :---: | :---: | :--- |
| **Working (Verified Functional)** | **33** | **68.8%** | Core Asset Registry, Master Data & Catalog, Multi-Company Tenant Isolation, ITAM Hardware/Software/Incidents/Workflows, EAM Work Orders/Spares/Meters/RMA, Contracts & AMC Renewals, Segmented Depreciation Engine (SLM/WDV/DDB/SYD/UOP), Maker-Checker Financial Approvals, Period Close & Snapshots, Disposals & Employee Buyback, Physical Verification Campaigns, Custody/Movements, Budgets & Forecasting, Scheduled Reports, Employee Portal, SQLite Provider & Migrations, Secret Vault Envelope Encryption, Phase 5A Backend Provisioning APIs, Repeatable Demo Generator. |
| **Partial / Caveated** | **10** | **20.8%** | Multi-Book Financial Profiles (`DEF-06` unique constraint), Backup Restore (`.db` works; `.inasset-backup` `.tar.gz` broken — `DEF-05`), Enterprise Authentication Hardening (`DEF-01`, `DEF-02`, `DEF-03`, `DEF-07`, `DEF-10`), Module-Level RBAC Granularity (`DEF-09` shared `operations` scope), Phase 5A Provisioning UX (backend complete, UI pending — `DEF-08`), Dark Mode Coverage (24/29 pages — `DEF-14`), Rebranding Hygiene (590 legacy strings — `DEF-13`), Income Tax Block Opening WDV (`DEF-16`), Legacy Test Suite Hygiene (`DEF-15`), Document/Spreadsheet Import (`xlsx` CVEs — `DEF-04`). |
| **Missing / Infrastructure-Blocked** | **5** | **10.4%** | Live SQL Server End-to-End Verification (infra-blocked, 6 tests skipped), Real Outbound Email/SMTP/Graph Delivery (`DEF-17`), Native SSO/OIDC/SAML Identity Provider Integration, Automated Headless Browser E2E Suite, Operational Secret Vault Recovery (locked pre-existing empty vault preserved untouched pending formal recovery decision). |

---

## 3. Demonstration Environment Summary

The operational development database (`data/inasset.db`) has been safely populated with an idempotent, enterprise-grade synthetic dataset while strictly preserving the existing `admin` account, migration history, and locked secret vault artifacts:

- **Companies (2):** `Apex Manufacturing Pvt. Ltd.` (`APEX-MFG`, 295 assets) and `Apex Technology Services Pvt. Ltd.` (`APEX-TECH`, 255 assets)
- **Organization Hierarchy:** 8 sites, 15 departments, 8 stockrooms, 30 structured physical locations, 15 asset categories, 25 asset classes, 100 employees, 20 vendors
- **Asset Portfolio (550 Assets):** 300 General Fixed Assets + 150 ITAM Assets + 100 EAM Industrial Assets (437 `IN_USE`, 72 `IN_STOCK`, 23 `IN_REPAIR`, 18 `DISPOSED`), backed by 550 financial profiles across 6 financial books and 50 synthetic document attachments in `data/asset-documents/`
- **Operational Workflows Populated:** 30 software licenses / 60 allocations, 18 ITAM incidents, 10 lifecycle workflows, 50 EAM work orders, 20 spare parts / 30 issuances, 40 meter readings, 6 RMA/recalls, 16 contracts / 6 renewals / 12 AMC renewals, 5 verification campaigns / 78 scans / 14 discrepancies, 18 disposals, 10 employee buybacks, 45 custody events, 20 movements, 12 procurement requests, 8 budget targets / 24 forecast lines, 2 closed financial years / 226 close snapshots, 1 posting batch / 40 journal lines, 4 scheduled reports
- **User Accounts (12 Total):** Preserved existing `admin` account (`id=1`, unchanged password hash) + 11 synthetic `demo.*` accounts spanning Super Admin, Company Admin, Finance Maker, Finance Checker/Approver, IT Manager, EAM Maintenance Manager, Asset Manager, Auditor, Procurement Officer, Employee Self-Service, and Read-Only Viewer
- **Credential Security:** Demo passwords were randomly generated per account and saved exclusively to local, gitignored `data/.demo-credentials.local.json` (`chmod 0600`). Zero passwords appear in source code, audit docs, logs, or the downloadable ZIP archive.
- **Verified Backups:**
  - Pre-demo backup: `data/backups/pre-demo-backup-20261126.db` (`749,568` bytes, `integrity_check=ok`)
  - Post-demo backup: `data/backups/demo-env-backup-20261126.db` (`1,597,440` bytes, `integrity_check=ok`, `assets=550`, `users=12`, registered in `backups` table and protected behind Admin-only authenticated download)

---

## 4. Top Risk Register (Prioritized Defects)

| Priority | Defect IDs | Core Impact | Required Action |
| :---: | :--- | :--- | :--- |
| **P0 (Critical)** | `DEF-01` | Legacy hardcoded `pbkdf2_test_hash` check in `authMiddleware.ts` allows auth bypass for any user with that marker hash. | Delete legacy branch immediately; enforce salted `scrypt` exclusively. |
| **P1 (High)** | `DEF-02`, `DEF-03`, `DEF-04`, `DEF-05`, `DEF-06`, `DEF-07`, `DEF-08` | Unenforced login lockout; raw `session_token` exposed in `/api/admin/sessions`; 2 HIGH CVEs in `xlsx@0.18.5`; broken `.tar.gz` restore; multi-book unique constraint omits `financial_book_id`; hardcoded 7-day session expiry ignores policy; no React Setup/Recovery UI for Phase 5A. | Fix in **Wave 1 (Security & Operational Hardening)** prior to any staging/production rollout. |
| **P2 (Medium)** | `DEF-09` – `DEF-15` | Shared `operations` RBAC scope across ITAM & EAM; password policy skipped on user update; new admins default to `company_id = 1`; missing rate-limiter & security headers; 590 legacy `InAsset`/`INDOZUKI`/`Inteva` brand strings; 5/29 pages missing dark mode; 3 legacy integration tests failing against live DB. | Fix in **Wave 2 (Governance, UX Polish & Test Isolation)**. |
| **P3 (Low)** | `DEF-16`, `DEF-17` | Simplified IT Tax block opening WDV; synthetic email logs without live SMTP/Graph transport. | Deliver in **Wave 3 (Enterprise Integrations & Tax Refinement)**. |

---

## 5. Immediate Next-Step Recommendation

1. **Approve Wave 1 Security & Reliability Sprint** targeting `DEF-01` through `DEF-08` (all 8 items are surgical, high-leverage fixes).
2. **Schedule SQL Server Staging Verification** to unblock `mssqlIntegration.test.ts` and `dbMigration.mssql.test.ts` and validate the full T-SQL schema and backup/restore flow.
3. **Resolve the Locked Secret Vault Separately** via formal operator decision (recover original protector key material or authorize clean vault re-initialization under an audited recovery change record; the existing empty locked vault remains completely untouched).
