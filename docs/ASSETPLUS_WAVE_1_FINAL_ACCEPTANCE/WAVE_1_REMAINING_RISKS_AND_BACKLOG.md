# AssetPlus Enterprise Edition — Wave 1 Remaining Risks & Backlog

**Date:** 28 November 2026  
**Scope:** Non-blocking residual risks, documented statutory scope boundaries, environment-dependent verification items, and explicitly deferred workstreams following Wave 1 completion and Wave 1D/1E independent source-review remediation.

---

## 1. Residual Risks, Scope Boundaries & Operational Mitigations

### R-01: Transitive `uuid@8.3.2` inside `exceljs@4.4.0`
- **Status:** Accepted / Monitored (Non-blocking)
- **Detail:** `exceljs@4.4.0` is the latest published release on npm and transitively pins `uuid@8.3.2`. Forcing an override to `uuid@>=9` breaks CommonJS compatibility inside `exceljs`.
- **Mitigation:** `exceljs` is only invoked for internal workbook parsing/generation with strict input size, zip-bomb, OLE signature, and formula-injection guards (`DEF-04`). Monitor upstream `exceljs` releases and upgrade when `uuid` is bumped natively.

### R-02: Live SQL Server (MSSQL) Staging Verification (`2026.11.006`, `2026.11.007` & Live Suites)
- **Status:** Deferred to MSSQL Staging Environment
- **Detail:** Migrations `2026.11.006` (`add_multibook_primary_flag_and_disposal_book_entries`) and `2026.11.007` (`add_disposal_gl_entries_and_fx_metadata`) include complete T-SQL DDL parity in `MSSQL_MIGRATIONS` (`server/database/versionedMigrations.ts`) verified statically by `server/dbMigration.test.ts` (`13/13 PASS`), but no live SQL Server instance is available in this sandbox. Accordingly, `server/dbMigration.mssql.test.ts` (`1` case) and `server/mssqlIntegration.test.ts` (`5` cases) were cleanly skipped (`EXIT_CODE=0`).
- **Mitigation:** Execute both live MSSQL test suites and an isolated staging upgrade run (`2026.01.001` → `2026.11.007`) against a real SQL Server host before MSSQL production promotion.

### R-03: Documented Indian Income Tax Statutory Limitations (`DEF-16` — No Claim of Full Statutory Compliance)
- **Status:** Explicitly Disclosed Scope Boundary (`unsupportedScenarios` returned by API)
- **Detail:** While `GET /api/financials/tax-depreciation` now enforces strict per-legal-entity block isolation, Section 43(1) historical acquisition cost basis (immune to book revaluations), deterministic Section 32 / 43(6)(c) opening WDV roll-forwards, the inclusive 180-day half-year boundary, and Section 50(1)/(2) STCG/STCL block cessation treatment, AssetPlus does **not** claim full Indian Income Tax Act statutory filing compliance. The API explicitly returns 6 unsupported scenarios:
  1. Pre-system historical opening WDV overrides for brownfield ERP migrations.
  2. Additional depreciation under Section 32(1)(iia) (manufacturing/power incentives).
  3. Section 43A foreign-exchange fluctuation adjustments to actual cost.
  4. Section 38(2) partial personal / non-business use disallowances.
  5. Corporate restructuring block allocations (demerger, amalgamation, slump sale, succession).
  6. Section 115BAA / 115BAB optional concessional tax regime depreciation caps (40% cap & additional depreciation exclusions).
- **Mitigation:** Retain the explicit `methodologyNote` and `unsupportedScenarios` disclosure in API responses and reports until dedicated statutory tax modules are scheduled.

### R-04: External Host Anchor Placement in Containerized / Stateless Production Deployments
- **Status:** Operational Deployment Requirement
- **Detail:** Wave 1D/1E hardens `NODE_ENV=production` startup so complete loss of `data/` fails closed by default and checks an independent host installation anchor (`INASSET_HOST_ANCHOR_PATH`, defaulting outside `data/`) plus external keystore markers. On ephemeral container hosts where local filesystem paths outside `data/` are also wiped on pod recreation, operators must mount `INASSET_HOST_ANCHOR_PATH` on an independent persistent host volume or rely on the fail-closed default (never leaving `INASSET_ALLOW_NEW_PRODUCTION_INSTALL=true` enabled after initial setup).
- **Mitigation:** Document `INASSET_HOST_ANCHOR_PATH` and `INASSET_ALLOW_NEW_PRODUCTION_INSTALL` in `.env.example` (completed) and enforce one-time removal of `INASSET_ALLOW_NEW_PRODUCTION_INSTALL` in the production deployment runbook.

### R-05: Obsolete Legacy IIS Publish Archive (`NEW-01`)
- **Status:** Quarantined / Deferred to Production Packaging Workstream
- **Detail:** The historical `inasset-iis-publish.tar.gz` artifact (dated 12 November 2026) predates Wave 1A/1B/1C/1D/1E remediations and must never be deployed to production.
- **Mitigation:** Generate fresh signed production deployment bundles only after Wave 2 and dedicated production packaging verification.

---

## 2. Scheduled Backlog (Post-Wave 1)

1. **Wave 2 — Enterprise RBAC & Authentication:** Fine-grained permission matrix, custom role governance, enterprise SSO / OIDC / SAML / Active Directory integration, and delegated company/site scoping. *(Not started — gated on Wave 1 acceptance.)*
2. **Stage 2 Asset Import Backlog:** Governed bulk asset onboarding workflows preserved untouched in `docs/STAGE2_ASSET_IMPORT_BACKLOG.md`.
3. **Phase 5B Provisioning & Setup UI:** Guided database/vault setup wizard, interrupted-restore recovery console UI, and enterprise key-rotation administration UI.
4. **Statutory Tax Extensions:** Optional `tax_block_opening_balances` override ledger for brownfield ERP migrations and statutory extensions for the 6 documented `unsupportedScenarios` (Sections 32(1)(iia), 38(2), 43A, 115BAA/115BAB, corporate restructuring).
5. **Fresh Production Packaging & Live SQL Server Staging Verification:** Reproducible production release artifact build, IIS / reverse-proxy deployment runbook, external host-anchor volume configuration, and live MSSQL staging acceptance testing (`dbMigration.mssql.test.ts` & `mssqlIntegration.test.ts`).
