# AssetPlus Enterprise Edition — Wave 6 Progress Tracker

**Current Status:** Wave 6 (6A–6J) **COMPLETED & CLOSED** — Ready for Wave 7  
**Last Updated:** 2026-12-08

---

## Batch Status Overview

| Batch | Scope | Status | Notes |
|---|---|---|---|
| **Batch 1** | 6A + 6B | **COMPLETED** | Dual-dialect migration `2026.12.001`, Enterprise Master Data governance, Financial/Multi-Book/Indian IT Act engine, UI integration, 2/2 focused checks + `tsc --noEmit` + `npm run build` passed |
| **Batch 2** | 6C + 6H | **COMPLETED** | Dual-dialect migration `2026.12.002`, controlled intra/inter-company transfers, custody handover acknowledgement, exact-BigInt split/merge/component hierarchy, maker-checker retirement approvals, all 18 deferred Stage-2 bulk import fields, Finance `.xlsx` template & batch governance ledger; 2/2 focused checks + `tsc --noEmit` + `npm run build` passed |
| **Batch 3** | 6D + 6E | **COMPLETED** | Dual-dialect migration `2026.12.003`, ITAM hardware discovery & drift snapshots, CMDB dependency graph with cycle guard, exact-BigInt SAM true-up & idle-seat reclamation, EAM PM plans (time/meter/combined), monotonic meter rollover & triggers, WO lifecycle/checklists/spare-parts ledger, MTBF/MTTR reliability metrics & idempotent recall campaigns; 2/2 focused checks + `tsc --noEmit` + `npm run build` passed |
| **Batch 4** | 6F + 6G | **COMPLETED** | Dual-dialect migration `2026.12.004`, PR/PO/GRN 3-way match & controlled asset/GL capitalization, OEM/AMC warranty claims & contract SLA logs, batch verification scan reconciliation, unrecorded found-asset governance & SHA-256 maker-checker campaign sign-off, multi-year CAPEX plans, live budget commitments & ceiling guards, freeze locks, governed budget revisions (supplement/reduction/zero-sum virement); 2/2 focused checks + `tsc --noEmit` + `npm run build` passed |
| **Batch 5** | 6I | **COMPLETED** | Dual-dialect migration `2026.12.005`, event-driven notification rules & per-user inbox, outbound URL/DNS protection, AES-256-GCM encrypted webhook/ERP credentials & HMAC-SHA256 payload signing, transactional outbox with exponential backoff retries, circuit breakers & Dead-Letter Queue replay, lease-locked scheduled automation honoring maintenance/restore barriers; 2/2 focused checks + `tsc --noEmit` + `npm run build` passed |
| **Closure** | 6J | **COMPLETED** | Two targeted cross-module functional verification batches (`server/wave6Closure6J.test.ts` 2/2 + `wave6Batch4.test.ts` 2/2 regression), EAM procurement capitalization `eam_class` CHECK constraint defect caught & fixed, 100% automated deny-by-default RBAC audit across all Wave 6 route modules (`>=100` routes, `0` unregistered), `tsc --noEmit` (`0` errors) + `npm run build` passed |

---

## Batch 1 Detailed Milestone Log (Wave 6A + Wave 6B)

### Milestone 1: Prerequisite Evidence & Gap Assessment — COMPLETED
- Inspected `docs/ASSETPLUS_DATABASE_MIGRATION/WAVE_5_PROGRESS.md` confirming Wave 5 Batches 1–3 passed all focused tests (`7/7` Batch 3 + Batch 1, `2/2` Batch 2, `13/13` legacy migration manager), `tsc --noEmit` (`0` errors), and production build.
- Audited live SQLite schema (`data/inasset.db`, read-only), `server/database/versionedMigrations.ts` (`2026.01.001`–`2026.11.012`), `server/routes/masterDataRoutes.ts`, `server/routes/financialRoutes.ts`, `server/routes/yearCloseRoutes.ts`, `server/depreciationEngine.ts`, `server/valuationService.ts`, `server/rbac/routeAuthorizationRegistry.ts`, and existing Master Data / Finance UI views.
- Created `docs/ASSETPLUS_ENTERPRISE_FUNCTIONALITY/WAVE_6_SPECIFICATION.md` capturing the full approved 6A–6J scope, Wave 7/8 boundaries, and existing-vs-gap assessment.

### Milestone 2: Additive Dual-Dialect Schema Migration (`2026.12.001`) — COMPLETED
- Appended `2026.12.001` (`wave6_batch1_enterprise_masters_and_finance_tax`) in parity to both `SQLITE_MIGRATIONS` and `MSSQL_MIGRATIONS` in `server/database/versionedMigrations.ts`.
- All historical migrations `2026.01.001`–`2026.11.012` remain completely unmodified; SHA-256 checksum verification (`verifyAppliedMigrationChecksums`) passed 100%.
- **New Normalized Master & Finance/Tax Tables (20):**
  - Organizational: `locations`, `cost_centers`, `profit_centers`
  - Asset & Equipment: `manufacturers`, `asset_brands`, `asset_models`, `units_of_measurement`, `asset_classifications`
  - Financial & Tax Masters: `gl_accounts`, `company_gl_mappings`, `asset_class_accounting_profiles`, `financial_calendars`, `financial_periods`, `income_tax_rate_rules`
  - Migration Governance: `master_data_migration_exceptions`
  - Financial & Tax Ledgers: `income_tax_block_wdv_ledger`, `asset_cwip_projects`, `asset_cwip_costs`, `asset_financial_transactions`, `asset_financial_gl_entries`
