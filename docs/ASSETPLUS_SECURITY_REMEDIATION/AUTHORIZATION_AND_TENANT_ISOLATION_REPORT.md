# AssetPlus Enterprise Edition — Authorization & Tenant Isolation Report

**Document Scope:** Wave 1A Immediate Authorization Remediation (`DEF-09`, `DEF-11`)  
**Updated:** 2026-11-27  
**Application:** AssetPlus Enterprise Edition (Standalone)

---

## 1. Native Role Model Preserved (No Unapproved RBAC Redesign)

Wave 1A intentionally preserves AssetPlus Enterprise Edition's existing 4 native database roles (`users.role_code` CHECK constraint: `Administrator`, `Finance`, `AssetManager`, `Viewer`) and existing hub-app entitlement model (`app_access_json`), remediating concrete domain-bleed and tenant-boundary defects without introducing a new custom enterprise RBAC schema. Full enterprise RBAC requirements are documented separately in `ENTERPRISE_RBAC_PENDING_REQUIREMENTS.md`.

---

## 2. Remediated Authorization Gaps (`DEF-09`)

### A. Strict ITAM vs EAM Domain Boundary (`server/middleware/authMiddleware.ts`)
- **Previous Defect:** `apiAppEntitlementGuard` allowed `['itam', 'operations']` on `/api/itam/*` and `['eam', 'operations']` on `/api/eam/*`. Because both ITAM Managers and EAM Managers hold `'operations'` for shared asset/dashboard views, an ITAM-only user could access `/api/eam/work-orders`, `/api/eam/assets`, `/api/eam/spare-parts`, and `/api/eam/meters` (and vice versa).
- **Wave 1A Fix:**
  - `/api/itam/*` now strictly requires `['itam']` (Global `Administrator` retains full access).
  - `/api/eam/*` now strictly requires `['eam']`.
  - `/api/budget/*` accepts `['operations', 'finance', 'itam', 'eam']` (with mutations guarded by write roles).
  - `/api/reports/*` allows read-only access for `['operations', 'itam', 'eam', 'finance', 'admin']` while domain filters are enforced per endpoint (below).

### B. Document Upload & Download Domain/Custodian Guard (`server/routes/documentRoutes.ts`)
- **Previous Defect:** `GET /api/documents/:id/download` and `POST /api/documents/upload` enforced company tenant isolation (`company_id`), but did not verify that the user had entitlement to the linked asset's domain (`ITAM` vs `EAM`) or custody (for portal-only employees).
- **Wave 1A Fix:**
  - Fetches `assets.asset_domain` and `assets.assigned_employee_id` alongside the document/asset record.
  - Enforces `canAccessAssetDomainForDoc()`:
    - `Administrator` and `Finance` (within own company) retain read access for statutory/financial verification.
    - Portal-only users (holding only `'portal'`) may download documents **only** for assets assigned to their own `user.employee_id`, and cannot upload documents.
    - `ITAM` asset documents require `'itam'` entitlement; `EAM` asset documents require `'eam'` entitlement; `GENERAL` assets require `'operations'`, `'itam'`, or `'eam'`.
    - Cross-company document downloads remain strictly blocked (`403`).

### C. Domain-Filtered Reports & Exports (`server/routes/reportRoutes.ts`)
- **Previous Defect:** `/api/reports/po`, `/api/reports/age`, `/api/reports/location`, `/api/reports/export.csv`, and `/api/reports/export.xlsx` accepted `?asset_domain=ITAM` or `?asset_domain=EAM` without verifying the caller's domain entitlement.
- **Wave 1A Fix:**
  - Added `assertDomainReportAccess(user, domainFilter)` on all 5 report/export endpoints.
  - ITAM-only user requesting `?asset_domain=EAM` receives HTTP `403`.
  - EAM-only user requesting `?asset_domain=ITAM` receives HTTP `403`.
  - `Administrator` and `Finance` (within own company) retain cross-domain financial/PO reporting visibility.

---

