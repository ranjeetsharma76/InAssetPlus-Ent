# AssetPlus Enterprise RBAC — Role Templates & Permission Catalogue

**Authoritative Sources:** `server/rbac/permissionCatalogue.ts` (142 granular permission codes across 19 modules) and `server/rbac/roleTemplates.ts` (15 built-in system role templates).

---

## 1. Permission Catalogue Structure (142 Codes / 19 Modules)

Every permission carries an explicit **Sensitivity Tier** (`STANDARD`, `ELEVATED`, `CRITICAL`), **Scope Requirement** (`GLOBAL`, `COMPANY`, `SITE`, `SELF`), and optional `requiresMakerChecker` flag:

| # | Module | Key Capabilities Covered |
| --- | --- | --- |
| 1 | Platform Administration | Security metrics, settings, maintenance mode, session revocation, secret vault & key rotation, DB migration, demo seeding (`GLOBAL` / `CRITICAL`) |
| 2 | User Management | User read, create, update, deactivate, unlock, password reset |
| 3 | Role & Access Governance | Role read/create/update/delete, scoped role assign/revoke, access review (`roles.review`) |
| 4 | Audit Logs | Audit log read/export, tamper-evident hash-chain ledger verification |
| 5 | Backup Administration | Backup read, create, verify, export, delete, schedule management, restore execution, interrupted recovery reconciliation (`GLOBAL` / `CRITICAL`) |
| 6 | Master Data | Companies, sites, employees, categories, vendors, reference data (read/manage/import/export) |
| 7 | Fixed Asset Management | Asset read/create/update/import/export, custody, site transfer create/approve, maintenance, AMC, and custodian `assets.self.read` (`SELF`) |
| 8 | Asset Catalog | Catalog read/create/update/delete/export |
| 9 | Financial Management | Multi-book CRUD & primary switching, asset financial profile create/revise/approve, depreciation, tax, reconciliation, posting batches, year close lifecycle, adjustments |
| 10 | Disposal & Buyback | Disposal preview/create/approve/execute/export, employee buyback read/execute/policy management |
| 11 | ITAM | Hardware profiles, software licenses & allocations, onboarding/offboarding workflows, IT incidents |
| 12 | EAM | Industrial assets, meters, spare parts, work orders (read/create/update/approve/close), RMA/recalls |
| 13 | Procurement | Procurement read, create, review, approve, reject, execute, cancel |
| 14 | Contracts & AMCs | Contract read/create/update/renew, stockrooms read/manage |
| 15 | Budgeting | Budget forecast read, targets manage, planned items create/update/delete |
| 16 | Physical Verification | Policies, campaigns, execution, discrepancy resolution, employee self-confirmation, verification reports |
| 17 | Reports & Exports | Operational, executive, multi-company, sign-off, audit packs, scheduled reports (`read`, `manage`, `run`) |
| 18 | Documents & Attachments | Document read, upload, delete |
| 19 | Alerts, Employee Portal & Workflow Governance | Alert read/triage/snooze/evaluate/export; portal `my_assets` read/acknowledge/clearance; `workflow.delegations.manage`; `workflow.override.execute` (`CRITICAL`, never implicitly granted) |

---

## 2. Built-in Enterprise Role Templates (15 System Roles)

