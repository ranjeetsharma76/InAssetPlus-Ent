# AssetPlus Enterprise Edition — Complete API Catalogue

**Generated:** 2026-11-26  
**Total Express Route Handlers:** 258 across 22 files

## Summary by Route Module

| File | Route Count |
| :--- | :---: |
| `server.ts` | 2 |
| `server/budgetRoutes.ts` | 7 |
| `server/eamRoutes.ts` | 15 |
| `server/itamRoutes.ts` | 12 |
| `server/platformRoutes.ts` | 14 |
| `server/routes/adminBackupRoutes.ts` | 22 |
| `server/routes/alertRoutes.ts` | 11 |
| `server/routes/assetRoutes.ts` | 10 |
| `server/routes/authRoutes.ts` | 7 |
| `server/routes/catalogRoutes.ts` | 5 |
| `server/routes/dbMigrationRoutes.ts` | 15 |
| `server/routes/demoRoutes.ts` | 3 |
| `server/routes/disposalBuybackRoutes.ts` | 15 |
| `server/routes/documentRoutes.ts` | 3 |
| `server/routes/financialRoutes.ts` | 7 |
| `server/routes/masterDataRoutes.ts` | 46 |
| `server/routes/provisioningRoutes.ts` | 7 |
| `server/routes/reportGovernanceRoutes.ts` | 12 |
| `server/routes/reportRoutes.ts` | 5 |
| `server/routes/secretManagementRoutes.ts` | 15 |
| `server/routes/yearCloseRoutes.ts` | 7 |
| `server/verificationRoutes.ts` | 18 |

## Global Middleware Chain (`server.ts`)

1. `GET /api/health` — Database-independent probe (`200` when `PROVISIONED` & DB ready, `503` otherwise; zero secrets).
2. `createStartupReadinessMiddleware()` — Gates all `/api/*` except `/api/health` and `/api/provisioning/*` with HTTP `503` until `PROVISIONED`.
3. `sessionHydrationMiddleware` — Resolves Bearer / `x-inasset-session-token` / `InAsset.Auth.SessionToken` cookie; isolates `/api/provisioning/*` and `prov_setup_*` / `prov_recov_*` tokens.
4. `apiAuthGuard` — Enforces `requireAuth` on all `/api/*` except `/api/auth/*` and `/api/provisioning/*`; enforces CSRF (`X-Requested-With` or same-origin `Origin`) on cookie-only state-changing requests.
5. `apiAppEntitlementGuard` — Centrally blocks mutations for `Viewer` (except self-service preferences/verification/acknowledgement) and enforces workspace app entitlements (`itam`, `eam`, `operations`, `finance`, `admin`, `portal`).
6. `app.use("/api/admin", requireRole("Administrator"))` — Locks all `/api/admin/*` endpoints strictly to `Administrator`.

## Complete Endpoint Register (258 Routes)

### `server.ts` (2)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/health` | 81 | Global/Inherited | Middleware |
| `GET` | `*` | 203 | Global/Inherited | Middleware |

### `server/budgetRoutes.ts` (7)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/budget/forecast` | 140 | Yes | Middleware |
| `GET` | `/api/budget/targets` | 979 | Yes | Middleware |
| `POST` | `/api/budget/targets` | 1008 | Yes | Yes |
| `GET` | `/api/budget/items` | 1074 | Yes | Middleware |
| `POST` | `/api/budget/items` | 1104 | Yes | Yes |
| `PUT` | `/api/budget/items/:id` | 1180 | Yes | Yes |
| `DELETE` | `/api/budget/items/:id` | 1241 | Yes | Yes |