- **Additive Nullable Columns (preserving all legacy columns & operational data):**
  - `assets`: `location_id`, `cost_center_id`, `profit_center_id`, `gl_account_id`, `manufacturer_id`, `brand_id`, `model_id`, `uom_id`, `criticality_classification_id`, `condition_classification_id`, `legacy_cost_center_text`, `legacy_gl_account_text`
  - `departments`: `cost_center_id`, `effective_from`, `effective_to`
  - `income_tax_blocks`: `scope_company_id`, `effective_from`, `effective_to`, `statutory_section`
  - `asset_financial_profiles`: `original_acquisition_cost`, `opening_accumulated_depreciation`, `opening_net_book_value`, `opening_balance_effective_date`, `historical_capitalization_date`, `remaining_useful_life_months`, `is_dep_applicable`, `expected_life_end_date`, `opening_balance_doc_ref`, `opening_balance_status`, `opening_balance_approved_by_user_id`, `opening_balance_approved_at`
- Verified `server/demo/demoDataGenerator.ts` uses explicit column lists and remains 100% schema-compatible without executing or regenerating demo data.

### Milestone 3: Wave 6A Enterprise Master Data Backend, RBAC & UI — COMPLETED
- **`server/services/enterpriseMasterDataService.ts`**: Hierarchy cycle guard (`assertNoHierarchyCycle`), effective-date order validation, dependency-aware deactivation inspection (`checkMasterDependencies`), audit trail helper (`recordMasterAudit`), FY financial period generator (`generateFinancialPeriodsForFy`), CSV formula-neutralized import/export, and non-destructive legacy text normalizer (`runLegacyMasterReferenceMigration`) that preserves original text columns and records `UNMAPPED` & `AMBIGUOUS` rows into `master_data_migration_exceptions` without silent guessing.
- **`server/routes/enterpriseMasterDataRoutes.ts`**: Full CRUD, dependency checks, deactivation/restore, CSV export/import, financial period lifecycle (`generate`/`close`/`reopen`), legacy normalization dry-run/commit, and exception management under `/api/master/enterprise/*`, plus governed write endpoints for `/api/master/departments` and `/api/master/classes`.
- **`server/rbac/routeAuthorizationRegistry.ts`**: Registered all Wave 6A and Wave 6B endpoints under deny-by-default RBAC rules with strict tenant/company scoping.
- **`src/components/master/EnterpriseMasterGovernancePanel.tsx` & `src/pages/MasterDataView.tsx`**: Mounted "Enterprise Masters" tab in Master Data View with normalized master management, financial period controls, CSV export/import, and legacy migration dry-run/commit + exception review.

### Milestone 4: Wave 6B Financial Accounting, Multi-Book & Indian Income Tax — COMPLETED
- **`server/depreciationEngine.ts` & `server/valuationService.ts`**: Hydrated persisted opening-balance fields (`opening_accumulated_depreciation`, `opening_balance_effective_date`, `remaining_useful_life_months`) strictly when `opening_balance_status !== 'DRAFT'`; updated both `computeDepreciation` and `computeSegmentedDepreciation` to honor explicit `remainingUsefulLifeMonths` so legacy onboarded assets depreciate prospectively with zero pre-cutover double depreciation.
- **`server/routes/yearCloseRoutes.ts`**: Connected year-end close GL depreciation posting lines to `company_gl_mappings` (`event_type = 'DEPRECIATION'`, scoped by book/class/category) with backwards-compatible fallback.
- **`server/services/enterpriseFinanceTaxService.ts`**:
  - Exact `BigInt` 4dp scaled decimal arithmetic (`10000n`) for all monetary, tax, and GL balancing operations.
  - Strict single-book isolation (`assertSingleBookScope`) rejecting multi-book aggregation (`ALL`, comma-separated IDs).
  - Maker-checker authorized Opening Balance onboarding (`recordOpeningBalance` + `approveOpeningBalance`), blocking duplicate `(asset, book)` opening balances and maker self-approval.
  - Indian Income Tax Act Section 32 / Section 50 block WDV ledger (`upsertAndComputeTaxBlockLedger` + `approveTaxBlockLedger`) supporting prior-FY WDV roll-forward, `>=180` / `<180` days put-to-use half-rate rules, Section 50(1) STCG, Section 50(2) block cessation STCL, and explicit statutory-scope disclosure (`isFilingReadyStatutoryReturn: false`, listing unsupported statutory scenarios).
  - Controlled financial transactions (`postControlledFinancialTransaction`) with closed financial period / approved year-close locks, balanced double-entry GL verification (`assertBalancedGlLines`), duplicate `posting_key` prevention, policy-gated revaluation, impairment reversal cap, and CWIP accumulation + capitalization.
  - Single-book enterprise reports: Fixed Asset Register, Asset Movement Schedule (reconciled Gross Block / Acc Dep / NBV), GL Reconciliation Report, and Cost Centre / Site Financial Analysis.
- **`server/routes/enterpriseFinanceTaxRoutes.ts` & `src/components/finance/EnterpriseFinanceControlsPanel.tsx`**: Exposed `/api/financials/enterprise/*` endpoints and mounted Enterprise Finance Controls inside `src/pages/FinanceReconciliationView.tsx`.

