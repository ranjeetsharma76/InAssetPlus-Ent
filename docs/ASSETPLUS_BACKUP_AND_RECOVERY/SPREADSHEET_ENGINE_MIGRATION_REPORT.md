# AssetPlus Enterprise Edition — Spreadsheet Engine Migration & Hardening Report (`DEF-04`)

**Application:** AssetPlus Enterprise Edition (Standalone)  
**Date:** 2026-11-27  
**Defect Reference:** `DEF-04` (P1 — Closed)

---

## 1. Migration Overview

The unmaintained `xlsx@0.18.5` (SheetJS) package with unpatched high-severity prototype pollution and regular-expression denial-of-service advisories has been completely removed from `package.json`, `package-lock.json` / `bun.lock`, `server/`, and `src/`, and replaced with `exceljs`.

### Static Removal Verification
- `grep -rn "from 'xlsx'\|require('xlsx')\|\"xlsx\"" package.json server/ src/`: **0 matches** (`ZERO_XLSX_REFS`).
- Dependency audit (`bun audit`): **0 High / 0 Critical advisories**. One moderate transitive advisory remains upstream (`exceljs > uuid@8.3.2`, `GHSA-w5hq-g745-h8pq`, audit exit code `1`) — tracked under dependency hygiene in `UPDATED_DEFECT_STATUS_REGISTER.md`.

---

## 2. Targeted Hardening Implemented

### `server/assetImportService.ts`
1. **Cell Value Normalization (`extractExcelCellValue`):**
   - Preserves leading zeros on text identifiers (e.g., `'001234'`, `'00009876'`).
   - Preserves decimal numeric precision (`1234567.89`, `-450.25`) and normalizes ISO/Excel UTC dates (`2025-04-15`).
   - Extracts cached numeric/string values from formula cells (`{ formula, result }`).
   - Hardened formula-without-cached-result (`{ formula }` / `{ sharedFormula }`) and Excel error cells (`{ error: '#DIV/0!' }`) to return `''` rather than stringifying to `"[object Object]"`.
2. **Pre-Decompression OOXML ZIP Bomb Guard (`validateOoxmlZipDecompressionLimits`):**
   - Inspects ZIP End of Central Directory (EOCD) and Central Directory entries in pure Node.js **before** passing the buffer to `wb.xlsx.load(buffer)`.
   - Rejects archives with `> 500` entries, `> 50 MB` total uncompressed XML, `> 100:1` compression ratio (for payloads exceeding `5 MB` uncompressed), ZIP64 overflow sentinels, or path traversal entries.
3. **File Format & Size Guards:**
   - Enforces maximum upload size (`MAX_SPREADSHEET_BYTES`) and explicitly rejects legacy binary `.xls` OLE2 workbooks with actionable guidance to re-save as `.xlsx` or `.csv`.

### `server/utils/exportHelpers.ts`
- Formula injection neutralization on both CSV (`escapeCsv`) and ExcelJS (`buildExcelWorkbookBuffer`) outputs: prefixes leading `=`, `+`, `@`, `\t`, `\r` (and non-numeric `-` formulas) with `'`, while preserving legitimate negative decimal numbers (`-125.5`, `'-99.95'`).
- Sets `X-Content-Type-Options: nosniff` and sanitized `Content-Disposition: attachment` headers on all `.xlsx` downloads.

---

## 3. Acceptance Validation Evidence (`server/wave1b1cClosureAcceptance.test.ts` Test 3 & `server/wave1b1Remediation.test.ts` Test 5)

| Validation Area | Result | Evidence |
|---|---|---|
| Column ordering & header preservation | **PASS** | Exact 9-column round-trip verified |
| Leading zeros in string IDs (`001234`, `00009876`) | **PASS** | Preserved intact through `exceljs` write & parse |
| Dates, decimal precision, negative values | **PASS** | `2025-04-15`, `1234567.89`, `-450.25` exact |
| Formulas with cached result vs without cached result vs `#DIV/0!` | **PASS** | Cached `1234117.64` extracted; uncached & error return `''` |
| Formula injection neutralization (`=CMD`, `+1+1`, `@SUM`) | **PASS** | Neutralized with leading `'` in both `.xlsx` and CSV; `-125.5` preserved |
| Synthetic 120 MB ZIP bomb rejection | **PASS** | Rejected pre-decompression (`decompressed XML size limit`) |
| Legacy `.xls` OLE2 rejection | **PASS** | Rejected cleanly (`wave1b1Remediation.test.ts` Test 5) |
| Large dataset benchmark (5,000 rows write + parse) | **PASS** | Completed end-to-end in `< 1.2s` (all 5,000 rows, exact `000001`..`005000`, `16248.75`) |
| Stage-2 asset import backlog preservation | **PASS** | `docs/STAGE2_ASSET_IMPORT_BACKLOG.md` intact; `AccumulatedDepreciation`, `OpeningBalanceAsOf`, `TaxOpeningWDV` remain explicitly flagged/rejected by `evaluateAssetImportRows` |
| All 14 HTTP `.xlsx` export endpoints | **PASS** | All 14 endpoints return HTTP `200`, `X-Content-Type-Options: nosniff`, valid `PK` ZIP header, and parseable ExcelJS workbooks (`/api/assets/export.xlsx`, `/api/master/{employees,sites,categories,vendors,companies}/export.xlsx`, `/api/financials/export-register.xlsx` [Stat + Tax books], `/api/disposals/export.xlsx`, `/api/reports/export.xlsx`, `/api/reports/audit-pack/export.xlsx`, `/api/alerts/unified/export.xlsx`, `/api/catalog/export.xlsx`, `/api/reports/verification/compliance-summary/export.xlsx`) |