### `server/eamRoutes.ts` (15)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/eam/assets` | 56 | Yes | Middleware |
| `POST` | `/api/eam/assets` | 108 | Yes | Middleware |
| `PUT` | `/api/eam/assets/:assetId` | 241 | Yes | Middleware |
| `GET` | `/api/eam/meters` | 327 | Yes | Middleware |
| `POST` | `/api/eam/meters` | 350 | Yes | Middleware |
| `GET` | `/api/eam/spare-parts` | 394 | Yes | Middleware |
| `POST` | `/api/eam/spare-parts` | 416 | Yes | Middleware |
| `POST` | `/api/eam/spare-parts/:id/restock` | 469 | Yes | Middleware |
| `GET` | `/api/eam/work-orders` | 494 | Yes | Middleware |
| `POST` | `/api/eam/work-orders` | 540 | Yes | Middleware |
| `PUT` | `/api/eam/work-orders/:id` | 607 | Yes | Middleware |
| `POST` | `/api/eam/work-orders/:id/consume-part` | 715 | Yes | Middleware |
| `GET` | `/api/eam/rma-recalls` | 795 | Yes | Middleware |
| `POST` | `/api/eam/rma-recalls` | 818 | Yes | Middleware |
| `PUT` | `/api/eam/rma-recalls/:id` | 868 | Yes | Middleware |

### `server/itamRoutes.ts` (12)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/itam/hardware` | 69 | Yes | Middleware |
| `PUT` | `/api/itam/hardware/:assetId` | 108 | Yes | Middleware |
| `GET` | `/api/itam/software` | 216 | Yes | Middleware |
| `POST` | `/api/itam/software` | 255 | Yes | Middleware |
| `POST` | `/api/itam/software/:id/allocate` | 314 | Yes | Middleware |
| `POST` | `/api/itam/allocations/:id/reclaim` | 360 | Yes | Middleware |
| `GET` | `/api/itam/workflows` | 410 | Yes | Middleware |
| `POST` | `/api/itam/workflows` | 434 | Yes | Middleware |
| `POST` | `/api/itam/workflows/:id/execute` | 500 | Yes | Middleware |
| `GET` | `/api/itam/incidents` | 672 | Yes | Middleware |
| `POST` | `/api/itam/incidents` | 696 | Yes | Middleware |
| `PUT` | `/api/itam/incidents/:id` | 746 | Yes | Middleware |

### `server/platformRoutes.ts` (14)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/platform/executive-rollup` | 184 | Yes | Middleware |
| `GET` | `/api/platform/stockrooms` | 419 | Yes | Middleware |
| `POST` | `/api/platform/stockrooms` | 443 | Yes | Middleware |
| `PUT` | `/api/platform/stockrooms/:id` | 484 | Yes | Middleware |
| `GET` | `/api/platform/contracts/alerts` | 553 | Yes | Middleware |
| `GET` | `/api/platform/contracts` | 674 | Yes | Middleware |
| `POST` | `/api/platform/contracts` | 718 | Yes | Middleware |
| `PUT` | `/api/platform/contracts/:id` | 843 | Yes | Middleware |
| `GET` | `/api/platform/contracts/:id/details` | 1018 | Yes | Middleware |
| `POST` | `/api/platform/contracts/:id/assets` | 1078 | Yes | Middleware |
| `POST` | `/api/platform/contracts/:id/renew` | 1200 | Yes | Middleware |
| `GET` | `/api/platform/procurement` | 1329 | Yes | Middleware |
| `POST` | `/api/platform/procurement` | 1366 | Yes | Middleware |
| `POST` | `/api/platform/procurement/:id/transition` | 1425 | Yes | Middleware |