### Milestone 5: Batch 1 Focused Verification, TypeScript & Production Build — COMPLETED
- **Isolated Verification Suite (`npx tsx --test server/wave6Batch1.test.ts`):** **2/2 PASSED** against a clean temporary SQLite database (operational `data/inasset.db` untouched, Inteva demo data untouched):
  - **Check 1 (Wave 6A):** Migration `2026.12.001` application & full checksum integrity, multi-level location hierarchy + cycle rejection, tenant-scoped uniqueness, non-destructive legacy text normalization dry-run & commit, `AMBIGUOUS` / `UNMAPPED` exception persistence without guessing, dependency-aware deactivation blocking, and RBAC registry coverage.
  - **Check 2 (Wave 6B):** Multi-book aggregation rejection, maker-checker opening balance onboarding, duplicate prevention, zero pre-cutover double depreciation + exact prospective SLM calculation (`48,000 -> 72,000` over 12m of 36m remaining), independent Statutory vs. Management book valuations, reconciled Asset Movement Schedule, Indian IT Act Section 32 `<180`-day half-rate + Section 50(1) STCG + Section 50(2) STCL + statutory disclosure flags, unbalanced GL rejection, policy-gated revaluation denial, duplicate posting-key block, impairment reversal cap, closed financial period posting lock, and exact zero-variance GL reconciliation.
- **TypeScript Validation (`npm run lint` / `tsc --noEmit`):** **0 errors**.
- **Production Build (`npm run build`):** **Succeeded**.

---

## Batch 2 Detailed Milestone Log (Wave 6C + Wave 6H)

### Milestone 1: Additive Dual-Dialect Schema Migration (`2026.12.002`) — COMPLETED
- Appended `2026.12.002` (`wave6_batch2_lifecycle_workflows_and_stage2_import`) with full SQLite and Microsoft SQL Server parity in `server/database/versionedMigrations.ts`.
- All historical migrations `2026.01.001`–`2026.12.001` remain completely untouched; `verifyAppliedMigrationChecksums` passed 100%.
- **Additive Columns:**
  - `assets`: `customer_asset_number`, `barcode_option`, `po_date`, `received_date`, `invoice_number`, `invoice_date`, `tracking_mode`, `quantity`, `capacity_value`, `capacity_unit`, `year_of_manufacture`, `transferred_from_asset_id`, `import_batch_id`.
  - `asset_financial_profiles`: `tax_opening_wdv`.
- **New Tables (6):** `asset_import_batches`, `asset_import_batch_rows`, `asset_quantity_movements`, `asset_transfer_requests`, `asset_lifecycle_restructures`, `asset_retirement_requests`.

### Milestone 2: Wave 6C Fixed Asset Lifecycle Enhancements — COMPLETED
- **`server/services/assetLifecycleService.ts`**:
  - **Controlled Intra-Company & Inter-Company Transfers:** Request, maker-checker approval (self-approval blocked), dispatch with gatepass (`IN_TRANSIT`), and receiving inspection (`RECEIVED`), supporting full and partial bulk transfers. Inter-company transfers enforce open financial period guards upfront and on receipt, create destination assets with `transferred_from_asset_id` and approved opening-balance continuity (preventing double depreciation), mark source `TRANSFERRED_OUT`, and post balanced double-entry GL entries in both source and destination companies.
  - **Custody Chain Governance:** Digital handover acknowledgement (`acknowledgeCustodyEvent`) with duplicate-acknowledgement guard (`409`) and company isolation.
  - **Asset Restructuring & Componentization:** Exact-`BigInt` proportional allocation (`allocateBigIntProportionally`), bulk quantity split (`splitAssetQuantity` + `asset_quantity_movements`), exact-sum value split (`splitAssetByValue`), asset merge (`mergeAssets`), and parent-child component attach/detach (`updateAssetComponentLink`) with circular hierarchy cycle guard (`assertNoAssetParentCycle`).
  - **Pre-Disposal Retirement Governance:** Maker-checker retirement & buyback approval requests (`createRetirementRequest`, `reviewRetirementRequest`).
- **`server/routes/assetLifecycleRoutes.ts` & `server/rbac/routeAuthorizationRegistry.ts`**: Registered all `/api/lifecycle/*` and `/api/assets/import-batches*` endpoints under deny-by-default RBAC rules and mounted them in `server.ts`.
- **`src/components/lifecycle/EnterpriseLifecycleWorkbench.tsx` & `src/pages/AssetLifecycleView.tsx`**: Added the "Transfers, Split/Merge & Governance" workbench tab covering transfer lifecycle actions, custody handover acknowledgements, split/merge/component controls, retirement approvals, and import batch history/exceptions.

