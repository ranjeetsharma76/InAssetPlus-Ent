# AssetPlus Enterprise RBAC — Route Authorization Register

**Authoritative Source:** `server/rbac/routeAuthorizationRegistry.ts` (`apiRbacGuard`)  
**Policy:** **Deny-by-Default** — every `/api/*` request passes through `apiRbacGuard`. Any endpoint not explicitly matched in `ROUTE_AUTHORIZATION_RULES` is rejected with HTTP `403` (`RBAC_ROUTE_UNREGISTERED`) and recorded in `rbac_audit_events`.

---

## 1. Public, Provisioning & Self-Service Auth Boundaries

| Route Pattern | Methods | Mode | Governance & Isolation Notes |
| --- | --- | --- | --- |
| `/api/health` | `GET` | `PUBLIC` | Readiness probe only |
| `/api/auth/me`, `/api/auth/login`, `/api/auth/logout`, `/api/auth/switch-user` | `GET`, `POST` | `PUBLIC` | Session authentication endpoints |
| `/api/provisioning/*` | `*` | `PUBLIC` (Lifecycle-Gated) | **Strictly isolated from ordinary RBAC roles** — governed solely by installation lifecycle, recovery unlock tokens, and RMK custody |
| `/api/auth/change-password`, `/api/rbac/my-context`, `/api/user/preferences*` | `GET`, `POST`, `DELETE` | `AUTHENTICATED_ONLY` | Strictly bound to authenticated caller's own identity |

---

## 2. Protected Domain Route Groups (`mode: 'RBAC'`)

