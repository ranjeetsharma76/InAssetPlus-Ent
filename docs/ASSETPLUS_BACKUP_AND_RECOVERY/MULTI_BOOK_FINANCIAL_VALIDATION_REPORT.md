# AssetPlus Enterprise Edition — Multi-Book Financial Integrity Validation Report (`DEF-06`)

**Application:** AssetPlus Enterprise Edition (Standalone)  
**Date:** 2026-11-27  
**Defect Reference:** `DEF-06` (P1 — Closed for Schema + Core Multi-Book Backend Workflows; Remaining Single-Book Extensions Documented)

---

## 1. Root Cause & What Was Fixed

### A. Schema Migration (`2026.11.005`)
- Prior to `2026.11.005`, `asset_financial_profiles` enforced `UNIQUE(asset_id, profile_revision)`, making it impossible for a single asset to hold independent revision `1` profiles across multiple financial books (e.g., `STATUTORY` Book 1 + `INCOME_TAX` Book 2).
- Migration `2026.11.005` rebuilds the uniqueness constraint to `UNIQUE(asset_id, financial_book_id, profile_revision)` while preserving all existing profile IDs, child foreign-key references (`financial_adjustments`, `financial_close_snapshots`), and historical migration checksums (`2026.01.001`–`2026.11.004`).

### B. Runtime Multi-Book Bugs Discovered & Fixed During Closure Validation
Focused multi-book testing uncovered **four real runtime defects** that schema migration alone did not fix — all four were remediated and verified:
1. **Cross-Book Valuation Blending (`server/valuationService.ts`):** `loadValuationContextForAssetsAsync()` and `resolveAssetValuationAsOf()` previously merged profiles and adjustments from ALL `financial_book_id`s for an asset into one segmented depreciation timeline. Fixed by adding explicit `financialBookId?: number | null` scoping (or deterministic selection of the asset's lowest/primary `financial_book_id` when omitted).
2. **Cartesian Row Duplication Across Register/Summary/Report Queries:** Multiple SQL queries joined `asset_financial_profiles p ON p.asset_id = a.id AND p.profile_revision = (SELECT MAX(profile_revision) FROM asset_financial_profiles WHERE asset_id = a.id)`. When an asset had Revision 1 in both Book 1 and Book 2, every such query doubled the asset row and inflated gross cost totals! Fixed across `assetRoutes.ts`, `financialRoutes.ts`, `disposalBuybackRoutes.ts`, `reportGovernanceService.ts`, `alertEngine.ts`, and `budgetRoutes.ts` by introducing the ANSI-compatible `PRIMARY_BOOK_PROFILE_JOIN_SQL` helper (SQLite + Microsoft SQL Server compatible).
3. **Missing Book Scoping on Financial Profile, Summary & Export APIs (`server/routes/financialRoutes.ts`):** Added validated `financial_book_id` support (with `403` fail-closed rejection on cross-company book IDs) to `GET /api/financials/asset/:id/calculation`, `PUT /api/financials/asset/:id/profile` (including scoping `MAX(profile_revision)`, `MAX(effective_from)`, and BOTH period-lock checks strictly to `financial_book_id`), `GET /api/financials/depreciation-summary`, and `GET /api/financials/export-register.*`.
4. **Hardcoded `financial_book_id = 1` & Cross-Book Adjustment Leakage in Year-Close (`server/routes/yearCloseRoutes.ts`):** `POST /api/closes` previously hardcoded `financial_book_id = 1` and checked active close uniqueness without `financial_book_id`, blocking independent FY closes for Book 2! Additionally, `approve` did not isolate `financial_adjustments` by `financial_book_id`, and `POST /api/closes/:id/adjustments` fell back to another book's profile if absent. All three were fixed with full backwards compatibility for legacy fixtures (`closeIntegrity.test.ts` 15/15 passing).

---

## 2. Verified Multi-Book Capabilities (`wave1b1cClosureAcceptance.test.ts` Tests 1–2)

| Capability | Status | Evidence |
|---|---|---|
| Isolated pre-`2026.11.005` DB upgrade preserving data, child FKs, and `2026.01.001`–`2026.11.004` checksums | **VERIFIED** | Test 1 (rejects Book 2 Rev 1 before upgrade; preserves profile + child `financial_adjustments` FK + checksums; rejects dup Book 1 Rev 1 and accepts Book 2 Rev 1 after upgrade) |
| Zero row duplication on `/api/assets` and `/api/financials/depreciation-summary` when an asset has 2 books | **VERIFIED** | Test 2A (`totalAssets = 2`, `grossAcquisitionCost = 420,000` with zero inflation) |
| Distinct per-book depreciation calculations (`STATUTORY` SLM vs `INCOME_TAX` WDV 40%) for the SAME asset | **VERIFIED** | Test 2B (SLM `20,166.63` vs WDV `> 30,000`, distinct NBVs) |
| Cross-company `financial_book_id` access blocked (`HTTP 403`) | **VERIFIED** | Test 2C (tested on calculation & summary endpoints) |
| Independent per-book profile revision numbering (`PUT /api/financials/asset/:id/profile`) | **VERIFIED** | Test 2D (Book 2 increments to Rev 2 while Book 1 remains Rev 1) |
| Independent same-FY year closes, book-isolated adjustments, snapshots, balanced GL batches & period locks | **VERIFIED** | Test 2E (FY `2025-26` closed independently for Book 1 & Book 2; Book 1 `-5,000` approved adjustment stays strictly in Book 1 snapshot while Book 2 snapshot has `0` adjustment; independent balanced debit=credit GL batches; Book 1 period lock blocks backdating into FY `2025-26`) |
| Backwards compatibility with all existing financial regression suites | **VERIFIED** | `depreciationEngine.segmented` (13/13), `valuationService` (10/10), `profileRevisionApi` (13/13), `consumerIntegration` (7/7), `closeIntegrity` (15/15) |

---

## 3. Honest Documentation of Remaining Single-Book Workflows (Out of Wave 1C Scope)

To prevent ambiguity between database/API support and end-to-end UI/specialty workflows, the following areas remain intentionally single-book (primary `STATUTORY` book) and are tracked as future P2 enhancements:

1. **Disposals Ledger (`asset_disposals` & `server/routes/disposalBuybackRoutes.ts`):** The `asset_disposals` schema table has no `financial_book_id` column and records a single disposal NBV and gain/loss computed against the asset's primary `STATUTORY` book.
2. **Indian Income Tax Act Block Depreciation Report (`GET /api/financials/tax-depreciation`):** Computes statutory Indian Income Tax block-of-assets WDV from `income_tax_blocks` + primary statutory asset acquisition basis rather than per-asset `INCOME_TAX` book profiles in `asset_financial_profiles`.
3. **Frontend Multi-Book Selector UI (`src/pages/DepreciationView.tsx`, `src/pages/AssetsView.tsx`, `src/pages/FinancialYearCloseView.tsx`):** Backend APIs now accept and validate `financial_book_id`, but the frontend UI currently renders the default/primary book without an interactive book switcher dropdown.
