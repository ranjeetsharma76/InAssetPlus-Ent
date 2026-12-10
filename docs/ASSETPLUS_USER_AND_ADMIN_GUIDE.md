# AssetPlus Enterprise — Platform, Branding & Statutory Logic Guide

This instruction manual explains **how core AssetPlus Enterprise settings interact**, so administrators, finance controllers, and auditors understand the rules behind each screen without guesswork or configuration conflicts.

---

## 1. Branding, Logos & Appearance Hierarchy

AssetPlus manages visuals at **two organizational levels** plus an **optional personal user toggle**:

| Screen | Scope | Controls | Storage Table |
| :--- | :--- | :--- | :--- |
| **Administration → Appearance & Branding** *(Top card: Organization Default Appearance)* | **Entire Platform & Sign-In Screen** | • Sign-In page logo & organization name<br>• Fallback header branding when **All Companies** is selected<br>• Default color palette & Light / Dark / System mode<br>• **Allow Personal User Theme Overrides** lock toggle | `organization_appearance_settings` |
| **Administration → Appearance & Branding** *(Bottom card: Company-Specific Branding)* | **One Legal Entity** | • Optional Company color palette, default mode, `#RRGGBB` overrides & Time Zone<br>• **Company Logo** (or leave blank to inherit Organization Logo) | `company_branding_settings` + `companies.logo_url` |
| **Master Data → Legal Entities** *(Add/Edit Company → Entity Logo & Branding)* | **Same Company Logo** | • Convenience shortcut editing the **exact same `companies.logo_url`** alongside GSTIN, PAN, CIN & Tax Regime. Updating in either screen syncs both automatically. | `companies.logo_url` |

### Precedence Rules (Which Logo & Mode Wins?)
1. **Sign-In Page:** `Organization Logo` → `Primary Legal Entity Logo` → built-in fallback logo.
2. **In-App Top Header:**
   - **Single Company selected:** `Company Logo` (`companies.logo_url`) → falls back to `Organization Logo` if cleared/blank.
   - **All Companies selected:** `Organization Logo` & `Organization Display Name`.
3. **Active Theme Mode:**
   - If **Allow Personal User Theme Overrides** is **ON** *(default)*: User Header Toggle (`Moon`/`Sun`) or User Preferences overrides Company Default, which overrides Organization Default.
   - If **Allow Personal User Theme Overrides** is **OFF**: Header and user-menu toggles are hidden and all users strictly inherit Company / Organization theme defaults.
4. **Top Header Toggle Behavior:** Shows one icon representing the quick switch target (`Moon` when currently Light/System-Light, `Sun` when currently Dark). Full `Light` / `Dark` / `System` mode + 8 enterprise color palettes are inside **User Menu → Enterprise Appearance**.
5. **Allowed Logo Formats:** Safe PNG, JPEG, WebP, or GIF raster uploads (`< 1.4 MB`), local `/paths`, or `https://` URLs. SVG files and `javascript:`/`vbscript:` schemes are blocked across all endpoints.

---

## 2. Multi-Company, Multi-Site & Valuation Date Scoping

The three selectors in the top bar govern data across workspaces:
- **Operating Company:** Company-scoped roles see only authorized entities; Global Administrators can filter by one Legal Entity or inspect **All Companies** (financial and tax schedules still isolate ledgers per entity CIN/PAN).
- **Site / Plant:** Filters asset registers, maintenance, and operational views to one physical plant/branch.
- **As-Of Valuation Date:** Dynamically rolls forward (or backward to a historical FY close date such as `2025-03-31`) Book Depreciation, Accumulated Depreciation, NBV, and Income Tax Block WDV without altering persisted records.

---

## 3. Physical Verification Campaigns & Floor Audits

Located under **Operations → Physical Verification**:
- **Campaign Scope Modes:** When clicking **Launch New Campaign**, choose:
  - **All Sites:** Audits every non-disposed asset across the Legal Entity.
  - **1 Specific Site:** Targets one plant/branch (`site_id`).
  - **Select Multiple Sites:** Audits a selected subset of facilities.
  - Combine with **Asset Domain** (`ALL` / `ITAM` / `EAM`) and **Category Filter**; the modal previews exact **Estimated Scoped Assets** before launch.
