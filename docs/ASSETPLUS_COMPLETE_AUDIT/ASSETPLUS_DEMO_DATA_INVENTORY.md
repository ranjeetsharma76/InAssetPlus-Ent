# AssetPlus Enterprise Edition — Demonstration Data & Accounts Inventory

**Generated:** 2026-11-26
**Generator Module:** `server/demo/demoDataGenerator.ts` (Admin-only routes in `server/routes/demoRoutes.ts`)
**Target Database:** `data/inasset.db` (SQLite, `PRAGMA integrity_check = ok`, `PRAGMA foreign_key_check = 0 violations`)
**Idempotency Verified:** 2 consecutive executions produced `0` duplicate business records across all entity tables.

---

## 1. Enterprise Company Structure (2 Legal Entities)

| ID | Company Code | Legal Entity Name | Industry | Sites | Financial Books | Seeded Assets |
| :--- | :--- | :--- | :--- | :---: | :---: | :---: |
| 1 | `APEX-MFG` | **Apex Manufacturing Pvt. Ltd.** | Precision Industrial Manufacturing | 4 | 3 (`MFG-STAT`, `MFG-TAX`, `MFG-MGMT`) | 295 (160 General, 50 ITAM, 85 EAM) |
| 2 | `APEX-TECH` | **Apex Technology Services Pvt. Ltd.** | Enterprise IT & Cloud Engineering Services | 4 | 3 (`TECH-STAT`, `TECH-TAX`, `TECH-MGMT`) | 255 (140 General, 100 ITAM, 15 EAM) |

### Sites (8 Total — 4 per Company)
- **Apex Manufacturing Pvt. Ltd. (`APEX-MFG`):**
  1. `MFG-PNQ` — Pune Chakan Plant 1 (Pune, Maharashtra)
  2. `MFG-MAA` — Chennai Sriperumbudur Plant 2 (Chennai, Tamil Nadu)
  3. `MFG-AMD` — Sanand Precision Assembly Unit (Ahmedabad, Gujarat)
  4. `MFG-JSR` — Jamshedpur Heavy Foundry & Depot (Jamshedpur, Jharkhand)
- **Apex Technology Services Pvt. Ltd. (`APEX-TECH`):**
  5. `TECH-BLR` — Bengaluru Bellandur Global HQ (Bengaluru, Karnataka)
  6. `TECH-HYD` — Hyderabad HITEC Delivery Center (Hyderabad, Telangana)
  7. `TECH-GGN` — Gurugram CyberHub Operations (Gurugram, Haryana)
  8. `TECH-MUM` — Mumbai Navi Tier-3 Data Center (Navi Mumbai, Maharashtra)

---

## 2. Populated Demonstration Entity Volumes