### Milestone 3: Wave 6H Advanced Bulk Asset Import (All 18 Deferred Stage-2 Fields) — COMPLETED
- **`server/assetImportService.ts`**: Implemented validation, master-data resolution, duplicate prevention, and persistence for all 18 deferred Stage-2 backlog fields (`CustomerAssetNo`, `BarcodeOption = CUSTOMER_ASSET_NO`, structured `MainLocation`/`SubLocation`/`PhyLocation` with optional atomic `autoCreateLocations`, `CostCenter`, postable `GLAccount`, `PODate`, `ReceivedDate`, `BillNo`/`InvoiceNo`, `BillDate`/`InvoiceDate`, `Quantity > 1` with `INITIAL_RECEIPT` movement and `SerialNumber` conflict guard, `Capacity`, `YearOfManufacture`, `IsDepApplicable = No`, `AccumulatedDepreciation`, `OpeningBalanceAsOf`, `TaxOpeningWDV`, `ExpectedLifeEndDate`, and SHA-256 `asset_import_batches` + `asset_import_batch_rows` governance ledger). Added `generateFinanceAssetTemplateWorkbook()` for `.xlsx` downloads.
- **`server/routes/assetRoutes.ts` & `server/verificationRoutes.ts`**: Added `GET /api/assets/template.xlsx`, unified `POST /api/assets/import-csv` onto `parseSpreadsheetInput` + `executeValidatedAssetImport` (supporting `.xlsx` and `.csv` with Finance/Admin column guard and SHA-256 batch ledger), and wired `auto_create_locations` into `POST /api/assets/import-preview`.
- **`src/components/BulkAssetImportModal.tsx`**: Added `autoCreateLocations` toggle, Stage-2 preview metadata badges, and completion batch ID / SHA-256 display with authenticated server-side exceptions CSV download.

### Milestone 4: Batch 2 Focused Verification, TypeScript & Production Build — COMPLETED
- **Isolated Verification Suite (`npx tsx --test server/wave6Batch2.test.ts`):** **2/2 PASSED** against isolated temporary SQLite databases (operational `data/inasset.db` untouched, Inteva demo data untouched):
  - **Check 1 (Wave 6C):** Migration `2026.12.002` + full checksum verification, intra-company transfer lifecycle + maker-checker block, custody handover digital acknowledgement + duplicate block, inter-company transfer + closed-period rejection + opening-balance continuity + balanced source & destination GL reconciliation, exact-`BigInt` bulk quantity split + `SPLIT_OUT` quantity ledger, exact-sum value split + mismatch rejection, asset merge, component attach/detach + circular hierarchy rejection, maker-checker retirement approval, and RBAC registry coverage across all 20 new endpoints.
  - **Check 2 (Wave 6H):** Finance `.xlsx` template generation & round-trip parse, 4 strict negative Stage-2 validation cases, end-to-end persistence & valuation verification of all 18 deferred Stage-2 fields (opening-balance zero-double-depreciation, `IsDepApplicable = No` zero depreciation, bulk `Quantity = 15` `INITIAL_RECEIPT`, duplicate `CustomerAssetNo` skip, and `asset_import_batches` / `asset_import_batch_rows` SHA-256 audit ledger).
- **TypeScript Validation (`npm run lint` / `tsc --noEmit`):** **0 errors**.
- **Production Build (`npm run build`):** **Succeeded**.

---

## Batch 3 Detailed Milestone Log (Wave 6D + Wave 6E)

### Milestone 1: Additive Dual-Dialect Schema Migration (`2026.12.003`) — COMPLETED
- Appended `2026.12.003` (`wave6_batch3_itam_sam_and_eam_maintenance`) in full SQLite and Microsoft SQL Server parity in `server/database/versionedMigrations.ts`.
- All historical migrations `2026.01.001`–`2026.12.002` remain completely unmodified; `verifyAppliedMigrationChecksums` passed 100%.
- **New Tables (8):** `itam_discovery_runs`, `itam_discovery_snapshots`, `itam_software_installations`, `itam_cmdb_relationships`, `itam_sam_reclamation_policies`, `eam_pm_schedules`, `eam_work_order_tasks`, `eam_spare_part_movements`.
- **Additive Nullable Columns:**
  - `itam_software_allocations`: `last_used_at`, `reclamation_flagged_at`, `reclamation_reason`
  - `itam_incidents`: `sla_due_at`, `sla_breached`
  - `eam_meter_readings`: `is_rollover`, `previous_reading`, `delta_value`
  - `eam_work_orders`: `pm_schedule_id`, `downtime_hours`, `failure_code`, `root_cause`, `completed_at`, `cancelled_reason`

### Milestone 2: Wave 6D ITAM & Software Asset Management (HAM & SAM) — COMPLETED
- **`server/services/itamEnterpriseService.ts`**: Provider-independent (`IDatabaseProvider`) ITAM/SAM engine featuring hardware discovery batch ingestion & configuration drift snapshots, discovered software installation inventory (authorized vs. unauthorized), CMDB asset dependency graph with same-company enforcement, self-link rejection, and BFS directional cycle detection (`HOSTED_ON`, `DEPENDS_ON`, `MANAGED_BY`), exact-`BigInt` paise SAM entitlement spend / true-up exposure / reclaimable savings calculation, license key masking (`****-****-XXXX`), idle-seat reclamation policies, candidate scanning, atomic batch reclamation, and incident SLA due-date calculation.
- **`server/itamRoutes.ts`**: Hardened existing software/allocation/incident routes with license key masking, duplicate active seat prevention, same-company tenant ownership checks, and SLA breach tracking; exposed 10 new endpoints under `/api/itam/discovery/*`, `/api/itam/cmdb/*`, and `/api/itam/sam/*`.
- **`src/components/itam/ItamGovernanceOperationsTab.tsx` & `src/workspaces/ItamWorkspace.tsx` & `src/lib/sidebarConfig.ts`**: Added "CMDB, SAM & IT Ops" workspace tab (`itam-operations`) uniting SAM Compliance & Reclamation, Discovery & Drift, CMDB Dependencies, Joiner/Leaver Workflows, and IT Incidents & SLAs.

