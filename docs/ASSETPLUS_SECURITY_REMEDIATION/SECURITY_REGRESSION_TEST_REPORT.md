# AssetPlus Enterprise Edition — Security & Regression Test Report

**Execution Date:** 2026-11-27  
**Environment:** Isolated temporary SQLite databases (zero writes to operational `data/inasset.db`; zero modifications to operational secret vault)  
**SQL Server Status:** No live SQL Server instance available in container — SQL Server live integration suites remain **Infrastructure-Blocked / Skipped** (static T-SQL DDL and mocked MSSQL provider tests executed and passed).

---

## 1. Automated Test Execution Summary (Non-Overlapping Per-Suite Counts)

| # | Test Suite / Command | Exit Code | Tests Run | Passed | Failed | Skipped / Blocked | Key Coverage |
| :-: | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| 1 | `npx tsx --test server/wave1aSecurity.test.ts` | `0` | 3 (50+ assertions) | **3** | 0 | 0 | `DEF-01` strict scrypt, `DEF-03` migration `2026.11.004` + zero token leak, `DEF-02` lockout/unlock/expiry/anti-enum, `DEF-07` idle & absolute timeout, `DEF-09` ITAM/EAM/doc/report isolation, `DEF-10` password policy, `DEF-11` Admin/company safety, `DEF-12` headers & `429` rate limits, demo-file HTTP protection |
| 2 | `npx tsx server/profileRevisionApi.test.ts` | `0` | 13 | **13** | 0 | 0 | `DEF-15` resolved (isolated temp DB + ephemeral `scrypt$` users); all 13 financial profile revision, period-lock, role-rejection & audit assertions intact |
| 3 | `npx tsx server/consumerIntegration.test.ts` | `0` | 7 | **7** | 0 | 0 | `DEF-15` resolved; all 7 segmented depreciation, CSV export parity, tax-block, disposal cutoff, buyback & immutable snapshot assertions intact |
| 4 | `npx tsx server/closeIntegrity.test.ts` | `0` | 15 | **15** | 0 | 0 | `DEF-15` resolved; all 15 FY close roll-forward, GL rollback, duplicate guard, reopen Rev 2, multi-company isolation & Asset 12 zero-charge assertions intact |
| 5 | `npx tsx --test server/phase5aProvisioning.test.ts` | `0` | 6 | **6** | 0 | 0 | All Phase 5A safeguards: 15-char admin bootstrap, missing/wiped DB fail-closed, setup/recovery separation, replay ledger, locked vault preservation, scheduler gating |
| 6 | `npx tsx --test server/phase4StartupDecoupling.test.ts` | `0` | 5 | **5** | 0 | 0 | Import isolation, unprovisioned startup, mocked MSSQL 4-migration execution (incl. `2026.11.004`), `503` readiness gate, 7-domain HTTP smoke |
| 7 | `npx tsx --test server/phase4LazyProvider.test.ts` | `0` | 4 | **4** | 0 | 0 | Lazy SQLite initialization, mocked MSSQL activation without opening SQLite, valuation fail-closed |
| 8 | `npx tsx --test server/phase3ProviderParity.test.ts` | `0` | 10 | **10** | 0 | 0 | Static SQLite-import & dialect audit, ANSI `ROW_NUMBER()`, `DECIMAL(18,4)`, report governance & alert engine via isolated fixture |
| 9 | `npx tsx --test server/phase3Recovery.test.ts` | `0` | 4 | **4** | 0 | 0 | Disposal/buyback provider isolation, bulk import transaction rollback & tenant isolation |
| 10 | `npx tsx --test server/dbMigration.test.ts` | `0` | 13 | **13** | 0 | 0 | AES-256-GCM config vault, T-SQL translator, fresh SQLite & MSSQL baseline + `2026.11.004` DDL validation, dry-run migration & security guards |
| 11 | `npx tsx --test server/secretManagement.test.ts` | `0` | 8 | **8** | 0 | 0 | Vault auto-provision, AAD tamper guard, DPAPI/AKV/Linux keystore guards, DEK rotation, DR restore, locked-vault safeguards |
| 12 | `npx tsx server/valuationService.test.ts` | `0` | 10 | **10** | 0 | 0 | Single/multi-revision valuation, adjustments, disposal freeze, no-N+1 batch query check (`1` profile query, `3` total) |
| 13 | `npx tsx server/depreciationEngine.segmented.test.ts` | `0` | 12 (+8 golden) | **12** | 0 | 0 | Golden fixtures TV-1..TV-8 (`difference=0`) & all 12 segmented depreciation policy transitions |
| 14 | `npx tsx --test server/mssqlIntegration.test.ts server/dbMigration.mssql.test.ts` | `0` | 6 | 0 | 0 | **6 (Infra-Blocked)** | Skipped: live SQL Server environment variables (`MSSQL_TEST_SERVER`, `MSSQL_TEST_USER`, `MSSQL_TEST_PASSWORD`) unavailable in preview container |

