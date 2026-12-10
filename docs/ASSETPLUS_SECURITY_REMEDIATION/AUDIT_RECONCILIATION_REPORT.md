# AssetPlus Enterprise Edition — Audit Discrepancy Reconciliation Report

**Reconciliation Date:** 2026-11-27  
**Baseline Audited:** Historical audit package `docs/ASSETPLUS_COMPLETE_AUDIT/` (2026-11-26)  
**Method:** Focused source-code, file-content, and read-only runtime verification (without repeating the full application audit).

---

## 1. Discrepancy A — Feature Status Classification (`33/10/5` vs `36/8/4`)

### Finding
An exact programmatic count of the 48 rows (`F-01` through `F-48`) in `docs/ASSETPLUS_COMPLETE_AUDIT/ASSETPLUS_FEATURE_STATUS_MATRIX.md` confirms the independent review's finding:

| Matrix Label in `ASSETPLUS_FEATURE_STATUS_MATRIX.md` | Exact Row Count | Rolled-up Category |
| :--- | :---: | :--- |
| `**Working**` | **36** | Working (`36 / 48`) |
| `**Partial (Defect)**` | 4 | Partial (`8 / 48`) |
| `**Partial**` | 2 | Partial |
| `**Partial (Schema Limit)**` | 1 | Partial |
| `**Partial (Security Defect)**` | 1 | Partial |
| `**Missing**` | 3 | Missing / Blocked (`4 / 48`) |
| `**Infrastructure-Blocked**` | 1 | Missing / Blocked |
| **Total Enumerated Capabilities** | **48** | **36 Working / 8 Partial / 4 Missing or Blocked** |

**Root Cause of Discrepancy:** The executive rollup bullets in `ASSETPLUS_EXECUTIVE_STATUS.md` and the header of `ASSETPLUS_FEATURE_STATUS_MATRIX.md` cited `33 / 10 / 5` by mentally downgrading three `**Working**` rows (e.g., `F-30` simplified tax baseline, `F-40` `xlsx` CVE caveat, and synthetic email notifications) without updating the row-level table labels.

### Reconciled Evidence-Depth Classification (`N = 48`)
Rather than adopting an inflated percentage (`75.0%` or `68.8%`), the 48 capabilities are classified by actual verification evidence depth (as of baseline before Wave 1A fixes):

| Evidence Classification | Count | Capabilities (`F-IDs`) |
| :--- | :---: | :--- |
| **Runtime-Verified (Automated Tests + Isolated Live HTTP API)** | **16** | `F-01`, `F-02`, `F-06`, `F-07`, `F-10`, `F-11`, `F-15`, `F-28`, `F-31`, `F-33`, `F-34`, `F-36`, `F-39`, `F-43`, `F-44`, `F-46` |
| **API-Only Runtime Verification (Read/GET `200` on Isolated Demo DB)** | **16** | `F-13`, `F-17`, `F-18`, `F-19`, `F-20`, `F-21`, `F-22`, `F-23`, `F-24`, `F-25`, `F-26`, `F-27`, `F-32`, `F-35`, `F-37`, `F-38` |
| **Static Source Verification Only (No Live Runtime Test Executed)** | **2** | `F-16` (Bulk CSV asset import), `F-41` (Audit log chain & emergency maintenance mode) |
| **UI-Only Implementation** | **0** | None (every implemented UI view is backed by Express API routes) |
| **Partially Implemented / Working with Known Security or Functional Caveats** | **10** | `F-03` (Lockout unenforced — Wave 1A), `F-04` (Session timeout ignored — Wave 1A), `F-08` (4 native roles only), `F-09` (ITAM/EAM `operations` bleed — Wave 1A), `F-29` (Multi-book unique constraint), `F-30` (Tax block simplified opening WDV), `F-40` (Reports working but `xlsx` 2 HIGH CVEs), `F-42` (Active sessions exposes raw token — Wave 1A), `F-45` (`.tar.gz` backup restore fails silently), `F-48` (Branding & dark-mode parity) |
| **Missing Functionality** | **3** | `F-05` (Enterprise SSO/IdP live auth), `F-12` (Phase 5B Setup/Recovery React UI), `F-14` (Normalized `locations`/`cost_centers`/`gl_accounts` tables) |
| **Infrastructure-Blocked Functionality** | **1** | `F-47` (Live Microsoft SQL Server execution & migration cutover — no SQL Server host in container) |

*Exact Arithmetic Check:* `16` (Runtime-verified full) + `16` (API-only GET verified: `F-13, F-17..F-27, F-32, F-35, F-37, F-38`) + `2` (Static-only: `F-16, F-41`) + `0` (UI-only) + `10` (Partial/Caveated) + `3` (Missing) + `1` (Infra-blocked) = **`48 / 48`**.  
*(Note: No browser/Playwright UI E2E tests were executed in the Nov 26 audit; UI behavior remains static-verified.)*

---

## 2. Discrepancy B — HTTP Test Count (`88` vs `92`)

### Finding
Inspecting `docs/ASSETPLUS_COMPLETE_AUDIT/ASSETPLUS_FUNCTIONAL_TEST_REPORT.md` confirms the exact category breakdown from the Nov 26 isolated HTTP test run:

