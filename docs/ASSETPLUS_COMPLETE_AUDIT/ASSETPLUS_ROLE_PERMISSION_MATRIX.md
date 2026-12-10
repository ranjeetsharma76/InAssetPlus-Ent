# AssetPlus Enterprise Edition — Role & Permission Matrix

**Audit Date:** 2026-11-26  
**Authorization Architecture:** Two-tier model combining (1) 4 static database roles (`users.role_code`) and (2) 6 hub workspace entitlements (`users.app_access_json`), plus single-company tenant binding (`users.company_id`) and optional Finance `sub_role` (`Maker` / `Checker`).

---

## 1. Native Database Roles (`users.role_code`)

| Native `role_code` | Default Hub App Access | Global Multi-Company Scope | Mutations Allowed | Admin & Master Data Writes | Financial Close Approval |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **`Administrator`** | `itam, eam, operations, finance, admin, portal` | **Yes** (`company_id` may be `NULL` or specific; bypasses tenant lock) | **Yes** | **Yes** | **Yes** (if not preparer) |
| **`Finance`** | `finance, portal` | No (strictly locked to `user.company_id`) | Finance/Disposal/Buyback/Close only | No (`403`) | **Yes** (independent Checker only) |
| **`AssetManager`** | `itam, eam, operations, portal` | No (strictly locked to `user.company_id`) | Operational/ITAM/EAM/Verification | No (`403`) | No |
| **`Viewer`** | `itam, eam, operations, finance, portal` | No (strictly locked to `user.company_id`) | **Blocked centrally (`403`)** except self-service prefs & portal verify/ack | No (`403`) | No |

---

## 2. Verified Live RBAC Enforcement Matrix (Tested Across 11 Demo Accounts)

| Demo Persona | Native Mapping | `/api/assets` (Own Co.) | `/api/assets` (Other Co.) | `POST /api/assets` | `/api/itam/*` | `/api/eam/*` | `/api/financials/*` & `/api/closes` | `/api/admin/*` & `/api/master/users` | `/api/verification/my-assets` |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `admin` *(preserved)* | `Administrator` (Global) | **Allow** | **Allow** | **Allow** | **Allow** | **Allow** | **Allow** | **Allow** | **Allow** |
| `demo.companyadmin` | `AssetManager` (`APEX-MFG`) | **Allow** | **403** | **Allow** | **Allow** | **Allow** | **Allow** *(via `finance` app)* | **403** *(No global admin)* | **Allow** |
| `demo.assetmanager` | `AssetManager` (`APEX-MFG`) | **Allow** | **403** | **Allow** | **Allow** | **Allow** | **403** *(except dep summary)* | **403** | **Allow** |
| `demo.finance` | `Finance / Checker` (`APEX-MFG`) | **Allow** | **403** | **403** | **403** | **403** | **Allow** | **403** | **Allow** |
| `demo.accountant` | `Finance / Maker` (`APEX-TECH`) | **Allow** | **403** | **403** | **403** | **403** | **Allow** *(self-approve 403)* | **403** | **Allow** |
| `demo.itmanager` | `AssetManager` (`APEX-TECH`) | **Allow** | **403** | **Allow** | **Allow** | **200 *(Defect SEC-06)*** | **403** | **403** | **Allow** |
| `demo.maintenance` | `AssetManager` (`APEX-MFG`) | **Allow** | **403** | **Allow** | **200 *(Defect SEC-06)*** | **Allow** | **403** | **403** | **Allow** |
| `demo.verifier` | `AssetManager` (`APEX-MFG`) | **Allow** | **403** | **Allow** | **200 *(Defect SEC-06)*** | **200 *(Defect SEC-06)*** | **403** | **403** | **Allow** |
| `demo.auditor` | `Viewer` (`APEX-TECH`) | **Allow** | **403** | **403** | **Read-Only** | **Read-Only** | **Read-Only** | **403** | **Allow** |
| `demo.approver` | `Finance / Checker` (`APEX-TECH`) | **Allow** | **403** | **Allow** *(via `operations`)* | **Allow** *(via `operations`)* | **Allow** *(via `operations`)* | **Allow** *(Checker approve 200)* | **403** | **Allow** |
| `demo.employee` | `Viewer` (`APEX-TECH`, `portal`) | **Allow** *(read)* | **403** | **403** | **403** | **403** | **403** | **403** | **Allow** *(self-confirm)* |
| `demo.viewer` | `Viewer` (`APEX-MFG`) | **Allow** | **403** | **403** | **Read-Only** | **Read-Only** | **Read-Only** | **403** | **Allow** |

---

## 3. Structural RBAC Gaps to Remediate in Roadmap
1. **No Scoped Company Administrator Role:** `Administrator` is strictly global. A company-scoped admin needs master-data & user-management permissions confined to a single `company_id` without granting access to other companies or global system backups/vaults.
2. **No Multi-Company Access for Non-Administrators:** Users who oversee 2 of 5 legal entities cannot be modeled cleanly with a single scalar `users.company_id` column — requires a `user_company_memberships` join table.
3. **Coarse `operations` App Entitlement:** Decouple `operations` from `/api/itam/*` and `/api/eam/*` so ITAM-only and EAM-only specialists cannot cross into each other's write endpoints.
4. **No Dedicated Verification Officer / HR Approver / Read-Only Global Auditor Roles:** Currently `Verification Officer` requires `AssetManager` (over-privileged for asset creation/deletion), and an enterprise-wide read-only `Auditor` cannot span both companies without becoming a full `Administrator`.
