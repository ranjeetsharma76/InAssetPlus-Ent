export type PlatformGuideArea =
  | 'BRANDING_APPEARANCE'
  | 'TENANT_SCOPE'
  | 'VERIFICATION'
  | 'FINANCE_EXPORTS'
  | 'SECURITY_ACCESS';

export interface PlatformLogicEntry {
  id: string;
  area: PlatformGuideArea;
  areaLabel: string;
  title: string;
  whereUsed: string[];
  summary: string;
  keyRules: string[];
  precedenceOrExample?: {
    heading: string;
    steps: string[];
  };
}

export const PLATFORM_AREA_META: Record<
  PlatformGuideArea,
  { label: string; shortLabel: string; badgeClass: string }
> = {
  BRANDING_APPEARANCE: {
    label: 'Branding, Logos & Appearance',
    shortLabel: 'Branding & Logos',
    badgeClass: 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800',
  },
  TENANT_SCOPE: {
    label: 'Companies, Sites & Dates',
    shortLabel: 'Scope & Filters',
    badgeClass: 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
  },
  VERIFICATION: {
    label: 'Physical Verification & Assets',
    shortLabel: 'Verification',
    badgeClass: 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800',
  },
  FINANCE_EXPORTS: {
    label: 'Finance Books & Exports',
    shortLabel: 'Finance & Exports',
    badgeClass: 'bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800',
  },
  SECURITY_ACCESS: {
    label: 'RBAC, Passwords & Locks',
    shortLabel: 'Access & Security',
    badgeClass: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700',
  },
};