| Module / Table | Target Guideline | Actual Generated Count | Notes |
| :--- | :---: | :---: | :--- |
| `companies` | 2 | **2** | `APEX-MFG`, `APEX-TECH` |
| `sites` | 8 | **8** | 4 per company |
| `departments` | 15 | **15** | 8 in `APEX-MFG`, 7 in `APEX-TECH` |
| Physical Locations (`assets.current_location_text`) + `stockrooms` | 30 | **30 distinct locations + 8 stockrooms** | No dedicated `locations` master table exists; structured locations populated in `current_location_text` |
| `asset_categories` | 15 | **15** | Mapped to 6 `income_tax_blocks` & 30 `tax_block_mappings` |
| `asset_classes` | 25 | **25** | Mapped to categories via `category_accounting_class_mappings` |
| `employees` | 100 | **100** | 52 `APEX-MFG`, 48 `APEX-TECH` (92 ACTIVE, 4 INACTIVE, 4 LEFT) |
| `vendors` | 20 | **20** | 8 MFG-scoped, 8 TECH-scoped, 4 shared enterprise OEMs |
| `users` | 12 | **12** | 1 preserved existing `admin` + 11 synthetic `demo.*` users |
| `financial_books` | 6 | **6** | 3 per company (`STATUTORY`, `INCOME_TAX`, `MANAGEMENT`) |
| `assets` (Total) | ~550 | **550** | 300 General Fixed + 150 ITAM + 100 EAM Plant/Machinery |
| `asset_financial_profiles` | 550 | **550** | 1 revision-1 profile per asset on company `STATUTORY` book (schema constraint noted below) |
| `itam_hardware_profiles` | ~150 | **150** | 100% of IT assets (OS, IP, MAC, CPU, RAM, storage, MDM, compliance) |
| `eam_asset_profiles` | ~100 | **100** | 100% of EAM assets (criticality, meter readings, PM/calibration/safety dates) + parent-child hierarchies |
| `itam_software_licenses` | 30 | **30** | 10 `APEX-MFG`, 20 `APEX-TECH` (`COMPLIANT`, `OVER_ALLOCATED`, `EXPIRING_SOON`, `EXPIRED`) |
| `itam_software_allocations` | — | **60** | `ACTIVE`, `RECLAIM_CANDIDATE`, `RECLAIMED` |
| `itam_incidents` / `itam_lifecycle_workflows` | — | **18 / 10** | ITAM tickets & onboarding/offboarding checklists |
| `eam_work_orders` | 50 | **50** | 40 `APEX-MFG`, 10 `APEX-TECH` across `PREVENTIVE`, `CORRECTIVE`, `CALIBRATION`, `SAFETY_INSPECTION` |
| `eam_spare_parts` / `eam_work_order_parts` | — | **20 / 30** | Includes low-stock items below reorder point |
| `eam_meter_readings` / `eam_rma_recalls` | — | **40 / 6** | Meter history & OEM RMA/recall cases |
| `verification_policies` / `verification_campaigns` | 5 campaigns | **4 / 5** | `COMPLETED`, `ACTIVE`, `RECONCILING`, `DRAFT` |
| `verification_campaign_assets` / `physical_verifications` / `verification_discrepancies` | — | **120 / 78 / 14** | Reconciled scan counts matching campaign summaries |
| `asset_disposals` + `employee_buyback_applications` | 25+ | **18 + 10 (28)** | 18 `DISPOSED` assets paired 1:1 with `asset_disposals` (`SALE`, `SCRAP`, `WRITE_OFF`, `DONATION`, `LOST_THEFT`, `BUYBACK`) + 10 buyback workflow records |
| `asset_custody_events` + `asset_movement_history` | 40+ | **45 + 20** | `ISSUE`, `TRANSFER`, `RETURN`, `ACKNOWLEDGE` + 15 `transfer_notification_logs` |
| `asset_documents` | 50 | **50** | 50 synthetic files on disk (`data/asset-documents/`) with verified SHA-256 checksums |
| `contracts` / `contract_renewals` / `asset_amc_renewals` | — | **16 / 6 / 12** | `AMC`, `WAN_LINK`, `CLOUD_IAAS`, `LEASE`, `SOFTWARE_EA`, `WARRANTY`, `SLA` |
| `procurement_requests` / `budget_targets` / `budget_forecast_items` | — | **12 / 8 / 24** | FY 2025-26 & FY 2026-27 CAPEX/OPEX plans |
| `financial_year_closes` / `financial_close_snapshots` / `posting_batches` | — | **2 / 226 / 1 (40 lines)** | 1 `APPROVED` FY 2024-25 close (`APEX-MFG`) + 1 `DRAFT` FY 2025-26 close (`APEX-TECH`) with 4 `financial_adjustments` |
| `scheduled_reports` / `scheduled_report_runs` | — | **4 / 4** | Governance report schedules & execution logs |

---

## 3. Demonstration User Accounts & Role Mapping (12 Total Users)

> **Security & Credential Handoff Policy:** Plaintext passwords are **NEVER** hardcoded in source code, **NEVER** printed to logs, and **NEVER** recorded in audit documentation or ZIP archives.
> - Existing `admin` account (`id=1`) was strictly preserved untouched (`sha256(password_hash)` verified unchanged).
> - All 11 synthetic `demo.*` accounts use unique 16-character CSPRNG strong passwords hashed with salted `scrypt`.
> - Local operator credential handoff is stored exclusively in host-local file `data/.demo-credentials.local.json` (permissions `0o600`, excluded from git and all archives). Administrators can also rotate any `demo.*` password via `POST /api/admin/demo/reset-password` or Users & Access UI.