### `server/routes/adminBackupRoutes.ts` (22)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/admin/backups` | 60 | Global/Inherited | Middleware |
| `POST` | `/api/admin/backups/generate` | 76 | Global/Inherited | Middleware |
| `GET` | `/api/admin/backups/:id/download` | 192 | Global/Inherited | Middleware |
| `DELETE` | `/api/admin/backups/:id` | 211 | Global/Inherited | Middleware |
| `POST` | `/api/admin/backups/:id/verify` | 245 | Global/Inherited | Middleware |
| `POST` | `/api/admin/backups/restore` | 273 | Global/Inherited | Yes |
| `GET` | `/api/admin/backup-schedules` | 409 | Global/Inherited | Middleware |
| `PUT` | `/api/admin/backup-schedules/:id` | 419 | Global/Inherited | Middleware |
| `POST` | `/api/admin/backup-schedules/:id/run-now` | 452 | Global/Inherited | Middleware |
| `GET` | `/api/admin/security/metrics` | 520 | Global/Inherited | Middleware |
| `GET` | `/api/admin/security/settings` | 656 | Global/Inherited | Middleware |
| `PUT` | `/api/admin/security/settings` | 676 | Global/Inherited | Middleware |
| `POST` | `/api/admin/security/maintenance-mode` | 725 | Global/Inherited | Middleware |
| `GET` | `/api/admin/audit-logs` | 767 | Global/Inherited | Yes |
| `GET` | `/api/admin/audit-logs/export.csv` | 813 | Global/Inherited | Yes |
| `POST` | `/api/admin/audit-logs/verify-ledger` | 875 | Global/Inherited | Middleware |
| `GET` | `/api/admin/sessions` | 903 | Global/Inherited | Yes |
| `POST` | `/api/admin/sessions/:id/revoke` | 935 | Global/Inherited | Middleware |
| `POST` | `/api/admin/sessions/revoke-all-others` | 976 | Global/Inherited | Middleware |
| `GET` | `/api/user/preferences` | 1006 | Global/Inherited | Middleware |
| `POST` | `/api/user/preferences` | 1028 | Global/Inherited | Middleware |
| `DELETE` | `/api/user/preferences/:key` | 1050 | Global/Inherited | Middleware |

### `server/routes/alertRoutes.ts` (11)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/alerts/unified` | 343 | Yes | Middleware |
| `GET` | `/api/alerts/badge-summary` | 437 | Yes | Middleware |
| `GET` | `/api/alerts/scheduler-status` | 460 | Yes | Middleware |
| `POST` | `/api/alerts/evaluate` | 470 | Yes | Middleware |
| `GET` | `/api/alerts/:id/audit` | 497 | Yes | Middleware |
| `POST` | `/api/alerts/:id/notes` | 546 | Yes | Middleware |
| `PATCH` | `/api/alerts/:id/triage` | 589 | Yes | Middleware |
| `POST` | `/api/alerts/bulk-triage` | 843 | Yes | Middleware |
| `GET` | `/api/alerts/maintenance-lifecycle` | 1079 | Yes | Middleware |
| `POST` | `/api/alerts/snooze` | 1175 | Yes | Middleware |
| `POST` | `/api/alerts/unsnooze` | 1239 | Yes | Middleware |

### `server/routes/assetRoutes.ts` (10)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/assets` | 31 | Global/Inherited | Middleware |
| `GET` | `/api/assets/export.csv` | 524 | Global/Inherited | Middleware |
| `GET` | `/api/assets/template.csv` | 550 | Global/Inherited | Middleware |
| `GET` | `/api/assets/:id` | 562 | Global/Inherited | Middleware |
| `POST` | `/api/assets` | 797 | Yes | Yes |
| `POST` | `/api/assets/import-csv` | 1164 | Yes | Yes |
| `PUT` | `/api/assets/:id` | 1725 | Yes | Yes |
| `GET` | `/api/assets/:id/amc-renewals` | 2003 | Yes | Middleware |
| `POST` | `/api/assets/:id/amc-renewal` | 2031 | Yes | Yes |
| `POST` | `/api/assets/:id/custody` | 2200 | Yes | Yes |

### `server/routes/authRoutes.ts` (7)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/auth/me` | 22 | Global/Inherited | Middleware |
| `POST` | `/api/auth/login` | 72 | Global/Inherited | Middleware |
| `POST` | `/api/auth/logout` | 166 | Global/Inherited | Middleware |
| `POST` | `/api/auth/switch-user` | 196 | Global/Inherited | Yes |
| `GET` | `/api/master/users` | 203 | Global/Inherited | Yes |
| `POST` | `/api/master/users` | 233 | Global/Inherited | Yes |
| `PUT` | `/api/master/users/:id` | 326 | Global/Inherited | Yes |

