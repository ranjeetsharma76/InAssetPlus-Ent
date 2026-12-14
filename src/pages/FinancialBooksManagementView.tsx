import { TableSkeletonRows } from '../components/ui/TableSkeleton.tsx';
import React, { useState, useEffect, useCallback } from 'react';
import {
  BookOpen,
  Plus,
  Star,
  Edit3,
  Trash2,
  Power,
  Lock,
  CheckCircle2,
  AlertCircle,
  ShieldAlert,
  RefreshCw,
} from 'lucide-react';
import { Company, FinancialBook, User } from '../types/inasset.ts';
import { fetchJson } from '../lib/api.ts';
import { appConfirm } from '../components/ui/FeedbackProvider.tsx';

interface FinancialBooksManagementViewProps {
  currentUser: User | null;
  companies: Company[];
  selectedCompanyId: number | null;
  onBooksChanged?: () => void;
}

const BOOK_TYPES: FinancialBook['book_type'][] = [
  'STATUTORY',
  'TAX',
  'MANAGEMENT',
  'IFRS',
  'US_GAAP',
  'INTERNAL',
];

const MONTHS = [
  { value: 1, label: 'January (Jan–Dec)' },
  { value: 2, label: 'February' },
  { value: 3, label: 'March' },
  { value: 4, label: 'April (Apr–Mar · India FY)' },
  { value: 5, label: 'May' },
  { value: 6, label: 'June' },
  { value: 7, label: 'July (Jul–Jun)' },
  { value: 8, label: 'August' },
  { value: 9, label: 'September' },
  { value: 10, label: 'October (Oct–Sep)' },
  { value: 11, label: 'November' },
  { value: 12, label: 'December' },
];

