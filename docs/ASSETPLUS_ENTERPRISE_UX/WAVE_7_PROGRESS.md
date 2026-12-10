# AssetPlus Enterprise Edition — Wave 7 Progress Ledger

**Completed Batches:**
- Batch 1 — Wave 7A (Application Shell, Navigation & Naming) + Wave 7B (Enterprise Design System)
- Batch 2 — Wave 7C (Enterprise DataGrid 2.0) + Wave 7D (Asset 360 Full-Page Workspaces)
- Batch 3A — Stage 1 R1–R4 Closure + Wave 7E (Action Centre) + Wave 7F (Module KPI Dashboards & 3-Tier Edition Parity)
- Batch 3B/4 — Extended DataGrid & Record Workspaces + Wave 7G Branding + Wave 7H Accessibility/Context/Chunk Split + Wave 7I UX Verification
- Stage 3 Generator & Verification — Inteva India 1,000-Asset / 200-Employee / 20-Account Demo Dataset + Full Backup/Restore Rehearsal
- Stage 4 Pre-Flight & Local Preview Readiness — Release Packaging Hygiene (`scripts/package-production.ps1`), Production Serving Boundaries (`server/stage4PreFlightCertification.test.ts`), and Seeded Local Inteva Preview (`scripts/seed-inteva-stage3.ts`)

**Last Updated:** 2026-12-09  
**Operational Database:** Seeded locally via `scripts/seed-inteva-stage3.ts` (`Inteva India 3.1.0-inteva-1000`: 1,000 assets, 200 employees, 21 accounts, 150 document attachments, `PROVISIONED` lifecycle, and verified `AssetPlus_Inteva_Stage3.inasset-backup`). Initial credentials stored strictly in gitignored `data/.demo-credentials.local.json`.

---

## Batch 1 Milestones (7A + 7B) — Complete

| Milestone | Scope | Status | Verification / Notes |
|---|---|---|---|
| **M1 — Specification & Audit** | Audit existing shell, 6-app sidebar, header, routing, and theme engine; author `WAVE_7_SPECIFICATION.md` and `WAVE_7_PROGRESS.md` | **Done** | Mapped all 6 workspaces (`hub`, `operations`, `finance`, `itam`, `eam`, `admin`, `portal`) and all existing working routes into the 5-section navigation without removing functionality |
| **M2 — Centralized Design Tokens** | Expand `shared/enterpriseTheme.ts`, `src/lib/theme.ts`, and `src/index.css` with semantic tokens across all 8 palettes × Light/Dark/System | **Done** | Emits complete tokens for surfaces, elevated surfaces, borders, dividers, headers, sidebar, inputs, tables, tooltips, status states (`success`/`warning`/`danger`/`info`/`neutral`), charts, and focus rings; preserves single `ThemeProvider` |
| **M3 — Shared Enterprise UI Primitives** | Build `src/components/ui/EnterprisePrimitives.tsx` + `index.ts`; modernize `InAssetPageHeader.tsx` and `WorkspaceLoader.tsx` | **Done** | Reusable buttons, flat surfaces, fields/inputs/selects/textareas, hairline tabs, dialogs, dropdowns, tooltips, tables, non-hue-only status indicators, loading/empty/error states, chart theme hook/frame, breadcrumb bar, and `AssetPlusLogoMark` |
| **M4 — Consolidated 5-Section Navigation & Routing** | Refactor `src/lib/sidebarConfig.ts`, `src/lib/hubApps.ts`, `src/components/Sidebar.tsx`, `src/components/CommandPaletteModal.tsx`, `src/workspaces/OperationsWorkspace.tsx`, `src/workspaces/FinanceWorkspace.tsx`, `src/workspaces/AdminWorkspace.tsx` | **Done** | Role-aware 5 sections (`WORKSPACE`, `ASSET MANAGEMENT`, `OPERATIONS`, `INTELLIGENCE`, `CONFIGURATION`), exact 14 standardized modules, contextual sub-navigation for multi-view workspaces, direct routes for `Procurement`, `Contracts`, `Action Centre`, `Verification`, and `Governance` |
| **M5 — Global Header, Site Selector & Breadcrumbs** | Upgrade `src/components/layout/InAssetAppHeader.tsx`, `InAssetUserMenu.tsx`, `Header.tsx`, `src/pages/InAssetHubView.tsx`, and `src/App.tsx` | **Done** | AssetPlus product identity + optional configured tenant logo, authorized Company + Site selectors, contextual clickable breadcrumb bar with active scope summary, standardized module headings |
| **M6 — Focused Verification (2 Checks) + Lint & Build** | Isolated checks (`server/wave7Batch1UxFoundation.test.ts`), TypeScript lint (`tsc --noEmit`), and Vite production build | **Done** | Check 1 PASS (navigation, naming, RBAC, route preservation, breadcrumbs); Check 2 PASS (all 8 palettes × light/dark/system, 34 required tokens, WCAG AA contrast >= 4.5:1 across all 16 combinations, per-user preference isolation); `tsc --noEmit` & production build clean |