| Role Code | Display Name | Scope Level | Hierarchy Rank | Protected | Summary & Governance Ceilings |
| --- | --- | --- | --- | --- | --- |
| `GLOBAL_ADMIN` | Global Administrator | `GLOBAL` | 100 | Yes | Full platform & multi-entity administration. Intentionally excludes `workflow.override.execute` by default so Maker-Checker overrides require explicit audited assignment. Protected against last-Global-Admin lockout. |
| `COMPANY_ADMIN` | Company Administrator | `COMPANY` | 80 | Yes | Delegated legal-entity administrator for assigned company(ies). Can manage company users, roles, and assignments within assigned company; strictly blocked from `GLOBAL` scope, cross-company assignments, self-escalation, and `CRITICAL` platform/backup/vault permissions. |
| `SITE_ADMIN` | Site Administrator | `SITE` | 65 | Yes | Delegated site-level administrator for assigned site(s) within a company. Can manage site operational roles and unlock site users; cannot exceed own site scope or grant company-wide/critical permissions. |
| `ASSET_MANAGER` | Asset Manager | `COMPANY` | 60 | No | Full fixed asset, ITAM, EAM, catalog, procurement, verification, and operational lifecycle management (supports `COMPANY` or `SITE` scoped assignments). |
| `FINANCE_MANAGER` | Finance Manager | `COMPANY` | 65 | No | Multi-book administration, financial close approval, disposal/buyback approval & policy management, budgeting, audit pack export, and workflow delegation management. |
| `ACCOUNTANT` | Accountant | `COMPANY` | 50 | No | Financial profile preparation, depreciation/tax/reconciliation review, draft close creation & submission, and financial adjustment preparation (separated from close approval via Maker-Checker). |
| `IT_ASSET_MANAGER` | IT Asset Manager | `COMPANY` | 55 | No | ITAM hardware, software license entitlements, onboarding/offboarding workflows, IT incidents, and IT asset lifecycle operations. |
| `MAINTENANCE_MANAGER` | Maintenance Manager | `COMPANY` | 55 | No | EAM industrial equipment, meters, spare parts inventory, preventive maintenance work orders, and RMA/recalls (supports `SITE` assignment). |
| `VERIFICATION_MANAGER` | Verification Manager | `COMPANY` | 55 | No | Physical verification policy governance, campaign creation/closure, discrepancy resolution, and sign-off reporting. |
| `VERIFICATION_OFFICER` | Verification Officer | `SITE` | 40 | No | Field verification execution, discrepancy logging, and operational verification reporting within assigned site(s). |
| `PROCUREMENT_MANAGER` | Procurement Manager | `COMPANY` | 55 | No | Procurement request creation, vendor/contract management, stockroom operations, and order execution (separated from self-approval via Maker-Checker). |
| `WORKFLOW_APPROVER` | Workflow Approver | `COMPANY` | 60 | No | Independent Checker role for procurement approvals/rejections, transfer approvals, work order approvals, and delegated workflow coverage. |
| `AUDITOR` | Auditor | `COMPANY` | 45 | No | Read-only enterprise assurance across assets, financials, closes, disposals, audit packs, and tamper-evident audit logs (`audit.logs.read`, `audit.logs.export`, `audit.ledger.verify`, `roles.review`). |
| `EMPLOYEE_CUSTODIAN` | Employee / Custodian | `SELF` | 20 | No | Self-service custodian access strictly isolated to assets assigned to the user's linked `employee_id` (`assets.self.read`, `portal.my_assets.*`, `verification.self.confirm`) with financial values redacted. |
| `VIEWER` | Viewer | `COMPANY` | 10 | No | Read-only operational visibility within explicitly assigned company/site scope. |

---

## 3. Conservative Legacy Role Migration Policy

When migrating pre-Wave-2 users on upgrade to `2026.11.008`:
- Legacy `Administrator` (`company_id IS NULL`) → `GLOBAL_ADMIN` (`GLOBAL`).
- Legacy `Administrator` (`company_id IS NOT NULL`) → `COMPANY_ADMIN` (`COMPANY` for that entity).
- Legacy `Finance` (`company_id IS NOT NULL`) → `FINANCE_MANAGER` (`COMPANY`).
- Legacy `AssetManager` (`company_id IS NOT NULL`) → `ASSET_MANAGER` (`COMPANY`).
- Legacy `Viewer` (`company_id IS NOT NULL`) → `VIEWER` (`COMPANY`).
- **Fail-Closed Rule:** Non-administrator accounts with `company_id IS NULL` are **never** promoted to `GLOBAL` scope; they receive zero assignments and remain denied until explicitly assigned by an administrator. Revoking a user's RBAC assignments immediately denies access with **zero permissive fallback** to `users.role_code`.