### Milestone 3: Wave 6E EAM & Maintenance Management — COMPLETED
- **`server/services/eamMaintenanceService.ts`**: Provider-independent (`IDatabaseProvider`) EAM engine implementing Preventive Maintenance plans (`TIME_BASED`, `METER_BASED`, `COMBINED` across `PREVENTIVE`, `CALIBRATION`, `SAFETY_INSPECTION`) with idempotent due-WO generation, duplicate open-WO suppression, and checklist task seeding (`eam_work_order_tasks`); monotonic meter validation with explicit rollover reason tracking and automatic meter-threshold PM WO triggers; controlled WO state machine (`OPEN -> DISPATCHED -> IN_PROGRESS <-> ON_HOLD -> COMPLETED -> CLOSED`) with exact-`BigInt` `total_cost = labor_cost + parts_cost`, downtime, failure & root-cause fields; atomic spare-parts issue/return/restock with same-company checks and durable `eam_spare_part_movements` stock ledger; equipment reliability KPIs (MTBF, MTTR, PM Compliance %, downtime, low-stock queue); idempotent batch Manufacturer Recall Campaigns; and automatic RMA asset status synchronization.
- **`server/eamRoutes.ts` & `server/rbac/routeAuthorizationRegistry.ts`**: Fixed canonical permission mismatch (`eam.workorders.*` -> `eam.work_orders.*`), enforced same-company ownership checks across EAM routes, registered all 10 new `/api/eam/*` endpoints and all 10 new `/api/itam/*` endpoints under deny-by-default RBAC rules.
- **`src/components/eam/EamMaintenanceWorkbenchTab.tsx` & `src/workspaces/EamWorkspace.tsx` & `src/lib/sidebarConfig.ts`**: Added "Maintenance & Reliability" workspace tab (`eam-maintenance`) uniting reliability KPIs, Work Orders + checklist tasks + parts issue/return, PM Schedules & due generation, Spare Parts Movement Ledger, and Manufacturer Recall Campaigns.

### Milestone 4: Batch 3 Focused Verification, TypeScript & Production Build — COMPLETED
- **Isolated Verification Suite (`npx tsx --test server/wave6Batch3.test.ts`):** **2/2 PASSED** against isolated temporary SQLite databases (operational `data/inasset.db` untouched, Inteva demo data untouched):
  - **Check 1 (Wave 6D):** Migration `2026.12.003` + checksum integrity + SQL Server parity definition, license key masking, discovery baseline/drift/unauthorized software/unmatched handling, CMDB self-link/cross-tenant/cycle rejections, exact-`BigInt` SAM true-up & unauthorized title compliance, idle-seat policy scan & atomic batch reclamation, incident SLA due calculation, and RBAC registry coverage for all new ITAM routes.
  - **Check 2 (Wave 6E):** Time & meter PM plan creation, idempotent due-WO generation & duplicate open-WO suppression, checklist task seeding & toggle, monotonic meter rejection + rollover reason enforcement + automatic meter-threshold PM WO creation, WO state-machine enforcement (terminal lock & invalid jump rejection), atomic spare-parts issue/return/restock + cross-company rejection + exact-`BigInt` cost totals + durable stock ledger, reliability KPIs (MTBF/MTTR/PM compliance), idempotent batch recall campaign + RMA asset status sync, and RBAC registry coverage for all new EAM routes.
- **TypeScript Validation (`npm run lint` / `tsc --noEmit`):** **0 errors**.
- **Production Build (`npm run build`):** **Succeeded**.

---

## Batch 4 Detailed Milestone Log (Wave 6F + Wave 6G)

### Milestone 1: Additive Dual-Dialect Schema Migration (`2026.12.004`) — COMPLETED
- Appended `2026.12.004` (`wave6_batch4_procurement_warranties_verification_and_capex_budget`) in full SQLite and Microsoft SQL Server parity in `server/database/versionedMigrations.ts`.
- All historical migrations `2026.01.001`–`2026.12.003` remain completely unmodified; `verifyAppliedMigrationChecksums` passed 100%.
- **New Tables (8):** `procurement_receipts`, `asset_warranty_claims`, `contract_sla_logs`, `verification_found_assets`, `capex_plans`, `capex_plan_allocations`, `budget_commitments`, `budget_revisions`.
- **Additive Nullable/Defaulted Columns:**
  - `procurement_requests`: `department_id`, `fiscal_year`, `capex_plan_id`, `po_date`, `received_quantity`, `capitalized_quantity`
  - `verification_campaigns`: `signoff_notes`, `signoff_hash`, `signoff_by_user_id`, `signoff_at`
  - `budget_targets`: `is_locked`, `locked_by_user_id`, `locked_at`

