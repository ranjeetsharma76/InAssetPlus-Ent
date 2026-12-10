# AssetPlus Enterprise Edition — Pending & Missing Requirements Register

**Audit Date:** 2026-11-26  
**Scope:** Functional, technical, security, provisioning, compliance, and integration requirements identified as missing or incomplete against enterprise fixed-asset, ITAM, and EAM expectations.

---

## 1. Security & Enterprise Identity (P0–P1)
1. **Remove Legacy Hardcoded Password Backdoor (`DEF-01`):** Eliminate the `'pbkdf2_test_hash'` branch in `server/middleware/authMiddleware.ts`.
2. **Enforce Account Lockout & Session Timeout Policies (`DEF-02`, `DEF-07`):** Wire `max_failed_logins`, `lockout_duration_minutes`, and `session_timeout_minutes` from `system_security_settings` into `/api/auth/login` and `sessionHydrationMiddleware`.
3. **Eliminate Plaintext Session Token Exposure (`DEF-03`):** Mask/omit `session_token` in `GET /api/admin/sessions` and store hashed session tokens at rest.
4. **Replace Vulnerable `xlsx@0.18.5` Dependency (`DEF-04`):** Migrate Excel generation/import to `exceljs` or a patched library resolving `GHSA-4r6h-8v6p-xvw6` and `GHSA-5pgg-2g8v-p4x9`.
5. **Live External Enterprise Auth Providers (`Phase 5B`):** Implement live handlers for `IIS_WINDOWS_AUTH` (trusted IIS reverse proxy header verification), `MICROSOFT_ENTRA_OIDC` (PKCE + JWKS), and `ADFS_OIDC`.
6. **Multi-Company & Fine-Grained RBAC Model:** Replace scalar `users.company_id` + 4-role CHECK with `user_company_roles` and dedicated scoped roles (Company Administrator, Global Read-Only Auditor, Verification Officer, Maintenance Manager, IT Asset Manager, Workflow/HR Approver).

## 2. Provisioning, Backup & Operational Resilience (P1)
7. **Frontend Guided Setup Wizard & Recovery Console UI (`Phase 5B`):** React flows wired to `/api/provisioning/status`, `/setup/*`, and `/recovery/*` so operators never need manual API calls during first-run setup or `RECOVERY_REQUIRED_*` incidents.
8. **Full `.inasset-backup` Archive Restore Fix (`DEF-05`):** Extract `.tar.gz` backup bundles (DB + documents), verify `PRAGMA integrity_check`, and restore atomically with fail-closed error handling.
9. **Vault Key Custody & Escrow Runbook:** Automated key-protector backup / external KMS (Azure Key Vault / AWS KMS / DPAPI machine store) integration so container rebuilds cannot orphan encrypted vaults.
10. **Live Microsoft SQL Server Validation:** Execute `mssqlIntegration.test.ts`, `dbMigration.mssql.test.ts`, and full end-to-end cutover smoke tests against a live SQL Server 2019/2022 instance.

## 3. Master Data & Financial Accounting Completeness (P1–P2)
11. **Multi-Book Financial Profiles per Asset (`DEF-06`):** Versioned migration updating `asset_financial_profiles` unique key to `UNIQUE(asset_id, financial_book_id, profile_revision)` so assets hold parallel `STATUTORY`, `INCOME_TAX`, and `MANAGEMENT` profiles.
12. **Normalized Master Tables (`STAGE2_ASSET_IMPORT_BACKLOG.md`):** Add `locations`, `cost_centers`, and `gl_accounts` master tables with FK integration into `assets`, `posting_batch_lines`, and CSV bulk import.
13. **Income Tax Opening Block Ledger:** Dedicated `income_tax_block_balances` table replacing the simplified opening WDV baseline in `financialRoutes.ts:663`.
14. **ERP / GL Connector:** Structured journal export connectors (SAP, Oracle, Tally, NetSuite) for approved `posting_batches`.

## 4. Operational Workflows, Branding & UX Polish (P2–P3)
15. **Real Notification Delivery:** Configurable SMTP / Microsoft Graph Mail dispatcher (credentials stored in Secret Vault) replacing synthetic `'DELIVERED'` entries in `transfer_notification_logs` and scheduled report email delivery.
16. **Automated EAM Preventive Maintenance Work-Order Generation:** Scheduler job automatically creating `PREVENTIVE` work orders when `next_pm_due_date` or meter thresholds are reached.
17. **ITAM Discovery / MDM Integration:** Connectors for Microsoft Intune, Jamf, or SCCM to populate `itam_hardware_profiles` automatically.
18. **Complete AssetPlus Enterprise Edition Rebranding:** Clean up 590 residual `InAsset`, `INDOZUKI`, and `Inteva` strings across UI labels, email defaults, and export filenames (while keeping backward-compatible env var aliases).
19. **Dark Mode Parity & Accessibility QA:** Add missing Tailwind `dark:` classes on 5 pages and run Playwright + axe-core WCAG 2.1 AA browser verification.
20. **Offline-Capable Mobile Verification PWA:** Support disconnected barcode/QR physical audits with queued sync for plant floors and basements.
