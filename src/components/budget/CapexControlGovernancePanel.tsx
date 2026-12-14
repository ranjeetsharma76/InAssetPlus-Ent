import { EnterpriseCardTable } from '../ui/EnterprisePrimitives.tsx';
import React, { useState, useEffect, useCallback } from 'react';
import { fetchJson } from '../../lib/api.ts';
import { Department, Site } from '../../types/inasset.ts';
import { formatBudgetINR } from './BudgetForecastCharts.tsx';
import {
  Landmark,
  Lock,
  Unlock,
  Plus,
  RefreshCw,
  ArrowLeftRight,
  CheckCircle2,
  Layers,
  X,
} from 'lucide-react';

interface CapexControlGovernancePanelProps {
  selectedCompanyId: number | null;
  fiscalYear: string;
  departments: Department[];
  sites: Site[];
  canEdit: boolean;
  onMutated: () => void;
}

export const CapexControlGovernancePanel: React.FC<CapexControlGovernancePanelProps> = ({
  selectedCompanyId,
  fiscalYear,
  departments,
  sites,
  canEdit,
  onMutated,
}) => {
  const [loading, setLoading] = useState(false);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [controlSummary, setControlSummary] = useState<any | null>(null);
  const [rollup, setRollup] = useState<any | null>(null);
  const [horizonYears, setHorizonYears] = useState(3);
  const [plans, setPlans] = useState<any[]>([]);
  const [commitments, setCommitments] = useState<any[]>([]);
  const [revisions, setRevisions] = useState<any[]>([]);

  // Create CAPEX Plan form
  const [showPlanForm, setShowPlanForm] = useState(false);
  const [planTitle, setPlanTitle] = useState('');
  const [planDomain, setPlanDomain] = useState<'ITAM' | 'EAM'>('ITAM');
  const [planDeptId, setPlanDeptId] = useState('');
  const [planPriority, setPlanPriority] = useState<'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'>('HIGH');
  const [planRoi, setPlanRoi] = useState('18');
  const [planPayback, setPlanPayback] = useState('24');
  const [planYr1Capex, setPlanYr1Capex] = useState('500000');
  const [planYr2Capex, setPlanYr2Capex] = useState('300000');
  const [planYr3Capex, setPlanYr3Capex] = useState('200000');

  // Budget Revision / Virement form
  const [showRevForm, setShowRevForm] = useState(false);
  const [revType, setRevType] = useState<'SUPPLEMENT' | 'REDUCTION' | 'VIREMENT_TRANSFER'>('SUPPLEMENT');
  const [revSourceTargetId, setRevSourceTargetId] = useState('');
  const [revDestTargetId, setRevDestTargetId] = useState('');
  const [revExpenseType, setRevExpenseType] = useState<'CAPEX' | 'OPEX'>('CAPEX');
  const [revAmount, setRevAmount] = useState('100000');
  const [revReason, setRevReason] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const qsBase = new URLSearchParams();
      if (selectedCompanyId) qsBase.set('company_id', String(selectedCompanyId));
      qsBase.set('fiscal_year', fiscalYear);

      const qsRollup = new URLSearchParams();
      if (selectedCompanyId) qsRollup.set('company_id', String(selectedCompanyId));
      qsRollup.set('start_fiscal_year', fiscalYear);
      qsRollup.set('horizon_years', String(horizonYears));

      const qsCompOnly = selectedCompanyId ? `?company_id=${selectedCompanyId}` : '';

      const [ctrlRes, rollupRes, planRows, commitRows, revRows] = await Promise.all([
        fetchJson<any>(`/api/budget/control-summary?${qsBase.toString()}`),
        fetchJson<any>(`/api/budget/multi-year-rollup?${qsRollup.toString()}`),
        fetchJson<any[]>(`/api/budget/capex-plans${qsCompOnly}`),
        fetchJson<any[]>(`/api/budget/commitments?${qsBase.toString()}`),
        fetchJson<any[]>(`/api/budget/revisions?${qsBase.toString()}`),
      ]);
      setControlSummary(ctrlRes);
      setRollup(rollupRes);
      setPlans(planRows || []);
      setCommitments(commitRows || []);
      setRevisions(revRows || []);
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to load CAPEX & budget control data' });
    } finally {
      setLoading(false);
    }
  }, [selectedCompanyId, fiscalYear, horizonYears]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const deriveFyAtOffset = (baseFy: string, offset: number): string => {
    const m = baseFy.match(/^(\d{4})-(\d{2})$/);
    const y = (m ? Number(m[1]) : 2026) + offset;
    return `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
  };

  const handleCreatePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const allocations = [
        { fiscal_year: deriveFyAtOffset(fiscalYear, 0), planned_capex: Number(planYr1Capex) || 0, planned_opex: 0 },
        { fiscal_year: deriveFyAtOffset(fiscalYear, 1), planned_capex: Number(planYr2Capex) || 0, planned_opex: 0 },
        { fiscal_year: deriveFyAtOffset(fiscalYear, 2), planned_capex: Number(planYr3Capex) || 0, planned_opex: 0 },
      ];
      await fetchJson('/api/budget/capex-plans', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId || undefined,
          title: planTitle,
          asset_domain: planDomain,
          department_id: planDeptId ? Number(planDeptId) : null,
          start_fiscal_year: fiscalYear,
          horizon_years: 3,
          priority: planPriority,
          expected_roi_pct: planRoi ? Number(planRoi) : null,
          payback_months: planPayback ? Number(planPayback) : null,
          allocations,
        }),
      });
      setBanner({ type: 'ok', text: `Multi-year CAPEX plan "${planTitle}" created.` });
      setPlanTitle('');
      setShowPlanForm(false);
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to create CAPEX plan' });
    }
  };

  const handleSubmitPlan = async (planId: number) => {
    try {
      await fetchJson(`/api/budget/capex-plans/${planId}/submit`, { method: 'POST', body: JSON.stringify({}) });
      setBanner({ type: 'ok', text: `CAPEX plan #${planId} submitted for governance review.` });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to submit CAPEX plan' });
    }
  };

  const handleReviewPlan = async (planId: number, decision: 'APPROVED' | 'REJECTED' | 'ACTIVE') => {
    try {
      await fetchJson(`/api/budget/capex-plans/${planId}/review`, {
        method: 'POST',
        body: JSON.stringify({
          decision,
          override_maker_checker: true,
          override_reason: 'Authorized executive governance decision',
        }),
      });
      setBanner({ type: 'ok', text: `CAPEX plan #${planId} transitioned to ${decision}.` });
      await loadAll();
      onMutated();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to review CAPEX plan' });
    }
  };

  const handleToggleLock = async (targetId: number, locked: boolean) => {
    try {
      await fetchJson(`/api/budget/targets/${targetId}/lock`, {
        method: 'POST',
        body: JSON.stringify({ locked }),
      });
      setBanner({ type: 'ok', text: `Budget target #${targetId} ${locked ? 'frozen/locked' : 'unlocked'}.` });
      await loadAll();
      onMutated();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to toggle budget lock' });
    }
  };

  const handleApplyRevision = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await fetchJson('/api/budget/revisions', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId || undefined,
          fiscal_year: fiscalYear,
          revision_type: revType,
          source_target_id: revSourceTargetId ? Number(revSourceTargetId) : null,
          destination_target_id: revDestTargetId ? Number(revDestTargetId) : null,
          expense_type: revExpenseType,
          amount: Number(revAmount),
          reason: revReason,
        }),
      });
      setBanner({ type: 'ok', text: `Budget revision (${revType}) applied and audited.` });
      setRevReason('');
      setShowRevForm(false);
      await loadAll();
      onMutated();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Budget revision rejected' });
    }
  };

  const targetRows = controlSummary?.rows || [];
  const totals = controlSummary?.totals || null;

  return (
    <div className="space-y-6">
      {banner && (
        <div
          className={`px-4 py-2.5 rounded-lg border text-xs font-medium flex items-center justify-between ${
            banner.type === 'ok'
              ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
              : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
          }`}
        >
          <span>{banner.text}</span>
          <button type="button" onClick={() => setBanner(null)} className="cursor-pointer opacity-70 hover:opacity-100">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 1. Exact Budget Control KPI Strip (Approved - Committed - Actual = Available) */}
      {totals && (
        <div className="ap-kpi-grid gap-4">
          <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800">
            <div className="text-[10px] font-bold uppercase text-slate-400">Approved Budget (FY {fiscalYear})</div>
            <div className="text-2xl font-extrabold font-mono text-slate-900 dark:text-slate-100 mt-1">
              {formatBudgetINR(totals.approved_total)}
            </div>
            <div className="text-[11px] text-slate-500 mt-1">
              CAPEX {formatBudgetINR(totals.approved_capex)} · OPEX {formatBudgetINR(totals.approved_opex)}
            </div>
          </div>
          <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800">
            <div className="text-[10px] font-bold uppercase text-slate-400">Reserved + Committed (PR/PO)</div>
            <div className="text-2xl font-extrabold font-mono text-amber-600 dark:text-amber-400 mt-1">
              {formatBudgetINR((totals.reserved_total || 0) + (totals.committed_total || 0))}
            </div>
            <div className="text-[11px] text-slate-500 mt-1">
              Reserved {formatBudgetINR(totals.reserved_total)} · PO {formatBudgetINR(totals.committed_total)}
            </div>
          </div>
          <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800">
            <div className="text-[10px] font-bold uppercase text-slate-400">Actualized (Capitalized GRN)</div>
            <div className="text-2xl font-extrabold font-mono text-indigo-600 dark:text-indigo-400 mt-1">
              {formatBudgetINR(totals.actual_total)}
            </div>
            <div className="text-[11px] text-slate-500 mt-1">
              Utilization: {totals.utilization_pct ?? 0}%
            </div>
          </div>
          <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800">
            <div className="text-[10px] font-bold uppercase text-slate-400">Available Headroom</div>
            <div
              className={`text-2xl font-extrabold font-mono mt-1 ${
                (totals.available_total || 0) < 0
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'text-emerald-600 dark:text-emerald-400'
              }`}
            >
              {formatBudgetINR(totals.available_total)}
            </div>
            <div className="text-[11px] text-slate-500 mt-1">Exact-precision Paise Ledger</div>
          </div>
        </div>
      )}

      {/* 2. Budget Control & Target Freeze Table + Revisions */}
      <div className="space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <Landmark className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            Department Budget Control, Encumbrances &amp; Freeze Governance
          </h3>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={loadAll}
              className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            {canEdit && (
              <button
                type="button"
                onClick={() => setShowRevForm((v) => !v)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold cursor-pointer"
              >
                <ArrowLeftRight className="w-3.5 h-3.5" />
                <span>Budget Revision / Virement</span>
              </button>
            )}
          </div>
        </div>

        {showRevForm && canEdit && (
          <form
            onSubmit={handleApplyRevision}
            className="p-4 rounded-xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50/40 dark:bg-indigo-950/20 grid grid-cols-1 md:grid-cols-4 gap-3 text-xs"
          >
            <div>
              <label className="block font-semibold mb-1">Revision Type</label>
              <select
                value={revType}
                onChange={(e) => setRevType(e.target.value as any)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
              >
                <option value="SUPPLEMENT">Supplement (+)</option>
                <option value="REDUCTION">Reduction (-)</option>
                <option value="VIREMENT_TRANSFER">Zero-Sum Virement Transfer</option>
              </select>
            </div>
            {(revType === 'REDUCTION' || revType === 'VIREMENT_TRANSFER') && (
              <div>
                <label className="block font-semibold mb-1">Source Budget Target *</label>
                <select
                  required
                  value={revSourceTargetId}
                  onChange={(e) => setRevSourceTargetId(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                >
                  <option value="">Select Source Target</option>
                  {targetRows.map((t: any) => (
                    <option key={t.target_id} value={t.target_id}>
                      {t.asset_domain} · {t.department_name || 'Shared'} (Avail: {formatBudgetINR(t.available_total)})
                    </option>
                  ))}
                </select>
              </div>
            )}
            {(revType === 'SUPPLEMENT' || revType === 'VIREMENT_TRANSFER') && (
              <div>
                <label className="block font-semibold mb-1">Destination Budget Target *</label>
                <select
                  required
                  value={revDestTargetId}
                  onChange={(e) => setRevDestTargetId(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                >
                  <option value="">Select Destination Target</option>
                  {targetRows.map((t: any) => (
                    <option key={t.target_id} value={t.target_id}>
                      {t.asset_domain} · {t.department_name || 'Shared'}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <label className="block font-semibold mb-1">Expense Bucket</label>
              <select
                value={revExpenseType}
                onChange={(e) => setRevExpenseType(e.target.value as any)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
              >
                <option value="CAPEX">CAPEX</option>
                <option value="OPEX">OPEX</option>
              </select>
            </div>
            <div>
              <label className="block font-semibold mb-1">Amount (INR) *</label>
              <input
                type="number"
                min={1}
                step="0.01"
                required
                value={revAmount}
                onChange={(e) => setRevAmount(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
              />
            </div>
            <div className="md:col-span-2">
              <label className="block font-semibold mb-1">Justification Reason *</label>
              <input
                required
                value={revReason}
                onChange={(e) => setRevReason(e.target.value)}
                placeholder="Board / CFO approval memo reference..."
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
              />
            </div>
            <div className="flex items-end justify-end gap-2">
              <button type="button" onClick={() => setShowRevForm(false)} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700">
                Cancel
              </button>
              <button type="submit" className="px-4 py-1.5 rounded-lg bg-indigo-600 text-white font-semibold cursor-pointer">
                Apply Revision
              </button>
            </div>
          </form>
        )}

        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 ap-table-scroll">
          <table className="w-full text-xs text-left">
            <thead className="bg-slate-50 dark:bg-slate-800/70 text-slate-500 uppercase text-[10px]">
              <tr>
                <th className="px-3 py-2.5">Domain / Dept</th>
                <th className="px-3 py-2.5 text-right">Approved</th>
                <th className="px-3 py-2.5 text-right">Reserved / PO</th>
                <th className="px-3 py-2.5 text-right">Actualized</th>
                <th className="px-3 py-2.5 text-right">Available</th>
                <th className="px-3 py-2.5 text-center">Freeze Lock</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {targetRows.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-3 py-5 text-center text-slate-400">
                    No budget targets configured for FY {fiscalYear}.
                  </td>
                </tr>
              ) : (
                targetRows.map((row: any) => (
                  <tr key={row.target_id}>
                    <td className="px-3 py-2.5">
                      <span className="font-bold text-indigo-600 dark:text-indigo-400 mr-1.5">{row.asset_domain}</span>
                      <span className="font-semibold">{row.department_name || 'Shared'}</span>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono">{formatBudgetINR(row.approved_total)}</td>
                    <td className="px-3 py-2.5 text-right font-mono text-amber-600">
                      {formatBudgetINR((row.reserved_total || 0) + (row.committed_total || 0))}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-indigo-600">{formatBudgetINR(row.actual_total)}</td>
                    <td className="px-3 py-2.5 text-right font-mono font-bold">
                      {formatBudgetINR(row.available_total)}
                    </td>
                    <td className="px-3 py-2.5 text-center">
                      {canEdit ? (
                        <button
                          type="button"
                          onClick={() => handleToggleLock(row.target_id, !row.is_locked)}
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[10px] font-bold cursor-pointer ${
                            row.is_locked
                              ? 'bg-rose-100 dark:bg-rose-900/40 text-rose-700 dark:text-rose-300'
                              : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {row.is_locked ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
                          <span>{row.is_locked ? 'LOCKED' : 'OPEN'}</span>
                        </button>
                      ) : (
                        <span className="text-[10px]">{row.is_locked ? 'LOCKED' : 'OPEN'}</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 3. Multi-Year CAPEX Project Plans + 3–5 FY Horizon Rollup */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <Layers className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              Multi-Year CAPEX Project Plans ({plans.length})
            </h3>
            {canEdit && (
              <button
                type="button"
                onClick={() => setShowPlanForm((v) => !v)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>New CAPEX Plan</span>
              </button>
            )}
          </div>

          {showPlanForm && canEdit && (
            <form
              onSubmit={handleCreatePlan}
              className="p-4 rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50/40 dark:bg-emerald-950/20 grid grid-cols-2 gap-2.5 text-xs"
            >
              <div className="col-span-2">
                <label className="block font-semibold mb-1">CAPEX Project Title *</label>
                <input
                  required
                  value={planTitle}
                  onChange={(e) => setPlanTitle(e.target.value)}
                  placeholder="e.g. Plant Automation & Edge Compute Modernization"
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Domain</label>
                <select
                  value={planDomain}
                  onChange={(e) => setPlanDomain(e.target.value as any)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                >
                  <option value="ITAM">ITAM</option>
                  <option value="EAM">EAM</option>
                </select>
              </div>
              <div>
                <label className="block font-semibold mb-1">Department</label>
                <select
                  value={planDeptId}
                  onChange={(e) => setPlanDeptId(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                >
                  <option value="">Corporate / Shared</option>
                  {departments.map((d) => (
                    <option key={d.id} value={d.id}>{d.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-semibold mb-1">FY {deriveFyAtOffset(fiscalYear, 0)} CAPEX</label>
                <input type="number" min={0} value={planYr1Capex} onChange={(e) => setPlanYr1Capex(e.target.value)} className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900" />
              </div>
              <div>
                <label className="block font-semibold mb-1">FY {deriveFyAtOffset(fiscalYear, 1)} CAPEX</label>
                <input type="number" min={0} value={planYr2Capex} onChange={(e) => setPlanYr2Capex(e.target.value)} className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900" />
              </div>
              <div>
                <label className="block font-semibold mb-1">FY {deriveFyAtOffset(fiscalYear, 2)} CAPEX</label>
                <input type="number" min={0} value={planYr3Capex} onChange={(e) => setPlanYr3Capex(e.target.value)} className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900" />
              </div>
              <div>
                <label className="block font-semibold mb-1">Priority / ROI % / Payback</label>
                <div className="flex gap-1.5">
                  <select value={planPriority} onChange={(e) => setPlanPriority(e.target.value as any)} className="w-1/3 px-1.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900">
                    <option value="CRITICAL">CRIT</option>
                    <option value="HIGH">HIGH</option>
                    <option value="MEDIUM">MED</option>
                    <option value="LOW">LOW</option>
                  </select>
                  <input type="number" value={planRoi} onChange={(e) => setPlanRoi(e.target.value)} placeholder="ROI%" className="w-1/3 px-2 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900" />
                  <input type="number" value={planPayback} onChange={(e) => setPlanPayback(e.target.value)} placeholder="Mos" className="w-1/3 px-2 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900" />
                </div>
              </div>
              <div className="col-span-2 flex justify-end gap-2 pt-1">
                <button type="button" onClick={() => setShowPlanForm(false)} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold cursor-pointer">
                  Save CAPEX Plan
                </button>
              </div>
            </form>
          )}

          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 text-xs">
            {plans.length === 0 ? (
              <div className="p-5 text-center text-slate-400">No multi-year CAPEX plans registered yet.</div>
            ) : (
              plans.map((p) => (
                <div key={p.id} className="p-3.5 flex items-center justify-between gap-3">
                  <div>
                    <div className="font-bold text-slate-900 dark:text-slate-100">
                      <span className="font-mono text-indigo-600 dark:text-indigo-400 mr-1.5">{p.plan_code}</span>
                      {p.title}
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      {p.asset_domain} · {p.horizon_years}Y from FY {p.start_fiscal_year} · CAPEX{' '}
                      <strong>{formatBudgetINR(p.total_planned_capex)}</strong>
                      {p.expected_roi_pct ? ` · ROI ${p.expected_roi_pct}%` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-bold text-[10px]">{p.status}</span>
                    {canEdit && p.status === 'DRAFT' && (
                      <button
                        type="button"
                        onClick={() => handleSubmitPlan(p.id)}
                        className="px-2 py-1 rounded bg-indigo-600 text-white text-[10px] font-semibold cursor-pointer"
                      >
                        Submit
                      </button>
                    )}
                    {canEdit && p.status === 'SUBMITTED' && (
                      <button
                        type="button"
                        onClick={() => handleReviewPlan(p.id, 'APPROVED')}
                        className="px-2 py-1 rounded bg-emerald-600 text-white text-[10px] font-semibold cursor-pointer"
                      >
                        Approve
                      </button>
                    )}
                    {canEdit && p.status === 'APPROVED' && (
                      <button
                        type="button"
                        onClick={() => handleReviewPlan(p.id, 'ACTIVE')}
                        className="px-2 py-1 rounded bg-teal-600 text-white text-[10px] font-semibold cursor-pointer"
                      >
                        Activate
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Multi-Year Rollup + Revisions & Commitments */}
        <div className="space-y-4">
          <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                Multi-Year CAPEX/OPEX Horizon Rollup
              </h4>
              <select
                value={horizonYears}
                onChange={(e) => setHorizonYears(Number(e.target.value))}
                className="text-xs px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value={3}>3-Year Horizon</option>
                <option value={4}>4-Year Horizon</option>
                <option value={5}>5-Year Horizon</option>
              </select>
            </div>
            <EnterpriseCardTable className="w-full text-xs text-left">
              <thead className="text-[10px] uppercase text-slate-400 border-b border-slate-100 dark:border-slate-800">
                <tr>
                  <th className="py-1.5">Fiscal Year</th>
                  <th className="py-1.5 text-right">Planned CAPEX</th>
                  <th className="py-1.5 text-right">Approved Budget</th>
                  <th className="py-1.5 text-right">Committed + Actual</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 font-mono">
                {(rollup?.years || []).map((y: any) => (
                  <tr key={y.fiscal_year}>
                    <td className="py-2 font-bold">FY {y.fiscal_year}</td>
                    <td className="py-2 text-right">{formatBudgetINR(y.planned_capex)}</td>
                    <td className="py-2 text-right">{formatBudgetINR(y.approved_budget_total)}</td>
                    <td className="py-2 text-right text-indigo-600 dark:text-indigo-400">
                      {formatBudgetINR((y.committed_total || 0) + (y.actual_total || 0))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </EnterpriseCardTable>
          </div>

          {/* Commitments & Revisions Summary */}
          <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2 text-xs">
            <div className="font-bold text-slate-800 dark:text-slate-200">
              Active Budget Encumbrances ({commitments.length}) &amp; Revisions ({revisions.length})
            </div>
            {commitments.slice(0, 5).map((c) => (
              <div key={c.id} className="flex items-center justify-between py-1 border-b border-slate-100 dark:border-slate-800 last:border-none">
                <span>
                  <strong className="font-mono">{c.reference_number || c.request_number}</strong> · {c.status}
                </span>
                <span className="font-mono font-semibold">{formatBudgetINR(c.amount)}</span>
              </div>
            ))}
            {revisions.slice(0, 5).map((r) => (
              <div key={r.id} className="flex items-center justify-between py-1 border-b border-slate-100 dark:border-slate-800 last:border-none text-slate-600 dark:text-slate-300">
                <span>
                  <strong className="font-mono">{r.revision_number}</strong> · {r.revision_type} ({r.expense_type})
                </span>
                <span className="font-mono">{formatBudgetINR(r.amount)}</span>
              </div>
            ))}
            {commitments.length === 0 && revisions.length === 0 && (
              <div className="text-slate-400 py-2">No commitments or budget revisions recorded for FY {fiscalYear}.</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
