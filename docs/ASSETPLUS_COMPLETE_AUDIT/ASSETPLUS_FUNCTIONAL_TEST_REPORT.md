# AssetPlus Enterprise Edition — End-to-End Functional Test Report

**Audit Date:** 2026-11-26  
**Test Isolation Policy:** All HTTP functional, write, financial close, and security-policy tests ran against an **isolated temporary copy** of the verified post-demo snapshot (`data/backups/demo-env-backup-20261126.db`) with an isolated temp vault and ephemeral HTTP listener (`127.0.0.1:0`, zero background schedulers). Operational `data/inasset.db` and `admin` credentials were never mutated by test runs.

---

## 1. Execution Summary

| Test Category | Executed | Passed | Failed / Findings | Notes |
| :--- | :---: | :---: | :---: | :--- |
| Unauthenticated API Rejection (`401`) | 6 | **6** | 0 | All protected business, admin, backup, demo endpoints rejected cleanly |
| Demo Account Login & `/api/auth/me` Hydration | 11 | **11** | 0 | All 11 synthetic `demo.*` accounts authenticated & hydrated |
| Domain Module Read/Filter/Export Endpoints | 46 | **46** | 0 | 100% pass across Core, Master, Catalog, ITAM, EAM, Platform, Financials, Close, Disposals, Buyback, Verification, Alerts, Budgets, Reports, Portal |
| Cross-Company Tenant Isolation (`APEX-MFG` vs `APEX-TECH`) | 18 | **18** | 0 | 0 cross-company data leaks across list, detail, export, document, financial, close, ITAM, EAM, and contract APIs |
| Admin Backup Verification & Access Control | 5 | **5** | 0 | Verify `200 (true)`, Admin download `200`, Unauth `401`, Viewer `403`, Demo status `200` |
| Isolated Write, Financial Math, Maker-Checker & Logout | 6 | **6** | 0 | Create EAM asset (`201`), SLM/WDV equation exact, Maker submit (`200`), Maker self-approve blocked (`403`), Checker approve (`200`), Logout revocation (`401`) |
| RBAC & App Entitlement Probes | 11 | **9** | **2** | 1 stale route probe (`/api/itam/licenses` -> actual `/api/itam/software`); 1 real defect: `operations` app entitlement allowed `demo.itmanager` to read `/api/eam/work-orders` (`200`) |
| Security Policy Empirical Probes (Lockout & Session Exposure) | 2 | **0** | **2** | Confirmed **SEC-02** (6 failed logins did not trigger lockout) & **SEC-03** (`GET /api/admin/sessions` returns plaintext `session_token`) |

---

## 2. Detailed Verification Highlights

### Financial & Depreciation Accuracy
- **Endpoint:** `GET /api/financials/asset/:id/calculation?asOf=2026-11-26`
- **Invariant Verified:** `accumulatedDepreciation + netBookValue === depreciableCost` (tolerance `< 0.02`, actual delta `0.00`).
- **Maker-Checker Statutory Close:**
  1. `demo.accountant` (`Finance / Maker`, `APEX-TECH`) submitted FY 2025-26 close -> `HTTP 200`.
  2. `demo.accountant` attempted self-approval -> **`HTTP 403`** (`CRITICAL MAKER-CHECKER VIOLATION: The preparer cannot approve this close (FR-I-004)`).
  3. `demo.approver` (`Finance / Checker`, `APEX-TECH`) approved close -> **`HTTP 200`**.
- **Employee Buyback Evaluation:** `GET /api/buyback/evaluate/:assetId` for an aged (>5 yr) laptop in `APEX-TECH` returned `HTTP 200` with policy-matched bracket valuation.

### Demo Data Repeatability & Integrity
- Two consecutive runs of `generateEnterpriseDemoData()` produced `0` duplicate business rows across all 52 entity tables (`companies=2`, `assets=550`, `users=12`, `asset_financial_profiles=550`, `itam_hardware_profiles=150`, `eam_asset_profiles=100`).
- `PRAGMA integrity_check` = `ok`; `PRAGMA foreign_key_check` = `0` violations.

---

## 3. Untested / Out-of-Scope Areas
- **Browser UI Interactions:** Headless browser (Playwright) rendering and click-through testing of React components were not executed in this container.
- **Live Microsoft SQL Server Operations:** End-to-end MSSQL queries, cutover, and T-SQL migrations are infrastructure-blocked (no SQL Server instance available).
- **External Email / SSO / MDM Connectors:** Not implemented in the codebase.
