# AssetPlus Enterprise Edition — Wave 6 Specification

**Document Status:** Approved Baseline  
**Date Established:** 2026-12-07  
**Program Phase:** Wave 6 — Enterprise Business Functionality  
**Reserved Future Waves:**
- **Wave 7:** Application-wide branding, dark-mode parity, and UI/UX modernization.
- **Wave 8:** Comprehensive production certification (live Microsoft SQL Server execution, live Enterprise SSO/IdP verification, full browser E2E testing, and complete Wave 1–5 regression).

---

## 1. Prerequisite Acceptance Evidence (Waves 1–5)

Wave 5 completion evidence was inspected in `docs/ASSETPLUS_DATABASE_MIGRATION/WAVE_5_PROGRESS.md` prior to starting Wave 6:
- Wave 5 Batch 1 (5A runtime integration + 5B assessment): **5/5** integration tests passing + **13/13** migration manager tests passing.
- Wave 5 Batch 2 (5C checkpointed execution + 5D deterministic reconciliation): **2/2** integration tests passing.
- Wave 5 Batch 3 (5E controlled cutover/rollback/recovery + 5F Database Migration Centre UI): **7/7** tests passing (`2/2` Batch 3 + `5/5` Batch 1), `tsc --noEmit` (`0` errors), and production Vite build (`npm run build`) succeeded.
- No redundant Wave 5 verification is repeated in Wave 6.

---

## 2. Approved Wave 6 Scope (6A–6J)

| Sub-Wave | Domain | Summary Scope |
|---|---|---|
| **6A** | Enterprise Master Data Normalization | Organizational hierarchy (companies, sites, buildings, floors, rooms, zones, stockrooms, departments/subdepartments, cost centres, profit centres, custodians), asset/equipment masters (categories/subcategories, classes, manufacturers, brands, models, catalog, equipment hierarchy, UoM, criticality/condition), financial masters (chart of accounts / GL accounts, company GL mappings, asset class accounting profiles, depreciation methods, financial books, calendars/periods, effective-dated Income Tax blocks & rate rules), master-data governance (unique codes, referential integrity, effective dates, duplicate prevention, dependency-aware deactivation, audit trails, RBAC, bulk import/export), and non-destructive legacy text migration with explicit exception reporting. |
| **6B** | Financial Accounting, Multi-Book Depreciation & Income Tax | Independent multi-book accounting (Statutory, Management/Group, Income Tax without cross-book aggregation), authorized opening balances preventing pre-cutover double depreciation, Indian Income Tax Section 32 / Appendix I / Section 50 block accounting with company-specific FY opening WDV ledger & explicit statutory-scope disclosures, financial transaction controls (CWIP & capitalization, component & additional capitalization, impairment & permitted reversal, policy-supported revaluation, balanced `BigInt` GL postings, duplicate-posting prevention, period/FY close locks & controlled reopening), and single-book financial reporting & reconciliation views. |
| **6C** | Fixed Asset Lifecycle Enhancements | Full lifecycle workflows (inter-company/site transfers, custody chains, split/merge/component adjustments, retirement & buyback enhancements). |
| **6D** | ITAM & Software Asset Management | Hardware discovery/CMDB enrichment, software license compliance, seat reclamation, lifecycle onboarding/offboarding workflows. |
| **6E** | EAM & Maintenance Management | Preventive maintenance scheduling, meter triggers, work-order lifecycle, spare-parts inventory & RMA/recall governance. |
| **6F** | Procurement, Contracts, Warranties, Physical Verification & Governance | End-to-end procurement-to-asset capitalization, vendor contracts/renewals/AMCs, physical verification campaigns & discrepancy resolution. |
| **6G** | Budgeting, CAPEX Planning & Forecasting | Multi-year CAPEX/OPEX planning, budget vs actual commitments, approval workflows, variance tracking. |
| **6H** | Advanced Bulk Asset Import | Completion of the 18 previously deferred Stage-2 import fields documented in `docs/STAGE2_ASSET_IMPORT_BACKLOG.md`. |
| **6I** | Notifications, Integrations & Scheduled Automation | Event-driven alerts, scheduled report delivery, webhook/ERP integration hooks, automation reliability. |
| **6J** | Targeted Functional Verification Closure | Two targeted functional verification batches validating completed Wave 6 capabilities without duplicating Wave 8 full certification. |

---

## 3. Approved Implementation Sequence

1. **Batch 1 (Active):** 6A + 6B — Enterprise Master Data Normalization + Financial Accounting, Multi-Book Depreciation & Indian Income Tax.
2. **Batch 2:** 6C + 6H — Fixed Asset Lifecycle Enhancements + Advanced Bulk Asset Import (18 Stage-2 fields).
3. **Batch 3:** 6D + 6E — ITAM/SAM + EAM & Maintenance Management.
4. **Batch 4:** 6F + 6G — Procurement, Contracts, Warranties, Verification & Governance + Budgeting & CAPEX Planning.
5. **Batch 5:** 6I — Notifications, Integrations & Scheduled Automation.
6. **Closure:** 6J — Two Targeted Functional Verification Batches.

---

## 4. Architecture Preservation & Non-Negotiable Safeguards