export const FinancialBooksManagementView: React.FC<FinancialBooksManagementViewProps> = ({
  currentUser,
  companies,
  selectedCompanyId,
  onBooksChanged,
}) => {
  const [books, setBooks] = useState<FinancialBook[]>([]);
  const [loading, setLoading] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Modal state
  const [modalMode, setModalMode] = useState<'create' | 'edit' | null>(null);
  const [editingBook, setEditingBook] = useState<FinancialBook | null>(null);
  const [formCompanyId, setFormCompanyId] = useState<number>(
    selectedCompanyId || currentUser?.company_id || companies[0]?.id || 1
  );
  const [bookCode, setBookCode] = useState('');
  const [bookName, setBookName] = useState('');
  const [bookType, setBookType] = useState<FinancialBook['book_type']>('MANAGEMENT');
  const [currencyCode, setCurrencyCode] = useState('INR');
  const [fyStartMonth, setFyStartMonth] = useState<number>(4);
  const [description, setDescription] = useState('');
  const [isPrimary, setIsPrimary] = useState(false);

  const canManage =
    currentUser?.role_code === 'Administrator' || currentUser?.role_code === 'Finance';

  const loadBooks = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ include_inactive: '1' });
      if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
      const data = await fetchJson<FinancialBook[]>(`/api/financial-books?${params.toString()}`);
      setBooks(Array.isArray(data) ? data : []);
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to load financial books.' });
    } finally {
      setLoading(false);
    }
  }, [selectedCompanyId]);

  useEffect(() => {
    loadBooks();
  }, [loadBooks]);

  const openCreateModal = () => {
    const defaultCompId = selectedCompanyId || currentUser?.company_id || companies[0]?.id || 1;
    const comp = companies.find((c) => Number(c.id) === Number(defaultCompId));
    setEditingBook(null);
    setFormCompanyId(defaultCompId);
    setBookCode('');
    setBookName('');
    setBookType('MANAGEMENT');
    setCurrencyCode(comp?.base_currency_code || 'INR');
    setFyStartMonth(4);
    setDescription('');
    setIsPrimary(false);
    setModalMode('create');
  };

  const openEditModal = (book: FinancialBook) => {
    setEditingBook(book);
    setFormCompanyId(book.company_id);
    setBookCode(book.book_code);
    setBookName(book.book_name);
    setBookType(book.book_type);
    setCurrencyCode(book.currency_code);
    setFyStartMonth(Number(book.financial_year_start_month) || 4);
    setDescription(book.description || '');
    setIsPrimary(Number(book.is_primary) === 1);
    setModalMode('edit');
  };

  const handleSaveBook = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionLoading(true);
    setFeedback(null);
    try {
      if (modalMode === 'create') {
        await fetchJson('/api/financial-books', {
          method: 'POST',
          body: JSON.stringify({
            company_id: formCompanyId,
            book_code: bookCode.trim().toUpperCase(),
            book_name: bookName.trim(),
            book_type: bookType,
            currency_code: currencyCode.trim().toUpperCase(),
            financial_year_start_month: fyStartMonth,
            description: description.trim() || null,
            is_primary: isPrimary,
          }),
        });
        setFeedback({ type: 'success', message: `Created financial book "${bookCode.trim().toUpperCase()}".` });
      } else if (modalMode === 'edit' && editingBook) {
        const hasHistory = Boolean(editingBook.has_history);
        const payload: Record<string, any> = {
          book_name: bookName.trim(),
          description: description.trim() || null,
        };
        if (!hasHistory) {
          payload.book_code = bookCode.trim().toUpperCase();
          payload.book_type = bookType;
          payload.currency_code = currencyCode.trim().toUpperCase();
          payload.financial_year_start_month = fyStartMonth;
        }
        await fetchJson(`/api/financial-books/${editingBook.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setFeedback({ type: 'success', message: `Updated financial book "${bookName.trim()}".` });
      }
      setModalMode(null);
      await loadBooks();
      onBooksChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save financial book.' });
    } finally {
      setActionLoading(false);
    }
  };

  const handleSetPrimary = async (book: FinancialBook) => {
    const ok = await appConfirm({
      title: 'Set Primary Financial Book',
      message: `Make "${book.book_code} — ${book.book_name}" the primary default book for ${book.company_name || `Company #${book.company_id}`}?`,
      confirmLabel: 'Set as Primary',
      variant: 'primary',
    });
    if (!ok) return;
    setActionLoading(true);
    setFeedback(null);
    try {
      await fetchJson(`/api/financial-books/${book.id}/set-primary`, { method: 'POST' });
      setFeedback({ type: 'success', message: `"${book.book_code}" is now the primary financial book.` });
      await loadBooks();
      onBooksChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to set primary book.' });
    } finally {
      setActionLoading(false);
    }
  };

  const handleToggleActive = async (book: FinancialBook) => {
    const nextActive = Number(book.is_active) === 1 ? 0 : 1;
    setActionLoading(true);
    setFeedback(null);
    try {
      await fetchJson(`/api/financial-books/${book.id}`, {
        method: 'PUT',
        body: JSON.stringify({ is_active: nextActive }),
      });
      setFeedback({
        type: 'success',
        message: `"${book.book_code}" ${nextActive === 1 ? 'reactivated' : 'deactivated'}.`,
      });
      await loadBooks();
      onBooksChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to update book status.' });
    } finally {
      setActionLoading(false);
    }
  };

  const handleDeleteBook = async (book: FinancialBook) => {
    const ok = await appConfirm({
      title: 'Delete Unused Financial Book',
      message: `Permanently delete unused financial book "${book.book_code} — ${book.book_name}"? This cannot be undone.`,
      confirmLabel: 'Delete Book',
      variant: 'danger',
    });
    if (!ok) return;
    setActionLoading(true);
    setFeedback(null);
    try {
      await fetchJson(`/api/financial-books/${book.id}`, { method: 'DELETE' });
      setFeedback({ type: 'success', message: `Deleted financial book "${book.book_code}".` });
      await loadBooks();
      onBooksChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to delete financial book.' });
    } finally {
      setActionLoading(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3 flex-wrap bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3 shadow-2xs">
        <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
          <BookOpen className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          <span>
            <strong className="font-mono text-slate-900 dark:text-slate-100">{books.length}</strong> financial book(s) configured
            {' · '}
            Each company maintains independent depreciation profiles, year closes, GL posting batches, and disposal entries per book.
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={loadBooks}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>

          {canManage ? (
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-xs cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Create Financial Book</span>
            </button>
          ) : (
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-xs font-semibold">
              <ShieldAlert className="w-3.5 h-3.5" />
              <span>Read-Only ({currentUser?.role_code})</span>
            </span>
          )}
        </div>
      </div>

      {feedback && (
        <div
          className={`p-3.5 rounded-xl border text-xs flex items-center justify-between gap-3 ${
            feedback.type === 'error'
              ? 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
              : 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.type === 'error' ? (
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            )}
            <span>{feedback.message}</span>
          </div>
          <button type="button" onClick={() => setFeedback(null)} className="font-semibold underline cursor-pointer">
            Dismiss
          </button>
        </div>
      )}

      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-2xs">
        <div className="ap-table-scroll">
          <table className="w-full text-left text-xs border-collapse" aria-busy={loading}>
            <thead className="bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-semibold uppercase text-[10px]">
              <tr>
                <th className="px-4 py-3">Book Code &amp; Name</th>
                <th className="px-3 py-3">Legal Entity</th>
                <th className="px-3 py-3">Book Type</th>
                <th className="px-3 py-3">Currency &amp; FY Start</th>
                <th className="px-3 py-3 text-center">Linked Records</th>
                <th className="px-3 py-3 text-center">Status</th>
                {canManage && <th className="px-4 py-3 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {loading && books.length === 0 ? (
                <TableSkeletonRows columns={canManage ? 7 : 6} />
              ) : books.length === 0 ? (
                <tr>
                  <td colSpan={canManage ? 7 : 6} className="px-4 py-10 text-center text-slate-400">
                    No financial books found for the active company scope.
                  </td>
                </tr>
              ) : (
                books.map((book) => {
                  const primary = Number(book.is_primary) === 1;
                  const active = Number(book.is_active) === 1;
                  const hasHistory = Boolean(book.has_history);
                  const monthLabel =
                    MONTHS.find((m) => m.value === Number(book.financial_year_start_month))?.label.split(' ')[0] ||
                    `M${book.financial_year_start_month}`;

                  return (
                    <tr key={book.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300">
                            {book.book_code}
                          </span>
                          {primary && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                              <Star className="w-2.5 h-2.5 fill-current" />
                              PRIMARY
                            </span>
                          )}
                          {hasHistory && (
                            <span
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                              title="Code, type, currency, and FY start month are locked because historical financial records exist"
                            >
                              <Lock className="w-2.5 h-2.5" />
                              History Locked
                            </span>
                          )}
                        </div>
                        <div className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">{book.book_name}</div>
                        {book.description && (
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">{book.description}</div>
                        )}
                      </td>
                      <td className="px-3 py-3 text-slate-700 dark:text-slate-300">
                        <div className="font-medium">{book.company_name || `Company #${book.company_id}`}</div>
                        {book.company_code && (
                          <div className="text-[10px] font-mono text-slate-400">{book.company_code}</div>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        <span className="px-2 py-0.5 rounded font-mono text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/70">
                          {book.book_type}
                        </span>
                      </td>
                      <td className="px-3 py-3 font-mono text-slate-700 dark:text-slate-300">
                        <div>{book.currency_code}</div>
                        <div className="text-[10px] text-slate-400">FY starts {monthLabel}</div>
                      </td>
                      <td className="px-3 py-3 text-center font-mono text-[11px] text-slate-600 dark:text-slate-400">
                        <div>{book.profile_count ?? 0} profiles</div>
                        <div>
                          {book.close_count ?? 0} closes · {book.disposal_entry_count ?? 0} disposals
                        </div>
                      </td>
                      <td className="px-3 py-3 text-center">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            active
                              ? 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300'
                              : 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {active ? 'ACTIVE' : 'INACTIVE'}
                        </span>
                      </td>
                      {canManage && (
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1.5 flex-wrap justify-end">
                            <button
                              type="button"
                              onClick={() => openEditModal(book)}
                              disabled={actionLoading}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                            >
                              <Edit3 className="w-3 h-3" />
                              <span>Edit</span>
                            </button>
                            {!primary && active && (
                              <button
                                type="button"
                                onClick={() => handleSetPrimary(book)}
                                disabled={actionLoading}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 cursor-pointer"
                              >
                                <Star className="w-3 h-3" />
                                <span>Set Primary</span>
                              </button>
                            )}
                            {!primary && (
                              <button
                                type="button"
                                onClick={() => handleToggleActive(book)}
                                disabled={actionLoading}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-[11px] font-semibold text-amber-800 dark:text-amber-300 hover:bg-amber-100 cursor-pointer"
                              >
                                <Power className="w-3 h-3" />
                                <span>{active ? 'Deactivate' : 'Activate'}</span>
                              </button>
                            )}
                            {!primary && !hasHistory && (
                              <button
                                type="button"
                                onClick={() => handleDeleteBook(book)}
                                disabled={actionLoading}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-[11px] font-semibold text-rose-700 dark:text-rose-300 hover:bg-rose-100 cursor-pointer"
                              >
                                <Trash2 className="w-3 h-3" />
                                <span>Delete</span>
                              </button>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create / Edit Financial Book Modal */}
      {modalMode && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-4 text-xs">
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                {modalMode === 'create' ? 'Create Financial Book' : `Edit Financial Book (${editingBook?.book_code})`}
              </h2>
              {modalMode === 'edit' && editingBook?.has_history && (
                <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-1">
                  Historical profiles, closes, or disposals exist on this book. Structural fields (Code, Type, Currency, FY Start Month) are locked to preserve audit integrity.
                </p>
              )}
            </div>

            <form onSubmit={handleSaveBook} className="space-y-3.5">
              {modalMode === 'create' && currentUser?.role_code === 'Administrator' && companies.length > 1 && (
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Legal Entity / Company</label>
                  <select
                    value={formCompanyId}
                    onChange={(e) => setFormCompanyId(Number(e.target.value))}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                  >
                    {companies.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.code} — {c.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Book Code *</label>
                  <input
                    type="text"
                    value={bookCode}
                    onChange={(e) => setBookCode(e.target.value.toUpperCase())}
                    disabled={modalMode === 'edit' && Boolean(editingBook?.has_history)}
                    placeholder="e.g. IFRS-IND, MGMT-01"
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono disabled:opacity-60"
                    required
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Book Type *</label>
                  <select
                    value={bookType}
                    onChange={(e) => setBookType(e.target.value as FinancialBook['book_type'])}
                    disabled={modalMode === 'edit' && Boolean(editingBook?.has_history)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 disabled:opacity-60"
                  >
                    {BOOK_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Book Name *</label>
                <input
                  type="text"
                  value={bookName}
                  onChange={(e) => setBookName(e.target.value)}
                  placeholder="e.g. IFRS Group Reporting Book"
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  required
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Currency Code *</label>
                  <input
                    type="text"
                    value={currencyCode}
                    onChange={(e) => setCurrencyCode(e.target.value.toUpperCase())}
                    disabled={modalMode === 'edit' && Boolean(editingBook?.has_history)}
                    maxLength={8}
                    placeholder="INR"
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono disabled:opacity-60"
                    required
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Financial Year Start Month</label>
                  <select
                    value={fyStartMonth}
                    onChange={(e) => setFyStartMonth(Number(e.target.value))}
                    disabled={modalMode === 'edit' && Boolean(editingBook?.has_history)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 disabled:opacity-60"
                  >
                    {MONTHS.map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Description / Accounting Policy Basis</label>
                <textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="e.g. Companies Act 2013 Schedule II statutory ledger or Group IFRS reporting ledger"
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg h-20"
                />
              </div>

              {modalMode === 'create' && (
                <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isPrimary}
                    onChange={(e) => setIsPrimary(e.target.checked)}
                    className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>Set as company&apos;s Primary Default Book</span>
                </label>
              )}

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setModalMode(null)}
                  className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={actionLoading}
                  className="px-4 py-2 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 font-semibold cursor-pointer disabled:opacity-60"
                >
                  {actionLoading ? 'Saving...' : modalMode === 'create' ? 'Create Book' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
