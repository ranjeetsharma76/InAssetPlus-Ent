import React, { useEffect, useState } from 'react';
import { BookOpen } from 'lucide-react';
import { FinancialBook } from '../types/inasset.ts';
import { fetchJson } from '../lib/api.ts';

interface FinancialBookSelectorProps {
  companyId?: number | null;
  selectedBookId: number | null;
  onChange: (bookId: number | null, book: FinancialBook | null) => void;
  includeAllOption?: boolean;
  allOptionLabel?: string;
  includeInactive?: boolean;
  autoSelectPrimary?: boolean;
  label?: string;
  compact?: boolean;
  className?: string;
  onBooksLoaded?: (books: FinancialBook[]) => void;
}

export const FinancialBookSelector: React.FC<FinancialBookSelectorProps> = ({
  companyId = null,
  selectedBookId,
  onChange,
  includeAllOption = false,
  allOptionLabel = 'Primary / Default Book',
  includeInactive = false,
  autoSelectPrimary = false,
  label = 'Book',
  compact = false,
  className = '',
  onBooksLoaded,
}) => {
  const [books, setBooks] = useState<FinancialBook[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const params = new URLSearchParams();
    if (companyId) params.set('company_id', String(companyId));
    if (includeInactive) params.set('include_inactive', '1');
    const qs = params.toString() ? `?${params.toString()}` : '';

    fetchJson<FinancialBook[]>(`/api/financial-books${qs}`)
      .then((list) => {
        if (cancelled) return;
        const normalized = Array.isArray(list) ? list : [];
        setBooks(normalized);
        onBooksLoaded?.(normalized);

        if (selectedBookId !== null && !normalized.some((b) => Number(b.id) === Number(selectedBookId))) {
          if (autoSelectPrimary && normalized.length > 0) {
            const primary = normalized.find((b) => Number(b.is_primary) === 1) || normalized[0];
            onChange(Number(primary.id), primary);
          } else {
            onChange(null, null);
          }
        } else if (selectedBookId === null && autoSelectPrimary && normalized.length > 0) {
          const primary = normalized.find((b) => Number(b.is_primary) === 1) || normalized[0];
          onChange(Number(primary.id), primary);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBooks([]);
          onBooksLoaded?.([]);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [companyId, includeInactive]);

  const activeBook = books.find((b) => Number(b.id) === Number(selectedBookId)) || null;

  return (
    <div className={`inline-flex min-w-0 max-w-full items-center gap-1.5 ${className}`}>
      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-semibold text-slate-600 dark:text-slate-400 whitespace-nowrap">
        <BookOpen className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
        <span>{label}:</span>
      </span>
      <select
        value={selectedBookId === null ? '' : String(selectedBookId)}
        onChange={(e) => {
          const val = e.target.value;
          if (!val) {
            onChange(null, null);
          } else {
            const id = Number(val);
            const found = books.find((b) => Number(b.id) === id) || null;
            onChange(id, found);
          }
        }}
        disabled={loading && books.length === 0}
        aria-label="Select Financial Book"
        className={`${
          compact ? 'px-2 py-1 text-[11px]' : 'px-2.5 py-1.5 text-xs'
        } w-64 min-w-0 truncate font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-hidden focus:ring-2 focus:ring-emerald-500 cursor-pointer`}
      >
        {includeAllOption && <option value="">{allOptionLabel}</option>}
        {books.length === 0 && !includeAllOption && (
          <option value="">{loading ? 'Loading books...' : 'No financial books'}</option>
        )}
        {books.map((b) => (
          <option key={b.id} value={String(b.id)}>
            {b.book_code} — {b.book_name} ({b.book_type}
            {Number(b.is_primary) === 1 ? ' · Primary' : ''}
            {Number(b.is_active) === 0 ? ' · Inactive' : ''})
          </option>
        ))}
      </select>
      {activeBook && (
        <span className="hidden sm:inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-mono font-bold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70 whitespace-nowrap">
          {activeBook.currency_code} · {activeBook.book_type}
          {Number(activeBook.is_primary) === 1 ? ' · PRIMARY' : ''}
        </span>
      )}
    </div>
  );
};