### Milestone 2: Wave 6F Procurement-to-Asset, Warranties/SLAs & Physical Verification Governance — COMPLETED
- **`server/services/procurementContractVerificationService.ts`**: Provider-independent (`IDatabaseProvider`) engine implementing:
  - Partial/full GRN receipting (`recordProcurementReceipt`) with over-receipt blocking and exact-`BigInt` 3-way match (`PO vs. GRN vs. Invoice`) holding variances outside tolerance (`VARIANCE_HOLD`), independent maker-checker variance override (`overrideReceiptVariance`), closed financial period lock verification, atomic controlled capitalization (`capitalizeProcurementReceipt`) minting serialized assets, primary-book `asset_financial_profiles`, balanced double-entry `asset_financial_transactions` + `asset_financial_gl_entries`, duplicate capitalization prevention, and live budget commitment actualization.
  - Coverage-window validated warranty claims (`createWarrantyClaim`, `updateWarrantyClaim`) with strict lifecycle state-machine enforcement (`SUBMITTED -> VENDOR_ACKNOWLEDGED -> REPLACEMENT_APPROVED/IN_REPAIR -> RESOLVED -> CLOSED`), vendor contract SLA evaluations & penalty credits (`logContractSlaEvaluation`), and exact-`BigInt` warranty/contract governance analytics (`getWarrantyAndContractGovernanceSummary`).
  - Batch barcode/QR/serial physical verification scan reconciliation (`executeBatchVerificationScans`), unrecorded/ghost found-asset registry & resolution workflows (`recordFoundUnrecordedAsset`, `resolveFoundUnrecordedAsset`), and maker-checker campaign closure with tamper-evident 64-character SHA-256 sign-off hash (`closeVerificationCampaignWithSignoff`).
- **`server/platformRoutes.ts` & `server/verificationRoutes.ts`**: Hardened procurement transitions with sequential state checks and automatic budget commitment synchronization; exposed 15 new Wave 6F endpoints under `/api/platform/*` and `/api/verification/*`.
- **`src/components/platform/ProcurementWarrantyWorkbenchPanel.tsx` & `src/components/verification/VerificationGovernancePanel.tsx`**: Mounted GRN/3-Way Match/Capitalization + Warranty Claims + Contract SLA workbench inside `SharedPlatformView.tsx` and Batch Scan + Found Assets + SHA-256 Sign-Off governance tab inside `PhysicalVerificationView.tsx`.

### Milestone 3: Wave 6G Multi-Year CAPEX Planning, Budget Commitments & Governed Revisions — COMPLETED
- **`server/services/capexBudgetControlService.ts`**: Provider-independent (`IDatabaseProvider`) engine implementing:
  - Multi-year CAPEX/OPEX project plans (`createCapexPlan`, `submitCapexPlan`, `reviewCapexPlan`) spanning 1–5 fiscal years with ROI/payback metrics and maker-checker separation preventing self-approval.
  - Live budget encumbrance & commitment tracking (`syncProcurementBudgetCommitmentTx`: `RESERVED -> COMMITTED -> ACTUALIZED / RELEASED`) with optional strict budget ceiling enforcement preventing overruns.
  - Budget target freeze locks (`toggleBudgetTargetLock`) blocking direct edits to frozen targets, and governed budget revisions (`applyBudgetRevision`: `SUPPLEMENT`, `REDUCTION` with active-commitment headroom guard, and exact zero-sum `VIREMENT_TRANSFER`).
  - Exact-`BigInt` budget control variance summary (`computeBudgetControlSummary`: `Approved - Reserved - Committed - Actual = Available`) and 3–5 year CAPEX rollup (`computeMultiYearCapexRollup`).
- **`server/budgetRoutes.ts` & `server/rbac/routeAuthorizationRegistry.ts`**: Enforced freeze-lock guard in `POST /api/budget/targets`, exposed 10 new Wave 6G endpoints under `/api/budget/*`, and registered all 25 new Wave 6F + 6G endpoints under deny-by-default RBAC rules.
- **`src/components/budget/CapexControlGovernancePanel.tsx` & `src/pages/BudgetForecastView.tsx`**: Mounted "CAPEX Plans & Budget Controls" tab inside `BudgetForecastView.tsx` covering live commitment variance, multi-year CAPEX plans & maker-checker review, multi-year FY rollup, and governed budget revisions/freeze controls.

### Milestone 4: Batch 4 Focused Verification, TypeScript & Production Build — COMPLETED
- **Isolated Verification Suite (`npx tsx --test server/wave6Batch4.test.ts`):** **2/2 PASSED** against isolated temporary SQLite databases (operational `data/inasset.db` untouched, Inteva demo data untouched):
  - **Check 1 (Wave 6F):** Migration `2026.12.004` + checksum integrity + MSSQL parity, partial/full GRN receipts + over-receipt block, 3-way match `VARIANCE_HOLD` + maker-checker self-override block + checker `OVERRIDE_APPROVED`, closed-period block, controlled asset/financial-profile/balanced-GL capitalization + duplicate capitalization block, OEM warranty expiry window rejection & full claim state-machine enforcement, contract SLA breach & penalty summary, batch scan reconciliation + ghost found-asset resolution + maker-checker SHA-256 campaign sign-off, and deny-by-default RBAC registration across all 15 Wave 6F endpoints.
  - **Check 2 (Wave 6G):** Multi-year CAPEX project plans + maker-checker self-approval block + approval, live PR/PO/GRN commitment lifecycle (`RESERVED -> COMMITTED -> ACTUALIZED`) + strict ceiling overrun block, budget target freeze lock, governed `SUPPLEMENT`, `REDUCTION` (commitment headroom guard), exact zero-sum `VIREMENT_TRANSFER`, exact-`BigInt` budget control summary & 3-year CAPEX rollup, and deny-by-default RBAC registration across all 10 Wave 6G endpoints.
- **TypeScript Validation (`npm run lint` / `tsc --noEmit`):** **0 errors**.
- **Production Build (`npm run build`):** **Succeeded**.

---

## Batch 5 Detailed Milestone Log (Wave 6I)

