import React, { useState, useEffect, useMemo } from 'react';
import { X, PlusCircle, CheckCircle2, Trash2, CalendarClock } from 'lucide-react';
import { Department, Site } from '../../types/inasset.ts';
import { BudgetForecastItem } from '../../types/itamEam.ts';
import { fetchJson } from '../../lib/api.ts';
import { formatBudgetINR } from './BudgetForecastCharts.tsx';

interface BudgetForecastItemModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSaved: () => void;
  fiscalYear: string;
  selectedCompanyId: number | null;
  departments: Department[];
  sites: Site[];
  defaultDomain: 'ITAM' | 'EAM';
  editingItem?: BudgetForecastItem | null;
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function buildFyMonthOptions(fiscalYear: string): Array<{ ym: string; label: string; quarter: string }> {
  const startYear = Number(String(fiscalYear || '2026-27').slice(0, 4)) || 2026;
  const list: Array<{ ym: string; label: string; quarter: string }> = [];
  for (let i = 0; i < 12; i++) {
    const mIdx = (3 + i) % 12;
    const y = i < 9 ? startYear : startYear + 1;
    const ym = `${y}-${String(mIdx + 1).padStart(2, '0')}`;
    const q = i < 3 ? 'Q1' : i < 6 ? 'Q2' : i < 9 ? 'Q3' : 'Q4';
    list.push({ ym, label: `${MONTH_NAMES[mIdx]} ${y} (${q})`, quarter: q });
  }
  return list;
}

const CATEGORY_OPTIONS: Record<'ITAM' | 'EAM', Array<{ value: string; label: string }>> = {
  ITAM: [
    { value: 'HARDWARE_EXPANSION', label: 'Hardware Expansion / New Fleet' },
    { value: 'INFRASTRUCTURE_PROJECT', label: 'Network / Server / Wi-Fi Project' },
    { value: 'SOFTWARE_INITIATIVE', label: 'New Software / SaaS Initiative' },
    { value: 'CLOUD_GROWTH', label: 'Cloud Infrastructure Growth (AWS/Azure/GCP)' },
    { value: 'SECURITY_COMPLIANCE', label: 'Cybersecurity / Audit / Compliance' },
    { value: 'WAN_UPGRADE', label: 'WAN / Connectivity Upgrade' },
    { value: 'OTHER', label: 'Other IT Forecast Item' },
  ],
  EAM: [
    { value: 'PLANT_UPGRADE', label: 'Plant Machinery / Facility Upgrade' },
    { value: 'HVAC_UTILITY', label: 'HVAC / Electrical / Utility Project' },
    { value: 'FLEET_EXPANSION', label: 'Fleet / Vehicle Addition' },
    { value: 'MAINTENANCE_PROJECT', label: 'Major Overhaul / Predictive Maintenance' },
    { value: 'SAFETY_CALIBRATION', label: 'Safety / Statutory Calibration Program' },
    { value: 'SPARES_BUFFER', label: 'Critical MRO Spares Stocking' },
    { value: 'OTHER', label: 'Other EAM Forecast Item' },
  ],
};

