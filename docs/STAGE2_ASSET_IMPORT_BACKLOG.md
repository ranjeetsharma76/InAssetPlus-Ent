# AssetPlus Enterprise Edition — Stage-2 Bulk Asset Import Backlog

**Date:** 25 November 2026 (Completed 7 December 2026)  
**Status:** DELIVERED in Wave 6 Batch 2 (Wave 6H — Dual-Dialect Migration `2026.12.002`)  
**Authoritative Reference:** `server/assetImportService.ts`, `server/routes/assetRoutes.ts`, `server/routes/assetLifecycleRoutes.ts`, `server/wave6Batch2.test.ts`

---

## Purpose

During Phase 3 Recovery (Checkpoint 2), bulk asset import (`server/assetImportService.ts`) was aligned strictly to the active SQLite and Microsoft SQL Server database schema (`assets`, `asset_financial_profiles`, `asset_custody_events`, `asset_number_sequences`, `audit_logs`) so that import preview and execution never silently discard submitted spreadsheet values or reference non-existent tables/columns.

This backlog preserves every planned Stage-2 bulk asset import requirement, target schema addition, validation contract, and current interim behavior so these enterprise capabilities are delivered cleanly in a future versioned schema migration (both SQLite and MSSQL) without losing functional scope.

---

## 1. Unsupported Fields & Deferred Schema Additions

