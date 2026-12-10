export type StatutoryRuleCategory =
  | 'COMPANIES_ACT'
  | 'INCOME_TAX'
  | 'GST'
  | 'CARO_2020'
  | 'IND_AS_ACCOUNTING'
  | 'GOVERNANCE';

export interface StatutoryRuleEntry {
  id: string;
  category: StatutoryRuleCategory;
  actTitle: string;
  sectionCode: string;
  ruleTitle: string;
  pagesWhereApplied: string[];
  summary: string;
  howAssetPlusEnforces: string[];
  status: 'ENFORCED' | 'ADVISORY_AND_TRACKED';
}

export const STATUTORY_CATEGORY_META: Record<
  StatutoryRuleCategory,
  { label: string; shortLabel: string; badgeClass: string }
> = {
  COMPANIES_ACT: {
    label: 'Companies Act, 2013 (Schedule II & III)',
    shortLabel: 'Companies Act 2013',
    badgeClass: 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
  },
  INCOME_TAX: {
    label: 'Income Tax Act, 1961 (Sec 32, 43, 50)',
    shortLabel: 'Income Tax Act 1961',
    badgeClass: 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800',
  },
  GST: {
    label: 'CGST / IGST Act, 2017 (Capital Goods & Disposals)',
    shortLabel: 'GST Act 2017',
    badgeClass: 'bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800',
  },
  CARO_2020: {
    label: 'CARO, 2020 (Clause 3(i) Auditor Reporting)',
    shortLabel: 'CARO 2020',
    badgeClass: 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800',
  },
  IND_AS_ACCOUNTING: {
    label: 'Ind AS 16 / Ind AS 12 / AS 10 & AS 22',
    shortLabel: 'Ind AS / AS',
    badgeClass: 'bg-violet-50 dark:bg-violet-950/50 text-violet-700 dark:text-violet-300 border-violet-200 dark:border-violet-800',
  },
  GOVERNANCE: {
    label: 'Internal Financial Controls & Audit Trail',
    shortLabel: 'Audit & Controls',
    badgeClass: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700',
  },
};