- **Rapid Scan & Camera Verification:** In **QR Scanner & Audit Console**, enable **Rapid Scan Mode** so pressing `Enter` on a barcode gun immediately confirms & logs the scan and keeps focus ready for the next tag, or open the **Camera Scanner** (browser `BarcodeDetector`).
- **CARO 2020 Clause 3(i) Materiality & Closure:** Any active asset discrepancy highlights class-wise materiality (`>= 10%` gross value breach alert). Campaigns with pending assets or open discrepancies must close via formal **Governance Sign-Off**, not the quick status toggle.

---

## 4. Finance Exports: Which File to Download?

| Export Button | Found In | Contents & Best Use |
| :--- | :--- | :--- |
| **Export Register (CSV)** | Finance Overview → *Export Register* | 17-column raw valuation ledger of active assets for the active Financial Book (ERP/Tally/Power BI import). |
| **Export Register (Excel .xlsx)** | Finance Overview → *Export Register* | Exact same 17-column ledger formatted as an auto-sized `.xlsx` sheet. |
| **Statutory Audit Pack (.xlsx)** | Finance Overview & Income Tax (Sec 32) | **5-sheet auditor workbook:** (1) Schedule III PPE, (2) IT Act Sec 32 & 50, (3) CWIP Ageing Sch III, (4) CARO 2020 Clause 3(i), (5) GST Sec 18(6) Disposals. |
| **Book Schedule (.xlsx)** | Book Schedules | Full book depreciation schedule for the selected Financial Book (`CORPORATE`, `IFRS`, `MANAGEMENT`, etc.). |
| **Export Full 3CD Proof CSV** | Income Tax (Sec 32) | Asset-level working papers showing Date Put To Use, `< 180` vs `>= 180` day rules, Sec `32(1)(iia)`, Tax WDV, Book NBV, and Deferred Tax impact. |

---

## 5. Multi-Book Financial Accounting & Indian Statutory Controls

- **Book vs. Tax Separation:** Companies Act accounting policy changes (SLM/WDV, residual values, shift mode, useful life) never mutate Income Tax Act Section 43(1) cost basis or Section 32/50 block WDV.
- **Indian Companies Act (Schedule II & III):**
  - `DAILY_PRORATA` mid-month addition/disposal proration, `SINGLE` / `DOUBLE` (1.5×) / `TRIPLE` (2.0×) / `NESD` shift depreciation, `> 5%` residual technical justification (`residual_justification`), and Schedule III CWIP ageing buckets (`<1yr`, `1–2yr`, `2–3yr`, `>3yr`, Temporarily Suspended vs. In Progress).
- **Indian Income Tax Act (Sec 32, 43(6), 50, 115BAA/115BAB):**
  - Corporate Tax Regime (`115BAA` 25.17%, `115BAB` 17.16%, Normal 27.82% / 34.94%) configured in **Legal Entities** controls Ind AS 12 / AS 22 Deferred Tax calculation and automatically disables Section `32(1)(iia)` Additional Depreciation under concessional regimes (`115BAA` / `115BAB`).
- **CGST Act Sec 18(6) & Rule 44(6):** Capital goods disposals compute `max(Output GST on proceeds, Remaining ITC Reversal at 5% per quarter over 60 months)` automatically and persist GST liability snapshots in `asset_disposals`.
- **Period & Terminal Locks:** Once a Financial Year Close is `APPROVED`, capitalizations, cost/date edits, and disposals within that period are blocked unless reopened by Finance. Disposed/retired assets cannot be assigned custody or silently reactivated.

---

## 6. RBAC, Password Rotation & Security Hygiene

- **Scoped Delegation & Ceilings:** Administrators can only manage users and roles strictly below or within their own hierarchy rank and authorized Company/Site boundaries. Unassigned accounts and Global Administrators are protected.
- **Password Governance:**
  - New/reset accounts can require **Force password change on next login** (`must_change_password`).
  - Signed-in users change passwords via **User Menu → Change Password** (revoking prior sessions).
  - Locked-out users submit an anti-enumeration **Forgot password?** request on the Sign-In screen, surfacing a **Reset Requested** badge to authorized admins in **Users & Access**.