---

## Batch 2 Milestones (7C + 7D) — Complete

| Milestone | Scope | Status | Verification / Notes |
|---|---|---|---|
| **M7 — DataGrid 2.0 Core Engine** | Extract pure filtering, sorting, per-user storage isolation, saved view sanitization, and RFC-4180 selected-row CSV helpers (`src/components/grid/gridEngine.ts`) | **Done** | Supports multi-value preset filters (`A\|B`), numeric/date ranges, deterministic null-safe sorting, stale column pruning, and backward-compatible storage keys |
| **M8 — Enterprise DataGrid 2.0 UI & Column Settings** | Upgrade `src/components/grid/InAssetDataGrid.tsx` and `src/components/grid/InAssetColumnSettings.tsx` across all 20+ existing module callers | **Done** | Added Saved Views (built-in presets + personal saved views), Compact/Comfortable density toggle, sticky left column pinning (up to 3 columns), optional multi-row selection + contextual bulk action bar, inline active filter summary strip, matched-geometry loading skeleton rows, keyboard `Enter` activation, `aria-sort`, and full `--ap-*` theme compliance with 100% backward compatibility |
| **M9 — Unified Asset Register & Valuation Register** | Modernize `src/pages/AssetRegisterView.tsx` on top of DataGrid 2.0 | **Done** | Standardized headings (`Unified Asset Register` / `Valuation Register`), pinned `asset_number` left, built-in operational & finance preset views, multi-select bulk CSV export, non-hue-only `EnterpriseStatusIndicator` badges, unboxed typographic metadata, and `--ap-*` theme tokens |
| **M10 — Asset 360 Full-Page Workspace** | Modernize `src/pages/AssetDetailView.tsx` + pure model `src/pages/asset360Model.ts` | **Done** | Single-elevation Asset 360 identity & 3-column financial/portal header, hairline `EnterpriseTabs` across all 7 domains (`Overview`, `Custody`, `Financial Policy`, `Depreciation & Schedules`, `Documents`, `Verification`, `Audit Trail`), preserved multi-book profile switching, policy revision & document upload via accessible `EnterpriseDialog`, full portal-scoped RBAC enforcement, and `--ap-*` token parity |
| **M11 — Focused Verification (2 Checks) + Lint & Build** | Isolated checks (`server/wave7Batch2GridAndAsset360.test.ts`), TypeScript lint (`tsc --noEmit`), and Vite production build | **Done** | Check 1 PASS (DataGrid 2.0 filtering, sorting, per-user storage isolation, saved view sanitization, selected-row CSV export); Check 2 PASS (Asset 360 portal-scoped RBAC tab hiding, valuation math, status tones, component/endpoint integrity); `tsc --noEmit` & production build clean |

---

## Batch 3A Milestones (R1–R4, 7E + 7F) — Complete

| Milestone | Scope | Status | Verification / Notes |
|---|---|---|---|
| **R1–R4 — Stage 1 Reconciliation Closure** | Reconciled 37/37 defect register & progress counts, aligned Node.js runtime contract (`>=22.13.0`), fixed `web.config` / `web.iisnode.config` 512 MB recovery upload route (`api/provisioning/recovery/backups/upload`), and surfaced `auditCheckpointStatus` + cross-host DR key mismatch diagnostics | **Done** | Verified via `stage1WorkstreamsAFRemediation.test.ts` + `wave7Batch3ActionCentreAndDashboards.test.ts` |
| **7E — Centralized Action Centre** | Edition-aware, per-source RBAC-scoped `GET /api/alerts/action-centre` (`actionCentreService.ts`) + `ActionCentreView.tsx` integrating alerts, FY closes, transfers, retirements, buybacks, procurement, EAM work orders, ITAM incidents/SAM, verification campaigns, expiring contracts & pending SSO links | **Done** | Preserves Unified Alerts Console & Automation sub-tabs; deep-links straight to target workspace tabs & Asset 360 |
| **7F — Module KPI Dashboards & Hub Edition Parity** | `GET /api/alerts/module-dashboards` (`moduleDashboardService.ts`) + `ModuleKpiRibbon.tsx` across Contracts, Procurement, Verification, Budget, Reports, Finance sub-tabs, Master Data, Governance & Administration; `ExecutiveRollupStrip.tsx` edition-gated for `STANDARD` / `MIDMARKET` / `ENTERPRISE` | **Done** | Live SQL counts scoped per user RBAC & edition; verified via `wave7Batch3ActionCentreAndDashboards.test.ts` |

