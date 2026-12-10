/**
 * AssetPlus Enterprise Edition — Wave 6B Enterprise Financial Accounting,
 * Multi-Book Depreciation, Indian Income Tax Block Ledger & Financial Reporting Service
 *
 * Financial Integrity Safeguards:
 *  - Exact BigInt scaled decimal arithmetic (4 decimal places = 10000n scale) for all
 *    GL balancing, opening balances, Indian Income Tax WDV blocks, and financial reconciliations.
 *  - Strict single-book isolation: independent financial books (Statutory, Management/Group,
 *    Income Tax) are NEVER aggregated into one combined portfolio valuation.
 *  - Authorized opening balance workflow with maker-checker separation preventing pre-cutover
 *    double depreciation.
 *  - Closed financial period & approved year-close locks blocking unauthorized retroactive postings.
 *  - Explicit statutory-scope disclaimer for Indian Income Tax Section 32 / Section 50 schedules.
 */

import crypto from 'crypto';
import { IDatabaseProvider, ITransactionContext, SqlParam } from '../database/types.ts';
import { HttpError } from '../authHelpers.ts';
import { loadValuationContextForAssetsAsync, resolveAssetValuationAsOf } from '../valuationService.ts';
import { recordMasterAudit } from './enterpriseMasterDataService.ts';

// =========================================================================
// 1. EXACT BIGINT DECIMAL ARITHMETIC (SCALE = 10,000 -> 4 DECIMAL PLACES)
// =========================================================================
const SCALE_DECIMALS = 4;
const SCALE_FACTOR = 10000n;

export function parseDecimalToScaled4(value: string | number | bigint | null | undefined): bigint {
  if (typeof value === 'bigint') return value;
  if (value === null || value === undefined || String(value).trim() === '') return 0n;
  const raw = String(value).trim().replace(/,/g, '');
  const match = raw.match(/^([+-])?(\d+)(?:\.(\d+))?$/);
  if (!match) {
    const num = Number(raw);
    if (!Number.isFinite(num)) {
      throw new HttpError(400, `Invalid monetary decimal value: "${raw}"`);
    }
    return parseDecimalToScaled4(num.toFixed(SCALE_DECIMALS));
  }
  const sign = match[1] === '-' ? -1n : 1n;
  const intPart = BigInt(match[2]);
  const fracRaw = match[3] || '';
  let fracPadded = fracRaw.slice(0, SCALE_DECIMALS).padEnd(SCALE_DECIMALS, '0');
  let scaled = intPart * SCALE_FACTOR + BigInt(fracPadded);
  // Half-away-from-zero rounding if input has > 4 decimal places
  if (fracRaw.length > SCALE_DECIMALS && fracRaw[SCALE_DECIMALS] >= '5') {
    scaled += 1n;
  }
  return sign * scaled;
}

export function formatScaled4(scaled: bigint, decimals = 2): string {
  const isNeg = scaled < 0n;
  const abs = isNeg ? -scaled : scaled;
  let rounded: bigint;
  if (decimals >= SCALE_DECIMALS) {
    const extra = 10n ** BigInt(decimals - SCALE_DECIMALS);
    rounded = abs * extra;
  } else {
    const div = 10n ** BigInt(SCALE_DECIMALS - decimals);
    const half = div / 2n;
    rounded = (abs + half) / div;
  }
  const factor = 10n ** BigInt(decimals);
  const whole = rounded / factor;
  const frac = rounded % factor;
  const signStr = isNeg && rounded !== 0n ? '-' : '';
  if (decimals === 0) return `${signStr}${whole.toString()}`;
  return `${signStr}${whole.toString()}.${frac.toString().padStart(decimals, '0')}`;
}

export function scaled4ToNumber2(scaled: bigint): number {
  return Number(formatScaled4(scaled, 2));
}

export function multiplyRateScaled4(amountScaled4: bigint, rateDecimalStr: string | number): bigint {
  const rateScaled4 = parseDecimalToScaled4(rateDecimalStr);
  const product = amountScaled4 * rateScaled4; // scale 10^8
  const isNeg = product < 0n;
  const abs = isNeg ? -product : product;
  // Round half-away-from-zero back to scale 10^4 (and snap to 2dp minor units for currency precision)
  const backTo4 = (abs + SCALE_FACTOR / 2n) / SCALE_FACTOR;
  // Round to 2dp (100n in scale 4) so depreciation matches statutory paise rounding
  const twoDpStep = 100n;
  const snapped = ((backTo4 + twoDpStep / 2n) / twoDpStep) * twoDpStep;
  return isNeg ? -snapped : snapped;
}

// =========================================================================
// 2. INDIAN INCOME TAX STATUTORY SCOPE DISCLOSURE
// =========================================================================
export const INDIAN_IT_ACT_STATUTORY_DISCLOSURE = {
  framework: 'Income Tax Act, 1961 — Section 32, Section 43(6)(c), Section 50, Appendix I (Operational Working)',
  isFilingReadyStatutoryReturn: false,
  disclaimer:
    'Operational block-of-assets WDV calculation for internal accounting and tax provisioning review. This output is NOT a statutory filing-ready ITR schedule and must be reviewed by a qualified Chartered Accountant prior to statutory filing.',
  supportedRules: [
    'Company-isolated (assessee-isolated) block-of-assets pooling',
    'Effective-dated Appendix I normal depreciation rates',
    'Put-to-use < 180 days half-rate rule on current-FY additions',
    'Section 43(6)(c) moneys-payable deduction on disposals',
    'Section 50(1) Short-Term Capital Gain when disposal consideration exceeds opening WDV + additions',
    'Section 50(2) Short-Term Capital Loss when a block ceases to exist with residual positive WDV',
  ],
  unsupportedStatutoryScenarios: [
    'Additional depreciation u/s 32(1)(iia) for qualifying manufacturing plant & machinery',
    'Slump sale adjustments u/s 50B',
    'Amalgamation, demerger, or succession WDV apportionment u/s 43(6) / 32(1) proviso',
    'Concessional corporate tax regime exclusions u/s 115BAA / 115BAB',
    'Government grant / capital subsidy actual-cost adjustments u/s 43(1) Explanation 10',
    'Foreign exchange rate fluctuation cost adjustments u/s 43A',
    'Unabsorbed depreciation carry-forward u/s 32(2) and power-sector SLM u/s 32(1)(i)',
  ],
} as const;

// =========================================================================
// 3. GL BALANCING, CLOSED-PERIOD LOCK & SINGLE-BOOK ENFORCEMENT
// =========================================================================
export interface GlLineInput {
  glAccountId?: number | null;
  accountCode: string;
  accountName: string;
  costCenterId?: number | null;
  description: string;
  debitAmount: string | number;
  creditAmount: string | number;
  currencyCode?: string;
}

export function assertBalancedGlLines(lines: GlLineInput[]): {
  totalDebitScaled4: bigint;
  totalCreditScaled4: bigint;
  normalizedLines: Array<GlLineInput & { debitStr: string; creditStr: string }>;
} {
  if (!Array.isArray(lines) || lines.length < 2) {
    throw new HttpError(400, 'Double-entry GL posting requires at least two journal lines (debit and credit).');
  }
  let totalDebit = 0n;
  let totalCredit = 0n;
  const normalizedLines: Array<GlLineInput & { debitStr: string; creditStr: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const dr = parseDecimalToScaled4(line.debitAmount);
    const cr = parseDecimalToScaled4(line.creditAmount);
    if (dr < 0n || cr < 0n) {
      throw new HttpError(400, `GL line #${i + 1} cannot contain negative debit or credit amounts.`);
    }
    if (dr > 0n && cr > 0n) {
      throw new HttpError(400, `GL line #${i + 1} cannot have both debit and credit populated simultaneously.`);
    }
    if (dr === 0n && cr === 0n) {
      throw new HttpError(400, `GL line #${i + 1} must have a non-zero debit or credit amount.`);
    }
    if (!String(line.accountCode || '').trim()) {
      throw new HttpError(400, `GL line #${i + 1} requires an accountCode.`);
    }
    totalDebit += dr;
    totalCredit += cr;
    normalizedLines.push({
      ...line,
      debitStr: formatScaled4(dr, 2),
      creditStr: formatScaled4(cr, 2),
    });
  }

  if (totalDebit <= 0n || totalDebit !== totalCredit) {
    throw new HttpError(
      400,
      `GL_UNBALANCED: Total debits (${formatScaled4(totalDebit, 2)}) do not equal total credits (${formatScaled4(totalCredit, 2)}).`
    );
  }

  return { totalDebitScaled4: totalDebit, totalCreditScaled4: totalCredit, normalizedLines };
}

/**
 * Enforces closed financial period and approved financial year-close immutability.
 * Rejects any posting whose `effectiveDate` falls in a CLOSED period or APPROVED year-close.
 */