export const BudgetForecastItemModal: React.FC<BudgetForecastItemModalProps> = ({
  isOpen,
  onClose,
  onSaved,
  fiscalYear,
  selectedCompanyId,
  departments,
  sites,
  defaultDomain,
  editingItem,
}) => {
  const fyMonths = useMemo(() => buildFyMonthOptions(fiscalYear), [fiscalYear]);

  const [assetDomain, setAssetDomain] = useState<'ITAM' | 'EAM'>(defaultDomain);
  const [expenseType, setExpenseType] = useState<'CAPEX' | 'OPEX'>('CAPEX');
  const [category, setCategory] = useState<string>('INFRASTRUCTURE_PROJECT');
  const [title, setTitle] = useState<string>('');
  const [description, setDescription] = useState<string>('');
  const [departmentId, setDepartmentId] = useState<string>('');
  const [siteId, setSiteId] = useState<string>('');
  const [billingCycle, setBillingCycle] = useState<'ONE_TIME' | 'MONTHLY' | 'QUARTERLY' | 'ANNUAL'>('ONE_TIME');
  const [plannedMonth, setPlannedMonth] = useState<string>(fyMonths[0]?.ym || '2026-04');
  const [unitCost, setUnitCost] = useState<string>('150000');
  const [quantity, setQuantity] = useState<string>('1');
  const [priority, setPriority] = useState<'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'>('MEDIUM');
  const [approvalStatus, setApprovalStatus] = useState<'DRAFT' | 'PROPOSED' | 'APPROVED' | 'DEFERRED'>('PROPOSED');
  const [notes, setNotes] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    if (editingItem) {
      setAssetDomain(editingItem.asset_domain);
      setExpenseType(editingItem.expense_type);
      setCategory(editingItem.category || 'OTHER');
      setTitle(editingItem.title || '');
      setDescription(editingItem.description || '');
      setDepartmentId(editingItem.department_id ? String(editingItem.department_id) : '');
      setSiteId(editingItem.site_id ? String(editingItem.site_id) : '');
      setBillingCycle(editingItem.billing_cycle || 'ONE_TIME');
      setPlannedMonth(editingItem.planned_month || fyMonths[0]?.ym || '2026-04');
      setUnitCost(String(editingItem.unit_cost || 0));
      setQuantity(String(editingItem.quantity || 1));
      setPriority(editingItem.priority || 'MEDIUM');
      setApprovalStatus(editingItem.approval_status || 'PROPOSED');
      setNotes(editingItem.notes || '');
    } else {
      const dom = defaultDomain;
      setAssetDomain(dom);
      setExpenseType('CAPEX');
      setCategory(CATEGORY_OPTIONS[dom][0].value);
      setTitle('');
      setDescription('');
      setDepartmentId(departments[0]?.id ? String(departments[0].id) : '');
      setSiteId(sites[0]?.id ? String(sites[0].id) : '');
      setBillingCycle('ONE_TIME');
      setPlannedMonth(fyMonths[0]?.ym || '2026-04');
      setUnitCost('150000');
      setQuantity('1');
      setPriority('MEDIUM');
      setApprovalStatus('PROPOSED');
      setNotes('');
    }
  }, [isOpen, editingItem, defaultDomain, departments, sites, fyMonths]);

  // Live FY cash-flow preview calculation
  const preview = useMemo(() => {
    const qty = Math.max(1, Math.round(Number(quantity) || 1));
    const unit = Math.max(0, Number(unitCost) || 0);
    const perCycle = unit * qty;
    const startIdx = Math.max(0, fyMonths.findIndex((m) => m.ym === plannedMonth));
    let occurrences = 1;
    if (billingCycle === 'MONTHLY') {
      occurrences = Math.max(1, 12 - startIdx);
    } else if (billingCycle === 'QUARTERLY') {
      occurrences = 0;
      for (let i = startIdx; i < 12; i += 3) occurrences += 1;
      occurrences = Math.max(1, occurrences);
    }
    const fyTotal = approvalStatus === 'DEFERRED' ? 0 : perCycle * occurrences;
    return { perCycle, occurrences, fyTotal };
  }, [unitCost, quantity, billingCycle, plannedMonth, fyMonths, approvalStatus]);

  if (!isOpen) return null;

  const handleDomainChange = (nextDom: 'ITAM' | 'EAM') => {
    setAssetDomain(nextDom);
    const valid = CATEGORY_OPTIONS[nextDom].some((c) => c.value === category);
    if (!valid) {
      setCategory(CATEGORY_OPTIONS[nextDom][0].value);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError('Forecast item title is required.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const payload = {
        company_id: selectedCompanyId,
        fiscal_year: fiscalYear,
        asset_domain: assetDomain,
        expense_type: expenseType,
        category,
        title: title.trim(),
        description: description.trim() || null,
        department_id: departmentId ? Number(departmentId) : null,
        site_id: siteId ? Number(siteId) : null,
        billing_cycle: billingCycle,
        planned_month: plannedMonth,
        unit_cost: Math.max(0, Number(unitCost) || 0),
        quantity: Math.max(1, Math.round(Number(quantity) || 1)),
        priority,
        approval_status: approvalStatus,
        notes: notes.trim() || null,
      };

      if (editingItem) {
        await fetchJson(`/api/budget/items/${editingItem.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
      } else {
        await fetchJson('/api/budget/items', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }
      onSaved();
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Unable to save forecast item');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!editingItem) return;
    setDeleting(true);
    setError(null);
    try {
      await fetchJson(`/api/budget/items/${editingItem.id}`, { method: 'DELETE' });
      onSaved();
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Unable to delete forecast item');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        className="bg-white dark:bg-slate-900 rounded-2xl max-w-3xl w-full shadow-2xl flex flex-col max-h-[92vh] overflow-hidden border border-slate-200 dark:border-slate-800"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Sticky Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800 shrink-0 bg-white dark:bg-slate-900">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200 dark:border-indigo-800/70 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
              <PlusCircle className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                {editingItem ? 'Edit Planned Forecast Item' : 'Add Planned Forecast Item'}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                FY {fiscalYear} · Add custom CapEx projects or recurring OpEx initiatives into live cash-flow
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col flex-1 overflow-hidden text-xs">
          <div className="overflow-y-auto p-5 space-y-5">
            {error && (
              <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300">
                {error}
              </div>
            )}

            {/* Section 1: Classification & Identity */}
            <div>
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-3">
                Initiative Classification & Scope
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Asset Domain <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={assetDomain}
                    onChange={(e) => handleDomainChange(e.target.value as 'ITAM' | 'EAM')}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  >
                    <option value="ITAM">ITAM (IT Infrastructure & Software)</option>
                    <option value="EAM">EAM (Plant, Machinery & Facilities)</option>
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Budget Type <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={expenseType}
                    onChange={(e) => setExpenseType(e.target.value as 'CAPEX' | 'OPEX')}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  >
                    <option value="CAPEX">CapEx (Capital Expenditure)</option>
                    <option value="OPEX">OpEx (Operating Expense)</option>
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Spend Category <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  >
                    {CATEGORY_OPTIONS[assetDomain].map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="md:col-span-3">
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Forecast Line Item Title <span className="text-rose-500">*</span>
                  </label>
                  <input
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="e.g., Core Data Center UPS Battery Bank Replacement or Branch Wi-Fi 6E Rollout"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  />
                </div>

                <div className="md:col-span-3">
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Business Justification / Scope Description
                  </label>
                  <input
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="Brief scope summary for CFO / budget committee approval pack"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  />
                </div>
              </div>
            </div>

            {/* Section 2: Costing & Cash-Flow Timing */}
            <div className="pt-4 border-t border-slate-100 dark:border-slate-800">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-3">
                Costing & Cash-Flow Schedule
              </div>
              <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Billing Cadence <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={billingCycle}
                    onChange={(e) => setBillingCycle(e.target.value as any)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  >
                    <option value="ONE_TIME">One-Time Outflow</option>
                    <option value="MONTHLY">Monthly Recurring</option>
                    <option value="QUARTERLY">Quarterly Recurring</option>
                    <option value="ANNUAL">Annual Outflow</option>
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Start / Outflow Month <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={plannedMonth}
                    onChange={(e) => setPlannedMonth(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  >
                    {fyMonths.map((m) => (
                      <option key={m.ym} value={m.ym}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Quantity <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="number"
                    min={1}
                    required
                    value={quantity}
                    onChange={(e) => setQuantity(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Unit Cost (INR) <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={500}
                    required
                    value={unitCost}
                    onChange={(e) => setUnitCost(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  />
                </div>
              </div>

              {/* Live Cash-Flow Impact Summary Strip */}
              <div className="mt-3 px-4 py-2.5 rounded-lg bg-indigo-50/70 dark:bg-indigo-950/35 border border-indigo-200/80 dark:border-indigo-900/60 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <div className="flex items-center gap-2 text-indigo-800 dark:text-indigo-200">
                  <CalendarClock className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    Per Occurrence:{' '}
                    <strong className="font-mono tabular-nums">{formatBudgetINR(preview.perCycle)}</strong>
                    {' · '}
                    <strong className="font-mono tabular-nums">{preview.occurrences}</strong> cycle(s) in FY {fiscalYear}
                  </span>
                </div>
                <div className="font-mono tabular-nums font-bold text-indigo-700 dark:text-indigo-300">
                  {approvalStatus === 'DEFERRED'
                    ? 'Deferred (₹0 active FY impact)'
                    : `FY ${fiscalYear} Impact: ${formatBudgetINR(preview.fyTotal)}`}
                </div>
              </div>
            </div>

            {/* Section 3: Cost Center & Governance */}
            <div className="pt-4 border-t border-slate-100 dark:border-slate-800">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-3">
                Cost Center Allocation & Approval State
              </div>
              <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Department
                  </label>
                  <select
                    value={departmentId}
                    onChange={(e) => setDepartmentId(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  >
                    <option value="">Shared / Corporate</option>
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Site / Plant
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

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Priority
                  </label>
                  <select
                    value={priority}
                    onChange={(e) => setPriority(e.target.value as any)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  >
                    <option value="CRITICAL">Critical</option>
                    <option value="HIGH">High</option>
                    <option value="MEDIUM">Medium</option>
                    <option value="LOW">Low</option>
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Approval Status
                  </label>
                  <select
                    value={approvalStatus}
                    onChange={(e) => setApprovalStatus(e.target.value as any)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  >
                    <option value="DRAFT">Draft</option>
                    <option value="PROPOSED">Proposed</option>
                    <option value="APPROVED">Approved</option>
                    <option value="DEFERRED">Deferred (Excluded from Totals)</option>
                  </select>
                </div>

                <div className="md:col-span-4">
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Governance / Audit Notes
                  </label>
                  <textarea
                    rows={2}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Optional board reference, vendor quote number, or payback assumption..."
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 outline-none"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Sticky Footer */}
          <div className="flex items-center justify-between gap-3 px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 shrink-0">
            <div>
              {editingItem ? (
                <button
                  type="button"
                  disabled={deleting}
                  onClick={handleDelete}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg cursor-pointer disabled:opacity-50"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>{deleting ? 'Removing...' : 'Delete Item'}</span>
                </button>
              ) : (
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  Fields marked <span className="text-rose-500">*</span> are required
                </span>
              )}
            </div>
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
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>{submitting ? 'Saving...' : editingItem ? 'Update Forecast Item' : 'Add to Forecast'}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
