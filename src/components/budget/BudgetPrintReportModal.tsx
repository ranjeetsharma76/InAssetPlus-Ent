import React, { useState } from 'react';
import { X, Printer, CheckCircle2, FileText } from 'lucide-react';
import { BudgetForecastResponse } from '../../types/itamEam.ts';
import { formatBudgetINR } from './BudgetForecastCharts.tsx';

interface BudgetPrintReportModalProps {
  isOpen: boolean;
  onClose: () => void;
  forecast: BudgetForecastResponse | null;
  companyName?: string;
  generatedBy?: string;
}

export const BudgetPrintReportModal: React.FC<BudgetPrintReportModalProps> = ({
  isOpen,
  onClose,
  forecast,
  companyName = 'AssetPlus Enterprise',
  generatedBy = 'System Administrator',
}) => {
  const [includeCashflow, setIncludeCashflow] = useState(true);
  const [includeCustomItems, setIncludeCustomItems] = useState(true);
  const [includeRefresh, setIncludeRefresh] = useState(true);
  const [includeRenewals, setIncludeRenewals] = useState(true);
  const [includeTargets, setIncludeTargets] = useState(true);
  const [showPrintToast, setShowPrintToast] = useState(false);

  if (!isOpen || !forecast) return null;

  const handlePrint = () => {
    setShowPrintToast(true);
    setTimeout(() => {
      window.print();
    }, 150);
    setTimeout(() => setShowPrintToast(false), 4500);
  };

  const today = new Date().toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });

  const quarters = ['Q1', 'Q2', 'Q3', 'Q4'].map((q) => {
    const rows = forecast.monthly_cashflow.filter((m) => m.quarter === q);
    const capex = rows.reduce((s, r) => s + r.total_capex, 0);
    const opex = rows.reduce((s, r) => s + r.total_opex, 0);
    return { quarter: q, capex, opex, total: capex + opex };
  });

  const domainLabel =
    forecast.domain === 'ALL'
      ? 'Consolidated (ITAM + EAM)'
      : forecast.domain === 'ITAM'
      ? 'IT Asset Management (ITAM)'
      : 'Enterprise Asset Management (EAM)';

  return (
    <div
      className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-3 sm:p-4 print:static print:bg-white print:p-0 print:block"
      onClick={onClose}
    >
      {showPrintToast && (
        <div className="fixed top-6 right-6 z-[9999] bg-slate-900 text-white px-4 py-3 rounded-xl shadow-2xl border border-emerald-500/40 flex items-center gap-3 print:hidden">
          <div className="p-1.5 bg-emerald-500/20 text-emerald-400 rounded-lg shrink-0">
            <CheckCircle2 className="w-5 h-5" />
          </div>
          <div>
            <div className="text-xs font-bold text-white">Print Dialog Opened</div>
            <div className="text-[11px] text-slate-300">
              FY {forecast.fiscal_year} Budget &amp; Forecast pack prepared for A4 print / Save as PDF.
            </div>
          </div>
        </div>
      )}

      <div
        className="bg-white dark:bg-slate-900 rounded-2xl max-w-5xl w-full shadow-2xl flex flex-col max-h-[92vh] overflow-hidden border border-slate-200 dark:border-slate-800 print:max-w-none print:max-h-none print:shadow-none print:border-0 print:rounded-none print:bg-white"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Chrome Header (hidden on print) */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800 shrink-0 bg-white dark:bg-slate-900 print:hidden">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200 dark:border-indigo-800/70 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
              <FileText className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                Print Executive Budget &amp; Forecast Pack
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Choose the schedules to include in your A4 / PDF budget committee handover
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handlePrint}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg shadow-xs cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print / Save PDF</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
              aria-label="Close print preview"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Section Toggle Strip (hidden on print) */}
        <div className="px-5 py-3 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center gap-4 text-xs print:hidden">
          <span className="font-bold text-slate-600 dark:text-slate-300">Include Sections:</span>
          {[
            { label: 'Monthly & Quarterly Cash-Flow', checked: includeCashflow, set: setIncludeCashflow },
            { label: `Planned Forecast Items (${forecast.custom_items?.length || 0})`, checked: includeCustomItems, set: setIncludeCustomItems },
            { label: `Refresh CapEx (${forecast.refresh_pipeline.length})`, checked: includeRefresh, set: setIncludeRefresh },
            { label: `Renewals & Leases (${forecast.renewal_calendar.length})`, checked: includeRenewals, set: setIncludeRenewals },
            { label: `Dept Budget Variance (${forecast.department_variances.length})`, checked: includeTargets, set: setIncludeTargets },
          ].map((opt) => (
            <label key={opt.label} className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-slate-200">
              <input
                type="checkbox"
                checked={opt.checked}
                onChange={(e) => opt.set(e.target.checked)}
                className="rounded border-slate-300 accent-indigo-600 cursor-pointer"
              />
              <span>{opt.label}</span>
            </label>
          ))}
        </div>

        {/* Printable Document Body */}
        <div className="overflow-y-auto p-6 sm:p-8 bg-white text-slate-900 space-y-6 budget-print-report print:overflow-visible print:p-0">
          {/* Document Masthead */}
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 pb-4 border-b-2 border-slate-900">
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-widest text-slate-500">
                {companyName} · CapEx &amp; OpEx Financial Plan
              </div>
              <h1 className="text-2xl font-bold text-slate-900 mt-0.5">
                FY {forecast.fiscal_year} Asset Budget &amp; Cash-Flow Forecast
              </h1>
              <div className="text-xs text-slate-600 mt-1">
                Scope: <strong>{domainLabel}</strong> · Period: {forecast.fy_start_date} to {forecast.fy_end_date}
              </div>
            </div>
            <div className="text-xs text-slate-600 sm:text-right font-mono tabular-nums space-y-0.5">
              <div>Generated: {today}</div>
              <div>Prepared By: {generatedBy}</div>
              <div>
                Scenario: ITAM {forecast.scenario.itam_refresh_years}y / EAM {forecast.scenario.eam_refresh_years}y · +{forecast.scenario.escalation_pct}% YoY
              </div>
            </div>
          </div>

          {/* Executive Summary Metrics Table */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3 rounded-lg border border-slate-300">
              <div className="text-[10px] font-semibold uppercase text-slate-500">Total FY Forecast</div>
              <div className="text-lg font-bold font-mono tabular-nums text-slate-900 mt-1">
                {formatBudgetINR(forecast.summary.total_forecast)}
              </div>
              <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                Approved: {formatBudgetINR(forecast.summary.approved_budget_total)}
              </div>
            </div>
            <div className="p-3 rounded-lg border border-slate-300">
              <div className="text-[10px] font-semibold uppercase text-slate-500">Planned CapEx</div>
              <div className="text-lg font-bold font-mono tabular-nums text-slate-900 mt-1">
                {formatBudgetINR(forecast.summary.capex_total)}
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                {forecast.summary.refresh_assets_count} owned refresh + projects
              </div>
            </div>
            <div className="p-3 rounded-lg border border-slate-300">
              <div className="text-[10px] font-semibold uppercase text-slate-500">Recurring OpEx</div>
              <div className="text-lg font-bold font-mono tabular-nums text-slate-900 mt-1">
                {formatBudgetINR(forecast.summary.opex_total)}
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                WAN, Cloud, SAM, Master AMC &amp; Leases
              </div>
            </div>
            <div className="p-3 rounded-lg border border-slate-300">
              <div className="text-[10px] font-semibold uppercase text-slate-500">Budget Variance</div>
              <div
                className={`text-lg font-bold font-mono tabular-nums mt-1 ${
                  forecast.summary.budget_variance < 0 ? 'text-rose-700' : 'text-emerald-700'
                }`}
              >
                {forecast.summary.budget_variance >= 0 ? '+' : ''}
                {formatBudgetINR(forecast.summary.budget_variance)}
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                {forecast.summary.budget_variance < 0 ? 'Over Approved Envelope' : 'Within Approved Envelope'}
              </div>
            </div>
          </div>

          {/* Finance Book Reconciliation & Guardrails Strip */}
          <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-300 text-xs grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <div className="font-bold text-slate-800 mb-1">Fixed-Asset Finance Reconciliation</div>
              <div className="text-slate-600 font-mono tabular-nums space-y-0.5 text-[11px]">
                <div>Owned Capitalized Assets: {forecast.finance_reconciliation.owned_fleet_count}</div>
                <div>Gross Asset Block: {formatBudgetINR(forecast.finance_reconciliation.gross_acquisition_cost)}</div>
                <div>Estimated Book NBV: {formatBudgetINR(forecast.finance_reconciliation.estimated_net_book_value)}</div>
                <div>Annualized Depreciation: {formatBudgetINR(forecast.finance_reconciliation.annualized_depreciation)}/yr (CapEx/Dep: {forecast.finance_reconciliation.capex_to_depreciation_ratio.toFixed(2)}×)</div>
              </div>
            </div>
            <div>
              <div className="font-bold text-slate-800 mb-1">Financial Governance Guardrails Applied</div>
              <div className="text-slate-600 text-[11px] space-y-0.5">
                <div>• {forecast.guardrails.excluded_leased_assets_count} leased/rented device(s) excluded from CapEx refresh and billed via Lease OpEx.</div>
                <div>• {forecast.guardrails.master_amc_covered_assets_count} asset(s) governed by Master AMC contracts (legacy per-asset AMC suppressed).</div>
                <div>• SAM license reclamation opportunity: {formatBudgetINR(forecast.summary.savings_opportunity)} ({forecast.summary.reclaim_candidate_seats} idle seats).</div>
              </div>
            </div>
          </div>

          {/* 1. Quarterly & Monthly Cash-Flow Schedule */}
          {includeCashflow && (
            <div className="space-y-3">
              <h2 className="text-sm font-bold text-slate-900 border-b border-slate-300 pb-1">
                1. Quarterly &amp; Monthly Cash-Flow Schedule (FY {forecast.fiscal_year})
              </h2>
              <div className="grid grid-cols-4 gap-2 text-xs font-mono tabular-nums">
                {quarters.map((q) => (
                  <div key={q.quarter} className="p-2.5 border border-slate-300 rounded">
                    <div className="font-bold text-slate-900">{q.quarter} Total: {formatBudgetINR(q.total)}</div>
                    <div className="text-[11px] text-slate-600">CapEx: {formatBudgetINR(q.capex)}</div>
                    <div className="text-[11px] text-slate-600">OpEx: {formatBudgetINR(q.opex)}</div>
                  </div>
                ))}
              </div>
              <table className="w-full text-[11px] border-collapse border border-slate-300">
                <thead className="bg-slate-100">
                  <tr>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Month</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right">Refresh CapEx</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right">Planned CapEx</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right">Cloud + SaaS</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right">WAN + AMC</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right">Leases + MRO + Other</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right font-bold">Total Outflow</th>
                  </tr>
                </thead>
                <tbody className="font-mono tabular-nums">
                  {forecast.monthly_cashflow.map((m) => (
                    <tr key={m.ym}>
                      <td className="border border-slate-300 px-2 py-1 font-sans font-semibold">{m.label} ({m.quarter})</td>
                      <td className="border border-slate-300 px-2 py-1 text-right">{formatBudgetINR(m.hw_refresh_capex)}</td>
                      <td className="border border-slate-300 px-2 py-1 text-right">{formatBudgetINR((m.custom_capex || 0) + m.new_hire_capex)}</td>
                      <td className="border border-slate-300 px-2 py-1 text-right">{formatBudgetINR(m.cloud_iaas_opex + m.saas_sam_opex)}</td>
                      <td className="border border-slate-300 px-2 py-1 text-right">{formatBudgetINR(m.wan_links_opex + m.master_amc_opex)}</td>
                      <td className="border border-slate-300 px-2 py-1 text-right">{formatBudgetINR(m.equipment_lease_opex + m.eam_mro_opex + (m.custom_opex || 0))}</td>
                      <td className="border border-slate-300 px-2 py-1 text-right font-bold">{formatBudgetINR(m.total_outflow)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 2. Planned Forecast Items (Custom Additions) */}
          {includeCustomItems && (forecast.custom_items?.length || 0) > 0 && (
            <div className="space-y-2">
              <h2 className="text-sm font-bold text-slate-900 border-b border-slate-300 pb-1">
                2. Planned Forecast Items &amp; Initiatives ({forecast.custom_items.length})
              </h2>
              <table className="w-full text-[11px] border-collapse border border-slate-300">
                <thead className="bg-slate-100">
                  <tr>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Item Title &amp; Scope</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Domain / Type</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Dept &amp; Site</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Timing / Cadence</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Status</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right">Qty × Unit</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right font-bold">FY Impact</th>
                  </tr>
                </thead>
                <tbody>
                  {forecast.custom_items.map((item) => (
                    <tr key={item.id}>
                      <td className="border border-slate-300 px-2 py-1">
                        <div className="font-semibold">{item.title}</div>
                        {item.description && <div className="text-[10px] text-slate-500">{item.description}</div>}
                      </td>
                      <td className="border border-slate-300 px-2 py-1 font-mono">{item.asset_domain} · {item.expense_type}</td>
                      <td className="border border-slate-300 px-2 py-1">{item.department_name} / {item.site_name}</td>
                      <td className="border border-slate-300 px-2 py-1 font-mono">{item.planned_month_label} · {item.billing_cycle}</td>
                      <td className="border border-slate-300 px-2 py-1 font-semibold">{item.approval_status}</td>
                      <td className="border border-slate-300 px-2 py-1 text-right font-mono tabular-nums">
                        {item.quantity} × {formatBudgetINR(item.unit_cost)}
                      </td>
                      <td className="border border-slate-300 px-2 py-1 text-right font-mono tabular-nums font-bold">
                        {formatBudgetINR(item.fy_total_impact)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 3. Hardware & Equipment Refresh CapEx Pipeline */}
          {includeRefresh && forecast.refresh_pipeline.length > 0 && (
            <div className="space-y-2">
              <h2 className="text-sm font-bold text-slate-900 border-b border-slate-300 pb-1">
                3. Owned Asset Refresh CapEx Pipeline ({forecast.refresh_pipeline.length})
              </h2>
              <table className="w-full text-[11px] border-collapse border border-slate-300">
                <thead className="bg-slate-100">
                  <tr>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Asset #</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Asset Name &amp; Dept</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Target Window</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right">Age / Policy</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right">Est. NBV</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right font-bold">Replacement CapEx</th>
                  </tr>
                </thead>
                <tbody>
                  {forecast.refresh_pipeline.map((r) => (
                    <tr key={r.asset_id}>
                      <td className="border border-slate-300 px-2 py-1 font-mono">{r.asset_number} ({r.asset_domain})</td>
                      <td className="border border-slate-300 px-2 py-1">{r.name} · {r.department_name}</td>
                      <td className="border border-slate-300 px-2 py-1 font-mono">
                        {r.priority === 'OVERDUE_BACKLOG' ? 'Overdue Backlog' : `${r.target_quarter} (${r.target_month_label})`}
                      </td>
                      <td className="border border-slate-300 px-2 py-1 text-right font-mono tabular-nums">
                        {r.age_years.toFixed(1)}y / {r.refresh_policy_years}y
                      </td>
                      <td className="border border-slate-300 px-2 py-1 text-right font-mono tabular-nums">
                        {formatBudgetINR(r.estimated_nbv)}
                      </td>
                      <td className="border border-slate-300 px-2 py-1 text-right font-mono tabular-nums font-bold">
                        {formatBudgetINR(r.replacement_cost)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 4. Contract Renewal & Lease Return Calendar */}
          {includeRenewals && forecast.renewal_calendar.length > 0 && (
            <div className="space-y-2">
              <h2 className="text-sm font-bold text-slate-900 border-b border-slate-300 pb-1">
                4. Contract Renewal &amp; Lease Return Calendar ({forecast.renewal_calendar.length})
              </h2>
              <table className="w-full text-[11px] border-collapse border border-slate-300">
                <thead className="bg-slate-100">
                  <tr>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Ref &amp; Title</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Action</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Vendor / Provider</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Billing</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Expiry / Notice By</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right font-bold">FY Forecast</th>
                  </tr>
                </thead>
                <tbody>
                  {forecast.renewal_calendar.map((r) => (
                    <tr key={r.id}>
                      <td className="border border-slate-300 px-2 py-1">
                        <span className="font-mono font-semibold">{r.reference_number}</span> — {r.title}
                      </td>
                      <td className="border border-slate-300 px-2 py-1">{r.action_label}</td>
                      <td className="border border-slate-300 px-2 py-1">{r.vendor_name}</td>
                      <td className="border border-slate-300 px-2 py-1 font-mono">{r.billing_cycle}</td>
                      <td className="border border-slate-300 px-2 py-1 font-mono tabular-nums">
                        {r.end_date} (Notice {r.notice_deadline_date})
                      </td>
                      <td className="border border-slate-300 px-2 py-1 text-right font-mono tabular-nums font-bold">
                        {formatBudgetINR(r.forecast_fy_cost)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 5. Department Budget vs. Forecast Variance */}
          {includeTargets && forecast.department_variances.length > 0 && (
            <div className="space-y-2">
              <h2 className="text-sm font-bold text-slate-900 border-b border-slate-300 pb-1">
                5. Department Budget vs. Forecast Variance
              </h2>
              <table className="w-full text-[11px] border-collapse border border-slate-300">
                <thead className="bg-slate-100">
                  <tr>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Department (Domain)</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right">Approved Budget</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right">Total Forecast</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-right">Variance</th>
                    <th className="border border-slate-300 px-2 py-1.5 text-left">Posture</th>
                  </tr>
                </thead>
                <tbody className="font-mono tabular-nums">
                  {forecast.department_variances.map((d) => (
                    <tr key={d.id}>
                      <td className="border border-slate-300 px-2 py-1 font-sans font-semibold">
                        {d.department_name} ({d.asset_domain})
                      </td>
                      <td className="border border-slate-300 px-2 py-1 text-right">{formatBudgetINR(d.total_budget)}</td>
                      <td className="border border-slate-300 px-2 py-1 text-right font-bold">{formatBudgetINR(d.total_forecast)}</td>
                      <td
                        className={`border border-slate-300 px-2 py-1 text-right font-bold ${
                          d.variance < 0 ? 'text-rose-700' : 'text-emerald-700'
                        }`}
                      >
                        {d.variance >= 0 ? '+' : ''}
                        {formatBudgetINR(d.variance)}
                      </td>
                      <td className="border border-slate-300 px-2 py-1 font-sans">{d.status.replace('_', ' ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Approval Sign-off Block */}
          <div className="pt-6 mt-6 border-t border-slate-300 grid grid-cols-3 gap-8 text-xs text-slate-600">
            <div>
              <div className="h-8 border-b border-slate-400" />
              <div className="mt-1 font-semibold text-slate-800">Prepared By (Asset Operations)</div>
            </div>
            <div>
              <div className="h-8 border-b border-slate-400" />
              <div className="mt-1 font-semibold text-slate-800">Reviewed By (Finance Controller)</div>
            </div>
            <div>
              <div className="h-8 border-b border-slate-400" />
              <div className="mt-1 font-semibold text-slate-800">Approved By (CFO / Budget Committee)</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