### Milestone 1: Additive Dual-Dialect Schema Migration (`2026.12.005`) — COMPLETED
- Appended `2026.12.005` (`wave6_batch5_notifications_integrations_and_automation`) in full SQLite and Microsoft SQL Server parity in `server/database/versionedMigrations.ts`.
- All historical migrations `2026.01.001`–`2026.12.004` remain completely unmodified; `verifyAppliedMigrationChecksums` passed 100%.
- **New Tables (7):** `integration_endpoints`, `notification_rules`, `in_app_notifications`, `integration_outbox_events`, `integration_delivery_attempts`, `automation_job_schedules`, `automation_job_runs`.

### Milestone 2: Wave 6I Notifications, Webhook/ERP Integrations & Scheduled Automation Engine — COMPLETED
- **`server/services/automationIntegrationService.ts`**: Provider-independent (`IDatabaseProvider`) automation & integration service featuring:
  - Outbound destination validation (`validateSafeOutboundUrl` + public DNS resolution check + `redirect: 'error'` + strict timeouts) blocking loopback, private network, link-local/cloud metadata, non-HTTP(S) schemes, and embedded URL credentials.
  - AES-256-GCM encryption for webhook/ERP secrets with masked API output (`secret_last4` only) and `HMAC-SHA256` signed webhook headers (`X-AssetPlus-Signature-256`, `X-AssetPlus-Timestamp`, `X-AssetPlus-Idempotency-Key`, `X-AssetPlus-Payload-SHA256`).
  - Event-driven notification rules (`createNotificationRule`, `publishEnterpriseEvent`) with severity gating, role/email routing, throttle-window deduplication, per-user in-app notification inbox (`in_app_notifications`), and idempotent transactional outbox queuing.
  - Reliable delivery engine (`processOutboxQueue`, `dispatchOutboxEventById`, `replayOutboxEvent`) with exponential backoff retries, per-endpoint circuit breakers (`CLOSED -> OPEN` after 3 consecutive failures, manual `resetEndpointCircuitBreaker`), immutable `integration_delivery_attempts` audit logs, and audited Dead-Letter Queue (`DEAD_LETTERED`) replay.
  - Lease-locked scheduled automation orchestrator (`ensureDefaultAutomationJobsForCompany`, `runAutomationJob`, `startAutomationScheduler`) coordinating Outbox Drain, Alert Evaluation, Scheduled Reports Dispatch, PM Work-Order Generation, SAM Idle-Seat Reclamation Scan, and 60-day Warranty/Contract Expiry Digests — registered with `registerRestoreSchedulerParticipant` and strictly honoring migration maintenance and backup/restore barriers.
- **`server/services/reportGovernanceService.ts`**: Connected scheduled report completion/failure runs to publish `REPORT_SCHEDULE_COMPLETED` / `REPORT_SCHEDULE_FAILED` enterprise events into the Wave 6I notification/outbox bus.
- **`server/routes/automationIntegrationRoutes.ts`, `server.ts` & `server/rbac/routeAuthorizationRegistry.ts`**: Exposed all `/api/automation/*` endpoints with tenant company isolation, started/stopped the background automation scheduler cleanly on boot/shutdown, and registered all Wave 6I routes under deny-by-default RBAC rules.
- **`src/components/automation/AutomationIntegrationsPanel.tsx`, `src/pages/AlertsRemindersView.tsx`, `src/workspaces/AdminWorkspace.tsx` & `src/lib/sidebarConfig.ts`**: Mounted the unified Notifications, Webhooks/ERP Hooks, Outbox/DLQ & Scheduled Automation workbench inside both Administration (`admin-automation`) and Alerts & Reminders.

### Milestone 3: Batch 5 Focused Verification, TypeScript & Production Build — COMPLETED
- **Isolated Verification Suite (`npx tsx --test server/wave6Batch5.test.ts`):** **2/2 PASSED** against isolated temporary SQLite databases (operational `data/inasset.db` untouched, Inteva demo data untouched):
  - **Check 1:** Migration `2026.12.005` + historical checksum integrity + SQL Server parity, outbound URL safety blocking (loopback, RFC1918, cloud metadata, non-HTTP schemes, embedded credentials), encrypted HMAC secret storage & masked API output, deterministic HMAC-SHA256 signature verification, event publishing with severity gating, throttle deduplication, idempotency deduplication, in-app inbox read/read-all, and cross-tenant isolation.
  - **Check 2:** Outbox exponential backoff retries -> `DEAD_LETTERED` -> circuit breaker `OPEN` (preventing downstream calls) -> circuit reset & audited DLQ replay -> `DELIVERED` + immutable 4-attempt audit log; unified lease-locked automation jobs (6 default schedules seeded, maintenance-barrier skip, lease-lock contention skip, end-to-end execution of expiry digest, outbox drain, PM generation, and SAM reclamation scan); reliability health rollup; and deny-by-default RBAC registration across all 24 Wave 6I route patterns.
- **TypeScript Validation (`npm run lint` / `tsc --noEmit`):** **0 errors**.
- **Production Build (`npm run build`):** **Succeeded**.

---

## Closure Detailed Milestone Log (Wave 6J — Two Targeted Functional Verification Batches)

