# AssetPlus Enterprise Edition — Stage 1 Consolidated Audit Remediation Master Completion Plan

**Document Status:** Stage 1 Completed & Verified  
**Date:** 2026-12-09  
**Supersedes:** Earlier Wave 6R Batch 1–4 execution structure  
**Wave 7 Preservation Status:** Wave 7A–7D (Application Shell, Navigation, Enterprise Design System, DataGrid 2.0, Asset 360 Workspace) is complete, verified, and preserved intact. Wave 7E+ remains paused until explicitly authorized to begin Stage 2.

---

## 1. Stage 1 Completion Scope

All Stage 1 consolidated audit remediation workstreams are now implemented, verified, and documented in `CONSOLIDATED_DEFECT_REGISTER.md` (35/35 defects closed):

1. **Core Security, RBAC, Audit Integrity & Resource Authorization (13 Defects — `S1-AUD-01..05`, `S1-RBAC-01..04`, `S1-USR-01..03`, `S1-IDOR-01`)**
   - Concurrency-safe tamper-evident `audit_logs` chain (`2026.12.007`), Vault/file-keyed HMAC checkpoints, external anchor, real `verifyAuditLedger()`, SQL-level tenant/site isolation, and audit immutability on company deactivation.
   - Strict route-registry `companyIdParamIndex`, conflicting-scope `400` rejection, site-to-company scope resolution, case-insensitive security middleware, role delegation & permission ceilings, multi-company/unassigned user protection, employee-to-company matching, legacy `app_access` retirement, and full `:id` record-bound authorization.
2. **Workstream A — Authentication & Secret Management (`S1-AUTH-01..06`)**
   - Comprehensive auth/OIDC/IIS/emergency/provisioning rate limits, trusted-proxy `req.secure`/`req.ip` discipline, CSRF enforcement on cookie-authenticated logout/switch-user, cookie-bound OIDC transactions & exchange tickets (zero URL query tickets), exact-origin `postMessage`, per-response CSP nonces, COOP popup compatibility, post-logout redirect allowlist, durable replay/ticket persistence (`2026.12.008`), sanitized pre-login branding, and Secret Vault v2 custody for automation credentials (zero ephemeral key fallback).
   - Preserves Local Auth, IIS Windows Authentication, Microsoft Entra ID, and AD FS.
3. **Workstream B — Financial & Asset Lifecycle Integrity (`S1-FIN-01..05`)**
   - Primary statutory book auto-creation (`is_primary = 1`), elimination of hardcoded `financial_book_id = 1`, cross-company vendor/class ownership validation (`scope_company_id`), exact minor-unit `posting_batch_lines` aggregation, atomic CWIP cost/capitalization transactions, concurrency-safe depreciation profile revision, year-close reopen, tax-block approval, and budget locking, disposal header-to-primary-book currency alignment, validated asset lifecycle transitions, terminal `DISPOSED`/`WRITTEN_OFF` mutation blocks, SQL Server-compatible string concatenation, and read-only financial integrity reconciliation reporting (`GET /api/financials/enterprise/reconciliation/integrity`).
4. **Workstream C — Persistence, Documents, Backup & Recovery (`S1-PERS-01..04`)**
   - SQLite network-filesystem compatibility flagging + `fsync` readiness checks, atomic document upload with rollback orphan cleanup and truthful `404 DOCUMENT_FILE_MISSING` responses, hardened backup destination validation, pre-`tar` bounded gzip decompression bomb protection, elimination of silent `FULL`-to-`DB_ONLY` downgrades, `VERIFIED_FULL` / `VERIFIED_DB_ONLY` / `FAILED` classification, DB-to-archive document completeness verification, bundled audit-ledger checkpoints across backup/restore, and retention pruning that independently preserves the last verified `FULL` backup.
5. **Workstream D — Migration & Background Automation (`S1-MIG-01..02`)**
   - Schema migration lock lease-renewal heartbeat and in-transaction fencing verification, exclusive migration execution locking on cutover rollback and interrupted recovery, unified 4-scheduler pause/drain coordination, atomic automation job lease claims + stale-lease `RUNNING -> FAILED` recovery, migration-barrier enforcement in scheduled reports and alerts, consolidated single-owner company report dispatch, and bounded graceful `SIGTERM`/`SIGINT` shutdown.
6. **Workstream E — Production Deployment & Build Isolation (`S1-DEP-01..02`)**
   - Frontend build isolated to `dist/public` (separate from `dist/server.js`), `engines.node >= 22.5.0`, esbuild `--target=node22`, tightened `2mb` default JSON/urlencoded limit with route-specific `25mb` upload ceilings, expanded restricted static artifact blocking, externalized `/public/theme-init.js` with zero inline `<script>` and zero external Google Fonts CDN dependency, hardened IIS `web.config`/`web.iisnode.config` (`dist/public`, `<hiddenSegments>`, `<fileExtensions>`), and hardened `scripts/install-inasset.ps1` (Node 22.5+, out-of-webroot `INASSET_DATA_DIR`, least-privilege NTFS ACLs).