| # | Import Column / Alias | Target Table & Column(s) | Current Interim Behavior (`server/assetImportService.ts`) | Stage-2 Requirement & Validation Notes |
|---|---|---|---|---|
| 1 | `CustomerAssetNo` | `assets.customer_asset_number` (TEXT/NVARCHAR, indexed per `company_id`) | Explicitly rejected during preview/import with structured row error (`field: 'CustomerAssetNo'`). | Persist customer/legacy ERP asset identifier; enforce optional uniqueness per company and include in search/duplicate checks. |
| 2 | `BarcodeOption = CUSTOMER_ASSET_NO` | `assets.barcode_option`, `assets.customer_asset_number` | Explicitly rejected (`field: 'BarcodeOption'`). `ASSET_CODE` and `MANUAL` barcode options are supported via `assets.asset_tag`. | Allow barcode generation mode selection (`ASSET_CODE`, `CUSTOMER_ASSET_NO`, `MANUAL`) and bind tag output to `customer_asset_number`. |
| 3 | `MainLocation`, `SubLocation`, `PhyLocation` (Structured Hierarchy) | `locations` master table (`id`, `company_id`, `site_id`, `parent_location_id`, `level_type`, `name`) + `assets.location_id` FK | Accepted as text and concatenated into `assets.current_location_text` (no data loss, but non-relational). | Introduce hierarchical `locations` table (Main → Sub → Physical) with site scoping, optional auto-create/resolve policy, and FK on `assets.location_id`. |
| 4 | `CostCenter` | `cost_centers` master table (`id`, `company_id`, `code`, `name`) + `assets.cost_center_id` FK | Explicitly rejected (`field: 'CostCenter'`). | Validate against company-scoped `cost_centers` master data; support depreciation expense allocation and GL export by cost center. |
| 5 | `GLAccount` | `gl_accounts` master table + `gl_account_mappings` + `assets.gl_account_id` FK | Explicitly rejected (`field: 'GLAccount'`). | Validate against company chart of accounts; integrate with monthly/year-end GL close journal entries. |
| 6 | `PODate` | `assets.po_date` (DATE/TEXT) | Parsed and date-validated, then explicitly rejected (`field: 'PODate'`) because column is absent. Note: `po_number` IS already persisted. | Persist procurement order date alongside `po_number`; enforce `po_date <= received_date / acquisition_date` warning/validation. |
| 7 | `ReceivedDate` | `assets.received_date` (DATE/TEXT) | Parsed and date-validated, then explicitly rejected (`field: 'ReceivedDate'`). | Track physical receipt / GRN date separately from `acquisition_date` and `capitalization_date`. |
| 8 | `BillNo` / `InvoiceNo` | `assets.invoice_number` (TEXT/NVARCHAR) | Explicitly rejected (`field: 'BillNo'`). | Persist vendor invoice/bill reference for AP reconciliation and audit trails. |
| 9 | `BillDate` / `InvoiceDate` | `assets.invoice_date` (DATE/TEXT) | Parsed and date-validated, then explicitly rejected (`field: 'BillDate'`). | Persist invoice date for capitalization cutoff validation and statutory audit schedules. |
| 10 | `Quantity > 1` | `assets.quantity` (INT) + `asset_quantity_movements` ledger table | Quantity `1` is accepted; `Quantity > 1` is explicitly rejected (`field: 'Quantity'`). Also rejects `Quantity > 1` combined with `SerialNumber`. | Support bulk non-serialized assets (furniture, tooling, peripherals) with quantity split, partial transfer, and partial disposal movements. |
| 11 | `Capacity` | `assets.capacity_value` (TEXT/DECIMAL), `assets.capacity_unit` (TEXT/NVARCHAR) | Parsed into value + unit, then explicitly rejected (`field: 'Capacity'`). | Persist technical capacity ratings (e.g., `500 kVA`, `400 T`, `16 GB`) for EAM/ITAM engineering specs. |
| 12 | `YearOfManufacture` | `assets.year_of_manufacture` (INT, range `1950..currentYear+1`) | Range-validated, then explicitly rejected (`field: 'YearOfManufacture'`). | Persist equipment manufacturing year for EAM lifecycle, warranty, and replacement planning. |
| 13 | `IsDepApplicable = No` on Capitalized Assets | `asset_financial_profiles.is_dep_applicable` (BOOLEAN/BIT/INT) | Explicitly rejected when `CapitalizationType = CAPITALIZED` and `IsDepApplicable = No` (recommends `AcquisitionType = Expensed` for OPEX items). | Support non-depreciable capitalized assets (e.g., freehold land, artworks, CWIP-pending-commissioning) in both Book and Tax ledgers. |
| 14 | `AccumulatedDepreciation` (Opening Balance) | `asset_financial_profiles.opening_accumulated_depreciation` (DECIMAL/REAL) | Validated against depreciable base (`cost - salvage`), then explicitly rejected when `> 0` (`field: 'AccumulatedDepreciation'`). | Support mid-life fixed asset register migration from legacy ERP systems without recalculating historical pre-cutover periods. |
| 15 | `OpeningBalanceAsOf` | `asset_financial_profiles.opening_balance_as_of` (DATE/TEXT) | Date-validated (with FY cutoff default logic already drafted), then explicitly rejected (`field: 'OpeningBalanceAsOf'`). | Anchor depreciation engine calculations to begin prospectively after the migrated opening balance cutover date. |
| 16 | `TaxOpeningWDV` | `asset_financial_profiles.tax_opening_wdv` (DECIMAL/REAL) | Numeric-validated, then explicitly rejected (`field: 'TaxOpeningWDV'`). | Support statutory tax block opening WDV migration independent of book accounting WDV. |
| 17 | `ExpectedLifeEndDate` | `asset_financial_profiles.expected_life_end_date` (DATE/TEXT) | Date-validated (with helper `calculateExpectedLifeEndDate`), then explicitly rejected when explicitly supplied (`field: 'Expected life end date'`). | Persist explicit expected useful-life end date overrides where statutory/contractual end dates differ from standard month math. |
| 18 | Import Batch Governance Ledger | `asset_import_batches` + `asset_import_batch_rows` tables | Import execution currently logs a summary entry in `audit_logs` within the atomic transaction; no dedicated batch history/re-download table exists. | Persist batch metadata (filename, SHA-256 hash, actor, company, counts, status, row-level outcomes) for compliance auditing and rollback diagnostics. |

---

## 2. Implementation Prerequisites for Stage-2 Delivery

When Stage-2 bulk asset import is scheduled for implementation:
1. Author a new **versioned schema migration** (e.g. `2026.12.001`) in `server/database/versionedMigrations.ts` with parity DDL for **both SQLite and Microsoft SQL Server** — never mutate previously applied migration checksums (`2026.01.001`, `2026.11.002`, `2026.11.003`).
2. Update `server/depreciationEngine.ts` and `server/valuationService.ts` to honor `is_dep_applicable`, `opening_accumulated_depreciation`, `opening_balance_as_of`, and `tax_opening_wdv` deterministically with full unit and parity tests.
3. Update `server/assetImportService.ts` to replace the Section 5b rejection checks with parameterized persistence across both SQLite and MSSQL via `IDatabaseProvider`.
4. Add Master Data CRUD routes and UI management screens for `locations`, `cost_centers`, and `gl_accounts`, strictly tenant-scoped by `company_id`.