### `server/routes/catalogRoutes.ts` (5)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/catalog` | 21 | Yes | Middleware |
| `GET` | `/api/catalog/export.csv` | 207 | Yes | Middleware |
| `POST` | `/api/catalog` | 229 | Yes | Yes |
| `PUT` | `/api/catalog/:id` | 302 | Yes | Yes |
| `DELETE` | `/api/catalog/:id` | 367 | Yes | Yes |

### `server/routes/dbMigrationRoutes.ts` (15)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/admin/db-migration/status` | 91 | Global/Inherited | Middleware |
| `POST` | `/api/admin/db-migration/connection/test` | 177 | Global/Inherited | Middleware |
| `PUT` | `/api/admin/db-migration/connection` | 208 | Global/Inherited | Middleware |
| `DELETE` | `/api/admin/db-migration/connection` | 222 | Global/Inherited | Middleware |
| `POST` | `/api/admin/db-migration/assess` | 235 | Global/Inherited | Middleware |
| `GET` | `/api/admin/db-migration/ddl-preview` | 260 | Global/Inherited | Middleware |
| `POST` | `/api/admin/db-migration/jobs` | 300 | Global/Inherited | Middleware |
| `GET` | `/api/admin/db-migration/jobs` | 335 | Global/Inherited | Middleware |
| `GET` | `/api/admin/db-migration/jobs/:jobId` | 347 | Global/Inherited | Middleware |
| `POST` | `/api/admin/db-migration/jobs/:jobId/cancel` | 361 | Global/Inherited | Middleware |
| `POST` | `/api/admin/db-migration/jobs/:jobId/resume` | 375 | Global/Inherited | Middleware |
| `POST` | `/api/admin/db-migration/jobs/:jobId/reconcile` | 388 | Global/Inherited | Middleware |
| `GET` | `/api/admin/db-migration/jobs/:jobId/report` | 404 | Global/Inherited | Middleware |
| `POST` | `/api/admin/db-migration/cutover` | 430 | Global/Inherited | Middleware |
| `POST` | `/api/admin/db-migration/rollback` | 489 | Global/Inherited | Middleware |

### `server/routes/demoRoutes.ts` (3)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/admin/demo/status` | 21 | Global/Inherited | Yes |
| `POST` | `/api/admin/demo/seed` | 51 | Global/Inherited | Yes |
| `POST` | `/api/admin/demo/reset-password` | 78 | Global/Inherited | Yes |

### `server/routes/disposalBuybackRoutes.ts` (15)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/disposals` | 92 | Yes | Middleware |
| `GET` | `/api/disposals/export.csv` | 284 | Global/Inherited | Middleware |
| `POST` | `/api/disposals` | 752 | Yes | Yes |
| `GET` | `/api/employees/:id/allocated-assets` | 770 | Yes | Middleware |
| `GET` | `/api/employees/:id/clearance-sheet/export.csv` | 982 | Global/Inherited | Middleware |
| `POST` | `/api/assets/:id/movement` | 1025 | Yes | Yes |
| `POST` | `/api/assets/:id/maintenance` | 1077 | Yes | Yes |
| `GET` | `/api/assets/:id/qr` | 1125 | Yes | Middleware |
| `GET` | `/api/assets/:id/card` | 1163 | Yes | Middleware |
| `GET` | `/api/buyback/eligible-assets` | 1451 | Yes | Middleware |
| `GET` | `/api/buyback/evaluate/:assetId` | 1569 | Yes | Middleware |
| `POST` | `/api/buyback/retire` | 1631 | Global/Inherited | Yes |
| `GET` | `/api/buyback/history` | 1688 | Yes | Middleware |
| `GET` | `/api/buyback/policies` | 1758 | Yes | Yes |
| `POST` | `/api/buyback/policies` | 1801 | Yes | Yes |

