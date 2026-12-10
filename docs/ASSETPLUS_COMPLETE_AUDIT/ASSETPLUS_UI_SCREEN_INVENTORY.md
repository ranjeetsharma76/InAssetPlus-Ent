# AssetPlus Enterprise Edition — UI Screen & Workspace Inventory

**Generated:** 2026-11-26  
**Workspaces:** 6 | **Page Views:** 29 | **Browser Runtime Status:** Static source audit completed; headless browser visual rendering not executed in container.

## 1. Application Workspaces (6 Hub Apps)

| Workspace File | App ID | Target Personas |
| :--- | :--- | :--- |
| `src/workspaces/AdminWorkspace.tsx` | `admin` | System Administrator |
| `src/workspaces/EamWorkspace.tsx` | `eam` | Maintenance Manager, Plant Reliability, Asset Manager |
| `src/workspaces/FinanceWorkspace.tsx` | `finance` | Finance Manager, Accountant, Workflow Approver |
| `src/workspaces/ItamWorkspace.tsx` | `itam` | IT Asset Manager, IT Operations, Asset Manager |
| `src/workspaces/OperationsWorkspace.tsx` | `operations` | Asset Manager, Operations Lead, Executive Viewer |
| `src/workspaces/PortalWorkspace.tsx` | `portal` | Employee / Custodian Self-Service |

## 2. Page-by-Page Screen Inventory (29 Pages)

| # | Page File | LOC | Direct API Refs | Loading State | Error Handling | Empty State | Dark Mode Classes | Legacy Branding Refs |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| 1 | `src/pages/AlertsRemindersView.tsx` | 48 | 0 | Delegated | Yes | Delegated | **Missing** | Yes (cleanup) |
| 2 | `src/pages/AssetAgeLifecycleView.tsx` | 767 | 1 | Delegated | Yes | Yes | Yes | Yes (cleanup) |
| 3 | `src/pages/AssetCatalogView.tsx` | 551 | 2 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 4 | `src/pages/AssetDetailView.tsx` | 1813 | 7 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 5 | `src/pages/AssetLifecycleView.tsx` | 222 | 0 | Delegated | Yes | Delegated | **Missing** | Yes (cleanup) |
| 6 | `src/pages/AssetRegisterView.tsx` | 734 | 0 | Delegated | Yes | Yes | Yes | Yes (cleanup) |
| 7 | `src/pages/BackupRestoreView.tsx` | 951 | 10 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 8 | `src/pages/BudgetForecastView.tsx` | 1509 | 1 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 9 | `src/pages/DashboardView.tsx` | 568 | 0 | Delegated | Yes | Yes | Yes | Yes (cleanup) |
| 10 | `src/pages/DatabaseMigrationView.tsx` | 1923 | 15 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 11 | `src/pages/DisposalRetirementView.tsx` | 36 | 0 | Delegated | Delegated | Delegated | **Missing** | Yes (cleanup) |
| 12 | `src/pages/DisposalsView.tsx` | 758 | 2 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 13 | `src/pages/EmployeeBuybackView.tsx` | 1729 | 6 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 14 | `src/pages/EnterpriseFinanceDashboardView.tsx` | 677 | 2 | Delegated | Yes | Yes | Yes | Yes (cleanup) |
| 15 | `src/pages/FinanceDisposalBuybackView.tsx` | 72 | 0 | Delegated | Delegated | Delegated | **Missing** | Yes (cleanup) |
| 16 | `src/pages/FinanceReconciliationView.tsx` | 1118 | 1 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 17 | `src/pages/FinancialCentreView.tsx` | 1646 | 2 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 18 | `src/pages/FinancialYearCloseView.tsx` | 888 | 7 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 19 | `src/pages/InAssetHubView.tsx` | 672 | 0 | Delegated | Yes | Yes | Yes | Yes (cleanup) |
| 20 | `src/pages/IncomeTaxDepreciationView.tsx` | 1066 | 1 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 21 | `src/pages/MasterDataView.tsx` | 2180 | 33 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 22 | `src/pages/MyAssetVerificationView.tsx` | 427 | 2 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 23 | `src/pages/MyAssignedAssetsView.tsx` | 1378 | 4 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 24 | `src/pages/PhysicalVerificationView.tsx` | 1348 | 9 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 25 | `src/pages/RepairsMaintenanceView.tsx` | 626 | 1 | Delegated | Yes | Yes | Yes | Yes (cleanup) |
| 26 | `src/pages/ReportsView.tsx` | 1250 | 12 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 27 | `src/pages/SecretManagementView.tsx` | 1593 | 16 | Yes | Yes | Yes | **Missing** | Yes (cleanup) |
| 28 | `src/pages/SecurityAuditView.tsx` | 897 | 10 | Yes | Yes | Yes | Yes | Yes (cleanup) |
| 29 | `src/pages/UsersAndAccessView.tsx` | 333 | 2 | Delegated | Yes | Yes | Yes | Yes (cleanup) |

> Note: Pages with `0` direct API refs are workspace/container views receiving data via props or delegating fetches to child components.

## 3. Missing Screens Identified

1. **First-Run Enterprise Setup Wizard UI:** Backend `/api/provisioning/setup/*` exists (Phase 5A), but no React UI screen consumes it.
2. **Installation Recovery Console UI:** Backend `/api/provisioning/recovery/*` exists (Phase 5A), but no React recovery screen exists for `RECOVERY_REQUIRED_*` states.
3. **Demo Environment Management Panel:** Backend `/api/admin/demo/*` exists; intentionally dev-only and not yet exposed in Admin UI.