- Preserve SQLite and Microsoft SQL Server dual-dialect provider abstraction (`IDatabaseProvider`) for every new migration and SQL query.
- Never mutate historical schema migration checksums (`2026.01.001` through `2026.11.012`). All schema extensions are strictly additive versioned migrations (`2026.12.001+`).
- Preserve existing administrator credentials, encryption keys, Secret Vault, four enterprise authentication providers, Installation & Recovery Console, Database Migration Centre, eight-palette theme engine, Executive Portfolio Rollup optimizations, and Inteva demo generator safeguards.
- Never reset operational databases (`data/inasset.db`) or regenerate demonstration data during development.
- Never delete legacy columns; preserve historical values and generate explicit exception reports for unmapped or ambiguous legacy text references instead of silently guessing.
- Never aggregate independent financial books (Statutory, Management, Income Tax) into a single combined portfolio valuation.
- Never present operational Income Tax block computations as statutory filing-ready ITR returns; disclose unsupported statutory scenarios explicitly.
- Enforce centralized deny-by-default RBAC (`server/rbac/routeAuthorizationRegistry.ts`), tenant `company_id`/`site_id` isolation, maker-checker separation, and parameterized queries on all endpoints.

---

## 5. Batch 1 (6A + 6B) Focused Source & Schema Gap Assessment

### 5.1 Wave 6A — Confirmed Existing vs. Gaps

| Area | Already Present (Reused) | Confirmed Gaps Addressed in Batch 1 |
|---|---|---|
| Organizational Structure | `companies`, `sites`, `employees`, `stockrooms`, `departments` (table has `parent_department_id`, read-only API) | Missing hierarchical physical `locations` (Building/Floor/Room/Zone/Physical), `cost_centers`, `profit_centers`; missing full CRUD, cycle checks, dependency-aware deactivation, and audit trails for `departments`. |
| Asset & Equipment Masters | `asset_categories` (has `parent_category_id`, `tax_block_id`), `asset_classes` (read-only API), `vendors`, `assets.parent_asset_id` | Missing `manufacturers`, `asset_brands`, `asset_models`, `units_of_measurement`, `asset_classifications` (Criticality & Condition); missing full CRUD + dependency checks for `asset_classes`; missing additive FK links on `assets` while preserving legacy text columns. |
| Financial Masters | `financial_books`, `income_tax_blocks` (read-only, non-company-scoped), `tax_block_mappings` | Missing `gl_accounts` (Chart of Accounts), `company_gl_mappings`, `asset_class_accounting_profiles`, `financial_calendars` & `financial_periods` (open/closed/reopened governance), `income_tax_rate_rules` (effective-dated Section 32 rates), and CRUD for company-scoped tax blocks/mappings. |
| Legacy Data Compatibility | Legacy text columns on `assets` (`current_location_text`, `manufacturer`, `model`, `condition_code`) | Missing safe exact-match legacy reference normalizer with durable `master_data_migration_exceptions` exception report for unmapped/ambiguous values. |
| Bulk Master Governance | CSV import/export for companies, sites, employees, categories, vendors | Missing bulk CSV import/export for newly normalized enterprise masters (`locations`, `cost_centers`, `profit_centers`, `gl_accounts`, `manufacturers`, `asset_models`). |

### 5.2 Wave 6B — Confirmed Existing vs. Gaps

| Area | Already Present (Reused) | Confirmed Gaps Addressed in Batch 1 |
|---|---|---|
| Multi-Book Profiles & Opening Balances | `financial_books`, `asset_financial_profiles`, `depreciationEngine.ts` (has logic for `openingAccumulatedDepreciation` & `openingBalanceAsOf`) | `asset_financial_profiles` lacked persisted opening-balance columns (`original_acquisition_cost`, `opening_accumulated_depreciation`, `opening_net_book_value`, `opening_balance_effective_date`, `historical_capitalization_date`, `remaining_useful_life_months`, `is_dep_applicable`, `expected_life_end_date`, `opening_balance_doc_ref`, `opening_balance_status`, approval fields); `valuationService.ts` did not hydrate them from DB; no maker-checker opening balance workflow. |
| Indian Income Tax Block Accounting | Live roll-forward in `GET /api/financials/tax-depreciation` (Section 32, 43(6)(c), 50) | Lacked durable company-specific FY opening WDV ledger (`income_tax_block_wdv_ledger`), effective-dated rate lookup (`income_tax_rate_rules`), authorized adjustments, exact `BigInt` arithmetic, and explicit statutory-scope disclaimers for unsupported regimes/scenarios. |
| Financial Transaction Controls | Year-end close maker-checker, snapshots, close-level GL posting batches (`yearCloseRoutes.ts`), disposal multi-book GL entries | Lacked CWIP accumulation & capitalization (`asset_cwip_projects`, `asset_cwip_costs`), component/additional capitalization, impairment & permitted reversal, policy-gated revaluation (`asset_financial_transactions`, `asset_financial_gl_entries`), `company_gl_mappings`-driven GL account lookup in posting batches, exact `BigInt` 4dp GL balancing, duplicate-posting idempotency keys, and financial period close lock enforcement on transactions. |
| Financial Reporting & Reconciliation | Depreciation summary, reconciliation-test, register/schedule CSV exports | Lacked single-book Fixed Asset Movement Schedule (gross/accumulated/NBV roll-forward), CWIP reconciliation, sub-ledger vs GL reconciliation, cost-centre & site-wise single-book financial analysis, and strict rejection of cross-book portfolio aggregation. |