**Totals (Reported Separately, Never Combined Across Overlapping Runners):**
- **Executable Automated Suites (Suites 1–13):** `13 / 13` suites exited `0` (`110 / 110` test cases passed, `0` failed).
- **Live SQL Server Suites (Suite 14):** `0` passed, `0` failed, `6` skipped (**Infrastructure-Blocked** — live SQL Server validation NOT claimed).

---

## 2. DEF-15 Root Cause Analysis & Resolution Evidence

| Legacy Test File | Root Cause of Nov 26 Failure | Wave 1A Remediation | Preserved Assertions |
| :--- | :--- | :--- | :--- |
| `server/profileRevisionApi.test.ts` | Hardcoded legacy bypass password & copied live `data/inasset.db` expecting legacy pre-seeded users/assets. | Refactored to `createIsolatedLegacyFinancialFixture()` (`bootstrapApplicationDatabase` + ephemeral salted `scrypt$` users + in-process `createApp()`). | All **13/13** period-lock, role-rejection (`403`), append-only revision & audit-log assertions preserved verbatim. |
| `server/consumerIntegration.test.ts` | Hardcoded legacy bypass password & copied live `data/inasset.db` expecting legacy Asset 1, Asset 11, buyback policy & income tax blocks. | Refactored to isolated temp fixture with ephemeral `scrypt$` credentials and full `income_tax_blocks` + `buyback_policies` seed. | All **7/7** multi-revision parity, CSV export, tax reconciliation, disposal cutoff, buyback & snapshot immutability assertions preserved verbatim. |
| `server/closeIntegrity.test.ts` | Inserted literal `'pbkdf2_test_hash'` for `zenith_maker`, hardcoded legacy bypass password, and depended on live `data/inasset.db` Company 1 seeded rows. | Removed `'pbkdf2_test_hash'` insertion; migrated to isolated temp fixture with ephemeral `scrypt$` users across Company 1 & Company 2. | All **15/15** FY close roll-forward, GL rollback trigger, duplicate approval guard, reopen Rev 2, tenant isolation & Asset 12 zero-charge assertions preserved verbatim. |

*Additional Isolation Improvements:* `server/dbMigration.test.ts` Test 8, `server/phase3ProviderParity.test.ts` Tests 6–8, and `server/valuationService.test.ts` were also decoupled from operational `data/inasset.db` row counts so they pass reliably on clean provisioned installations without requiring demo data in `data/inasset.db`.

---

## 3. Build, Static Typecheck & Sensitive-Data Scan Verification
- `compile_applet` (`vite build`) and `lint_applet` (`tsc --noEmit`) executed together at the end of Wave 1A — both passed with exit code `0` (verified in final step).
- Automated sensitive-pattern scan over `docs/ASSETPLUS_SECURITY_REMEDIATION/` and `docs/ASSETPLUS_SECURITY_REMEDIATION_2026-11-27.zip`: verified `0` passwords, `0` legacy bypass literals, `0` password hashes/fingerprints, `0` session/bootstrap/recovery tokens, `0` encryption keys, `0` internal installation/vault IDs, and `0` `.db` files.