| Username | Business Persona | Assigned Company | Native `role_code` | `sub_role` | `app_access` Entitlements | Schema Role Limitation / Mapping Note |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `admin` *(preserved)* | System Administrator | Global (`NULL`) | `Administrator` | `NULL` | `itam, eam, operations, finance, admin, portal` | Existing operator account — preserved completely untouched |
| `demo.companyadmin` | Company Administrator | `APEX-MFG` | `AssetManager` | `Company Administrator` | `itam, eam, operations, finance, portal` | Native `Administrator` bypasses company isolation; mapped to `AssetManager` + multi-app access (excl. global `admin`) |
| `demo.assetmanager` | Asset Manager | `APEX-MFG` | `AssetManager` | `Enterprise Asset Manager` | `itam, eam, operations, portal` | Native `AssetManager` scoped strictly to `APEX-MFG` |
| `demo.finance` | Finance Manager | `APEX-MFG` | `Finance` | `Checker` | `finance, portal` | Native `Finance` (Checker) scoped to `APEX-MFG` |
| `demo.accountant` | Accountant | `APEX-TECH` | `Finance` | `Maker` | `finance, portal` | Mapped to `Finance` (Maker) scoped to `APEX-TECH` |
| `demo.itmanager` | IT Asset Manager | `APEX-TECH` | `AssetManager` | `IT Asset Manager` | `itam, operations, portal` | Scoped to ITAM + Operations + Portal in `APEX-TECH` |
| `demo.maintenance` | Maintenance Manager | `APEX-MFG` | `AssetManager` | `Maintenance Manager` | `eam, operations, portal` | Scoped to EAM + Operations + Portal in `APEX-MFG` |
| `demo.verifier` | Asset Verification Officer | `APEX-MFG` | `AssetManager` | `Verification Officer` | `operations, portal` | Mapped to `AssetManager` because `Viewer` is blocked on verification writes |
| `demo.auditor` | Auditor (Read-Only) | `APEX-TECH` | `Viewer` | `Auditor` | `itam, eam, operations, finance, portal` | Strict read-only across `APEX-TECH` workspaces |
| `demo.approver` | Workflow Approver | `APEX-TECH` | `Finance` | `Checker` | `finance, operations, portal` | Finance Checker for closes/disposals in `APEX-TECH` |
| `demo.employee` | Employee / Custodian | `APEX-TECH` | `Viewer` | `Employee` | `portal` | Linked to active employee (`EMP-TECH-0001`, Rohan Sharma) with assigned aged buyback-eligible laptops |
| `demo.viewer` | Viewer (Read-Only) | `APEX-MFG` | `Viewer` | `Viewer` | `itam, eam, operations, finance, portal` | Strict read-only across `APEX-MFG` workspaces |

---

## 4. Schema Limitations Observed During Demo Generation (Not Fabricated)

1. **No `locations`, `cost_centers`, or `gl_accounts` Master Tables:** Physical locations are stored in `assets.current_location_text` plus 8 structured `stockrooms`.
2. **Single-Book Profile Constraint:** `asset_financial_profiles` enforces `UNIQUE(asset_id, profile_revision)` without `financial_book_id`, preventing an asset from holding parallel revision-1 depreciation profiles across `STATUTORY`, `INCOME_TAX`, and `MANAGEMENT` books simultaneously.
3. **4-Role Database Constraint & Single-Company FK:** `users.role_code` CHECK permits only `Administrator`, `Finance`, `AssetManager`, and `Viewer`, and `users.company_id` is a single scalar FK (no multi-company user mapping table for non-Administrators).

---

## 5. Consistent Post-Demo Database Backup & Secure Admin Export

- **Backup File:** `data/backups/demo-env-backup-20261126.db` (`1,597,440` bytes, generated via `VACUUM INTO`)
- **SHA-256:** `20ff2962a6a48323a9c983d07f6d4b48c5a2d36d311e7c1833fc9bd68fe0d6ca`
- **Independent Recovery Verification:** Opened read-only via `node:sqlite`; `PRAGMA integrity_check = ok`, `assets = 550`, `users = 12`.
- **Authenticated Admin-Only Export:** Registered in the `backups` table so authenticated System Administrators can verify checksum (`POST /api/admin/backups/:id/verify`) and securely download (`GET /api/admin/backups/:id/download`) from the Backup & Restore screen. No unauthenticated public download endpoint exists.
