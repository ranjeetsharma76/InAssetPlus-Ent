# AssetPlus — Inteva India Enterprise Demo Environment & Persistence Safeguards Status

**Date:** 2026-12-03  
**Dataset:** `inteva-india-enterprise@3.0.0-inteva` (PRNG seed `20261202`, reporting date `2026-12-03`)  
**Wave 5 Status:** Wave 5A–5F Database Migration Centre code and migrations (`2026.11.011`) preserved intact alongside the Inteva India enterprise demo environment and persistence safeguards.

---

## 1. Confirmed Cause of Previous Runtime Data Loss

Runtime filesystem and database inspection confirmed:

- **Ephemeral hosted container rootfs:** The container root filesystem (`/`) is an ephemeral overlay mount (`none`) with no external persistent volume attached and no `INASSET_DATA_DIR` / `DB_PROVIDER` environment override configured.
- **Cold-start provisioning evidence:** All runtime files under `data/` (`inasset.db`, `installation-state.json`, `secrets-vault.enc.json`, `secrets-keyring.manifest.json`, `secrets-audit.json`) were newly created together on container cold start (`2026-12-03T08:26:11–12Z`), with `installationOrigin: "HOST_BOOTSTRAP"` and empty `data/backups/` and `data/asset-documents/`.
- **Source code verification:** Review of `server/` confirmed zero unintended `DROP TABLE`, `DELETE`, `unlinkSync`, or auto-reset routines during startup, demo routes, or backup/restore flows.
- **Conclusion:** Earlier runtime SQLite data and attachments were lost when the hosted AI Studio container recycled, because gitignored `data/` resides inside the ephemeral container filesystem.

---

## 2. Implemented Persistence Safeguards

1. **Source vs. Runtime Data Separation:** Runtime databases, backups, and document attachments remain confined to `data/` (or `INASSET_DATA_DIR` when mounted externally) and excluded from source control via `.gitignore`.
2. **Explicit Runtime Data Classification (`server/routes/demoRoutes.ts`):** `classifyRuntimeDataState()` distinguishes `EXISTING_INSTALLATION`, `AUTHORIZED_NEW_INSTALLATION`, `EMPTY_DEV_DEMO_ENVIRONMENT`, `MISSING_OPERATIONAL_DATABASE`, and `RECOVERY_REQUIRED`, keeping production fail-closed behavior intact.
3. **Administrator Recovery Notice — Zero Silent Auto-Regeneration (`src/pages/InAssetHubView.tsx`):** When an Administrator signs into an enabled development/demo environment whose database has zero companies and zero assets, Hub Home displays a clear notice offering explicit **Restore Existing Backup** or **Generate Inteva India Demo Dataset** actions (never silently auto-regenerating data on startup, and adding zero extra fetches when operational data exists).
4. **Source-Controlled Deterministic Seeding & Templates:** `server/demo/demoDataGenerator.ts` (`inteva-india-enterprise@3.0.0-inteva`) and `server/demo/syntheticDocumentTemplates.ts` enable reproducible, idempotent regeneration of all 550 assets, 100 employees, workflows, and 50 synthetic attachment fixtures while preserving existing administrator credentials and encryption keys.
5. **Non-Overwrite Backup Protection (`server/routes/adminBackupRoutes.ts`):** Generating a backup with an existing filename automatically preserves the prior archive (`*_preserved_<timestamp>.*`) instead of overwriting it.

---

## 3. Inteva India Legal Entity, Sites & Dataset Summary

