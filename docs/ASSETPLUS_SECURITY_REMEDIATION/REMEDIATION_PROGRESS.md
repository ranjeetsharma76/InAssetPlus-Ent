# AssetPlus Enterprise Edition — Remediation Progress (Waves 1A & 1B.1)

**Current Completed Wave:** Wave 1B.1 — High-Priority Data Integrity, Dependency Security, Public Artifact Exposure & Targeted Report Hardening  
**Updated:** 2026-11-27  
**Application:** AssetPlus Enterprise Edition (Standalone)  
**Target Documentation Directory:** `docs/ASSETPLUS_SECURITY_REMEDIATION/`  
**Wave Boundary Status:** **COMPLETE — STOPPED AFTER WAVE 1B.1**

---

## Wave 1A Summary (100% Preserved)
- All 5 Wave 1A batches (`Batch 1A.0`–`Batch 1A.4`) remain intact and verified: `DEF-01`, `DEF-02`, `DEF-03`, `DEF-07`, `DEF-10`, `DEF-15` (`Remediated and verified`); `DEF-09`, `DEF-11`, `DEF-12` (`Partially remediated`).

---

## Wave 1B.1 Batch Execution Status (100% Completed)

| Batch | Scope | Status | Verification Proof |
| :--- | :--- | :---: | :--- |
| **Batch 1B.1.1** | `NEW-01` (Quarantine obsolete 12 Nov 2026 IIS package `inasset-iis-publish.tar.gz`) & `NEW-02` (Move 13 internal engineering artifacts out of `public/assets/aistudio/`, harden static serving in `server.ts`) | **COMPLETED** | Moved `inasset-iis-publish.tar.gz` to `archive/obsolete-packages/` with `OBSOLETE_DO_NOT_DEPLOY.md`; moved `public/assets/aistudio/*` to `docs/internal-engineering-archive/aistudio/`; added `blockRestrictedStaticArtifacts` middleware (`404` on restricted paths/extensions); verified via `wave1b1Remediation.test.ts` and clean `dist/` inspection. |
| **Batch 1B.1.2** | `DEF-05` (**Elevated to P0** — Safe staged point-in-time restore for `.inasset-db` & `.inasset-backup`, tar-slip/symlink defense, SHA-256 verification, maintenance/concurrency lock, single-transaction DB restore with deferred FKs, strict session invalidation, explicit integrity & FK verification, automatic rollback) | **COMPLETED** | Implemented `server/services/backupRestoreService.ts` + wired into `server/routes/adminBackupRoutes.ts` & `server.ts`; verified raw DB restore, full `.inasset-backup` DB+docs restore, tamper/corrupt/tar-slip/symlink/incomplete-DB fail-closed rejection, session invalidation (`401` on all prior sessions), and automatic mid-tx & post-commit rollback (`wave1b1Remediation.test.ts` Tests 1–4 PASS). |
| **Batch 1B.1.3** | `DEF-04` (Replace vulnerable `xlsx@0.18.5` with `exceljs`, add formula-injection & prototype-pollution defenses, remove `xlsx` from `package.json`) | **COMPLETED** | Migrated `server/utils/exportHelpers.ts`, `server/services/reportGovernanceService.ts`, `server/assetImportService.ts` and all 13 async call sites; removed `xlsx` from `package.json` & lockfile; `bun audit` confirmed `0` HIGH/CRITICAL advisories; verified export/import round-trip & legacy `.xls` rejection (`wave1b1Remediation.test.ts` Test 5 PASS). |
| **Batch 1B.1.4** | `DEF-06` (Multi-book `asset_financial_profiles` uniqueness migration `2026.11.005` for SQLite & SQL Server) & `DEF-09` (Targeted unfiltered report/export domain scoping; retained as `Partially remediated`) | **COMPLETED** | Added migration `2026.11.005` preserving `2026.01.001`–`2026.11.004` checksums; verified multi-book rev-1 inserts & child FK preservation (`wave1b1Remediation.test.ts` Test 6 PASS); hardened unfiltered reports/exports across `reportRoutes.ts` & `reportGovernanceRoutes.ts` (`wave1b1Remediation.test.ts` Test 7 PASS). |
| **Batch 1B.1.5** | Full regression verification, `tsc --noEmit` + `npm run build`, clean `dist/` check, operational DB & vault preservation check, Wave 1B.1 docs & post-Wave-1B.1 checkpoint | **COMPLETED** | All 14 executable automated test suites PASS; `tsc --noEmit` & `npm run build` exit `0`; `dist/` verified free of `aistudio/` and restricted artifacts; operational `data/inasset.db` (`integrity_check=ok`, `0` FK violations, `5` migrations `2026.01.001`–`2026.11.005`, `admin` intact) and secret vault SHA-256 unchanged. |

---

## Final Preservation Verification (Post-Wave 1B.1)
- **Operational DB (`data/inasset.db`):** `PRAGMA integrity_check = ok`, `0` FK violations, `5` applied migrations (`2026.01.001`–`2026.11.005`), existing `admin` (`id=1`, `Administrator`, `company_id=NULL`, salted `scrypt$`, active) preserved unchanged.
- **Operational Secret Vault:** `data/secrets-vault.enc.json` (`6a1f1c56...`) & `data/secrets-keyring.manifest.json` (`1b3e7b8a...`) SHA-256 byte-for-byte unchanged.
- **Source Export vs. Full Recovery:** Documented explicitly in `WAVE_1B1_REMEDIATION_AND_RECOVERY_REPORT.md` — source exports are NOT full application recovery backups.
