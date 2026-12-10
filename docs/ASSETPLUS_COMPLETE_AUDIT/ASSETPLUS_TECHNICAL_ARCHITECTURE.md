# AssetPlus Enterprise Edition — Technical Architecture Audit

**Audit Date:** 2026-11-26  
**Stack:** React 19 + Vite + TypeScript + Tailwind CSS (Frontend SPA) | Node.js v22 + Express + TypeScript (`tsx`) + `IDatabaseProvider` (`node:sqlite` / `mssql`) (Backend API)

---

## 1. Runtime & Layered Architecture

```
[ React SPA (src/) — 6 Workspaces, 29 Pages, 59 Components ]
           │  HTTPS / Cookie + Bearer Auth + X-Requested-With CSRF
           ▼
[ Express Server (server.ts) — Compression, JSON/URL-encoded 20MB, CookieParser ]
           │
           ├── GET /api/health (DB-independent, zero secrets)
           ├── createStartupReadinessMiddleware() (HTTP 503 gate until PROVISIONED)
           ├── sessionHydrationMiddleware (isolates prov_setup_/prov_recov_ tokens)
           ├── apiAuthGuard (requireAuth + CSRF check on cookie mutations)
           ├── apiAppEntitlementGuard (Viewer read-only + 6 Hub App entitlements)
           ▼
[ 21 Modular Route Registrars (258 Express Endpoints) ]
           │
           ├── Domain Services & Engines:
           │     • depreciationEngine.ts (authoritative SLM/WDV + segmented profiles)
           │     • valuationService.ts (real-time book valuation & reconciliation)
           │     • assetImportService.ts (CSV bulk ingestion & validation)
           │     • alertEngine.ts (SLA monitoring, deduped alerts, scheduler)
           │     • reportGovernanceService.ts (scheduled packs, SHA-256 manifests)
           │     • secretManagementService.ts (AES-256-GCM envelope vault + RMK/DEK)
           │     • provisioningService.ts & installationLifecycle.ts (Phase 5A)
           │     • migration/* (SQLite -> SQL Server readiness, T-SQL DDL, cutover)
           ▼
[ Provider-Neutral Data Access Layer (IDatabaseProvider) ]
           ├── SqliteDatabaseProvider (node:sqlite, FIFO async mutex + savepoints)
           └── MssqlDatabaseProvider (tedious/mssql pool, T-SQL dialectSql helpers)
```

---

## 2. Database Portability & Provider Parity
- **Zero ORM Policy Respected:** All 21 route modules use parameterized SQL through `getActiveDb()` (`IDatabaseProvider`) and `dialectSql.ts` (`paginateQuery`, `buildUpsertSql`, `caseInsensitiveEquals`).
- **SQLite Leakage Scan:** Static scan across all 20 business route modules and services confirmed **0** stray `strftime()`, `datetime()`, `sqlite_master`, or `PRAGMA` calls outside the explicitly dialect-guarded (`if (activeDb.dialect !== 'sqlite') return 501`) SQLite snapshot backup branch in `adminBackupRoutes.ts`.
- **SQLite Concurrency Control:** `SqliteDatabaseProvider` uses an `AsyncLocalStorage`-aware FIFO mutex with `SAVEPOINT` nesting to prevent interleaved `BEGIN`/`COMMIT` errors under concurrent async HTTP requests.
- **Microsoft SQL Server Status:** Provider implementation, T-SQL schema generator (`tsqlSchemaGenerator.ts`), and migration engine exist and pass static/unit parity checks, but **live SQL Server runtime verification is infrastructure-blocked** in this container environment (no live MSSQL server).

---

## 3. Secret Management & Key Custody
- **Architecture:** Envelope encryption (`AES-256-GCM`) separating Root Master Key (RMK) via pluggable `IKeyProtector` (`EnvInjectedMasterKeyProtector`, `LocalDpapiKeyProtector`, etc.) from per-vault Data Encryption Keys (DEKs), with append-only `secrets-audit.json`.
- **Operational Resilience:** Vault fails closed when key material is missing or mismatched; never auto-regenerates keys or mutates locked encrypted artifacts (`data/secrets-vault.enc.json` & `data/secrets-keyring.manifest.json` preserved untouched with verified SHA-256 hashes).

---

## 4. Background Schedulers & Lifecycle Safety
- `alertEngine.ts` and `reportGovernanceService.ts` both expose `start*()` / `stop*()` / `is*Running()` and check `isBusinessApiReady()` on every tick.
- `server.ts` gates scheduler startup behind `boot.businessApiReady` + `registerBusinessReadyListener()` and cleanly stops both schedulers prior to calling `shutdownDatabaseProviders()` on `SIGTERM`/`SIGINT`.

---

## 5. Technical Debt & Architectural Risks
1. **Database Schema Constraints:** `asset_financial_profiles` `UNIQUE(asset_id, profile_revision)` lacks `financial_book_id` (blocks parallel multi-book profiles); `users.role_code` CHECK limits roles to 4 static values with single-company scalar FK.
2. **Legacy Dead Code Retained:** `server/db.ts` and `server/itamEamSchema.ts` remain in the repository behind `INDOZUKI_RUN_LEGACY_SQLITE_BOOTSTRAP=true` (and are still imported by legacy test `valuationService.test.ts`).
3. **Vulnerable Direct Dependency:** `xlsx@0.18.5` carries 2 high-severity advisories (`GHSA-4r6h-8v6p-xvw6` Prototype Pollution, `GHSA-5pgg-2g8v-p4x9` ReDoS) — recommend migrating Excel export to `exceljs` or a patched spreadsheet library.
4. **Branding Debt:** 590 occurrences of legacy `InAsset`, `INDOZUKI`, and `Inteva` identifiers/strings across `server/` and `src/`.
5. **External Integrations Stubbed/Pending:** No real SMTP email delivery (`transfer_notification_logs` marks synthetic `'DELIVERED'`), no MDM/EDR connector, no ERP GL push connector, and no live OIDC/Windows Auth IdP handlers yet.
