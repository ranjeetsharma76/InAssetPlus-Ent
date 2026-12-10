# AssetPlus Enterprise Edition — UI/UX & Design Audit

**Audit Date:** 2026-11-26  
**Scope:** Static source inspection of `src/App.tsx`, 6 workspaces (`src/workspaces/`), 29 pages (`src/pages/`), 59 components (`src/components/`), `src/lib/hubApps.ts`, `src/lib/sidebarConfig.ts`, and `src/lib/theme.ts`.  
**Verification Boundary:** Runtime visual rendering, pixel layout, keyboard focus traps, and mobile viewport interactions in a live headless browser were **not executed** in this container environment and are explicitly flagged for manual/Playwright QA sign-off.

---

## 1. Architectural Strengths
- **Clear Multi-Workspace Hub Architecture:** Six purpose-built workspaces (`ITAM`, `EAM`, `Operations`, `Finance`, `Admin`, `Portal`) with color-coded active themes (Blue, Amber, Indigo, Emerald, Violet, Sky) and centralized routing (`hubApps.ts`, `sidebarConfig.ts`, `workspaceRouting.ts`).
- **Reusable Enterprise Data Grid & Preferences:** `InAssetDataGrid.tsx`, `InAssetColumnSettings.tsx`, and `InAssetPreferencesDrawer.tsx` provide column visibility, sorting, CSV export, and per-user persisted preferences (`/api/user/preferences`).
- **Iframe-Safe Dialog Discipline:** Zero occurrences of `window.alert`, `window.confirm`, or `window.open` across all 29 page views; custom modals and `FeedbackProvider.tsx` toasts are used consistently.
- **Command Palette & Navigation Ergonomics:** `CommandPaletteModal.tsx` supports keyboard-driven cross-workspace navigation.

---

## 2. Identified UI/UX Findings & Gaps

### P1 — Missing Provisioning & Recovery Screens
- **Finding:** Phase 5A introduced HTTP `503` startup gating (`NEW_UNINITIALIZED`, `RECOVERY_REQUIRED_MISSING_DB`, `RECOVERY_REQUIRED_VAULT_LOCKED`, `RECOVERY_REQUIRED_INTERRUPTED`), yet `src/App.tsx` and `LoginView.tsx` do not yet render a guided Setup Wizard or Recovery Diagnostics screen when `/api/health` or `/api/provisioning/status` reports a non-provisioned state.
- **Impact:** Operators encountering a fresh install or recovery-required state must currently use CLI/API calls instead of a guided browser flow.

### P2 — Incomplete Dark Mode Coverage (5 of 29 Pages)
- **Finding:** Static class analysis confirms 24/29 pages include Tailwind `dark:` styling, while **5 pages contain zero `dark:` classes**:
  1. `src/pages/AlertsRemindersView.tsx`
  2. `src/pages/AssetLifecycleView.tsx`
  3. `src/pages/DisposalRetirementView.tsx`
  4. `src/pages/FinanceDisposalBuybackView.tsx`
  5. `src/pages/SecretManagementView.tsx`
- **Impact:** Users toggling dark theme via `InAssetPreferencesDrawer` will encounter bright unstyled panels or low-contrast text on these 5 screens.

### P2 — Pervasive Legacy Branding in Visible UI Copy
- **Finding:** All 29 page files and core chrome (`hubApps.ts`, `LoginView.tsx`, `InAssetAppHeader.tsx`, `AssetFormModal.tsx`) still display `InAsset`, `INDOZUKI`, or legacy `INBAN` / `Inteva` placeholders instead of **AssetPlus Enterprise Edition**.
- **Impact:** Confuses enterprise stakeholders evaluating AssetPlus Enterprise Edition as a standalone product.

### P2 — Workspace/Role Navigation Mismatches
- **Finding:** Because `operations` grants backend access to both `/api/itam/*` and `/api/eam/*`, and specialized personas (e.g., Company Administrator, Auditor, Verification Officer) map onto the 4 native `role_code` values, certain UI action buttons (e.g., Edit/Delete/Approve) rely on `role_code` checks rather than fine-grained permission flags — occasionally showing buttons that are later blocked by backend guards or hiding Company Admin capabilities.

### P3 — Accessibility & Responsiveness (Unverified at Runtime)
- **Static Observations:** Complex tables (`InAssetDataGrid`, `FinancialCentreView`, `MasterDataView`) use horizontal scroll wrappers (`overflow-x-auto`), which is reasonable for desktop enterprise grids, but narrow mobile viewports (`< 768px`) and WCAG 2.1 AA contrast / screen-reader `aria-*` labels on custom modals and drawers require dedicated Playwright/axe-core runtime verification.
- **Recommended Action:** Keep current visual design language intact (no global redesign needed); fix the 5 dark-mode gap pages, standardize branding strings to **AssetPlus Enterprise Edition**, add Phase 5B Setup/Recovery UI screens, and run an automated Playwright + axe-core visual/a11y pass.