export const PLATFORM_LOGIC_GUIDE: PlatformLogicEntry[] = [
  {
    id: 'branding-hierarchy',
    area: 'BRANDING_APPEARANCE',
    areaLabel: 'Branding & Logos',
    title: 'Organization Default Appearance vs. Company Branding vs. Legal Entity Logo',
    whereUsed: ['Admin → Appearance & Branding', 'Master Data → Legal Entities', 'Top Header & Login Screen'],
    summary:
      'AssetPlus supports a Holding Group (Organization) running multiple Legal Entities (Companies). Organization Default Appearance sets platform-wide defaults and Sign-In branding, whereas Company-Specific Branding overrides colors, theme, timezone, or logo for one Legal Entity.',
    keyRules: [
      'Organization Default Appearance (Admin → Appearance → Top card): Sets Sign-In page logo & display name, fallback header branding when "All Companies" is active, default color palette/mode, and whether employees are allowed to toggle Dark/Light mode.',
      'Company-Specific Branding (Admin → Appearance → Bottom card): Optional per-company override for color palette, Light/Dark/System mode, #RRGGBB colors, Time Zone, and Company Logo. Leave fields blank to inherit Organization Defaults.',
      'Entity Logo & Branding in Master Data → Legal Entities: Edits the exact same Company Logo (`companies.logo_url`) as Company-Specific Branding — uploaded here alongside GSTIN/PAN/CIN so you do not have to switch screens. Updating in either screen updates both.',
      'Security Rule: Only PNG, JPEG, WebP, GIF raster uploads (<1.4MB), local /paths, or https:// URLs are allowed. SVG files and javascript:/data:text payloads are blocked across all screens.',
    ],
    precedenceOrExample: {
      heading: 'Which Logo & Theme Actually Applies?',
      steps: [
        'Sign-In Screen: Organization Logo → Primary Legal Entity Logo → Default AssetPlus white logo.',
        'Top Header (Single Company Selected): Company Logo (from Legal Entities / Company Branding) → Organization Logo.',
        'Top Header ("All Companies" Selected): Organization Logo & Organization Display Name.',
        'Theme Mode Priority (when override allowed): User Personal Toggle (Moon/Sun) → Company Default Mode → Organization Default Mode.',
      ],
    },
  },
  {
    id: 'header-theme-toggle',
    area: 'BRANDING_APPEARANCE',
    areaLabel: 'Branding & Logos',
    title: '1-Click Dark / Light Header Toggle & Theme Override Lock',
    whereUsed: ['Top Header Bar', 'User Menu → Enterprise Appearance', 'Admin → Appearance & Branding'],
    summary:
      'The single icon button in the top header provides an instant 1-click toggle between Light and Dark appearance, while full Light / Dark / System mode and 8 enterprise color palettes live inside User Menu → Enterprise Appearance.',
    keyRules: [
      'When your active view is Light (whether explicit Light or System-Light), the header shows the Moon icon — clicking switches straight to Dark mode.',
      'When your active view is Dark, the header shows the Sun icon — clicking switches straight to Light mode.',
      'If an administrator turns OFF "Allow Personal User Theme Overrides" in Organization Appearance, both the header toggle and user menu toggle are hidden and all users strictly follow Organization/Company defaults.',
    ],
  },
  {
    id: 'tenant-site-date-scope',
    area: 'TENANT_SCOPE',
    areaLabel: 'Scope & Filters',
    title: 'Operating Company, Site Filter & As-Of Valuation Date',
    whereUsed: ['Top Header Selectors', 'Hub', 'ITAM / EAM / Finance / Operations'],
    summary:
      'Every workspace KPI, asset register, depreciation roll-forward, and tax calculation obeys the 3 global selectors in the top header: Operating Company, Site/Plant, and As-Of Valuation Date.',
    keyRules: [
      'Operating Company: Standard/Company-scoped users are isolated to their assigned companies. Global Administrators can inspect a single Legal Entity or "All Companies" (each company still computes Book & Income Tax schedules strictly within its own PAN/CIN boundary).',
      'As-Of Valuation Date: Defaults to today, or can be set to a historical FY end (e.g., 2025-03-31) to inspect historical Accumulated Depreciation, Book NBV, and Tax WDV snapshots without altering any database records.',
      'Empty-Scope Protection: Disposals and Financial Transactions validate company ownership on the backend — cross-company asset transfers or mixed-entity batches are strictly blocked.',
    ],
  },
  {
    id: 'verification-campaign-scoping',
    area: 'VERIFICATION',
    areaLabel: 'Verification',
    title: 'Physical Verification Campaigns: Single-Site vs. Multi-Site vs. All Sites',
    whereUsed: ['Operations → Physical Verification', 'QR Scanner & Audit Console', 'CARO 2020'],
    summary:
      'Physical audit teams can launch targeted verification campaigns for one plant/branch, selected facilities, or wall-to-wall company-wide coverage, and execute floor audits rapidly with barcode scanners or cameras.',
    keyRules: [
      'Site Scope Options: Choose "All Sites" (entire Legal Entity), "1 Specific Site" (single plant/office), or "Select Multiple Sites" (regional batch), combined with optional ITAM/EAM Domain and Category filters.',
      'Pre-Launch Preview: The modal shows the live count of active non-disposed assets that will be queued before creating the campaign.',
      'Rapid Scan & Camera Mode: Enable "Rapid Scan Mode" in the QR Scanner tab to press Enter on a USB/Bluetooth barcode gun for instant verification, or open live Camera QR/Barcode detection where browser-supported.',
      'Maker-Checker Closure: Campaigns cannot be marked COMPLETED via the status button if unverified assets or open discrepancies exist — unresolved audits must go through formal Governance Sign-Off.',
    ],
  },
  {
    id: 'finance-exports-difference',
    area: 'FINANCE_EXPORTS',
    areaLabel: 'Finance & Exports',
    title: 'Which Finance Export Should You Download?',
    whereUsed: ['Finance → Finance Overview', 'Finance → Book Schedules', 'Finance → Income Tax (Sec 32)'],
    summary:
      'AssetPlus provides tailored exports for ERP integration, book-level schedules, tax working papers, and statutory auditors so spreadsheets never mix incompatible accounting rules.',
    keyRules: [
      'Export Register (CSV or Excel .xlsx on Finance Overview): Exports the single 17-column Fixed Asset Valuation Ledger for the active Financial Book (use CSV for ERP/Tally/Power BI imports, or Excel .xlsx for formatted review).',
      'Statutory Audit Pack (.xlsx on Finance Overview & Income Tax): One-click 5-sheet auditor workbook combining (1) Schedule III PPE Register, (2) Income Tax Sec 32/43(6)/50 & Form 3CD, (3) CWIP Ageing Sch III, (4) CARO 2020 Clause 3(i) Materiality, and (5) GST Sec 18(6) Capital Goods Disposals.',
      'Book Schedule (.xlsx) & Full 3CD Proof CSV: Specialized single-asset monthly amortization curves (Book Schedules) and asset-by-asset Put-to-Use 180-day proof sheets (Income Tax Sec 32).',
    ],
  },
  {
    id: 'book-vs-tax-isolation',
    area: 'FINANCE_EXPORTS',
    areaLabel: 'Finance & Exports',
    title: 'Multi-Book Financial Accounting vs. Income Tax Block Isolation',
    whereUsed: ['Finance → Book Schedules', 'Finance → Income Tax (Sec 32)', 'Asset Disposals'],
    summary:
      'Companies Act accounting books (SLM/WDV per asset, residual floors, useful life revisions) and Income Tax Act asset blocks (Opening WDV, 180-day half-year rule, Sec 50 capital gains) run on independent ledgers.',
    keyRules: [
      'Changing a Book Depreciation method or revising useful life in a Corporate or Management book NEVER alters the Income Tax Act Sec 43(1) actual cost or block WDV.',
      'Multi-Book Disposals: Recording a disposal calculates distinct Book NBV and Profit/Loss entries across every configured Financial Book simultaneously, while checking period locks on all books before committing.',
      'Closed-FY Protection: Once a Fiscal Year Close is APPROVED, backdated capitalization, cost edits, or disposals inside that closed date range are blocked until Finance formally reopens the period.',
    ],
  },
  {
    id: 'rbac-password-governance',
    area: 'SECURITY_ACCESS',
    areaLabel: 'Access & Security',
    title: 'RBAC Privilege Boundaries, Forced Password Rotation & Recovery',
    whereUsed: ['Administration → Users & Access', 'Login Screen', 'Top-Right User Menu'],
    summary:
      'Access control is enforced at both route permission and tenant/site hierarchy levels, preventing privilege escalation and protecting audit trails.',
    keyRules: [
      'Role & Permission Ceiling: Company Admins and Site Admins cannot create, edit, unlock, or assign roles above their own hierarchy rank or outside their assigned Company/Site scope. Unassigned users and Global Administrators are protected.',
      'First-Login Password Rotation: Admins can flag new or reset accounts with "Force password change on next login" (`must_change_password`), blocking workspace access until the user sets a compliant private password.',
      'Forgot Password vs. Self-Service Change: Signed-in users use User Menu → Change Password (automatically revoking old sessions). On the Login screen, "Forgot password?" submits an anti-enumeration reset request flagged in Users & Access for administrator review.',
    ],
  },
];
