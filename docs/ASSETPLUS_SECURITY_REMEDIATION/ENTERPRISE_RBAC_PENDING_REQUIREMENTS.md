# AssetPlus Enterprise Edition — Pending Enterprise RBAC Requirements

**Document Scope:** Architectural Handoff for Post-Wave-1A Enterprise Authorization Phase  
**Updated:** 2026-11-27  
**Application:** AssetPlus Enterprise Edition (Standalone)

---

## 1. Current Native Authorization Model (Post-Wave 1A)
AssetPlus Enterprise Edition currently operates on a 4-role native database schema (`users.role_code CHECK (role_code IN ('Administrator','Finance','AssetManager','Viewer'))`), a single scalar `users.company_id` foreign key (`NULL` for Global Administrator, mandatory active company ID for all other roles), and coarse hub-app entitlements (`users.app_access_json`: `itam`, `eam`, `operations`, `finance`, `portal`, `admin`).

Wave 1A closed the immediate cross-domain bleed (`DEF-09`) and administrator-scoping (`DEF-11`) vulnerabilities within this existing model without introducing premature schema churn.

---

## 2. Why a Dedicated Enterprise RBAC Phase Is Required

| Enterprise Capability | Current Limitation | Target Enterprise RBAC Requirement |
| :--- | :--- | :--- |
| **Fine-Grained Role Catalog** | Only 4 DB roles (`Administrator`, `Finance`, `AssetManager`, `Viewer`); `sub_role` is advisory metadata rather than a normalized permission graph. | Normalized `roles`, `permissions`, `role_permissions`, and `user_role_assignments` tables supporting distinct enterprise personas (`ITAM_MANAGER`, `EAM_MANAGER`, `FINANCE_MAKER`, `FINANCE_CHECKER`, `AUDITOR`, `COMPANY_ADMIN`, `SITE_CUSTODIAN`, `EMPLOYEE_SELF_SERVICE`). |
| **Multi-Company Assignments for Non-Admins** | `users.company_id` is a single scalar column; regional Finance Controllers or Group Auditors cannot be scoped to 2 of 5 companies without promoting them to Global `Administrator`. | Explicit `user_company_scopes` (or scope-bound role assignment table) granting least-privilege access to specific company subsets. |
| **Site, Plant & Department Scoping** | Operational queries filter by `company_id` only; a Pune Plant 1 maintenance technician can view Pune Plant 2 or Bengaluru plant work orders within the same company. | Optional hierarchical scope bindings (`company_id`, `site_id`, `department_id`, `asset_domain`) enforced centrally in data-access query builders. |
| **Company-Scoped Administrators** | `Administrator` is strictly global (`company_id IS NULL`) per Wave 1A `DEF-11` safety rules. | Dedicated `CompanyAdmin` role allowing user/master-data administration strictly within assigned companies without granting cross-tenant or system-vault/database-cutover privileges. |
| **Maker-Checker Policy Matrix** | Maker-Checker is hard-coded on Financial Year Closes (`prepared_by_user_id != approved_by_user_id`). | Generalized permission-driven approval policies across disposals, buybacks, financial profile revisions, budget approvals, and security setting changes. |
| **Row-Level Domain Filtering on Unfiltered Reports** | Wave 1A enforces explicit `?asset_domain=ITAM/EAM` filters and document/module boundaries, while unfiltered shared operational reports still reflect `'operations'` access. | Default server-side domain predicate injection derived from the caller's permission scopes so ITAM-only users never receive EAM rows even on unfiltered shared reports. |
| **External IdP Group-to-Role Mapping** | `IIS_WINDOWS_AUTH`, `MICROSOFT_ENTRA_OIDC`, and `ADFS_OIDC` are registered as provider metadata only. | Deterministic mapping from AD/Entra security groups/claims to AssetPlus roles and company/site scopes with just-in-time provisioning and deprovisioning rules. |

---

## 3. Recommended Sequencing
1. Complete **Wave 1B** (`DEF-04` spreadsheet library replacement, `DEF-05` backup restore, `DEF-06` multi-book financial profile uniqueness, `DEF-08` Phase 5B Setup/Recovery UI).
2. Execute **Enterprise RBAC & External Identity Design** (schema migration for both SQLite and SQL Server, centralized permission middleware, company/site scoping, and IdP group mapping) as a dedicated governed phase.