## 3. Verified Authorization & Tenant Isolation Test Matrix (`wave1aSecurity.test.ts`)

| Caller Persona | Endpoint / Action | Expected | Observed |
| :--- | :--- | :---: | :---: |
| `itam_only` (`['itam','operations','portal']`, Co 1) | `GET /api/itam/hardware`, `GET /api/itam/software` | `200` | **`200` PASS** |
| `itam_only` | `GET /api/eam/assets`, `/work-orders`, `/spare-parts`, `/meters` | `403` | **`403` PASS** |
| `itam_only` | `GET /api/documents/501/download` (Co 1 ITAM) | `200` | **`200` PASS** |
| `itam_only` | `GET /api/documents/502/download` (Co 1 EAM) | `403` | **`403` PASS** |
| `itam_only` | `GET /api/reports/export.csv?type=po&asset_domain=ITAM` | `200` | **`200` PASS** |
| `itam_only` | `GET /api/reports/export.csv?type=po&asset_domain=EAM` | `403` | **`403` PASS** |
| `eam_only` (`['eam','operations','portal']`, Co 1) | `GET /api/eam/assets`, `GET /api/eam/work-orders` | `200` | **`200` PASS** |
| `eam_only` | `GET /api/itam/hardware`, `/software`, `/incidents` | `403` | **`403` PASS** |
| `eam_only` | `GET /api/documents/502/download` (Co 1 EAM) | `200` | **`200` PASS** |
| `eam_only` | `GET /api/documents/501/download` (Co 1 ITAM) | `403` | **`403` PASS** |
| `eam_only` | `GET /api/reports/export.csv?type=po&asset_domain=EAM` | `200` | **`200` PASS** |
| `eam_only` | `GET /api/reports/export.csv?type=po&asset_domain=ITAM` | `403` | **`403` PASS** |
| `fin_c1` (`Finance`, Co 1) | `GET /api/itam/hardware`, `GET /api/eam/work-orders` | `403` | **`403` PASS** |
| `fin_c1` (`Finance`, Co 1) | `GET /api/reports/po` | `200` | **`200` PASS** |
| `viewer_c1` (`Viewer`, Co 1) | `POST /api/eam/work-orders`, `PUT /api/master/users/:id` | `403` | **`403` PASS** |
| `emp_portal` (`Viewer`/`Employee`, `['portal']`, `emp=101`) | `GET /api/documents/501/download` (own assigned asset) | `200` | **`200` PASS** |
| `emp_portal` | `GET /api/documents/502/download` (unassigned Co 1 asset) | `403` | **`403` PASS** |
| `emp_portal` | `GET /api/documents/503/download` (Co 2 asset) | `403` | **`403` PASS** |
| `itam_only` (Co 1) | `GET /api/assets?company_id=2`, `/api/itam/hardware?company_id=2`, `/api/documents/503/download` | `403` | **`403` PASS** |
| `admin` (`Administrator`, `company_id=NULL`) | `POST /api/master/users` (`Administrator`, `company_id=1`) | `400` | **`400` PASS** |
| `admin` | `POST /api/master/users` (`Administrator`, `company_id=null`) | `201` | **`201` PASS** |
| `admin` | `POST /api/master/users` (`AssetManager`, `company_id=null`) | `400` | **`400` PASS** |
| `admin` | `PUT /api/master/users/1` (self-demotion to `Viewer`) | `400` | **`400` PASS** |

---

## 4. Residual Architectural Boundaries (Deferred Beyond Wave 1A)
- Non-Administrator users remain scoped to a single `company_id` (no multi-company mapping table yet).
- Site-level, department-level, and fine-grained permission-code authorization (`e.g., itam.license.approve`, `eam.wo.close`) are NOT implemented in Wave 1A; see `ENTERPRISE_RBAC_PENDING_REQUIREMENTS.md`.
- Unfiltered `GET /api/reports/po` (with no `asset_domain` query parameter) still returns company-wide assets for users who hold `'operations'` hub access; full row-level domain filtering on default unfiltered operational reports will align with enterprise RBAC policy scoping.
