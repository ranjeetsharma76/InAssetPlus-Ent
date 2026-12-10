/**
 * Centralized Currency Utility for InAsset Enterprise Suite
 * Provides entity-aware currency formatting, symbol lookup, and compact Indian notation.
 */

export interface CurrencyMeta {
  code: string;
  symbol: string;
  locale: string;
  label: string;
}

const CURRENCY_CATALOG: Record<string, CurrencyMeta> = {
  INR: { code: 'INR', symbol: '₹', locale: 'en-IN', label: 'INR (₹)' },
  USD: { code: 'USD', symbol: '$', locale: 'en-US', label: 'USD ($)' },
  EUR: { code: 'EUR', symbol: '€', locale: 'de-DE', label: 'EUR (€)' },
  GBP: { code: 'GBP', symbol: '£', locale: 'en-GB', label: 'GBP (£)' },
  JPY: { code: 'JPY', symbol: '¥', locale: 'ja-JP', label: 'JPY (¥)' },
  AED: { code: 'AED', symbol: 'د.إ', locale: 'en-AE', label: 'AED' },
  SGD: { code: 'SGD', symbol: 'S$', locale: 'en-SG', label: 'SGD (S$)' },
};

export function getCurrencyMeta(code?: string | null): CurrencyMeta {
  const normalized = (code || 'INR').trim().toUpperCase();
  return (
    CURRENCY_CATALOG[normalized] || {
      code: normalized,
      symbol: normalized,
      locale: 'en-IN',
      label: normalized,
    }
  );
}

export function getCurrencySymbol(code?: string | null): string {
  return getCurrencyMeta(code).symbol;
}

export function resolveCompanyCurrency(
  companies?: Array<{ id: number; base_currency_code?: string | null }>,
  companyId?: number | null
): CurrencyMeta {
  if (!companies || companies.length === 0) return getCurrencyMeta('INR');
  if (companyId) {
    const match = companies.find((c) => Number(c.id) === Number(companyId));
    if (match?.base_currency_code) return getCurrencyMeta(match.base_currency_code);
  }
  const firstWithCode = companies.find((c) => c.base_currency_code);
  return getCurrencyMeta(firstWithCode?.base_currency_code || 'INR');
}

export function formatCurrency(
  val: number | string | undefined | null,
  currencyCode: string = 'INR',
  options?: { minimumFractionDigits?: number; maximumFractionDigits?: number }
): string {
  const meta = getCurrencyMeta(currencyCode);
  const num = Number(val);
  const safeNum = Number.isFinite(num) ? num : 0;
  try {
    return new Intl.NumberFormat(meta.locale, {
      style: 'currency',
      currency: meta.code,
      minimumFractionDigits: options?.minimumFractionDigits ?? 0,
      maximumFractionDigits: options?.maximumFractionDigits ?? 0,
    }).format(safeNum);
  } catch {
    return `${meta.symbol}${safeNum.toLocaleString('en-IN', {
      minimumFractionDigits: options?.minimumFractionDigits ?? 0,
      maximumFractionDigits: options?.maximumFractionDigits ?? 0,
    })}`;
  }
}

export function formatINR(
  val: number | string | undefined | null,
  decimals: number = 0
): string {
  return formatCurrency(val, 'INR', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function formatCompactCurrency(
  val: number | string | undefined | null,
  currencyCode: string = 'INR'
): string {
  const meta = getCurrencyMeta(currencyCode);
  const num = Number(val) || 0;
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';

  if (meta.code === 'INR') {
    if (abs >= 1_00_00_000) return `${sign}${meta.symbol}${(abs / 1_00_00_000).toFixed(2)} Cr`;
    if (abs >= 1_00_000) return `${sign}${meta.symbol}${(abs / 1_00_000).toFixed(2)} L`;
    return formatCurrency(num, 'INR', { maximumFractionDigits: 0 });
  }

  if (abs >= 1_000_000_000) return `${sign}${meta.symbol}${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}${meta.symbol}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}${meta.symbol}${(abs / 1_000).toFixed(1)}K`;
  return formatCurrency(num, meta.code, { maximumFractionDigits: 0 });
}