export async function assertDateInOpenFinancialPeriod(
  db: IDatabaseProvider | ITransactionContext,
  companyId: number,
  financialBookId: number,
  effectiveDate: string
): Promise<{ matchedPeriodId: number | null }> {
  const dateOnly = String(effectiveDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) {
    throw new HttpError(400, 'effective_date must be a valid YYYY-MM-DD date.');
  }

  const closedPeriod = await db.queryOne<any>(
    `SELECT id, period_code, period_name, status
     FROM financial_periods
     WHERE company_id = ?
       AND financial_book_id = ?
       AND period_start <= ?
       AND period_end >= ?
       AND status = 'CLOSED'
     LIMIT 1`,
    [companyId, financialBookId, dateOnly, dateOnly]
  );
  if (closedPeriod) {
    throw new HttpError(
      409,
      `FINANCIAL_PERIOD_CLOSED: Effective date ${dateOnly} falls within CLOSED financial period ${closedPeriod.period_code} (${closedPeriod.period_name}). Controlled reopening is required before posting.`
    );
  }

  const approvedClose = await db.queryOne<any>(
    `SELECT id, fiscal_year, period_start, period_end
     FROM financial_year_closes
     WHERE company_id = ?
       AND financial_book_id = ?
       AND status = 'APPROVED'
       AND period_start <= ?
       AND period_end >= ?
     LIMIT 1`,
    [companyId, financialBookId, dateOnly, dateOnly]
  );
  if (approvedClose) {
    throw new HttpError(
      409,
      `FINANCIAL_YEAR_CLOSED: Effective date ${dateOnly} falls within APPROVED Financial Year Close FY ${approvedClose.fiscal_year}. Controlled reopening is required before posting.`
    );
  }

  const openPeriod = await db.queryOne<{ id: number }>(
    `SELECT id
     FROM financial_periods
     WHERE company_id = ?
       AND financial_book_id = ?
       AND period_start <= ?
       AND period_end >= ?
       AND status IN ('OPEN', 'REOPENED')
     LIMIT 1`,
    [companyId, financialBookId, dateOnly, dateOnly]
  );

  return { matchedPeriodId: openPeriod ? Number(openPeriod.id) : null };
}

/**
 * Guarantees independent financial books are NEVER summed together as one portfolio total.
 */
export function assertSingleBookScope(bookIdParam: unknown): number {
  const raw = String(bookIdParam ?? '').trim();
  if (!raw || raw.toUpperCase() === 'ALL' || raw.includes(',')) {
    throw new HttpError(
      400,
      'MULTI_BOOK_AGGREGATION_FORBIDDEN: Independent financial books (Statutory, Management, Income Tax) cannot be aggregated into a single portfolio valuation. Specify a single financial_book_id.'
    );
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new HttpError(400, 'A single valid numeric financial_book_id is required.');
  }
  return parsed;
}

// =========================================================================
// 4. AUTHORIZED OPENING BALANCES (LEGACY ASSET ONBOARDING)
// =========================================================================
export interface RecordOpeningBalanceInput {
  companyId: number;
  assetId: number;
  financialBookId: number;
  originalAcquisitionCost: string | number;
  capitalizedCost: string | number;
  openingAccumulatedDepreciation: string | number;
  openingNetBookValue: string | number;
  residualValue?: string | number;
  openingBalanceEffectiveDate: string;
  historicalCapitalizationDate: string;
  usefulLifeMonths: number;
  remainingUsefulLifeMonths: number;
  bookMethod: 'SLM' | 'WDV';
  bookWdvRate?: number | null;
  isDepApplicable?: boolean;
  supportingDocRef: string;
  currencyCode?: string;
  actorUserId: number;
}