---

## Batch 3B / Batch 4 Milestones (Extended Grids, 7G Branding & 7H Polish) — Complete

| Milestone | Scope | Status | Verification / Notes |
|---|---|---|---|
| **Extended DataGrid & Record Workspaces** | Upgraded Procurement PR/PO & GRN tables (`ProcurementWarrantyWorkbenchPanel.tsx`) and EAM PM Schedules / Spare Movements / RMA Recalls (`EamMaintenanceWorkbenchTab.tsx`) to `InAssetDataGrid`; added PR & Work Order `EnterpriseDialog` inspection drawers | **Done** | Sortable, filterable, pinnable DataGrid 2.0 across Procurement & EAM; record inspection dialogs preserve all approvals and WO transitions |
| **7G — Tenant Branding & Edition Identity** | Enhanced `InAssetAppHeader.tsx` (`Header.tsx` + `App.tsx`) to display active 3-tier edition badge and organization/company logo alongside tenant name with safe image error fallback | **Done** | Works alongside `EnterpriseAppearanceBrandingPanel` and user preferences |
| **7H — Accessibility, Focus Trapping & Responsive Dialogs** | Added Tab/Shift+Tab focus-trap and focus restoration to `EnterpriseDialog` (`EnterprisePrimitives.tsx`); added `role="dialog"`, `aria-modal="true"`, and `Escape` close to `InAssetPreferencesDrawer`, `AlertTriageDrawer`, and `FeedbackHost`; updated `CommandPaletteModal` Action Centre target | **Done** | Keyboard navigation, screen-reader dialog semantics, and backdrop closing consistent across shell drawers and dialogs |
| **Architecture & Bundle Optimization** | Extracted shared `AppWorkspaceContext` (`src/contexts/AppWorkspaceContext.tsx`) and added Vite vendor `manualChunks` (`vendor-react`, `vendor-charts`, `vendor-icons`) in `vite.config.ts` | **Done** | Verified cleanly with `tsc --noEmit` and `npm run build` |
| **7I — UX Verification (2 Consolidated Groups)** | Verified Navigation, Action Centre (`7E`), Module Dashboards (`7F`), Extended Grids/Dialogs (`ProcurementWarrantyWorkbenchPanel`, `EamMaintenanceWorkbenchTab`), Focus-Trapping `EnterpriseDialog`, `7G` Branding/Edition Header, Context & Chunking (`server/wave7Batch4UxVerification.test.ts`) | **Done** | Check 1 PASS, Check 2 PASS (`wave7Batch4UxVerification.test.ts`), `npm run lint` & `npm run build` clean |
| **Stage 3 — Inteva India 1,000-Asset Demo Suite (`3.1.0-inteva-1000`)** | Scaled `server/demo/demoDataGenerator.ts` to 1,000 assets (550 General / 250 ITAM / 200 EAM across Pune 600 + BLR 400 + Planned Expansion 0), 200 synthetic employees, 20 RBAC demo accounts, 25 departments, 12 stockrooms, 40 vendors, 50 software licenses/200 allocations, 100 spares, 250 WOs, 500 meter readings, 50 contracts, 50 PRs, 10 verification campaigns & 150 document attachments (`server/stage3IntevaDemoVerification.test.ts`) | **Done** | Verified idempotent generation, role-scoped logins, `MIDMARKET`/`STANDARD` edition Action Centre/Dashboards & `VERIFIED_FULL` backup + point-in-time restore + audit ledger verification in isolated `os.tmpdir()` (operational `data/inasset.db` untouched) |

| **Stage 4 Pre-Flight — Packaging Hygiene & Production Boundary Certification** | Created `scripts/package-production.ps1` (`-Edition`, `-SkipBuild`, `-OutDir`), `scripts/seed-inteva-stage3.ts`, and `server/stage4PreFlightCertification.test.ts`; tightened `server.ts` `blockRestrictedStaticArtifacts` so `/server.js`, `/release-manifest.json`, and production `/src/*` + `/*.ts|tsx` paths return strict HTTP `404` | **Done** | Verified `npm run lint`, `npm run build`, and `37 / 37` PASS across all 12 isolated certification & regression suites (including compiled `node dist/server.js` spawning and staging bundle hygiene) |

---

## Remaining Work (Target Host Infrastructure Certification)
- **Live Windows Server / IIS ARR & SQL Server 2019/2022 Certification (`8E`–`8H`, `8I` Full Browser E2E):** Host-environment validation (real IIS ARR reverse proxy, Windows Integrated Auth, Microsoft Entra ID / AD FS live tenant callbacks, and live SQL Server 2019/2022 instance cutover) must be executed on the target infrastructure before production go-live.
