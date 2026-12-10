import React from 'react';
import { Lock } from 'lucide-react';
import { getCurrencyMeta } from '../../lib/currency.ts';

interface CurrencyInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
  currencyCode?: string | null;
  showLock?: boolean;
  lockTitle?: string;
  inputClassName?: string;
}

/**
 * Standardized monetary input with an integrated subtle currency symbol prefix.
 * Eliminates repeating "(INR)" or "(₹)" inside field labels and enforces crisp contrast.
 */
export const CurrencyInput: React.FC<CurrencyInputProps> = ({
  currencyCode = 'INR',
  showLock = false,
  lockTitle = 'Restricted field',
  className = '',
  inputClassName = '',
  disabled,
  ...rest
}) => {
  const meta = getCurrencyMeta(currencyCode);
  return (
    <div className={`relative flex items-center ${className}`}>
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute left-2.5 text-xs font-mono font-semibold select-none ${
          disabled ? 'text-slate-400 dark:text-slate-500' : 'text-slate-500 dark:text-slate-400'
        }`}
      >
        {meta.symbol}
      </span>
      <input
        type="number"
        disabled={disabled}
        className={`w-full pl-7 ${showLock ? 'pr-8' : 'pr-2.5'} py-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 font-mono tabular-nums transition focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:bg-slate-100 dark:disabled:bg-slate-800/70 disabled:text-slate-500 dark:disabled:text-slate-400 ${inputClassName}`}
        {...rest}
      />
      {showLock && (
        <span
          className="absolute right-2.5 inline-flex items-center"
          title={lockTitle}
        >
          <Lock className="w-3.5 h-3.5 text-slate-400" />
        </span>
      )}
    </div>
  );
};

interface CurrencyContextBadgeProps {
  currencyCode?: string | null;
  prefix?: string;
  className?: string;
}

/**
 * Compact, single-source currency indicator displayed once in form/modal headers
 * so individual field labels never need redundant "(INR)" / "(₹)" suffixes.
 */
export const CurrencyContextBadge: React.FC<CurrencyContextBadgeProps> = ({
  currencyCode = 'INR',
  prefix = 'Currency:',
  className = '',
}) => {
  const meta = getCurrencyMeta(currencyCode);
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap ${className}`}
      title={`All monetary fields in this form use ${meta.label}`}
    >
      <span className="text-slate-500 dark:text-slate-400">{prefix}</span>
      <span className="font-mono font-bold text-slate-800 dark:text-slate-100">{meta.label}</span>
    </span>
  );
};
