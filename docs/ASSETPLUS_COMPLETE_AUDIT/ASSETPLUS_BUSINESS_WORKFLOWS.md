# AssetPlus Enterprise Edition — Business Workflows Audit

**Audit Date:** 2026-11-26  
**Methodology:** End-to-end code trace (UI -> API -> Middleware -> Service/Engine -> Database Transaction) plus live isolated HTTP verification on the multi-company demo dataset.

---

## Core End-to-End Workflows Evaluated

### 1. Asset Onboarding & Capitalization (`POST /api/assets` & `/api/assets/import-csv`)
- **Flow:** UI (`AssetFormModal` / `BulkAssetImportModal`) -> `assetRoutes.ts` -> transactional `asset_number_sequences` allocation -> `assets` insert -> `asset_financial_profiles` revision-1 insert -> optional `itam_hardware_profiles` / `eam_asset_profiles` -> `audit_logs`.
- **Verification:** Passed in isolated E2E test (`POST /api/assets` created EAM asset cleanly).
- **Gaps:** No multi-step approval workflow prior to capitalization; bulk import does not yet support normalized cost-center or GL account columns.

### 2. Custody Lifecycle (`ISSUE`, `TRANSFER`, `RETURN`, `ACKNOWLEDGE`) & Movement
- **Flow:** `CustodyModal` -> `POST /api/assets/:id/custody` / `POST /api/assets/:id/movement` -> updates `assets.assigned_employee_id`, `assets.status` (`IN_USE` / `IN_STOCK` / `IN_REPAIR`), inserts `asset_custody_events`, `asset_movement_history`, and `transfer_notification_logs`.
- **Verification:** 45 custody events, 20 movements, and 15 notification logs populated and read cleanly; portal acknowledgement endpoint allowed for `Viewer` self-service.
- **Gaps:** `transfer_notification_logs` simulates email delivery (`sent_status='DELIVERED'`); no real SMTP/notification provider is integrated yet.

### 3. Statutory & Income Tax Depreciation (`depreciationEngine.ts`, `financialRoutes.ts`)
- **Flow:** Financial UI -> `GET /api/financials/asset/:id/calculation` & `GET /api/financials/depreciation-summary` -> single authoritative `computeDepreciation()` / `computeSegmentedDepreciation()` engine enforcing `AwayFromZero` minor-unit rounding and residual floor.
- **Verification:** Accounting invariant `accumulatedDepreciation + netBookValue === depreciableCost` verified exact (`< 0.02` tolerance, exact to `0.00`) on live isolated API response; Income Tax Sec 32 block endpoint verified (`200`).
- **Gaps:** Multi-book parallel profiles per asset blocked by `UNIQUE(asset_id, profile_revision)` schema constraint; Income Tax opening WDV uses simplified initial baseline in `financialRoutes.ts:663`.

### 4. Financial Year Close (Maker-Checker Statutory Lock)
- **Flow:** Finance Maker prepares `DRAFT` close -> optional `financial_adjustments` -> `POST /api/closes/:id/submit` (`DRAFT` -> `SUBMITTED`) -> independent Finance Checker or Administrator executes `POST /api/closes/:id/approve` -> generates immutable SHA-256 `financial_close_snapshots`, `financial_close_events`, and balanced `posting_batches` / `posting_batch_lines`.
- **Verification:** Empirically verified on isolated copy:
  - `demo.accountant` (Maker) submitted FY 2025-26 close (`200`).
  - `demo.accountant` self-approval rejected with `403 CRITICAL MAKER-CHECKER VIOLATION`.
  - `demo.approver` (independent Checker) approved close cleanly (`200`).
- **Gaps:** No ERP/GL export connector (SAP/Tally/Oracle) beyond CSV/Excel export of posting batches.

### 5. Asset Disposal & Employee IT Buyback
- **Flow:** Buyback eligibility (`/api/buyback/eligible-assets`) & valuation (`/api/buyback/evaluate/:assetId`, 5–6 yrs @ 7.5%, >6 yrs @ 5.0%) -> application states (`SUBMITTED` -> `APPROVED_BY_HR` -> `PAYMENT_RECEIVED` -> `IT_CLEARED` -> `DISPOSED`) -> `POST /api/buyback/retire` / `POST /api/disposals` -> marks asset `DISPOSED`, clears custodian, records realized gain/loss in `asset_disposals`.
- **Verification:** All buyback read/eval/policy/history endpoints and disposal register verified (`200`); 18 approved disposals & 10 buyback applications reconcile mathematically.
- **Gaps:** No dedicated HR user role or automated payment gateway reconciliation; HR approval relies on Finance/AssetManager/Admin action.

### 6. ITAM Software Licensing & Lifecycle Workflows
- **Flow:** `ItamSoftwareTab` -> `itamRoutes.ts` -> seat tracking (`allocated_seats` vs `total_seats`), idle seat `RECLAIM_CANDIDATE` -> `POST /api/itam/allocations/:id/reclaim` -> updates seat counts & compliance status; onboarding/offboarding checklists via `/api/itam/workflows`.
- **Verification:** All ITAM endpoints verified (`200`) with 30 licenses, 60 allocations, 18 incidents, and 10 workflows.
- **Gaps:** No automated MDM/EDR discovery connector (Intune/Jamf/SCCM); discovery fields (`last_discovery_at`, `compliance_status`) rely on manual or API updates.

### 7. EAM Preventive Maintenance, Meters & MRO Spare Parts
- **Flow:** `EamWorkspace` -> `eamRoutes.ts` -> asset hierarchy (`parent_asset_id`), meter logs (`eam_meter_readings`), work orders (`OPEN` -> `DISPATCHED` -> `IN_PROGRESS` -> `COMPLETED` -> `CLOSED`), spare-part consumption (`POST /api/eam/work-orders/:id/consume-part`) deducting `eam_spare_parts.quantity_on_hand`.
- **Verification:** All EAM endpoints verified (`200`) across 100 EAM assets, 50 work orders, 20 spare parts, 40 meter logs, and 6 RMA/recall cases.
- **Gaps:** No automatic PM work-order auto-generation job triggered from `next_pm_due_date` or meter thresholds (currently alerts surface due PMs, but work orders are created manually).

### 8. Physical Verification Campaigns & Employee Self-Attestation
- **Flow:** Create policy & campaign -> snapshot scoped assets into `verification_campaign_assets` -> field QR/barcode scans (`physical_verifications`) or employee portal self-confirmation (`POST /api/verification/self-confirm`) -> flag & resolve `verification_discrepancies` -> close campaign.
- **Verification:** Verified as `demo.verifier` and `demo.employee` (`200`).
- **Gaps:** Mobile offline-first scanning/PWA sync is not implemented (requires live network connectivity).

### 9. Secure Installation Provisioning & Recovery (Phase 5A)
- **Flow:** Host supplies short-lived setup/recovery token -> `/api/provisioning/setup/session` -> `/api/provisioning/setup/complete` (15-char admin policy) -> transitions `installation-state.json` to `PROVISIONED` -> unlocks business APIs & schedulers. Missing DB / locked vault triggers `RECOVERY_REQUIRED_*` fail-closed state.
- **Verification:** 6/6 automated tests passing (`phase5aProvisioning.test.ts`).
- **Gaps:** Frontend Setup Wizard & Recovery Console UI pending Phase 5B.