### `server/routes/documentRoutes.ts` (3)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `POST` | `/api/documents/upload` | 36 | Yes | Yes |
| `GET` | `/api/documents/:id/download` | 142 | Yes | Middleware |
| `DELETE` | `/api/documents/:id` | 194 | Global/Inherited | Yes |

### `server/routes/financialRoutes.ts` (7)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/financials/asset/:id/calculation` | 25 | Yes | Middleware |
| `PUT` | `/api/financials/asset/:id/profile` | 95 | Yes | Yes |
| `GET` | `/api/financials/depreciation-summary` | 343 | Yes | Middleware |
| `GET` | `/api/financials/tax-blocks` | 519 | Yes | Middleware |
| `GET` | `/api/financials/tax-depreciation` | 531 | Yes | Middleware |
| `GET` | `/api/financials/reconciliation-test` | 752 | Yes | Middleware |
| `GET` | `/api/financials/export-schedule.csv` | 959 | Global/Inherited | Middleware |

### `server/routes/masterDataRoutes.ts` (46)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/master/employees` | 22 | Yes | Middleware |
| `GET` | `/api/master/employees/template.csv` | 61 | Yes | Middleware |
| `GET` | `/api/master/employees/export.csv` | 123 | Yes | Middleware |
| `POST` | `/api/master/employees/import-csv` | 153 | Yes | Yes |
| `POST` | `/api/master/employees` | 314 | Yes | Yes |
| `PUT` | `/api/master/employees/:id` | 384 | Yes | Yes |
| `GET` | `/api/master/employees/:id/dependencies` | 439 | Yes | Middleware |
| `POST` | `/api/master/employees/:id/restore` | 480 | Global/Inherited | Yes |
| `DELETE` | `/api/master/employees/:id` | 501 | Global/Inherited | Yes |
| `GET` | `/api/master/sites` | 560 | Yes | Middleware |
| `GET` | `/api/master/sites/export.csv` | 635 | Yes | Middleware |
| `POST` | `/api/master/sites/import-csv` | 658 | Yes | Yes |
| `POST` | `/api/master/sites` | 731 | Yes | Yes |
| `PUT` | `/api/master/sites/:id` | 766 | Yes | Yes |
| `GET` | `/api/master/sites/:id/dependencies` | 802 | Yes | Middleware |
| `POST` | `/api/master/sites/:id/restore` | 846 | Global/Inherited | Yes |
| `DELETE` | `/api/master/sites/:id` | 863 | Global/Inherited | Yes |
| `GET` | `/api/master/categories` | 911 | Global/Inherited | Middleware |
| `GET` | `/api/master/categories/export.csv` | 952 | Global/Inherited | Yes |
| `POST` | `/api/master/categories/import-csv` | 966 | Global/Inherited | Yes |
| `POST` | `/api/master/categories` | 1029 | Global/Inherited | Yes |
| `PUT` | `/api/master/categories/:id` | 1070 | Global/Inherited | Yes |
| `GET` | `/api/master/categories/:id/dependencies` | 1112 | Global/Inherited | Middleware |
| `POST` | `/api/master/categories/:id/restore` | 1142 | Global/Inherited | Yes |
| `DELETE` | `/api/master/categories/:id` | 1159 | Global/Inherited | Yes |
| `GET` | `/api/master/vendors` | 1203 | Global/Inherited | Middleware |
| `GET` | `/api/master/vendors/export.csv` | 1241 | Global/Inherited | Middleware |
| `POST` | `/api/master/vendors/import-csv` | 1264 | Global/Inherited | Yes |
| `POST` | `/api/master/vendors` | 1338 | Global/Inherited | Yes |
| `PUT` | `/api/master/vendors/:id` | 1374 | Global/Inherited | Yes |
| `GET` | `/api/master/vendors/:id/dependencies` | 1409 | Global/Inherited | Middleware |
| `POST` | `/api/master/vendors/:id/restore` | 1442 | Global/Inherited | Yes |
| `DELETE` | `/api/master/vendors/:id` | 1459 | Global/Inherited | Yes |
| `GET` | `/api/master/companies` | 1503 | Yes | Yes |
| `GET` | `/api/master/companies/:id/dependencies` | 1527 | Yes | Middleware |
| `GET` | `/api/master/companies/export.csv` | 1611 | Global/Inherited | Middleware |
| `POST` | `/api/master/companies/import-csv` | 1641 | Global/Inherited | Yes |
| `POST` | `/api/master/companies` | 1768 | Global/Inherited | Yes |
| `PUT` | `/api/master/companies/:id` | 1864 | Global/Inherited | Yes |
| `POST` | `/api/master/companies/:id/restore` | 1955 | Global/Inherited | Yes |
| `DELETE` | `/api/master/companies/:id` | 1972 | Global/Inherited | Yes |
| `GET` | `/api/master/departments` | 2167 | Yes | Middleware |
| `GET` | `/api/master/classes` | 2187 | Global/Inherited | Middleware |
| `GET` | `/api/master/currencies` | 2197 | Yes | Middleware |
| `GET` | `/api/master/category-class-mappings` | 2208 | Yes | Middleware |
| `GET` | `/api/master/custom-fields` | 2225 | Yes | Middleware |