| # | Test Category | Executed | Passed | Failed |
| :-: | :--- | :---: | :---: | :---: |
| 1 | Unauthenticated API Rejection (`401`) | 6 | 6 | 0 |
| 2 | Demo Account Login & `/api/auth/me` Hydration | 11 | 11 | 0 |
| 3 | Domain Module Read/Filter/Export Endpoints | 46 | 46 | 0 |
| 4 | Cross-Company Tenant Isolation (`APEX-MFG` vs `APEX-TECH`) | 18 | 18 | 0 |
| 5 | Admin Backup Verification & Access Control | 5 | 5 | 0 |
| 6 | Isolated Write, Financial Math, Maker-Checker & Logout | 6 | 6 | 0 |
| **Subtotal (Core Functional & Isolation Categories 1–6)** | — | **92** | **92** | **0** |
| 7 | RBAC & App Entitlement Probes | 11 | 9 | 2 |
| 8 | Security Policy Empirical Probes (Lockout & Session Exposure) | 2 | 0 | 2 |
| **Grand Total Unique HTTP Checks (Nov 26 Audit Run)** | — | **105** | **101** | **4** |

**Root Cause of Discrepancy:** `ASSETPLUS_QA_REGRESSION_REPORT.md` summarized Category 6 as `"2+ write/Maker-Checker/logout checks"` and summed `6 + 11 + 46 + 18 + 5 + 2 = 88` instead of `6 + 11 + 46 + 18 + 5 + 6 = 92`. It was a summary-table transcription error, not duplicate checks. All 105 checks were distinct HTTP requests (`101` passed, `4` failed: 1 stale path probe + 3 confirmed security defects `DEF-02`, `DEF-03`, `DEF-09`).

---

## 3. Discrepancy C — Secret Vault Status (`LOCKED` vs `HEALTHY/UNLOCKED`)

### Read-Only Operational Verification (2026-11-27)
Without modifying any vault file, regenerating keys, or calling vault initialization:
- **Files Inspected:** `data/secrets-vault.enc.json`, `data/secrets-keyring.manifest.json`, `data/secrets-audit.json`, and directory `.indozuki-keystore/`.
- **Observed Operational State:** **HEALTHY / UNLOCKED**
  - Stored secrets count: `0`
  - Active protector: `linux_os_keystore` (Linux Local Persistent Keystore — Development / Non-Production Only)
  - Sealed RMK material present on disk: `.indozuki-keystore/.custody-seal.anchor` and `.indozuki-keystore/rmk-v1.sealed.json`
  - Latest audit log entries: `AUTO_PROVISION` (`SUCCESS`, `2026-11-27T09:12:22.502Z`) and `STARTUP_UNLOCK` (`SUCCESS`, `2026-11-27T09:25:20.674Z`)
- **Explanation of Historical Discrepancy:** An earlier container recreation (Nov 25) had produced a `LOCKED_RECOVERY_REQUIRED` vault when `.indozuki-keystore/` was lost while `data/secrets-vault.enc.json` persisted. Subsequent clean container initializations (Nov 26 and Nov 27) auto-provisioned a fresh empty vault together with its local keystore, yielding `HEALTHY / UNLOCKED`. Several Nov 26 audit narratives copied forward the earlier "locked vault" wording instead of reflecting the live container's `HEALTHY / UNLOCKED` state.

---

## 4. Discrepancy D — Sensitive Information in Historical Audit Documents

### Scan Results on `docs/ASSETPLUS_COMPLETE_AUDIT/`
A targeted scan of the 2026-11-26 audit Markdown files confirmed the presence of four categories of sensitive or internal values:

| Historical File | Sensitive Item Category | Occurrences | Action Taken |
| :--- | :--- | :---: | :--- |
| `ASSETPLUS_KNOWN_DEFECTS.md` | Legacy hardcoded password literals | 4 | Preserved original archive as restricted historical artifact; sanitized live doc in Batch 1A.4 without erasing `DEF-01` finding. |
| `ASSETPLUS_SECURITY_AUDIT.md` | Legacy hardcoded password literals | 3 | Sanitized live doc without erasing `SEC-01` finding. |
| `ASSETPLUS_ENTERPRISE_PROVISIONING_STATUS.md` | Internal `installation_id` & `vault_id` | 2 | Redacted internal IDs in live doc. |
| `AUDIT_PROGRESS.md` | Admin password-hash SHA-256 fingerprint, `installation_id`, `vault_id` | 3 | Redacted fingerprint and internal IDs in live doc. |

**Sanitization Policy for Wave 1A:**
- The original `docs/ASSETPLUS_COMPLETE_AUDIT_2026-11-26.zip` is preserved untouched as a restricted historical engineering artifact.
- Live copies of the 4 affected documents under `docs/ASSETPLUS_COMPLETE_AUDIT/` are sanitized during Wave 1A while preserving all historical defect records intact.
- All 10 new documents in `docs/ASSETPLUS_SECURITY_REMEDIATION/` and the Wave 1A sanitized ZIP archive contain **zero** passwords, legacy bypass values, password hashes, credential fingerprints, session tokens, bootstrap/recovery tokens, encryption keys, or internal installation/vault IDs.
