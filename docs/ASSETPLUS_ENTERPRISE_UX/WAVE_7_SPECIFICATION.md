# AssetPlus Enterprise Edition — Wave 7: Enterprise UI/UX Modernization Specification

**Status:** Approved Roadmap — Batch 1 (7A + 7B) and Batch 2 (7C + 7D) Complete  
**Date:** 2026-12-09  
**Prerequisites Completed & Accepted:** Waves 1–5, Wave 6A–6J, Wave 6K (Permanent Data Persistence, Local Backup Upload & Recovery).  
**Deferred Until Wave 7J:** Recreation of the comprehensive Inteva Products India demonstration dataset. Do not restore or regenerate demo data during Batches 1–4.  
**Deferred Until Wave 8:** Comprehensive production certification and final release sign-off.

---

## 1. Approved Wave 7 Execution Roadmap

| Batch | Sub-Waves | Scope | Status |
|---|---|---|---|
| **Batch 1** | **7A + 7B** | Application shell, consolidated 5-section navigation, standardized naming, and enterprise design system tokens & primitives | **Done** |
| **Batch 2** | **7C + 7D** | Enterprise DataGrid 2.0 and Asset 360 full-page record workspaces | **Done** |
| **Batch 3** | **7E + 7F** | Action Centre and module dashboard modernization | Pending |
| **Batch 4** | **7G + 7H** | Branding, personalization, responsive design, and WCAG accessibility polish | Pending |
| **Closure** | **7I** | Two quick targeted verification batches | Pending |
| **Demo** | **7J** | Complete Inteva India demonstration environment recreation | Pending |

---

## 2. Wave 7A — Application Shell, Navigation & Standardized Naming

### Consolidated 5-Section Enterprise Navigation
All existing working modules across `hub`, `operations`, `finance`, `itam`, `eam`, `admin`, and `portal` are unified into one persistent, collapsible, role-aware sidebar without dropping any existing functionality or introducing duplicate/empty screens:

1. **WORKSPACE**
   - **Home** — *Enterprise Asset Hub*
   - **Action Centre** — *Action Centre & Alerts*
2. **ASSET MANAGEMENT**
   - **Asset Register** — *Unified Asset Register* (single authoritative identity across General Assets, ITAM, EAM, and Finance; includes contextual access to Asset Catalog & Asset Lifecycle)
   - **Finance** — *Asset Finance & Accounting* (Overview, Book Schedules, Income Tax Blocks, Financial Year Close, Reconciliation, Disposal P&L & Buyback, Valuation Register, Financial Books)
   - **ITAM** — *IT & Software Asset Management* (Overview, IT Hardware Register, Software & Licenses, CMDB / SAM & IT Ops, IT Lifecycle & Buyback, IT Hardware Catalog)
   - **EAM** — *Enterprise Asset & Maintenance Management* (Overview, Equipment Register & Hierarchy, Maintenance & Reliability, PM / Meters & Calibration, Spare Parts Inventory, EAM Lifecycle & Audits, Equipment Catalog)
3. **OPERATIONS**
   - **Procurement** — *Asset Procurement Management*
   - **Contracts** — *Contracts, Warranty & AMC*
   - **Verification** — *Physical Asset Verification*
   - **CAPEX & Budget** — *CAPEX Planning & Forecasting*
4. **INTELLIGENCE**
   - **Reports & Analytics** — *Enterprise Reporting & Analytics*
   - **Governance** — *Risk, Compliance & Audit*
5. **CONFIGURATION**
   - **Master Data** — *Enterprise Master Data*
   - **Administration** — *Enterprise Administration* (Users & RBAC, Appearance & Branding, Backup & Restore, Secret Management, Database Migration, Notifications & Integrations)

*(Portal-only employee accounts see their entitled Self-Service destinations—My Verification and My Assigned Assets—cleanly inside WORKSPACE, while multi-app users can also jump to Employee Self-Service via the user menu and global search.)*

### Global Header & Shell Contract
- **Product & Tenant Identity:** Crisp **AssetPlus** SVG mark and wordmark, paired with optional configured company/organization logo (never hardcoded to a single demo company when empty or unconfigured).
- **Company & Site Context:** Authorized Company selector + company-scoped Site selector (`All Sites` + authorized sites), preserving existing backend company/site isolation and authorization.
- **Role-Aware Controls:** As-of valuation date, Notifications/Action Centre trigger with real counts, Global Search (`Ctrl+K` Command Palette), Appearance Switcher (8 palettes + Light/Dark/System), and User Profile menu.
- **Contextual Breadcrumbs & Page Headers:** Compact single-row breadcrumb bar (`Section / Module / Sub-view`) with clickable ancestors and standardized page header/action placement.

---

## 3. Wave 7B — Enterprise Design System

### Reuse Single Centralized Appearance Engine
- Strictly preserve `shared/enterpriseTheme.ts` and `src/components/theme/ThemeProvider.tsx`. Do not introduce a competing ThemeProvider.
- Preserve all **8 curated enterprise colour palettes**:
  1. Classic Enterprise
  2. Midnight Enterprise
  3. Sapphire & Ice
  4. Graphite & Emerald
  5. Oxford Blue & Copper
  6. Indigo & Lavender
  7. Ocean Blue & Turquoise
  8. Platinum & Cobalt
- Preserve **Light**, **Dark**, and **System** modes plus per-user and organization/company preference persistence.

### Standardized Tokens & Shared Components
- Expand `--ap-*` CSS custom properties across typography, page canvas, surfaces, elevated surfaces, borders, headers, navigation, inputs, tables, dialogs, dropdowns, tooltips, charts, business status indicators, and focus rings.
- Remove unintended hardcoded colours in the application shell, navigation, headers, modals, and shared UI primitives that bypass the theme engine.
- Provide reusable primitives in `src/components/ui/EnterprisePrimitives.tsx`:
  - `EnterpriseButton`, `EnterpriseSurface`, `EnterpriseField` / `EnterpriseInput` / `EnterpriseSelect` / `EnterpriseTextarea`, `EnterpriseTabs`, `EnterpriseDialog`, `EnterpriseDropdown`, `EnterpriseTooltip`, `EnterpriseTable` helpers, `EnterpriseStatusIndicator` (non-hue-only), `EnterpriseLoadingState`, `EnterpriseEmptyState`, `EnterpriseErrorState`, `EnterpriseChartFrame`, and `EnterpriseBreadcrumbBar`.

### Enterprise Interaction Standards
- Full-page record workspaces for complex records (e.g., Asset 360), compact dialogs for short actions, dedicated add/edit flows for complex forms, compact tabular tables (`tabular-nums`), and meaningful empty states with zero fabricated dashboard metrics on empty databases.
- No large side drawers as the default record-viewing or editing pattern.

---

## 4. Preservation & Verification Commitments
- Preserve all Wave 1–6K functionality, administrator credentials, RBAC, four auth providers, SQLite + SQL Server support, Installation Wizard, Recovery Console, Database Migration Centre, local backup upload/restore, scheduled backups, Secret Vault, and historical migrations through `2026.12.006`.
- Batch 1 verification consists of two focused isolated checks:
  1. Navigation consolidation, route accessibility, RBAC scoping, and preservation of existing destinations.
  2. Eight-palette compatibility, Light/Dark/System modes, preference persistence, and WCAG contrast verification across representative tokens/components.