### `server/routes/provisioningRoutes.ts` (7)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/provisioning/status` | 67 | Global/Inherited | Middleware |
| `POST` | `/api/provisioning/setup/session` | 78 | Global/Inherited | Middleware |
| `POST` | `/api/provisioning/setup/complete` | 107 | Global/Inherited | Middleware |
| `POST` | `/api/provisioning/recovery/session` | 138 | Global/Inherited | Middleware |
| `GET` | `/api/provisioning/recovery/diagnostics` | 167 | Global/Inherited | Middleware |
| `POST` | `/api/provisioning/recovery/action` | 185 | Global/Inherited | Middleware |
| `POST` | `/api/provisioning/session/logout` | 216 | Global/Inherited | Middleware |

### `server/routes/reportGovernanceRoutes.ts` (12)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/reports/signoff/clearance/:employeeId` | 114 | Yes | Middleware |
| `GET` | `/api/reports/signoff/verification-certificate` | 142 | Yes | Middleware |
| `GET` | `/api/reports/audit-pack/preview` | 160 | Yes | Middleware |
| `GET` | `/api/reports/audit-pack/export.xlsx` | 179 | Yes | Middleware |
| `GET` | `/api/reports/audit-pack/manifest.json` | 202 | Yes | Middleware |
| `GET` | `/api/reports/schedules` | 229 | Yes | Middleware |
| `POST` | `/api/reports/schedules` | 270 | Yes | Middleware |
| `PUT` | `/api/reports/schedules/:id` | 375 | Yes | Middleware |
| `DELETE` | `/api/reports/schedules/:id` | 474 | Yes | Middleware |
| `POST` | `/api/reports/schedules/:id/run` | 501 | Yes | Middleware |
| `GET` | `/api/reports/schedules/:id/runs` | 545 | Yes | Middleware |
| `GET` | `/api/reports/schedules/:id/download` | 578 | Yes | Middleware |

### `server/routes/reportRoutes.ts` (5)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/reports/po` | 330 | Global/Inherited | Middleware |
| `GET` | `/api/reports/po/items` | 416 | Global/Inherited | Middleware |
| `GET` | `/api/reports/age` | 456 | Yes | Middleware |
| `GET` | `/api/reports/location` | 627 | Yes | Middleware |
| `GET` | `/api/reports/export.csv` | 1038 | Global/Inherited | Middleware |