export const STATUTORY_RULES_CATALOG: StatutoryRuleEntry[] = [
  {
    id: 'ca-sch2-life-residual',
    category: 'COMPANIES_ACT',
    actTitle: 'Companies Act, 2013',
    sectionCode: 'Schedule II — Part C, Note 5',
    ruleTitle: 'Useful Life & 5% Residual Value Cap',
    pagesWhereApplied: ['Asset Register', 'Finance Dashboard', 'Financial Centre'],
    summary:
      'Depreciation is calculated over the useful life of an asset as prescribed in Schedule II, and the residual (scrap) value should ordinarily not exceed 5% of original cost. Adopting a different useful life or higher residual requires technical justification & financial-statement disclosure.',
    howAssetPlusEnforces: [
      'Asset Class templates pre-fill statutory useful life months and default 5% residual percentage.',
      'Asset creation strictly rejects negative residual values or residual values exceeding depreciable cost.',
      'Assets store an optional Technical Justification note whenever residual exceeds 5% of gross cost.',
      'Accumulated depreciation is strictly capped so Net Book Value never drops below residual value.',
    ],
    status: 'ENFORCED',
  },
  {
    id: 'ca-sch2-prorata',
    category: 'COMPANIES_ACT',
    actTitle: 'Companies Act, 2013',
    sectionCode: 'Schedule II — Note 4',
    ruleTitle: 'Pro-Rata Depreciation on Additions & Disposals',
    pagesWhereApplied: ['Asset Disposals', 'Financial Centre', 'Finance Dashboard'],
    summary:
      'Where an asset is added or sold, discarded, demolished, or destroyed during a financial year, depreciation must be calculated strictly on a pro-rata basis from the date of addition or up to the date of disposal.',
    howAssetPlusEnforces: [
      'DAILY_PRORATA convention prorates both the initial service month and mid-month disposal dates by exact calendar day counts.',
      'Disposals freeze future depreciation on the exact disposal date without altering historical audited closes.',
      'WDV rate engine computes statutory rate r = 1 - (R / C)^(1/n) automatically if no explicit rate is specified.',
    ],
    status: 'ENFORCED',
  },
  {
    id: 'ca-sch2-esd',
    category: 'COMPANIES_ACT',
    actTitle: 'Companies Act, 2013',
    sectionCode: 'Schedule II — Part C, Note 7',
    ruleTitle: 'Extra Shift Depreciation (Double +50% / Triple +100% / NESD)',
    pagesWhereApplied: ['Asset Register', 'EAM Machinery', 'Financial Centre'],
    summary:
      'For factory plant & machinery running double shift, depreciation increases by 50% for the double-shift period; for triple shift, it increases by 100%, except for assets marked No Extra Shift Depreciation (NESD).',
    howAssetPlusEnforces: [
      'Each asset tracks shift utilization mode: SINGLE (1.0x), DOUBLE (1.5x), TRIPLE (2.0x), or NESD (1.0x).',
      'The authoritative depreciation engine scales SLM/WDV rates cleanly by the active shift multiplier while preserving residual floors.',
    ],
    status: 'ENFORCED',
  },
  {
    id: 'ca-sch3-cwip',
    category: 'COMPANIES_ACT',
    actTitle: 'Companies Act, 2013',
    sectionCode: 'Schedule III (Amended 2021) — Division I & II',
    ruleTitle: 'PPE Movement Schedule & CWIP Ageing (<1yr / 1-2yr / 2-3yr / >3yr)',
    pagesWhereApplied: ['Finance Dashboard', 'Finance Reconciliation', 'CWIP Tab'],
    summary:
      'Balance sheet disclosures must show Gross Block reconciliation (Opening + Additions ± Adjustments - Disposals = Closing) separately from Accumulated Depreciation, and Capital Work-in-Progress (CWIP) must be aged into <1 year, 1–2 years, 2–3 years, and >3 years split between Projects in Progress and Temporarily Suspended projects.',
    howAssetPlusEnforces: [
      'Asset Movement Schedule enforces exact BigInt reconciliation: Closing NBV = Closing Gross Block - Closing Accumulated Depreciation.',
      'CWIP Reconciliation groups all active projects into <1 yr, 1-2 yrs, 2-3 yrs, and >3 yrs buckets split by In-Progress vs Temporarily Suspended.',
      'Flags over-budget projects and overdue expected completion dates for Schedule III notes.',
    ],
    status: 'ENFORCED',
  },
  {
    id: 'it-sec32-180days',
    category: 'INCOME_TAX',
    actTitle: 'Income Tax Act, 1961',
    sectionCode: 'Section 32(1)(ii) & Rule 5 Appendix I',
    ruleTitle: 'Block of Assets WDV & 180-Day Put-to-Use Half-Rate Rule',
    pagesWhereApplied: ['Income Tax (Sec 32)', 'Form 3CD Proof Export'],
    summary:
      'Tax depreciation is allowed at prescribed WDV block rates (40% Computers/Temp/Pollution, 30% Commercial Hire Vehicles, 25% Intangibles, 15% P&M/Cars, 10% Commercial Buildings/Furniture, 5% Residential Buildings). Assets put to use for less than 180 days in the year of acquisition receive 50% of the prescribed block rate.',
    howAssetPlusEnforces: [
      'Anchored strictly to Date Put To Use and original Section 43(1) actual cost (book-only revaluations never alter tax basis).',
      'Counts inclusive days in service up to March 31 (e.g., Oct 3 -> Mar 31 = 180 days full rate; Oct 4 -> Mar 31 = 179 days 50% rate).',
      'Respects company-specific income_tax_rate_rules overrides and PAN/legal-entity isolation.',
    ],
    status: 'ENFORCED',
  },
  {
    id: 'it-sec32-iia',
    category: 'INCOME_TAX',
    actTitle: 'Income Tax Act, 1961',
    sectionCode: 'Section 32(1)(iia) vs Section 115BAA / 115BAB',
    ruleTitle: 'Additional Depreciation (20% / 10%) & Concessional Tax Regimes',
    pagesWhereApplied: ['Income Tax (Sec 32)', 'Company Master'],
    summary:
      'Manufacturing entities under the Normal Corporate Tax Regime qualify for 20% Additional Depreciation (10% if put to use <180 days) on new Plant & Machinery. Companies opting into Section 115BAA (25.17%) or 115BAB (17.16%) forfeit Additional Depreciation.',
    howAssetPlusEnforces: [
      'Company Master stores Tax Regime (115BAA, 115BAB, NORMAL_25, NORMAL_30) and Effective Tax Rate.',
      'Automatically applies 20% / 10% Section 32(1)(iia) Additional Depreciation on new P&M additions only for Normal-regime companies.',
    ],
    status: 'ENFORCED',
  },
  {
    id: 'it-sec43-sec50',
    category: 'INCOME_TAX',
    actTitle: 'Income Tax Act, 1961',
    sectionCode: 'Section 43(6)(c) & Section 50(1) / 50(2)',
    ruleTitle: 'Moneys Payable Pooling & Short-Term Capital Gain / Loss',
    pagesWhereApplied: ['Income Tax (Sec 32)', 'Enterprise Tax Block WDV Ledger'],
    summary:
      'Proceeds (moneys payable) from assets sold/discarded reduce the entire Block WDV pool. Under Sec 50(1), if proceeds exceed Opening WDV + Additions, the excess is Short-Term Capital Gain (STCG). Under Sec 50(2), if all assets in a block cease to exist, any remaining unrecovered WDV is Short-Term Capital Loss (STCL).',
    howAssetPlusEnforces: [
      'Block-level calculations pool Opening WDV + Additions (>=180d & <180d) - Moneys Payable.',
      'Surfaces Disposals u/s 43(6)(c), Block Ceased u/s 50(2), and STCG / STCL directly in the Statutory Tax Blocks table and Form 3CD CSV.',
    ],
    status: 'ENFORCED',
  },
  {
    id: 'indas-12-dtl',
    category: 'IND_AS_ACCOUNTING',
    actTitle: 'Ind AS 12 / Accounting Standard 22',
    sectionCode: 'Income Taxes — Deferred Tax Assets & Liabilities',
    ruleTitle: 'Book vs. Tax Timing Difference & DTL / (DTA)',
    pagesWhereApplied: ['Income Tax (Sec 32)', 'Tax Divergence Analytics'],
    summary:
      'Temporary timing differences between Companies Act Book NBV and Income Tax Closing WDV create Deferred Tax Liabilities (DTL when Book NBV > Tax WDV) or Deferred Tax Assets (DTA when Tax WDV > Book NBV), measured at the entity’s enacted corporate tax rate.',
    howAssetPlusEnforces: [
      'Uses each legal entity’s configured effective tax rate (e.g., 25.17% u/s 115BAA, 17.16% u/s 115BAB, or Normal rate).',
      'Models 6-year Book vs. Tax convergence and DTL/DTA reversal curves visually per company.',
    ],
    status: 'ENFORCED',
  },
  {
    id: 'gst-sec18-6',
    category: 'GST',
    actTitle: 'CGST Act, 2017',
    sectionCode: 'Section 18(6), Rule 44(6) & Section 17(5)',
    ruleTitle: 'Capital Goods ITC Reversal (5%/Qtr for 60 Months) & Blocked Credit',
    pagesWhereApplied: ['Asset Register', 'Asset Disposals', 'Buyback Workbench'],
    summary:
      'When capital goods on which Input Tax Credit (ITC) was availed are disposed/supplied within 60 months (20 quarters), GST payable is the HIGHER of: (a) ITC reduced by 5% per quarter/part thereof, or (b) GST on transaction value. Assets under Sec 17(5) (motor vehicles <13 seats, civil structures) have blocked ITC which must be capitalized.',
    howAssetPlusEnforces: [
      'Assets store HSN code, GST %, ITC eligibility (ELIGIBLE vs BLOCKED_17_5 vs INELIGIBLE), and ITC claimed amount.',
      'Disposal execution calculates both Output GST on proceeds and Sec 18(6) remaining ITC reversal (5% per quarter over 60 months) and records higher payable GST.',
    ],
    status: 'ENFORCED',
  },
  {
    id: 'caro-2020-3i',
    category: 'CARO_2020',
    actTitle: 'Companies (Auditor’s Report) Order, 2020',
    sectionCode: 'Clause 3(i)(a), (b), (c) & (d)',
    ruleTitle: 'FAR Completeness, Physical Verification & 10% Materiality Threshold',
    pagesWhereApplied: ['Physical Verification', 'Verification Sign-Off', 'Fixed Asset Register'],
    summary:
      'Auditors must report whether proper Fixed Asset Registers (quantitative details & situation) are maintained, whether PPE is physically verified at reasonable intervals, and whether material discrepancies (>= 10% in aggregate for each class of PPE) were noticed and properly dealt with in the books.',
    howAssetPlusEnforces: [
      'Verification Analytics & /api/verification/caro-materiality evaluate aggregate open discrepancy value vs. class gross cost against the 10% threshold.',
      'Direct COMPLETED campaign bypass is blocked — closure requires Maker-Checker separation, unresolved exception checks, and SHA-256 sign-off sealing.',
    ],
    status: 'ENFORCED',
  },
  {
    id: 'gov-fy-lock-custody',
    category: 'GOVERNANCE',
    actTitle: 'Internal Financial Controls (ICFR) & Companies Act Sec 128',
    sectionCode: 'Closed Fiscal Year Immutability & Custodian Controls',
    ruleTitle: 'Closed-FY Asset Lock, Tamper-Evident Audit Ledger & Active Custodians',
    pagesWhereApplied: ['Asset Register', 'Year-End Close', 'Audit & Security'],
    summary:
      'Once a fiscal year is audited and closed, historical acquisition costs, capitalization dates, and valuations must remain immutable; custody changes must only target active employees and non-terminal assets.',
    howAssetPlusEnforces: [
      'PUT /api/assets/:id blocks direct acquisition cost or acquisition date changes whenever original or new dates fall inside an APPROVED closed FY.',
      'Asset custody transfers validate active employee employment_status and reject DISPOSED/RETIRED/WRITTEN_OFF/TRANSFERRED_OUT assets.',
      'Audit ledger entries maintain cryptographic hash chains and checkpoints.',
    ],
    status: 'ENFORCED',
  },
];