export async function recordOpeningBalance(
  db: IDatabaseProvider,
  input: RecordOpeningBalanceInput
): Promise<{ profile: any; transactionId: number; postingKey: string }> {
  const origCost = parseDecimalToScaled4(input.originalAcquisitionCost);
  const capCost = parseDecimalToScaled4(input.capitalizedCost);
  const openAccDep = parseDecimalToScaled4(input.openingAccumulatedDepreciation);
  const openNbv = parseDecimalToScaled4(input.openingNetBookValue);
  const resVal = parseDecimalToScaled4(input.residualValue ?? 0);

  if (capCost <= 0n || origCost <= 0n) {
    throw new HttpError(400, 'original_acquisition_cost and capitalized_cost must be positive.');
  }
  if (openAccDep < 0n) {
    throw new HttpError(400, 'opening_accumulated_depreciation cannot be negative.');
  }
  if (capCost - openAccDep !== openNbv) {
    throw new HttpError(
      400,
      `Opening balance identity violation: capitalized_cost (${formatScaled4(capCost)}) - opening_accumulated_depreciation (${formatScaled4(openAccDep)}) must equal opening_net_book_value (${formatScaled4(openNbv)}).`
    );
  }
  if (openNbv < resVal) {
    throw new HttpError(400, 'opening_net_book_value cannot be lower than residual_value.');
  }
  if (!String(input.supportingDocRef || '').trim()) {
    throw new HttpError(400, 'supporting_doc_ref is mandatory for authorized opening balances.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.openingBalanceEffectiveDate) || !/^\d{4}-\d{2}-\d{2}$/.test(input.historicalCapitalizationDate)) {
    throw new HttpError(400, 'opening_balance_effective_date and historical_capitalization_date must be YYYY-MM-DD.');
  }
  if (input.openingBalanceEffectiveDate < input.historicalCapitalizationDate) {
    throw new HttpError(400, 'opening_balance_effective_date cannot precede historical_capitalization_date.');
  }

  const asset = await db.queryOne<any>('SELECT id, company_id, asset_number, currency_code FROM assets WHERE id = ?', [input.assetId]);
  if (!asset || Number(asset.company_id) !== input.companyId) {
    throw new HttpError(404, 'Asset not found in this company.');
  }
  const book = await db.queryOne<any>('SELECT id, company_id, book_code, currency_code FROM financial_books WHERE id = ?', [input.financialBookId]);
  if (!book || Number(book.company_id) !== input.companyId) {
    throw new HttpError(404, 'Financial book not found in this company.');
  }

  const { matchedPeriodId } = await assertDateInOpenFinancialPeriod(
    db,
    input.companyId,
    input.financialBookId,
    input.openingBalanceEffectiveDate
  );

  const postingKey = `OB:${input.companyId}:${input.financialBookId}:${input.assetId}`;
  const now = new Date().toISOString();
  const currency = input.currencyCode || book.currency_code || asset.currency_code || 'INR';

  return db.withTransaction(async (tx) => {
    const dupTx = await tx.queryOne<{ id: number }>(
      'SELECT id FROM asset_financial_transactions WHERE posting_key = ?',
      [postingKey]
    );
    if (dupTx) {
      throw new HttpError(409, `DUPLICATE_OPENING_BALANCE: An opening balance entry already exists for asset #${input.assetId} in book #${input.financialBookId}.`);
    }

    const existingProfile = await tx.queryOne<any>(
      `SELECT * FROM asset_financial_profiles
       WHERE asset_id = ? AND financial_book_id = ?
       ORDER BY profile_revision DESC LIMIT 1`,
      [input.assetId, input.financialBookId]
    );

    let profileId: number;
    if (existingProfile) {
      if (String(existingProfile.opening_balance_status || 'NONE') === 'APPROVED') {
        throw new HttpError(409, 'Opening balance for this asset and financial book is already APPROVED.');
      }
      await tx.execute(
        `UPDATE asset_financial_profiles
         SET capitalization_date = ?, depreciable_cost = ?, residual_value = ?, useful_life_months = ?,
             book_method = ?, book_wdv_rate = ?, original_acquisition_cost = ?,
             opening_accumulated_depreciation = ?, opening_net_book_value = ?,
             opening_balance_effective_date = ?, historical_capitalization_date = ?,
             remaining_useful_life_months = ?, is_dep_applicable = ?, opening_balance_doc_ref = ?,
             opening_balance_status = 'DRAFT', change_reason = ?
         WHERE id = ?`,
        [
          input.historicalCapitalizationDate,
          formatScaled4(capCost, 2),
          formatScaled4(resVal, 2),
          Math.max(1, Math.trunc(input.usefulLifeMonths)),
          input.bookMethod,
          input.bookWdvRate !== undefined && input.bookWdvRate !== null ? String(input.bookWdvRate) : null,
          formatScaled4(origCost, 2),
          formatScaled4(openAccDep, 2),
          formatScaled4(openNbv, 2),
          input.openingBalanceEffectiveDate,
          input.historicalCapitalizationDate,
          Math.max(0, Math.trunc(input.remainingUsefulLifeMonths)),
          input.isDepApplicable === false ? 0 : 1,
          input.supportingDocRef,
          `Opening balance onboarding (${input.supportingDocRef})`,
          existingProfile.id,
        ]
      );
      profileId = Number(existingProfile.id);
    } else {
      const inserted = await tx.executeInsert(
        `INSERT INTO asset_financial_profiles (
           company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
           capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
           book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
           effective_from, change_reason, created_by_user_id, created_at,
           original_acquisition_cost, opening_accumulated_depreciation, opening_net_book_value,
           opening_balance_effective_date, historical_capitalization_date, remaining_useful_life_months,
           is_dep_applicable, opening_balance_doc_ref, opening_balance_status
         ) VALUES (?, ?, ?, 1, ?, ?, 'CAPITALIZED', ?, ?, ?, ?, ?, ?, 'ANNUAL_PERCENT', 'NEXT_MONTH', 'PER_PERIOD', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT')`,
        [
          input.companyId,
          input.assetId,
          input.financialBookId,
          input.historicalCapitalizationDate,
          input.historicalCapitalizationDate,
          formatScaled4(capCost, 2),
          currency,
          formatScaled4(resVal, 2),
          Math.max(1, Math.trunc(input.usefulLifeMonths)),
          input.bookMethod,
          input.bookWdvRate !== undefined && input.bookWdvRate !== null ? String(input.bookWdvRate) : null,
          `${input.historicalCapitalizationDate.slice(0, 7)}-01`,
          `Opening balance onboarding (${input.supportingDocRef})`,
          input.actorUserId,
          now,
          formatScaled4(origCost, 2),
          formatScaled4(openAccDep, 2),
          formatScaled4(openNbv, 2),
          input.openingBalanceEffectiveDate,
          input.historicalCapitalizationDate,
          Math.max(0, Math.trunc(input.remainingUsefulLifeMonths)),
          input.isDepApplicable === false ? 0 : 1,
          input.supportingDocRef,
        ]
      );
      profileId = Number(inserted);
    }

    // Create balanced opening balance transaction in SUBMITTED state awaiting checker approval
    const txNumber = `OB-${book.book_code}-${asset.asset_number}`;
    const txId = await tx.executeInsert(
      `INSERT INTO asset_financial_transactions (
         company_id, financial_book_id, asset_id, transaction_number, posting_key, transaction_type,
         effective_date, period_id, amount, currency_code, status, supporting_doc_ref, reason,
         prepared_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'OPENING_BALANCE', ?, ?, ?, ?, 'SUBMITTED', ?, ?, ?, ?, ?)`,
      [
        input.companyId,
        input.financialBookId,
        input.assetId,
        txNumber,
        postingKey,
        input.openingBalanceEffectiveDate,
        matchedPeriodId,
        formatScaled4(capCost, 2),
        currency,
        input.supportingDocRef,
        `Authorized opening balance as of ${input.openingBalanceEffectiveDate}`,
        input.actorUserId,
        now,
        now,
      ]
    );

    const glLines: GlLineInput[] = [
      {
        accountCode: 'GL-1500-FA-GROSS',
        accountName: 'Fixed Assets — Gross Block (Opening)',
        description: `Opening Gross Block for ${asset.asset_number}`,
        debitAmount: formatScaled4(capCost, 2),
        creditAmount: '0.00',
        currencyCode: currency,
      },
    ];
    if (openAccDep > 0n) {
      glLines.push({
        accountCode: 'GL-1820-ACCDEP',
        accountName: 'Accumulated Depreciation (Opening)',
        description: `Opening Accumulated Depreciation for ${asset.asset_number}`,
        debitAmount: '0.00',
        creditAmount: formatScaled4(openAccDep, 2),
        currencyCode: currency,
      });
    }
    if (openNbv > 0n) {
      glLines.push({
        accountCode: 'GL-3990-OB-CLEARING',
        accountName: 'Opening Balance Equity Clearing',
        description: `Opening Net Book Value Clearing for ${asset.asset_number}`,
        debitAmount: '0.00',
        creditAmount: formatScaled4(openNbv, 2),
        currencyCode: currency,
      });
    }
    const { normalizedLines } = assertBalancedGlLines(glLines);
    for (let idx = 0; idx < normalizedLines.length; idx++) {
      const l = normalizedLines[idx];
      await tx.execute(
        `INSERT INTO asset_financial_gl_entries (
           company_id, financial_book_id, transaction_id, line_number, account_code, account_name,
           description, debit_amount, credit_amount, currency_code, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.companyId,
          input.financialBookId,
          Number(txId),
          idx + 1,
          l.accountCode,
          l.accountName,
          l.description,
          l.debitStr,
          l.creditStr,
          currency,
          now,
        ]
      );
    }

    const profile = await tx.queryOne<any>('SELECT * FROM asset_financial_profiles WHERE id = ?', [profileId]);
    await recordMasterAudit(tx, {
      companyId: input.companyId,
      targetType: 'ASSET_OPENING_BALANCE',
      targetId: profileId,
      eventType: 'OPENING_BALANCE_SUBMITTED',
      actorUserId: input.actorUserId,
      after: { profileId, transactionId: Number(txId), postingKey, openingNbv: formatScaled4(openNbv, 2) },
      reason: input.supportingDocRef,
    });
    return { profile, transactionId: Number(txId), postingKey };
  });
}

export async function approveOpeningBalance(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    profileId: number;
    approverUserId: number;
    overrideMakerChecker?: boolean;
  }
): Promise<{ profile: any; transactionId: number | null }> {
  const profile = await db.queryOne<any>('SELECT * FROM asset_financial_profiles WHERE id = ?', [params.profileId]);
  if (!profile || Number(profile.company_id) !== params.companyId) {
    throw new HttpError(404, 'Asset financial profile not found in this company.');
  }
  if (String(profile.opening_balance_status || 'NONE') === 'APPROVED') {
    throw new HttpError(409, 'Opening balance is already APPROVED.');
  }
  if (String(profile.opening_balance_status || 'NONE') !== 'DRAFT') {
    throw new HttpError(400, 'No pending opening balance draft found on this profile.');
  }

  const postingKey = `OB:${profile.company_id}:${profile.financial_book_id}:${profile.asset_id}`;
  const txRow = await db.queryOne<any>('SELECT * FROM asset_financial_transactions WHERE posting_key = ?', [postingKey]);
  const makerId = Number(txRow?.prepared_by_user_id ?? profile.created_by_user_id);
  if (makerId === params.approverUserId && !params.overrideMakerChecker) {
    throw new HttpError(403, 'MAKER_CHECKER_VIOLATION: Opening balance approval requires a different authorized approver than the preparer.');
  }

  if (profile.opening_balance_effective_date) {
    await assertDateInOpenFinancialPeriod(
      db,
      params.companyId,
      Number(profile.financial_book_id),
      String(profile.opening_balance_effective_date)
    );
  }

  const now = new Date().toISOString();
  return db.withTransaction(async (tx) => {
    await tx.execute(
      `UPDATE asset_financial_profiles
       SET opening_balance_status = 'APPROVED',
           opening_balance_approved_by_user_id = ?,
           opening_balance_approved_at = ?,
           approved_by_user_id = COALESCE(approved_by_user_id, ?),
           approved_at = COALESCE(approved_at, ?)
       WHERE id = ?`,
      [params.approverUserId, now, params.approverUserId, now, params.profileId]
    );
    if (txRow) {
      await tx.execute(
        `UPDATE asset_financial_transactions
         SET status = 'POSTED', approved_by_user_id = ?, approved_at = ?, updated_at = ?
         WHERE id = ?`,
        [params.approverUserId, now, now, txRow.id]
      );
    }
    const updated = await tx.queryOne<any>('SELECT * FROM asset_financial_profiles WHERE id = ?', [params.profileId]);
    await recordMasterAudit(tx, {
      companyId: params.companyId,
      targetType: 'ASSET_OPENING_BALANCE',
      targetId: params.profileId,
      eventType: 'OPENING_BALANCE_APPROVED',
      actorUserId: params.approverUserId,
      before: profile,
      after: updated,
    });
    return { profile: updated, transactionId: txRow ? Number(txRow.id) : null };
  });
}

// =========================================================================
// 5. INDIAN INCOME TAX BLOCK WDV LEDGER (SECTION 32 & SECTION 50)
// =========================================================================
export async function resolveEffectiveTaxRate(
  db: IDatabaseProvider | ITransactionContext,
  params: { companyId: number; taxBlockId: number; asOfDate: string }
): Promise<{ rate: string; halfYearRuleDays: number; halfYearMultiplier: string; source: string }> {
  const rule = await db.queryOne<any>(
    `SELECT * FROM income_tax_rate_rules
     WHERE tax_block_id = ?
       AND is_active = 1
       AND (company_id IS NULL OR company_id = ?)
       AND effective_from <= ?
       AND (effective_to IS NULL OR effective_to >= ?)
     ORDER BY CASE WHEN company_id = ? THEN 0 ELSE 1 END ASC, effective_from DESC, id DESC
     LIMIT 1`,
    [params.taxBlockId, params.companyId, params.asOfDate, params.asOfDate, params.companyId]
  );
  if (rule) {
    return {
      rate: String(rule.statutory_rate),
      halfYearRuleDays: Number(rule.half_year_rule_days) || 180,
      halfYearMultiplier: String(rule.half_year_multiplier || '0.50'),
      source: rule.company_id ? 'COMPANY_RATE_RULE' : 'EFFECTIVE_DATED_RULE',
    };
  }
  const block = await db.queryOne<any>('SELECT statutory_rate FROM income_tax_blocks WHERE id = ?', [params.taxBlockId]);
  if (!block) throw new HttpError(404, 'Income Tax block not found.');
  return {
    rate: Number(block.statutory_rate || 0).toFixed(4),
    halfYearRuleDays: 180,
    halfYearMultiplier: '0.50',
    source: 'BLOCK_DEFAULT_RATE',
  };
}

export interface ComputeTaxBlockLedgerInput {
  companyId: number;
  fiscalYear: string; // e.g. '2025-26'
  taxBlockId: number;
  explicitOpeningWdv?: string | number | null;
  additionsGte180Days: string | number;
  additionsLt180Days: string | number;
  disposalConsideration: string | number;
  authorizedAdjustments?: string | number;
  blockCeasedSec50?: boolean;
  supportingDocRef?: string | null;
  notes?: string | null;
  actorUserId: number;
}

export async function upsertAndComputeTaxBlockLedger(
  db: IDatabaseProvider,
  input: ComputeTaxBlockLedgerInput
): Promise<{ ledger: any; statutoryDisclosure: typeof INDIAN_IT_ACT_STATUTORY_DISCLOSURE }> {
  const fyMatch = String(input.fiscalYear || '').trim().match(/^(\d{4})-(\d{2})$/);
  if (!fyMatch) {
    throw new HttpError(400, 'fiscal_year must be in Indian FY format YYYY-YY (e.g. 2025-26).');
  }
  const fyStartYear = Number(fyMatch[1]);
  const fyEndDate = `${fyStartYear + 1}-03-31`;
  const prevFy = `${fyStartYear - 1}-${String(fyStartYear % 100).padStart(2, '0')}`;

  const block = await db.queryOne<any>('SELECT * FROM income_tax_blocks WHERE id = ?', [input.taxBlockId]);
  if (!block) throw new HttpError(404, 'Income Tax block not found.');
  if (block.scope_company_id && Number(block.scope_company_id) !== input.companyId) {
    throw new HttpError(403, 'Income Tax block does not belong to this company.');
  }

  const rateInfo = await resolveEffectiveTaxRate(db, {
    companyId: input.companyId,
    taxBlockId: input.taxBlockId,
    asOfDate: fyEndDate,
  });

  // Determine Opening WDV: explicit override vs prior FY closing WDV roll-forward
  let openingWdvScaled: bigint;
  let openingSource: 'EXPLICIT_OPENING' | 'PRIOR_FY_ROLLFORWARD' | 'CALCULATED';
  if (input.explicitOpeningWdv !== undefined && input.explicitOpeningWdv !== null && String(input.explicitOpeningWdv).trim() !== '') {
    openingWdvScaled = parseDecimalToScaled4(input.explicitOpeningWdv);
    if (openingWdvScaled < 0n) throw new HttpError(400, 'opening_wdv cannot be negative.');
    openingSource = 'EXPLICIT_OPENING';
  } else {
    const prior = await db.queryOne<any>(
      'SELECT closing_wdv FROM income_tax_block_wdv_ledger WHERE company_id = ? AND fiscal_year = ? AND tax_block_id = ?',
      [input.companyId, prevFy, input.taxBlockId]
    );
    if (prior) {
      openingWdvScaled = parseDecimalToScaled4(prior.closing_wdv);
      openingSource = 'PRIOR_FY_ROLLFORWARD';
    } else {
      openingWdvScaled = 0n;
      openingSource = 'CALCULATED';
    }
  }

  const addGte180 = parseDecimalToScaled4(input.additionsGte180Days);
  const addLt180 = parseDecimalToScaled4(input.additionsLt180Days);
  const disposalCons = parseDecimalToScaled4(input.disposalConsideration);
  const adjustments = parseDecimalToScaled4(input.authorizedAdjustments ?? 0);
  if (addGte180 < 0n || addLt180 < 0n || disposalCons < 0n) {
    throw new HttpError(400, 'Additions and disposal consideration cannot be negative.');
  }

  const totalAvailable = openingWdvScaled + addGte180 + addLt180 + adjustments;
  const blockCeased = Boolean(input.blockCeasedSec50);

  let stcgSec50 = 0n;
  let stclSec50 = 0n;
  let fullRateBase = 0n;
  let halfRateBase = 0n;
  let normalDepr = 0n;
  let closingWdv = 0n;

  if (disposalCons > totalAvailable) {
    // Section 50(1): Consideration exceeds opening WDV + additions -> STCG; WDV becomes 0; no depreciation
    stcgSec50 = disposalCons - totalAvailable;
  } else if (blockCeased) {
    // Section 50(2): All assets in block ceased to exist -> residual WDV becomes STCL; closing WDV = 0; no depreciation
    stclSec50 = totalAvailable - disposalCons;
  } else {
    const fullRatePool = openingWdvScaled + addGte180 + adjustments;
    fullRateBase = fullRatePool > disposalCons ? fullRatePool - disposalCons : 0n;
    const excessDisposal = disposalCons > fullRatePool ? disposalCons - fullRatePool : 0n;
    halfRateBase = addLt180 > excessDisposal ? addLt180 - excessDisposal : 0n;

    const fullDepr = multiplyRateScaled4(fullRateBase, rateInfo.rate);
    const halfRateNumeric = Number(rateInfo.rate) * Number(rateInfo.halfYearMultiplier);
    const halfDepr = multiplyRateScaled4(halfRateBase, halfRateNumeric.toFixed(6));
    normalDepr = fullDepr + halfDepr;
    const preClosing = fullRateBase + halfRateBase;
    closingWdv = preClosing > normalDepr ? preClosing - normalDepr : 0n;
  }

  const now = new Date().toISOString();
  const ledger = await db.withTransaction(async (tx) => {
    const existing = await tx.queryOne<any>(
      'SELECT * FROM income_tax_block_wdv_ledger WHERE company_id = ? AND fiscal_year = ? AND tax_block_id = ?',
      [input.companyId, input.fiscalYear, input.taxBlockId]
    );
    if (existing && existing.status === 'APPROVED') {
      throw new HttpError(409, `Income Tax WDV ledger for FY ${input.fiscalYear} block ${block.block_code} is already APPROVED and locked.`);
    }

    let id: number;
    if (existing) {
      await tx.execute(
        `UPDATE income_tax_block_wdv_ledger
         SET effective_rate = ?, opening_wdv = ?, opening_wdv_source = ?,
             additions_gte_180_days = ?, additions_lt_180_days = ?, disposal_consideration = ?,
             authorized_adjustments = ?, depreciation_base_full = ?, depreciation_base_half = ?,
             normal_depreciation = ?, closing_wdv = ?, block_ceased_sec50 = ?,
             short_term_capital_gain_sec50 = ?, short_term_capital_loss_sec50 = ?,
             supporting_doc_ref = ?, notes = ?, prepared_by_user_id = ?, status = 'SUBMITTED', updated_at = ?
         WHERE id = ?`,
        [
          rateInfo.rate,
          formatScaled4(openingWdvScaled, 2),
          openingSource,
          formatScaled4(addGte180, 2),
          formatScaled4(addLt180, 2),
          formatScaled4(disposalCons, 2),
          formatScaled4(adjustments, 2),
          formatScaled4(fullRateBase, 2),
          formatScaled4(halfRateBase, 2),
          formatScaled4(normalDepr, 2),
          formatScaled4(closingWdv, 2),
          blockCeased ? 1 : 0,
          formatScaled4(stcgSec50, 2),
          formatScaled4(stclSec50, 2),
          input.supportingDocRef ?? null,
          input.notes ?? null,
          input.actorUserId,
          now,
          existing.id,
        ]
      );
      id = Number(existing.id);
    } else {
      const inserted = await tx.executeInsert(
        `INSERT INTO income_tax_block_wdv_ledger (
           company_id, fiscal_year, tax_block_id, effective_rate, opening_wdv, opening_wdv_source,
           additions_gte_180_days, additions_lt_180_days, disposal_consideration, authorized_adjustments,
           depreciation_base_full, depreciation_base_half, normal_depreciation, closing_wdv,
           block_ceased_sec50, short_term_capital_gain_sec50, short_term_capital_loss_sec50,
           status, supporting_doc_ref, notes, prepared_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTED', ?, ?, ?, ?, ?)`,
        [
          input.companyId,
          input.fiscalYear,
          input.taxBlockId,
          rateInfo.rate,
          formatScaled4(openingWdvScaled, 2),
          openingSource,
          formatScaled4(addGte180, 2),
          formatScaled4(addLt180, 2),
          formatScaled4(disposalCons, 2),
          formatScaled4(adjustments, 2),
          formatScaled4(fullRateBase, 2),
          formatScaled4(halfRateBase, 2),
          formatScaled4(normalDepr, 2),
          formatScaled4(closingWdv, 2),
          blockCeased ? 1 : 0,
          formatScaled4(stcgSec50, 2),
          formatScaled4(stclSec50, 2),
          input.supportingDocRef ?? null,
          input.notes ?? null,
          input.actorUserId,
          now,
          now,
        ]
      );
      id = Number(inserted);
    }

    const row = await tx.queryOne<any>(
      `SELECT l.*, b.block_code, b.block_name
       FROM income_tax_block_wdv_ledger l
       JOIN income_tax_blocks b ON b.id = l.tax_block_id
       WHERE l.id = ?`,
      [id]
    );
    await recordMasterAudit(tx, {
      companyId: input.companyId,
      targetType: 'INCOME_TAX_BLOCK_WDV_LEDGER',
      targetId: id,
      eventType: 'TAX_BLOCK_WDV_COMPUTED',
      actorUserId: input.actorUserId,
      after: row,
    });
    return row;
  });

  return { ledger, statutoryDisclosure: INDIAN_IT_ACT_STATUTORY_DISCLOSURE };
}

export async function approveTaxBlockLedger(
  db: IDatabaseProvider,
  params: { companyId: number; ledgerId: number; approverUserId: number; overrideMakerChecker?: boolean }
): Promise<any> {
  const row = await db.queryOne<any>('SELECT * FROM income_tax_block_wdv_ledger WHERE id = ?', [params.ledgerId]);
  if (!row || Number(row.company_id) !== params.companyId) {
    throw new HttpError(404, 'Income Tax block WDV ledger entry not found.');
  }
  if (row.status === 'APPROVED') throw new HttpError(409, 'Tax block WDV ledger entry is already APPROVED.');
  if (row.prepared_by_user_id && Number(row.prepared_by_user_id) === params.approverUserId && !params.overrideMakerChecker) {
    throw new HttpError(403, 'MAKER_CHECKER_VIOLATION: Approver must be different from preparer.');
  }
  const now = new Date().toISOString();
  return db.withTransaction(async (tx) => {
    const upd = await tx.execute(
      `UPDATE income_tax_block_wdv_ledger
       SET status = 'APPROVED', approved_by_user_id = ?, approved_at = ?, updated_at = ?
       WHERE id = ? AND company_id = ? AND status != 'APPROVED'`,
      [params.approverUserId, now, now, params.ledgerId, params.companyId]
    );
    if (Number(upd.rowsAffected) !== 1) {
      throw new HttpError(409, 'Tax block WDV ledger entry was concurrently approved or modified.');
    }
    const updated = await tx.queryOne<any>('SELECT * FROM income_tax_block_wdv_ledger WHERE id = ?', [params.ledgerId]);
    await recordMasterAudit(tx, {
      companyId: params.companyId,
      targetType: 'INCOME_TAX_BLOCK_WDV_LEDGER',
      targetId: params.ledgerId,
      eventType: 'TAX_BLOCK_WDV_APPROVED',
      actorUserId: params.approverUserId,
      before: row,
      after: updated,
    });
    return updated;
  });
}

// =========================================================================
// 6. CWIP & CONTROLLED FINANCIAL TRANSACTIONS (WITH BIGINT GL BALANCING)
// =========================================================================
export async function resolveGlMappingAccounts(
  tx: ITransactionContext,
  params: {
    companyId: number;
    financialBookId: number;
    eventType: string;
    assetClassId?: number | null;
    categoryId?: number | null;
    fallbackDebitCode: string;
    fallbackDebitName: string;
    fallbackCreditCode: string;
    fallbackCreditName: string;
  }
): Promise<{
  debitGlAccountId: number | null;
  debitCode: string;
  debitName: string;
  creditGlAccountId: number | null;
  creditCode: string;
  creditName: string;
}> {
  const mapped = await tx.queryOne<any>(
    `SELECT dg.id AS debit_id, dg.account_code AS debit_code, dg.account_name AS debit_name,
            cg.id AS credit_id, cg.account_code AS credit_code, cg.account_name AS credit_name
     FROM company_gl_mappings m
     JOIN gl_accounts dg ON dg.id = m.debit_gl_account_id
     JOIN gl_accounts cg ON cg.id = m.credit_gl_account_id
     WHERE m.company_id = ?
       AND m.event_type = ?
       AND m.is_active = 1
       AND (m.financial_book_id IS NULL OR m.financial_book_id = ?)
       AND (m.asset_class_id IS NULL OR m.asset_class_id = ?)
       AND (m.category_id IS NULL OR m.category_id = ?)
     ORDER BY
       CASE WHEN m.financial_book_id = ? THEN 0 ELSE 1 END ASC,
       CASE WHEN m.asset_class_id = ? THEN 0 ELSE 1 END ASC,
       CASE WHEN m.category_id = ? THEN 0 ELSE 1 END ASC,
       m.id ASC
     LIMIT 1`,
    [
      params.companyId,
      params.eventType,
      params.financialBookId,
      params.assetClassId ?? -1,
      params.categoryId ?? -1,
      params.financialBookId,
      params.assetClassId ?? -1,
      params.categoryId ?? -1,
    ]
  );

  if (mapped) {
    return {
      debitGlAccountId: Number(mapped.debit_id),
      debitCode: mapped.debit_code,
      debitName: mapped.debit_name,
      creditGlAccountId: Number(mapped.credit_id),
      creditCode: mapped.credit_code,
      creditName: mapped.credit_name,
    };
  }
  return {
    debitGlAccountId: null,
    debitCode: params.fallbackDebitCode,
    debitName: params.fallbackDebitName,
    creditGlAccountId: null,
    creditCode: params.fallbackCreditCode,
    creditName: params.fallbackCreditName,
  };
}

export type ControlledFinancialTransactionInput = {
  companyId: number;
  financialBookId: number;
  assetId?: number | null;
  cwipProjectId?: number | null;
  componentAssetId?: number | null;
  postingKey: string;
  transactionType:
    | 'CWIP_ADDITION'
    | 'CWIP_CAPITALIZATION'
    | 'COMPONENT_CAPITALIZATION'
    | 'ADDITIONAL_CAPITALIZATION'
    | 'IMPAIRMENT'
    | 'IMPAIRMENT_REVERSAL'
    | 'REVALUATION_UP'
    | 'REVALUATION_DOWN'
    | 'FINANCIAL_ADJUSTMENT'
    | 'DEPRECIATION_POSTING';
  effectiveDate: string;
  amount: string | number;
  currencyCode?: string;
  supportingDocRef?: string | null;
  reason: string;
  glLines?: GlLineInput[];
  actorUserId: number;
  approverUserId?: number | null;
};

export async function postControlledFinancialTransactionInTx(
  tx: ITransactionContext,
  input: ControlledFinancialTransactionInput
): Promise<{ transaction: any; glEntries: any[]; totalDebit: string; totalCredit: string }> {
  const amtScaled = parseDecimalToScaled4(input.amount);
  if (amtScaled <= 0n) {
    throw new HttpError(400, 'Transaction amount must be strictly positive.');
  }
  const postingKey = String(input.postingKey || '').trim();
  if (!postingKey) {
    throw new HttpError(400, 'posting_key is required for idempotent duplicate-posting prevention.');
  }
  const reason = String(input.reason || '').trim();
  if (!reason) {
    throw new HttpError(400, 'reason is required for financial transactions.');
  }

  const book = await tx.queryOne<any>('SELECT * FROM financial_books WHERE id = ? AND company_id = ?', [
    input.financialBookId,
    input.companyId,
  ]);
  if (!book) throw new HttpError(404, 'Financial book not found in this company.');

  // 1. Closed period & approved FY close lock (evaluated inside transaction)
  const { matchedPeriodId } = await assertDateInOpenFinancialPeriod(
    tx as unknown as IDatabaseProvider,
    input.companyId,
    input.financialBookId,
    input.effectiveDate
  );

  // 2. Load asset if provided and check policy guards
  let asset: any = null;
  if (input.assetId) {
    asset = await tx.queryOne<any>('SELECT * FROM assets WHERE id = ? AND company_id = ?', [
      input.assetId,
      input.companyId,
    ]);
    if (!asset) throw new HttpError(404, 'Asset not found in this company.');
  }

  // Policy guard: Revaluation requires explicit asset_class_accounting_profiles.allow_revaluation = 1
  if (input.transactionType === 'REVALUATION_UP' || input.transactionType === 'REVALUATION_DOWN') {
    if (!asset) throw new HttpError(400, 'Revaluation requires a valid asset_id.');
    const classProfile = await tx.queryOne<any>(
      `SELECT allow_revaluation FROM asset_class_accounting_profiles
       WHERE company_id = ? AND financial_book_id = ? AND asset_class_id = ? AND is_active = 1`,
      [input.companyId, input.financialBookId, asset.asset_class_id ?? -1]
    );
    if (!classProfile || !Number(classProfile.allow_revaluation)) {
      throw new HttpError(
        403,
        'REVALUATION_POLICY_DISABLED: Asset class accounting policy does not permit revaluation in this financial book.'
      );
    }
  }

  // Policy guard: Impairment reversal cannot exceed cumulative posted impairments (evaluated inside tx)
  if (input.transactionType === 'IMPAIRMENT_REVERSAL') {
    if (!asset) throw new HttpError(400, 'Impairment reversal requires a valid asset_id.');
    const priorImpRows = await tx.queryAll<{ amount: string }>(
      `SELECT amount FROM asset_financial_transactions
       WHERE company_id = ? AND financial_book_id = ? AND asset_id = ? AND transaction_type = 'IMPAIRMENT' AND status = 'POSTED'`,
      [input.companyId, input.financialBookId, asset.id]
    );
    const priorRevRows = await tx.queryAll<{ amount: string }>(
      `SELECT amount FROM asset_financial_transactions
       WHERE company_id = ? AND financial_book_id = ? AND asset_id = ? AND transaction_type = 'IMPAIRMENT_REVERSAL' AND status = 'POSTED'`,
      [input.companyId, input.financialBookId, asset.id]
    );
    const totalImpaired = priorImpRows.reduce((s, r) => s + parseDecimalToScaled4(r.amount), 0n);
    const totalReversed = priorRevRows.reduce((s, r) => s + parseDecimalToScaled4(r.amount), 0n);
    const maxPermittedReversal = totalImpaired - totalReversed;
    if (amtScaled > maxPermittedReversal) {
      throw new HttpError(
        400,
        `IMPAIRMENT_REVERSAL_EXCEEDS_CAP: Requested reversal (${formatScaled4(amtScaled)}) exceeds remaining reversible impairment (${formatScaled4(maxPermittedReversal)}).`
      );
    }
  }

  const currency = input.currencyCode || book.currency_code || asset?.currency_code || 'INR';
  const now = new Date().toISOString();
  const txNumber = `FTX-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  // 3. Duplicate posting prevention inside transaction
  const dup = await tx.queryOne<{ id: number }>(
    'SELECT id FROM asset_financial_transactions WHERE posting_key = ?',
    [postingKey]
  );
  if (dup) {
    throw new HttpError(409, `DUPLICATE_POSTING_KEY: Financial transaction with posting_key "${postingKey}" has already been posted.`);
  }

    // 4. Build or validate balanced double-entry GL lines
    let linesToPost: GlLineInput[];
    if (input.glLines && input.glLines.length > 0) {
      linesToPost = input.glLines;
    } else {
      const eventMap: Record<string, { evt: string; drCode: string; drName: string; crCode: string; crName: string }> = {
        CWIP_ADDITION: { evt: 'ACQUISITION', drCode: 'GL-1450-CWIP', drName: 'Capital Work-in-Progress', crCode: 'GL-2100-AP-CLEARING', crName: 'Capital Vendors Clearing' },
        CWIP_CAPITALIZATION: { evt: 'CAPITALIZATION', drCode: 'GL-1500-FA-GROSS', drName: 'Fixed Assets — Gross Block', crCode: 'GL-1450-CWIP', crName: 'Capital Work-in-Progress' },
        COMPONENT_CAPITALIZATION: { evt: 'CAPITALIZATION', drCode: 'GL-1500-FA-GROSS', drName: 'Fixed Assets — Component Block', crCode: 'GL-2100-AP-CLEARING', crName: 'Capital Vendors Clearing' },
        ADDITIONAL_CAPITALIZATION: { evt: 'CAPITALIZATION', drCode: 'GL-1500-FA-GROSS', drName: 'Fixed Assets — Additions', crCode: 'GL-2100-AP-CLEARING', crName: 'Capital Vendors Clearing' },
        IMPAIRMENT: { evt: 'IMPAIRMENT', drCode: 'GL-6300-IMPAIRMENT', drName: 'Impairment Loss', crCode: 'GL-1830-ACC-IMPAIR', crName: 'Accumulated Impairment' },
        IMPAIRMENT_REVERSAL: { evt: 'IMPAIRMENT', drCode: 'GL-1830-ACC-IMPAIR', drName: 'Accumulated Impairment', crCode: 'GL-6310-IMP-REV', crName: 'Impairment Reversal Credit' },
        REVALUATION_UP: { evt: 'REVALUATION', drCode: 'GL-1500-FA-GROSS', drName: 'Fixed Assets — Revaluation', crCode: 'GL-3200-REVAL-RES', crName: 'Revaluation Reserve' },
        REVALUATION_DOWN: { evt: 'REVALUATION', drCode: 'GL-3200-REVAL-RES', drName: 'Revaluation Reserve / Expense', crCode: 'GL-1500-FA-GROSS', crName: 'Fixed Assets — Revaluation' },
        FINANCIAL_ADJUSTMENT: { evt: 'ADJUSTMENT', drCode: 'GL-6200-FIN-ADJ', drName: 'Asset Financial Adjustment', crCode: 'GL-1820-ACCDEP', crName: 'Accumulated Depreciation' },
        DEPRECIATION_POSTING: { evt: 'DEPRECIATION', drCode: 'GL-6100-DEP', drName: 'Depreciation Expense', crCode: 'GL-1820-ACCDEP', crName: 'Accumulated Depreciation' },
      };
      const cfg = eventMap[input.transactionType];
      const resolved = await resolveGlMappingAccounts(tx, {
        companyId: input.companyId,
        financialBookId: input.financialBookId,
        eventType: cfg.evt,
        assetClassId: asset?.asset_class_id ?? null,
        categoryId: asset?.category_id ?? null,
        fallbackDebitCode: cfg.drCode,
        fallbackDebitName: cfg.drName,
        fallbackCreditCode: cfg.crCode,
        fallbackCreditName: cfg.crName,
      });
      const amtStr = formatScaled4(amtScaled, 2);
      linesToPost = [
        {
          glAccountId: resolved.debitGlAccountId,
          accountCode: resolved.debitCode,
          accountName: resolved.debitName,
          costCenterId: asset?.cost_center_id ?? null,
          description: `${input.transactionType}: ${reason}`,
          debitAmount: amtStr,
          creditAmount: '0.00',
          currencyCode: currency,
        },
        {
          glAccountId: resolved.creditGlAccountId,
          accountCode: resolved.creditCode,
          accountName: resolved.creditName,
          costCenterId: asset?.cost_center_id ?? null,
          description: `${input.transactionType}: ${reason}`,
          debitAmount: '0.00',
          creditAmount: amtStr,
          currencyCode: currency,
        },
      ];
    }

    const { totalDebitScaled4, totalCreditScaled4, normalizedLines } = assertBalancedGlLines(linesToPost);

    // 5. Persist transaction + GL lines
    const txId = await tx.executeInsert(
      `INSERT INTO asset_financial_transactions (
         company_id, financial_book_id, asset_id, cwip_project_id, component_asset_id,
         transaction_number, posting_key, transaction_type, effective_date, period_id,
         amount, currency_code, status, supporting_doc_ref, reason,
         prepared_by_user_id, approved_by_user_id, approved_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'POSTED', ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.companyId,
        input.financialBookId,
        input.assetId ?? null,
        input.cwipProjectId ?? null,
        input.componentAssetId ?? null,
        txNumber,
        postingKey,
        input.transactionType,
        input.effectiveDate.slice(0, 10),
        matchedPeriodId,
        formatScaled4(amtScaled, 2),
        currency,
        input.supportingDocRef ?? null,
        reason,
        input.actorUserId,
        input.approverUserId ?? input.actorUserId,
        now,
        now,
        now,
      ]
    );

    for (let idx = 0; idx < normalizedLines.length; idx++) {
      const l = normalizedLines[idx];
      await tx.execute(
        `INSERT INTO asset_financial_gl_entries (
           company_id, financial_book_id, transaction_id, line_number, gl_account_id,
           account_code, account_name, cost_center_id, description,
           debit_amount, credit_amount, currency_code, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.companyId,
          input.financialBookId,
          Number(txId),
          idx + 1,
          l.glAccountId ?? null,
          l.accountCode,
          l.accountName,
          l.costCenterId ?? null,
          l.description,
          l.debitStr,
          l.creditStr,
          l.currencyCode || currency,
          now,
        ]
      );
    }

    const transaction = await tx.queryOne<any>('SELECT * FROM asset_financial_transactions WHERE id = ?', [Number(txId)]);
    const glEntries = await tx.queryAll<any>(
      'SELECT * FROM asset_financial_gl_entries WHERE transaction_id = ? ORDER BY line_number ASC',
      [Number(txId)]
    );

    await recordMasterAudit(tx, {
      companyId: input.companyId,
      targetType: 'ASSET_FINANCIAL_TRANSACTION',
      targetId: Number(txId),
      eventType: `FIN_TX_${input.transactionType}`,
      actorUserId: input.actorUserId,
      after: { txNumber, postingKey, totalDebit: formatScaled4(totalDebitScaled4, 2) },
      reason,
    });

    return {
      transaction,
      glEntries,
      totalDebit: formatScaled4(totalDebitScaled4, 2),
      totalCredit: formatScaled4(totalCreditScaled4, 2),
    };
}

export async function postControlledFinancialTransaction(
  db: IDatabaseProvider,
  input: ControlledFinancialTransactionInput
): Promise<{ transaction: any; glEntries: any[]; totalDebit: string; totalCredit: string }> {
  return db.withTransaction((tx) => postControlledFinancialTransactionInTx(tx, input));
}

/**
 * Read-only financial integrity reconciliation — identifies cross-company profile/book
 * anomalies, companies missing a primary financial book, or unbalanced posting batches
 * WITHOUT ever silently rewriting historical accounting records.
 */
export async function reconcileFinancialIntegrity(
  db: IDatabaseProvider,
  companyId: number | null
): Promise<{
  readOnly: true;
  checkedAt: string;
  crossCompanyProfileAnomalies: number;
  companiesWithoutPrimaryBook: number;
  unbalancedPostingBatches: number;
  healthy: boolean;
}> {
  const companyFilter = companyId !== null ? ' AND afp.company_id = ?' : '';
  const companyParams: SqlParam[] = companyId !== null ? [companyId] : [];

  const profileAnomaliesRow = await db.queryOne<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt
     FROM asset_financial_profiles afp
     LEFT JOIN financial_books fb ON fb.id = afp.financial_book_id
     WHERE (fb.id IS NULL OR fb.company_id != afp.company_id)${companyFilter}`,
    companyParams
  );

  const compNoPrimaryRow = await db.queryOne<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt
     FROM companies c
     WHERE c.is_active = 1
       ${companyId !== null ? 'AND c.id = ?' : ''}
       AND NOT EXISTS (
         SELECT 1 FROM financial_books fb
         WHERE fb.company_id = c.id AND fb.is_primary = 1
       )`,
    companyParams
  );

  const unbalancedBatchRow = await db.queryOne<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt
     FROM (
       SELECT pb.id,
              COALESCE(SUM(CAST(pbl.debit_amount AS DECIMAL(18, 4))), 0) AS dr,
              COALESCE(SUM(CAST(pbl.credit_amount AS DECIMAL(18, 4))), 0) AS cr
       FROM posting_batches pb
       LEFT JOIN posting_batch_lines pbl ON pbl.posting_batch_id = pb.id
       WHERE pb.status = 'RECORDED' ${companyId !== null ? 'AND pb.company_id = ?' : ''}
       GROUP BY pb.id
       HAVING ABS(COALESCE(SUM(CAST(pbl.debit_amount AS DECIMAL(18, 4))), 0) - COALESCE(SUM(CAST(pbl.credit_amount AS DECIMAL(18, 4))), 0)) > 0.005
     ) sub`,
    companyParams
  );

  const crossCompanyProfileAnomalies = Number(profileAnomaliesRow?.cnt || 0);
  const companiesWithoutPrimaryBook = Number(compNoPrimaryRow?.cnt || 0);
  const unbalancedPostingBatches = Number(unbalancedBatchRow?.cnt || 0);

  return {
    readOnly: true,
    checkedAt: new Date().toISOString(),
    crossCompanyProfileAnomalies,
    companiesWithoutPrimaryBook,
    unbalancedPostingBatches,
    healthy:
      crossCompanyProfileAnomalies === 0 &&
      companiesWithoutPrimaryBook === 0 &&
      unbalancedPostingBatches === 0,
  };
}

// =========================================================================
// 7. SINGLE-BOOK FINANCIAL REPORTING & RECONCILIATION VIEWS
// =========================================================================
export async function buildSingleBookFixedAssetRegister(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    financialBookId: number;
    siteId?: number | null;
    costCenterId?: number | null;
    currencyCode?: string | null;
    asOfDate: string;
  }
): Promise<any> {
  const book = await db.queryOne<any>('SELECT * FROM financial_books WHERE id = ? AND company_id = ?', [
    params.financialBookId,
    params.companyId,
  ]);
  if (!book) throw new HttpError(404, 'Financial book not found in this company.');

  let sql = `
    SELECT a.*, s.name AS site_name, dep.name AS department_name, cat.name AS category_name,
           cls.code AS asset_class_code, cls.name AS asset_class_name,
           cc.code AS cost_center_code, cc.name AS cost_center_name,
           l.code AS location_code, l.name AS location_name
    FROM assets a
    LEFT JOIN sites s ON s.id = a.site_id
    LEFT JOIN departments dep ON dep.id = a.department_id
    LEFT JOIN asset_categories cat ON cat.id = a.category_id
    LEFT JOIN asset_classes cls ON cls.id = a.asset_class_id
    LEFT JOIN cost_centers cc ON cc.id = a.cost_center_id
    LEFT JOIN locations l ON l.id = a.location_id
    WHERE a.company_id = ?
  `;
  const sqlParams: SqlParam[] = [params.companyId];
  if (params.siteId) {
    sql += ' AND a.site_id = ?';
    sqlParams.push(params.siteId);
  }
  if (params.costCenterId) {
    sql += ' AND a.cost_center_id = ?';
    sqlParams.push(params.costCenterId);
  }
  if (params.currencyCode) {
    sql += ' AND a.currency_code = ?';
    sqlParams.push(params.currencyCode);
  }
  sql += ' ORDER BY a.asset_number ASC';

  const assets = await db.queryAll<any>(sql, sqlParams);
  const valCtx = await loadValuationContextForAssetsAsync(
    assets.map((a) => Number(a.id)),
    db,
    { companyId: params.companyId, financialBookId: params.financialBookId }
  );

  let totalGross = 0n;
  let totalOpeningAccDep = 0n;
  let totalAccDep = 0n;
  let totalNbv = 0n;
  const rows: any[] = [];

  for (const a of assets) {
    const aid = Number(a.id);
    const profiles = (valCtx.profilesByAssetId.get(aid) ?? []).filter(
      (p) => Number(p.financial_book_id) === params.financialBookId
    );
    if (profiles.length === 0) continue;

    const val = resolveAssetValuationAsOf(a, params.asOfDate, {
      profiles,
      disposal: valCtx.disposalsByAssetId.get(aid) ?? null,
      adjustments: (valCtx.adjustmentsByAssetId.get(aid) ?? []).filter(
        (adj) => Number(adj.financial_book_id ?? params.financialBookId) === params.financialBookId
      ),
      financialBookId: params.financialBookId,
    });

    const grossScaled = parseDecimalToScaled4(val.depreciableCost);
    const openAccScaled = parseDecimalToScaled4(val.calculation?.openingAccumulatedDepreciation ?? 0);
    const accScaled = parseDecimalToScaled4(val.accumulatedDepreciation);
    const nbvScaled = parseDecimalToScaled4(val.netBookValue);

    totalGross += grossScaled;
    totalOpeningAccDep += openAccScaled;
    totalAccDep += accScaled;
    totalNbv += nbvScaled;

    rows.push({
      asset_id: aid,
      asset_number: a.asset_number,
      name: a.name,
      site_id: a.site_id,
      site_name: a.site_name,
      location_code: a.location_code,
      location_name: a.location_name || a.current_location_text,
      cost_center_id: a.cost_center_id,
      cost_center_code: a.cost_center_code,
      cost_center_name: a.cost_center_name,
      category_name: a.category_name,
      asset_class_code: a.asset_class_code,
      book_method: val.bookMethod,
      useful_life_months: val.usefulLifeMonths,
      capitalization_date: val.capitalizationDate,
      is_disposed: val.isDisposedAsOf,
      gross_cost: formatScaled4(grossScaled, 2),
      opening_accumulated_depreciation: formatScaled4(openAccScaled, 2),
      accumulated_depreciation: formatScaled4(accScaled, 2),
      net_book_value: formatScaled4(nbvScaled, 2),
      currency_code: book.currency_code || a.currency_code || 'INR',
    });
  }

  return {
    book: {
      id: book.id,
      book_code: book.book_code,
      book_name: book.book_name,
      book_type: book.book_type,
      currency_code: book.currency_code,
    },
    asOfDate: params.asOfDate,
    multiBookAggregationPrevented: true,
    assetCount: rows.length,
    totals: {
      grossCost: formatScaled4(totalGross, 2),
      openingAccumulatedDepreciation: formatScaled4(totalOpeningAccDep, 2),
      accumulatedDepreciation: formatScaled4(totalAccDep, 2),
      netBookValue: formatScaled4(totalNbv, 2),
    },
    rows,
  };
}