### Targeted Verification Suite (`npx tsx --test server/wave6Closure6J.test.ts`) — **2/2 PASSED**
Executed against strictly isolated temporary SQLite fixtures (operational `data/inasset.db` untouched, Inteva demo data untouched, historical migrations `2026.01.001`–`2026.11.012` checksum-verified 100%):
- **Verification Batch 1 — Cross-Module Enterprise Asset, Finance, Tax, CAPEX, Procurement, Stage-2 Import & Lifecycle Chain (6A + 6B + 6C + 6F + 6G + 6H):**
  - Verified full additive migration chain (`2026.01.001` -> `2026.12.005`), 100% SHA-256 historical checksum preservation, 1:1 SQLite <-> Microsoft SQL Server migration list parity, and idempotent re-run (`0` new migrations).
  - Verified normalized master hierarchy cycle rejection, 12-period FY `2026-27` calendar generation, and non-destructive legacy text migration exception logging (`UNMAPPED`).
  - Verified end-to-end CAPEX plan approval (maker-checker) -> frozen budget target lock & governed `SUPPLEMENT` revision -> EAM Procurement PR/PO/GRN 3-way match -> controlled capitalization into serialized assets + primary-book financial profiles + balanced double-entry GL (`variance = 0.00`) + exact-`BigInt` budget actualization (`600,000 - 200,000 = 400,000 available`).
  - Verified strict single-book isolation (`ALL` rejected) and Indian Income Tax Section 32 WDV calculation with explicit non-filing-ready statutory disclosure.
  - Verified Stage-2 Finance `.xlsx` template generation/parse, Stage-2 opening-balance bulk import with SHA-256 batch ledger & zero pre-cutover double depreciation, followed by controlled intra-company transfer (maker-checker), custody handover acknowledgement, exact-sum value split, and maker-checker buyback retirement approval.
- **Verification Batch 2 — Cross-Module ITAM/SAM, EAM Maintenance, Governance, Automation/Webhooks & Exhaustive RBAC/Tenant Audit (6D + 6E + 6F + 6I + Security):**
  - Verified ITAM discovery ingestion, CMDB directional cycle rejection, idle software seat policy, EAM due PM plan + monotonic meter reading, expiring vendor contract & OEM warranty, and physical verification batch scan reconciliation with tamper-evident 64-char SHA-256 maker-checker campaign sign-off.
  - Verified unified Wave 6I scheduled automation orchestrator end-to-end across `PM_WORK_ORDER_GENERATION` (followed by EAM spare-part issue & cost rollup), `SAM_RECLAMATION_SCAN`, `WARRANTY_CONTRACT_EXPIRY_DIGEST` (admin inbox alerts + webhook outbox queuing), `OUTBOX_DELIVERY_DRAIN` (verified valid `HMAC-SHA256` payload signature & immutable delivery attempt log), and maintenance-barrier pause (`SKIPPED_MAINTENANCE`).
  - Verified cross-company tenant isolation across CAPEX plans, integration endpoints, notification rules, CMDB relationships, PM schedules, and warranty claims.
  - Executed exhaustive automated deny-by-default RBAC audit scanning every route declared across all 10 Wave 6 route files (`enterpriseMasterDataRoutes.ts`, `enterpriseFinanceTaxRoutes.ts`, `assetLifecycleRoutes.ts`, `automationIntegrationRoutes.ts`, `itamRoutes.ts`, `eamRoutes.ts`, `platformRoutes.ts`, `verificationRoutes.ts`, `budgetRoutes.ts`, `assetRoutes.ts`): **100% registered, `0` unregistered endpoints**.

### Cross-Module Defect Caught & Resolved During Wave 6J
- **`server/services/procurementContractVerificationService.ts`:** Cross-module EAM procurement capitalization uncovered an `eam_class` value (`'EQUIPMENT'`) that violated the `eam_asset_profiles` schema CHECK constraint (`'BUILDING','FLOOR','HVAC','MACHINERY','VEHICLE','UTILITY','SAFETY_EQUIPMENT'`). Corrected to canonical `'MACHINERY'` and re-verified with both `server/wave6Batch4.test.ts` (**2/2 PASSED**) and `server/wave6Closure6J.test.ts` (**2/2 PASSED**).

### Build & TypeScript Closure Gate — COMPLETED
- **TypeScript Validation (`npm run lint` / `tsc --noEmit`):** **0 errors**.
- **Production Build (`npm run build`):** **Succeeded**.

---

## Remaining Limitations & Scope Boundaries (Deferred by Design)
1. **Live Microsoft SQL Server Verification:** Migrations `2026.12.001`–`2026.12.005` include full SQL Server DDL parity (`MSSQL_MIGRATIONS`), and all queries use dual-dialect parameterized SQL, but execution against a live SQL Server instance is deferred to Wave 8 production certification.
2. **External SMTP / Live ERP Receiver Certification:** Email digests are recorded cleanly through the transactional outbox & delivery attempt log; live production SMTP relay & external ERP endpoint integration tests remain reserved for environment-specific deployment and Wave 8 certification.
3. **Indian Income Tax Statutory Filing Boundary:** The Indian Income Tax Block WDV schedule is an operational working schedule (`isFilingReadyStatutoryReturn: false`) and explicitly does not claim statutory ITR/Form 3CD filing readiness for specialized statutory provisions.
4. **UI/UX Modernization & Dark-Mode Audit:** Reserved for Wave 7.

---

## Wave 6 Closure Summary & Next Program Phase
**Wave 6 (Enterprise Business Functionality, 6A–6J) is COMPLETE.**  
**Next Program Phase:** **Wave 7 — Application-Wide Branding, Dark-Mode Parity & UI/UX Modernization** (followed by Wave 8 Production Certification).