7. **Workstream F — Security-Critical Frontend Protections (`S1-FE-01..05`)**
   - Shared `http:`/`https:` URL & logo sanitization enforced on server and client (`MasterDataView`, `CompanyMasterModal`), unified spreadsheet formula-injection neutralization across server CSV/Excel and both client CSV exporters, sanitized 500 error responses with server-side correlation IDs, authoritative RBAC permission checks in Secret Management and Database Migration views, company-scoped DataGrid saved views, root & workspace React `ErrorBoundary`, and visible non-silent API failure banner with Retry in `App.tsx`.

---

## 2. Explicit Verification Boundaries

To maintain complete engineering transparency, Stage 1 verification is divided into three explicit tiers:

### Tier 1 — Executed SQLite & Express Runtime Verification (Executed & Passing in This Environment)
- Isolated end-to-end HTTP, middleware, RBAC, audit ledger, auth/OIDC/IIS, financial/lifecycle, document, backup/restore, migration/cutover, automation, and frontend utility suites executed against real Node.js `node:sqlite` databases in `os.tmpdir()` (zero touch to `data/inasset.db`):
  - `server/stage1SecurityRbacAuditRemediation.test.ts` (6/6 passed)
  - `server/stage1WorkstreamsAFRemediation.test.ts` (8/8 passed)
  - `server/wave1aSecurity.test.ts` (3/3 passed)
  - `server/wave2EnterpriseRbac.test.ts` (7/7 passed)
  - `server/wave4EnterpriseAuth.test.ts` (7/7 passed)
  - `server/wave5Batch1Migration.test.ts` (5/5 passed), `server/wave5Batch2Migration.test.ts` (2/2 passed), `server/wave5Batch3Migration.test.ts` (2/2 passed)
  - `server/wave6Batch1.test.ts` (2/2 passed), `server/wave6Batch2.test.ts` (2/2 passed), `server/wave6Batch3.test.ts` (2/2 passed), `server/wave6Batch4.test.ts` (2/2 passed), `server/wave6Batch5.test.ts` (2/2 passed), `server/wave6Closure6J.test.ts` (2/2 passed), `server/wave6KPersistenceAndRestore.test.ts` (2/2 passed)
  - `server/wave7Batch1UxFoundation.test.ts` (2/2 passed), `server/wave7Batch2GridAndAsset360.test.ts` (2/2 passed)
  - `server/secretManagement.test.ts` (12/12 passed), `server/profileRevisionApi.test.ts` (13/13 passed), `server/dbMigration.test.ts` (13/13 passed)
- TypeScript strict type-checking (`npm run lint`) and isolated production build (`npm run build` producing `dist/public/*` + `dist/server.js`).

### Tier 2 — SQL Server Static DDL, Dialect & Mocked Provider Verification (Executed & Passing)
- Migration parity (`2026.01.001` through `2026.12.008`), standalone T-SQL structural validation, SQL dialect translation (`OFFSET/FETCH`, `CONCAT`, `STRING_AGG`, `MERGE`/upsert), dynamic T-SQL generator alignment, fail-closed `MSSQL_UNAVAILABLE` isolation, and SQL Server test safety guardrails verified via `server/dbMigration.test.ts` (13/13 passed) and `server/wave2EnterpriseRbac.test.ts` / `server/wave4EnterpriseAuth.test.ts`.
- Live T-SQL execution against a running SQL Server instance is **not** available in this Linux container environment and is NOT claimed here.

### Tier 3 — Wave 8 Live Target Infrastructure Certification (Scheduled for Wave 8)
- Live Microsoft SQL Server end-to-end execution (`server/dbMigration.mssql.test.ts`, `server/mssqlIntegration.test.ts`), live Windows Server + IIS / ARR / iisnode reverse-proxy header & Windows Integrated Authentication validation, NTFS ACL verification via `scripts/install-inasset.ps1`, and live Microsoft Entra ID / AD FS tenant integration remain explicitly scoped to **Wave 8 Infrastructure Certification**.

---

## 3. Operational Safety Confirmations
- `data/inasset.db` was NOT reset or modified; no Inteva demo data was regenerated.
- Historical migrations `2026.01.001`–`2026.12.008` were NOT rewritten; all schema changes are additive (`2026.12.007` and `2026.12.008`).
- Historical financial accounting records were NOT silently rewritten; integrity checks are strictly read-only.
- `metadata.json` was untouched.