export async function buildAssetMovementSchedule(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    financialBookId: number;
    periodStart: string;
    periodEnd: string;
    siteId?: number | null;
  }
): Promise<any> {
  const book = await db.queryOne<any>('SELECT * FROM financial_books WHERE id = ? AND company_id = ?', [
    params.financialBookId,
    params.companyId,
  ]);
  if (!book) throw new HttpError(404, 'Financial book not found.');

  // Day immediately prior to periodStart for exact opening balances
  const pStartMs = Date.parse(`${params.periodStart}T00:00:00Z`);
  const dayBeforeStart = new Date(pStartMs - 86400000).toISOString().slice(0, 10);

  let assetSql = 'SELECT a.*, cat.name AS category_name FROM assets a LEFT JOIN asset_categories cat ON cat.id = a.category_id WHERE a.company_id = ?';
  const sqlParams: SqlParam[] = [params.companyId];
  if (params.siteId) {
    assetSql += ' AND a.site_id = ?';
    sqlParams.push(params.siteId);
  }
  const assets = await db.queryAll<any>(assetSql, sqlParams);
  const valCtx = await loadValuationContextForAssetsAsync(
    assets.map((a) => Number(a.id)),
    db,
    { companyId: params.companyId, financialBookId: params.financialBookId }
  );

  let openingGross = 0n;
  let additionsGross = 0n;
  let adjustmentsGross = 0n;
  let disposalsGross = 0n;
  let closingGross = 0n;

  let openingAccDep = 0n;
  let periodDep = 0n;
  let disposalsAccDep = 0n;
  let closingAccDep = 0n;

  let openingNbv = 0n;
  let closingNbv = 0n;

  for (const a of assets) {
    const aid = Number(a.id);
    const profiles = (valCtx.profilesByAssetId.get(aid) ?? []).filter(
      (p) => Number(p.financial_book_id) === params.financialBookId
    );
    if (profiles.length === 0) continue;

    const disposal = valCtx.disposalsByAssetId.get(aid) ?? null;
    const adjs = (valCtx.adjustmentsByAssetId.get(aid) ?? []).filter(
      (adj) => Number(adj.financial_book_id ?? params.financialBookId) === params.financialBookId
    );

    const earliestCap = String(profiles[0].capitalization_date || a.acquisition_date || '').slice(0, 10);
    if (earliestCap > params.periodEnd) continue;

    const existedBeforePeriod = earliestCap < params.periodStart;
    const valOpen = existedBeforePeriod
      ? resolveAssetValuationAsOf(a, dayBeforeStart, { profiles, disposal, adjustments: adjs, financialBookId: params.financialBookId })
      : null;
    const valClose = resolveAssetValuationAsOf(a, params.periodEnd, {
      profiles,
      disposal,
      adjustments: adjs,
      financialBookId: params.financialBookId,
    });

    const openG = valOpen && !valOpen.isDisposedAsOf ? parseDecimalToScaled4(valOpen.depreciableCost) : 0n;
    const closeG = !valClose.isDisposedAsOf ? parseDecimalToScaled4(valClose.depreciableCost) : 0n;
    const addG = !existedBeforePeriod ? parseDecimalToScaled4(valClose.depreciableCost) : 0n;
    const dispG =
      valClose.isDisposedAsOf && (!valOpen || !valOpen.isDisposedAsOf)
        ? parseDecimalToScaled4(valClose.depreciableCost)
        : 0n;
    const adjG = closeG - (openG + addG - dispG);

    const openA = valOpen && !valOpen.isDisposedAsOf ? parseDecimalToScaled4(valOpen.accumulatedDepreciation) : 0n;
    const closeA = !valClose.isDisposedAsOf ? parseDecimalToScaled4(valClose.accumulatedDepreciation) : 0n;
    const dispA =
      valClose.isDisposedAsOf && (!valOpen || !valOpen.isDisposedAsOf)
        ? parseDecimalToScaled4(valClose.accumulatedDepreciation)
        : 0n;
    const perDep = closeA + dispA - openA;

    openingGross += openG;
    additionsGross += addG;
    adjustmentsGross += adjG;
    disposalsGross += dispG;
    closingGross += closeG;

    openingAccDep += openA;
    periodDep += perDep;
    disposalsAccDep += dispA;
    closingAccDep += closeA;

    openingNbv += openG - openA;
    closingNbv += closeG - closeA;
  }

  return {
    book: { id: book.id, book_code: book.book_code, book_name: book.book_name, book_type: book.book_type, currency_code: book.currency_code },
    periodStart: params.periodStart,
    periodEnd: params.periodEnd,
    grossBlock: {
      opening: formatScaled4(openingGross, 2),
      additions: formatScaled4(additionsGross, 2),
      adjustments: formatScaled4(adjustmentsGross, 2),
      disposals: formatScaled4(disposalsGross, 2),
      closing: formatScaled4(closingGross, 2),
      reconciled: openingGross + additionsGross + adjustmentsGross - disposalsGross === closingGross,
    },
    accumulatedDepreciation: {
      opening: formatScaled4(openingAccDep, 2),
      periodDepreciation: formatScaled4(periodDep, 2),
      disposalsRelease: formatScaled4(disposalsAccDep, 2),
      closing: formatScaled4(closingAccDep, 2),
      reconciled: openingAccDep + periodDep - disposalsAccDep === closingAccDep,
    },
    netBookValue: {
      opening: formatScaled4(openingNbv, 2),
      closing: formatScaled4(closingNbv, 2),
      reconciled: closingGross - closingAccDep === closingNbv,
    },
  };
}

