import React, { useState, useEffect } from 'react';
import { X, Target, Save } from 'lucide-react';
import { Department, Site } from '../../types/inasset.ts';
import { BudgetDepartmentVariance } from '../../types/itamEam.ts';
import { fetchJson } from '../../lib/api.ts';

interface BudgetTargetModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSaved: () => void;
  fiscalYear: string;
  selectedCompanyId: number | null;
  departments: Department[];
  sites: Site[];
  defaultDomain: 'ITAM' | 'EAM';
  initialRow?: BudgetDepartmentVariance | null;
}

export const BudgetTargetModal: React.FC<BudgetTargetModalProps> = ({
  isOpen,
  onClose,
  onSaved,
  fiscalYear,
  selectedCompanyId,
  departments,
  sites,
  defaultDomain,
  initialRow,
}) => {
  const [assetDomain, setAssetDomain] = useState<'ITAM' | 'EAM'>(defaultDomain);
  const [departmentId, setDepartmentId] = useState<string>('');
  const [siteId, setSiteId] = useState<string>('');
  const [capexBudget, setCapexBudget] = useState<string>('0');
  const [opexBudget, setOpexBudget] = useState<string>('0');
  const [notes, setNotes] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    if (initialRow) {
      setAssetDomain(initialRow.asset_domain);
      setDepartmentId(initialRow.department_id ? String(initialRow.department_id) : '');
      setSiteId(initialRow.site_id ? String(initialRow.site_id) : '');
      setCapexBudget(String(initialRow.capex_budget || 0));
      setOpexBudget(String(initialRow.opex_budget || 0));
      setNotes(initialRow.notes || '');
    } else {
      setAssetDomain(defaultDomain);
      setDepartmentId(departments[0]?.id ? String(departments[0].id) : '');
      setSiteId(sites[0]?.id ? String(sites[0].id) : '');
      setCapexBudget('1500000');
      setOpexBudget('2500000');
      setNotes('');
    }
  }, [isOpen, initialRow, defaultDomain, departments, sites]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await fetchJson('/api/budget/targets', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId,
          fiscal_year: fiscalYear,
          asset_domain: assetDomain,
          department_id: departmentId ? Number(departmentId) : null,
          site_id: siteId ? Number(siteId) : null,
          capex_budget: Math.max(0, Number(capexBudget) || 0),
          opex_budget: Math.max(0, Number(opexBudget) || 0),
          notes: notes.trim() || null,
        }),
      });
      onSaved();
      onClose();
    } catch (err: any) {
      setError(err.message || 'Unable to save budget target');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl flex flex-col max-h-[92vh] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between shrink-0 bg-white dark:bg-slate-900">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200 dark:border-indigo-800/70 text-indigo-600 dark:text-indigo-400 flex items-center justify-center">
              <Target className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                {initialRow ? 'Edit Annual Budget Target' : 'Set Annual Budget Target'}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Fiscal Year FY {fiscalYear} · Approved CapEx &amp; OpEx Envelope
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col flex-1 overflow-hidden text-xs">
          <div className="overflow-y-auto p-5 space-y-4">
            {error && (
              <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300">
                {error}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Asset Domain <span className="text-rose-500">*</span>
                </label>
                <select
                  value={assetDomain}
                  onChange={(e) => setAssetDomain(e.target.value as 'ITAM' | 'EAM')}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                >
                  <option value="ITAM">ITAM (IT Assets)</option>
                  <option value="EAM">EAM (Enterprise Assets)</option>
                </select>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Department / Cost Center
                </label>
                <select
                  value={departmentId}
                  onChange={(e) => setDepartmentId(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                >
                  <option value="">Shared / Corporate Wide</option>
                  {departments.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Primary Site / Location
              </label>
              <select
                value={siteId}
                onChange={(e) => setSiteId(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
              >
                <option value="">All Sites</option>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Approved CapEx Budget (INR) <span className="text-rose-500">*</span>
                </label>
                <input
                  type="number"
                  min={0}
                  step={10000}
                  value={capexBudget}
                  onChange={(e) => setCapexBudget(e.target.value)}
                  className="w-full px-3 py-2 font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  required
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Approved OpEx Budget (INR) <span className="text-rose-500">*</span>
                </label>
                <input
                  type="number"
                  min={0}
                  step={10000}
                  value={opexBudget}
                  onChange={(e) => setOpexBudget(e.target.value)}
                  className="w-full px-3 py-2 font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  required
                />
              </div>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Budget Assumption Notes
              </label>
              <textarea
                rows={2}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="e.g., Covers 4-yr laptop refresh wave, WAN circuits & Master AMC..."
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 shrink-0">
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              Fields marked <span className="text-rose-500">*</span> are required
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 rounded-lg shadow-xs cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{submitting ? 'Saving...' : 'Save Budget Target'}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