### `server/routes/secretManagementRoutes.ts` (15)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/admin/secrets/status` | 58 | Global/Inherited | Middleware |
| `POST` | `/api/admin/secrets/refresh-cache` | 79 | Global/Inherited | Middleware |
| `POST` | `/api/admin/secrets/self-test` | 96 | Global/Inherited | Middleware |
| `GET` | `/api/admin/secrets/entries` | 110 | Global/Inherited | Middleware |
| `POST` | `/api/admin/secrets/entries` | 132 | Global/Inherited | Middleware |
| `DELETE` | `/api/admin/secrets/entries/:id` | 192 | Global/Inherited | Middleware |
| `GET` | `/api/admin/secrets/keys` | 217 | Global/Inherited | Middleware |
| `POST` | `/api/admin/secrets/rotate-dek` | 230 | Global/Inherited | Middleware |
| `POST` | `/api/admin/secrets/rotate-rmk` | 248 | Global/Inherited | Middleware |
| `POST` | `/api/admin/secrets/backup/export` | 266 | Global/Inherited | Middleware |
| `POST` | `/api/admin/secrets/backup/validate` | 289 | Global/Inherited | Middleware |
| `POST` | `/api/admin/secrets/recovery/restore` | 309 | Global/Inherited | Middleware |
| `POST` | `/api/admin/secrets/legacy/migrate` | 339 | Global/Inherited | Middleware |
| `POST` | `/api/admin/secrets/legacy/retire-keyfile` | 356 | Global/Inherited | Middleware |
| `GET` | `/api/admin/secrets/audit` | 373 | Global/Inherited | Middleware |

### `server/routes/yearCloseRoutes.ts` (7)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `GET` | `/api/closes` | 31 | Yes | Middleware |
| `GET` | `/api/closes/:id` | 60 | Yes | Middleware |
| `POST` | `/api/closes` | 172 | Yes | Yes |
| `POST` | `/api/closes/:id/submit` | 227 | Yes | Yes |
| `POST` | `/api/closes/:id/approve` | 266 | Yes | Yes |
| `POST` | `/api/closes/:id/reopen` | 529 | Yes | Yes |
| `POST` | `/api/closes/:id/adjustments` | 605 | Yes | Yes |

### `server/verificationRoutes.ts` (18)

| Method | Path | Source Line | Explicit Tenant Guard | Explicit Role Check |
| :--- | :--- | :---: | :---: | :---: |
| `POST` | `/api/assets/import-preview` | 78 | Yes | Yes |
| `GET` | `/api/verification/policies` | 109 | Yes | Middleware |
| `POST` | `/api/verification/policies` | 131 | Yes | Yes |
| `GET` | `/api/verification/campaigns` | 197 | Yes | Middleware |
| `POST` | `/api/verification/campaigns` | 265 | Yes | Yes |
| `GET` | `/api/verification/campaigns/:id/assets` | 388 | Yes | Middleware |
| `POST` | `/api/verification/campaigns/:id/status` | 424 | Yes | Yes |
| `POST` | `/api/verification/execute` | 480 | Yes | Yes |
| `GET` | `/api/verification/discrepancies` | 672 | Yes | Middleware |
| `PUT` | `/api/verification/discrepancies/:id/resolve` | 729 | Yes | Yes |
| `GET` | `/api/verification/my-assets` | 829 | Global/Inherited | Yes |
| `GET` | `/api/portal/my-assets` | 1105 | Yes | Middleware |
| `POST` | `/api/portal/my-assets/:assetId/acknowledge` | 1114 | Yes | Middleware |
| `GET` | `/api/portal/my-assets/clearance.csv` | 1196 | Global/Inherited | Middleware |
| `POST` | `/api/verification/self-confirm` | 1255 | Yes | Middleware |
| `GET` | `/api/reports/verification/:reportType/export.csv` | 1747 | Global/Inherited | Middleware |
| `GET` | `/api/reports/verification/:reportType` | 1783 | Yes | Middleware |
| `GET` | `/api/assets/:id/verifications` | 1804 | Yes | Yes |