- **Legal Entity (`INTEVA-IN`):** `Inteva Products India Automotive Private Limited` (Display: `Inteva India`, CIN: `U34300KA1985PTC007212`, Country: `IND`, Currency: `INR`, FY: April–March, Industry: `Automotive Components and Systems Manufacturing`, Website: `https://www.intevaproducts.com/`).
- **Sites (3):**
  1. `BLR-ITC` — **India Technical Center, Bengaluru** (Manyata Embassy Business Park, N1 Block, 4th Floor, Outer Ring Road, Rachenahalli Village, Nagawara, Bengaluru, Karnataka, 560045, India) — `220` assets (`110` General Fixed + `105` IT + `5` Office/Lab Facility EAM utilities; zero heavy manufacturing machinery), `48` employees.
  2. `PUN-MFG-01` — **Chakan Manufacturing Plant, Pune** (Plot No. PAP/A-33, Chakan MIDC, Phase IV, Village Nighoje, Taluka Khed, Pune, Maharashtra, 410501, India) — `330` assets (`190` General Fixed + `45` IT + `95` Manufacturing EAM), `52` employees.
  3. `PUN-MFG-02` — **Pune Manufacturing Expansion** (Planned second Pune manufacturing facility announced Nov 2025; exact address/commissioning date not invented; `0` operational assets, `0` employees).
- **Financial Books (3 INR Books):** `INT-STAT` (Statutory Primary), `INT-MGMT` (Management/IFRS), `INT-TAX` (Income Tax Act 1961).
- **Key Verified Counts:** `550` assets (`532` active + `18` disposed), `550` financial profiles, `100` employees, `15` departments, `8` stockrooms, `20` vendors, `15` categories, `25` asset classes, `15` catalog items, `13` RBAC demo accounts + `1` preserved `admin` (`GLOBAL_ADMIN`), `2` FY closes (`423` snapshots, `4` adjustments, `40` GL lines), `18` disposals, `10` buybacks, `30` software licenses (`60` allocations), `18` ITAM incidents, `10` ITAM workflows, `50` EAM work orders, `20` spare parts (`30` allocations), `40` meter readings, `6` RMAs, `16` contracts (`6` renewals, `12` AMC renewals), `12` procurement requests, `5` verification campaigns (`120` assets, `78` verifications, `14` discrepancies), `8` budget targets (`24` forecasts), `45` custody events, `20` transfers, `50` synthetic documents on disk (50/50 verified SHA-256), `4` scheduled reports (`4` runs), `235` governance alerts (`136` critical, `99` warning).
- **Integrity & Idempotency:** `PRAGMA integrity_check = ok`, `0` foreign-key violations, `admin` credentials and encryption keys untouched, idempotent re-run produces zero duplicate business records.

---

## 4. Verified Backup Archive & External Download

- **Backup Filename:** `AssetPlus_Inteva_India_Demo_Full.inasset-backup`
- **Container Location:** `data/backups/AssetPlus_Inteva_India_Demo_Full.inasset-backup` (`342,217` bytes, format v2 `tar.gz`, database + `50` synthetic attachments, vault/encryption keys excluded)
- **Deep Verification:** Passed (`verified: true`, SHA-256 verified, `dbIntegrityOk: true`, `foreignKeyViolations: 0`, `stagedDocumentFilesCount: 50`).
- **How to Download Outside the Container:** Sign in as `admin` and navigate to **Administration → Backup & Restore → Backup History**, then download `AssetPlus_Inteva_India_Demo_Full.inasset-backup`.
- **Important Platform Limitation:** Local container storage inside AI Studio is ephemeral across container recycles. To retain runtime changes permanently across container restarts, download `.inasset-backup` archives locally (and restore via the UI/Recovery Console) or migrate to an external persistent Microsoft SQL Server database via the Wave 5 Database Migration Centre.

---

## 5. Focused 550-Asset Dashboard Performance Check

Measured against live `http://127.0.0.1:3000` on the populated 550-asset Inteva India dataset:

- `GET /api/platform/executive-rollup`: `10.2 ms` (cold) / `10.5 ms` (warm)
- `GET /api/alerts/badge-summary`: `8.1 ms`
- `GET /api/master/companies` / `GET /api/master/sites`: `9.2 ms` / `8.1 ms`
- `GET /api/assets`: `613.8 ms` (full 550-asset portfolio with live computed NBV)
- `GET /api/financials/depreciation-summary`: `867.7 ms` (cold) / `797.5 ms` (warm)
