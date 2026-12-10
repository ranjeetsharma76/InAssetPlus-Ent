# AssetPlus Enterprise Edition — Deployment Readiness Assessment

**Audit Date:** 2026-11-26  
**Overall Verdict:**
- **Development / Demonstration Environment:** **READY** (2-company enterprise dataset seeded, 12 verified accounts, backups verified, 0 FK violations, cross-tenant isolation verified 18/18).
- **Production Enterprise Deployment:** **CONDITIONAL — NOT YET READY (NO-GO until P0 & P1 Blockers Cleared).**

---

## 1. Go / No-Go Gate Checklist

| Readiness Gate | Status | Evidence / Blocker |
| :--- | :---: | :--- |
| Core Functional Modules (Assets, ITAM, EAM, Finance, Close, Disposals, Verification, Budgets, Alerts, Reports) | **PASS** | 46/46 real module endpoints verified `200` on isolated demo DB copy |
| Cross-Company Tenant Isolation | **PASS** | 18/18 cross-tenant probes (`APEX-MFG` vs `APEX-TECH`) blocked (`403`, `0` leaks) |
| Maker-Checker Financial Year Close Controls | **PASS** | Self-approval blocked (`403`); independent Checker approved (`200`) |
| Phase 5A Backend Installation & Recovery Gate | **PASS** | 6/6 automated tests pass; missing DB & locked vault fail closed (`503`) |
| Production Build & TypeScript Verification | **PENDING FINAL CHECK** | Verified in Batch 6 (`compile_applet` + `lint_applet`) |
| Zero Critical/High Security Backdoors & Policy Enforcement | **BLOCKER (NO-GO)** | `DEF-01` (P0 legacy password backdoor), `DEF-02` (lockout unenforced), `DEF-03` (raw session tokens in `/api/admin/sessions`), `DEF-04` (`xlsx@0.18.5` 2 high CVEs), `DEF-07` (session timeout ignored) |
| Full Backup & Point-in-Time Restore Integrity | **BLOCKER (NO-GO)** | `DEF-05`: `.inasset-backup` (`.tar.gz` full archive) restore fails silently on `ATTACH DATABASE` |
| Guided Setup & Recovery Operator UI | **CONDITIONAL** | Backend `/api/provisioning/*` complete; Phase 5B Setup/Recovery UI not yet built |
| Live Microsoft SQL Server & IIS Production Cutover | **UNVERIFIED (INFRA-BLOCKED)** | Code complete & provider-neutral; live SQL Server & IIS Windows Auth untested in this container |
| Browser Visual, Dark Mode & Accessibility Sign-Off | **CONDITIONAL** | 5/29 pages missing `dark:` classes; no Playwright/headless browser verification run |

---

## 2. Deployment Architecture Notes (IIS / Linux / Container)
- **Persistent Storage Mandate:** Mount `data/` (`inasset.db`, `installation-state.json`, `secrets-vault.enc.json`, `secrets-keyring.manifest.json`, `asset-documents/`, `backups/`) and key-protector storage (`.indozuki-keystore/` or external KMS env/DPAPI) on **persistent volumes** outside ephemeral container layers (detailed in `docs/PERSISTENCE_AND_DEPLOYMENT_GUIDE.md`).
- **Demo Generator Production Safeguard:** `server/demo/demoDataGenerator.ts` and `server/routes/demoRoutes.ts` automatically refuse execution when `NODE_ENV=production` unless `INDOZUKI_ENABLE_DEMO_GENERATOR=true` is explicitly configured. Never enable in production.
- **Pre-Production Minimum Action Set:** Clear `DEF-01` through `DEF-07` (Wave 1), run live SQL Server integration tests on staging MSSQL, and complete browser QA before customer production go-live.