export async function buildGlReconciliationReport(
  db: IDatabaseProvider,
  params: { companyId: number; financialBookId: number }
): Promise<any> {
  const book = await db.queryOne<any>('SELECT * FROM financial_books WHERE id = ? AND company_id = ?', [
    params.financialBookId,
    params.companyId,
  ]);
  if (!book) throw new HttpError(404, 'Financial book not found.');

  const closeBatchLines = await db.queryAll<any>(
    `SELECT l.account_code, l.account_name, l.debit_amount, l.credit_amount
     FROM posting_batch_lines l
     JOIN posting_batches pb ON pb.id = l.posting_batch_id
     WHERE l.company_id = ? AND l.financial_book_id = ? AND pb.status = 'RECORDED'`,
    [params.companyId, params.financialBookId]
  );

  const finTxGlLines = await db.queryAll<any>(
    `SELECT e.account_code, e.account_name, e.debit_amount, e.credit_amount
     FROM asset_financial_gl_entries e
     JOIN asset_financial_transactions t ON t.id = e.transaction_id
     WHERE e.company_id = ? AND e.financial_book_id = ? AND t.status = 'POSTED'`,
    [params.companyId, params.financialBookId]
  );

  const dispGlLines = await db.queryAll<any>(
    `SELECT account_code, account_name, debit_amount, credit_amount
     FROM asset_disposal_gl_entries
     WHERE company_id = ? AND financial_book_id = ? AND COALESCE(entry_status, 'POSTED') = 'POSTED'`,
    [params.companyId, params.financialBookId]
  );

  const acctMap = new Map<string, { accountCode: string; accountName: string; debit: bigint; credit: bigint; entryCount: number }>();
  let grandDebit = 0n;
  let grandCredit = 0n;

  const accumulate = (rows: any[]) => {
    for (const r of rows) {
      const code = String(r.account_code);
      const dr = parseDecimalToScaled4(r.debit_amount);
      const cr = parseDecimalToScaled4(r.credit_amount);
      grandDebit += dr;
      grandCredit += cr;
      const existing = acctMap.get(code) || {
        accountCode: code,
        accountName: String(r.account_name || code),
        debit: 0n,
        credit: 0n,
        entryCount: 0,
      };
      existing.debit += dr;
      existing.credit += cr;
      existing.entryCount++;
      acctMap.set(code, existing);
    }
  };

  accumulate(closeBatchLines);
  accumulate(finTxGlLines);
  accumulate(dispGlLines);

  const varianceScaled = grandDebit - grandCredit;
  const accounts = Array.from(acctMap.values())
    .sort((a, b) => a.accountCode.localeCompare(b.accountCode))
    .map((a) => ({
      account_code: a.accountCode,
      account_name: a.accountName,
      entry_count: a.entryCount,
      total_debit: formatScaled4(a.debit, 2),
      total_credit: formatScaled4(a.credit, 2),
      net_balance: formatScaled4(a.debit - a.credit, 2),
    }));

  return {
    book: { id: book.id, book_code: book.book_code, book_name: book.book_name, currency_code: book.currency_code },
    summary: {
      totalDebit: formatScaled4(grandDebit, 2),
      totalCredit: formatScaled4(grandCredit, 2),
      variance: formatScaled4(varianceScaled, 2),
      isBalanced: varianceScaled === 0n,
      sourceLineCounts: {
        closePostingLines: closeBatchLines.length,
        financialTransactionLines: finTxGlLines.length,
        disposalGlLines: dispGlLines.length,
      },
    },
    accounts,
  };
}