| Domain / Module | Endpoint Group | Required Permission(s) | Scope Enforcement & Controls |
| --- | --- | --- | --- |
| **RBAC Governance** | `/api/rbac/permissions`, `/api/rbac/roles*`, `/api/rbac/assignments*`, `/api/rbac/access-review`, `/api/rbac/audit-events` | `roles.read`, `roles.create`, `roles.update`, `roles.delete`, `roles.assign`, `roles.revoke`, `roles.review`, `audit.logs.read` | Delegation ceilings (`assertCanGrantPermissionsToRole`, `assertCanManageRoleAssignment`), cross-company site validation, transactional last-Global-Admin lockout guard |
| **Workflow Delegations** | `/api/rbac/workflow-delegations*` | `workflow.delegations.manage`, `roles.review` | Time-bounded (`valid_from`/`valid_until`), scope-bounded (`COMPANY`/`SITE`), delegator must actively hold delegated permission in that scope; non-delegable `CRITICAL` permissions blocked |
| **User Management** | `/api/master/users*` | `users.read`, `users.create`, `users.update`, `users.deactivate`, `users.unlock`, `users.password.reset` | Scoped to authorized companies; last-Global-Admin deactivation blocked |
| **Master Data** | `/api/master/companies*`, `/sites*`, `/employees*`, `/categories*`, `/vendors*`, reference endpoints | `master.companies.*`, `master.sites.*`, `master.employees.*`, `master.categories.*`, `master.vendors.*`, `master.reference.read` | Company-wide or site-scoped where applicable; `/api/master/companies` filtered strictly to authorized legal entities |
| **Fixed Assets & Catalog** | `/api/assets*`, `/api/catalog*`, `/api/employees/:id/allocated-assets` | `assets.read`, `assets.self.read`, `assets.create`, `assets.update`, `assets.import`, `assets.export`, `assets.custody.manage`, `assets.transfer.*`, `assets.maintenance.create`, `assets.amc.manage`, `catalog.*` | Site-level SQL filtering (`buildScopedSqlFilter`); `assets.self.read` fails closed on non-owned assets and strips financial figures on detail responses |
| **Financial Management & Multi-Book** | `/api/financial-books*`, `/api/financials/*` | `financial.books.*`, `financial.profiles.*`, `financial.depreciation.read`, `financial.tax.read`, `financial.reconciliation.read`, `financial.posting_batches.*`, `financial.reports.export` | Company-wide scope (`requiresCompanyWide: true`), strict company/book boundary validation |
| **Financial Year Close** | `/api/closes*` | `financial.close.read`, `financial.close.create`, `financial.close.submit`, `financial.close.approve`, `financial.close.reopen`, `financial.adjustments.create` | **Maker-Checker Segregation of Duties** on `/api/closes/:id/approve` (blocks self-approval even for multi-role and implicit `GLOBAL_ADMIN`; audited `workflow.override.execute` required for break-glass override) |
| **Disposals & Buyback** | `/api/disposals*`, `/api/buyback/*` | `disposal.read`, `disposal.preview`, `disposal.create`, `disposal.execute`, `disposal.export`, `buyback.read`, `buyback.execute`, `buyback.policies.*` | Company-wide scope; buyback offer price override strictly gated by `buyback.policies.manage` + audit reason |
| **ITAM & EAM** | `/api/itam/*`, `/api/eam/*` | `itam.hardware.*`, `itam.software.*`, `itam.workflows.*`, `itam.incidents.*`, `eam.assets.*`, `eam.meters.*`, `eam.spare_parts.*`, `eam.work_orders.*`, `eam.rma.*` | Site-level SQL filtering enforced on `/api/eam/work-orders` and operational asset endpoints |
| **Platform Shared (Procurement, Contracts, Stockrooms)** | `/api/platform/procurement*`, `/api/platform/contracts*`, `/api/platform/stockrooms*`, `/api/platform/executive-rollup` | `procurement.read`, `procurement.create`, `procurement.review`, `procurement.approve`, `procurement.reject`, `procurement.execute`, `procurement.cancel`, `contracts.*`, `stockrooms.*`, `reports.executive.read` | **Maker-Checker Segregation of Duties** on `/api/platform/procurement/:id/transition` (`APPROVED`/`REJECTED`) + audited workflow delegation execution logging |
| **Budgeting** | `/api/budget/*` | `budget.read`, `budget.targets.manage`, `budget.items.create`, `budget.items.update`, `budget.items.delete` | Company-wide scope |
| **Physical Verification & Employee Portal** | `/api/verification/*`, `/api/portal/my-assets*` | `verification.policies.*`, `verification.campaigns.*`, `verification.execute`, `verification.discrepancies.*`, `verification.self.confirm`, `portal.my_assets.*` | Self-service portal endpoints strictly bound to authenticated user's linked `employee_id` |
| **Reports, Audit Pack & Schedules** | `/api/reports/*` | `reports.operational.*`, `reports.signoff.read`, `reports.audit_pack.*`, `reports.schedules.*`, `verification.reports.*` | **Background Scheduler Guard:** `executeScheduledReport()` re-evaluates live `reports.schedules.run` authorization for the owner/triggering user in target company scope before execution; revocations log `SCHEDULED_REPORT_RBAC_DENIED` |
| **Documents & Alerts** | `/api/documents/*`, `/api/alerts/*` | `documents.read`, `documents.upload`, `documents.delete`, `alerts.read`, `alerts.triage`, `alerts.snooze`, `alerts.evaluate`, `alerts.export` | Tenant and asset scope verified per record |
| **Backups, Security, Audit, Sessions, Secrets & DB Migration** | `/api/admin/backups*`, `/api/admin/security/*`, `/api/admin/audit-logs*`, `/api/admin/sessions*`, `/api/admin/secrets/*`, `/api/admin/db-migration/*`, `/api/admin/demo/*` | `backups.*`, `platform.metrics.read`, `platform.settings.*`, `platform.maintenance.execute`, `audit.logs.*`, `audit.ledger.verify`, `platform.sessions.*`, `platform.secrets.*`, `platform.db_migration.*`, `platform.demo.manage` | `GLOBAL`-only for platform/vault/backup/migration controls; `audit.logs.*` scoped to authorized companies |