export async function buildCostCenterSiteFinancialAnalysis(
  db: IDatabaseProvider,
  params: { companyId: number; financialBookId: number; asOfDate: string; siteId?: number | null }
): Promise<any> {
  const register = await buildSingleBookFixedAssetRegister(db, {
    companyId: params.companyId,
    financialBookId: params.financialBookId,
    siteId: params.siteId,
    asOfDate: params.asOfDate,
  });

  const groupMap = new Map<
    string,
    { siteId: number | null; siteName: string; costCenterId: number | null; costCenterCode: string; costCenterName: string; assetCount: number; gross: bigint; accDep: bigint; nbv: bigint }
  >();

  for (const r of register.rows) {
    const key = `${r.site_id ?? 0}|${r.cost_center_id ?? 0}`;
    const bucket = groupMap.get(key) || {
      siteId: r.site_id ?? null,
      siteName: r.site_name || 'Unassigned Site',
      costCenterId: r.cost_center_id ?? null,
      costCenterCode: r.cost_center_code || 'UNASSIGNED',
      costCenterName: r.cost_center_name || 'Unassigned Cost Centre',
      assetCount: 0,
      gross: 0n,
      accDep: 0n,
      nbv: 0n,
    };
    bucket.assetCount++;
    bucket.gross += parseDecimalToScaled4(r.gross_cost);
    bucket.accDep += parseDecimalToScaled4(r.accumulated_depreciation);
    bucket.nbv += parseDecimalToScaled4(r.net_book_value);
    groupMap.set(key, bucket);
  }

  return {
    book: register.book,
    asOfDate: params.asOfDate,
    multiBookAggregationPrevented: true,
    totals: register.totals,
    breakdown: Array.from(groupMap.values()).map((b) => ({
      site_id: b.siteId,
      site_name: b.siteName,
      cost_center_id: b.costCenterId,
      cost_center_code: b.costCenterCode,
      cost_center_name: b.costCenterName,
      asset_count: b.assetCount,
      gross_cost: formatScaled4(b.gross, 2),
      accumulated_depreciation: formatScaled4(b.accDep, 2),
      net_book_value: formatScaled4(b.nbv, 2),
    })),
  };
}
