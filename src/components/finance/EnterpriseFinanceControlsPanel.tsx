import { EnterpriseCardTable } from '../ui/EnterprisePrimitives.tsx';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Coins,
  FileSpreadsheet,
  RefreshCw,
  Scale,
  ShieldCheck,
} from 'lucide-react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Cell,
  Legend,
} from 'recharts';
import { fetchJson } from '../../lib/api.ts';
import { StatutoryRuleTrigger } from '../help/StatutoryRuleTrigger.tsx';

function formatCompactINR(val: number): string {
  const num = Number(val) || 0;
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs >= 1e7) return `${sign}₹${(abs / 1e7).toFixed(1)}Cr`;
  if (abs >= 1e5) return `${sign}₹${(abs / 1e5).toFixed(1)}L`;
  if (abs >= 1e3) return `${sign}₹${(abs / 1e3).toFixed(0)}K`;
  return `${sign}₹${Math.round(abs)}`;
}

type FinancePanelTab = 'movement' | 'gl_recon' | 'opening_balances' | 'tax_ledger' | 'cwip';

interface Props {
  companyId: number;
  financialBookId: number | null;
  asOfDate: string;
}

export const EnterpriseFinanceControlsPanel: React.FC<Props> = ({
  companyId,
  financialBookId,
  asOfDate,
}) => {
  const [tab, setTab] = useState<FinancePanelTab>('movement');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [movement, setMovement] = useState<any | null>(null);
  const [glRecon, setGlRecon] = useState<any | null>(null);
  const [openingBalances, setOpeningBalances] = useState<any[]>([]);
  const [taxLedger, setTaxLedger] = useState<{ entries: any[]; statutoryDisclosure?: any } | null>(null);
  const [cwipReport, setCwipReport] = useState<any | null>(null);

  const yearNum = Number(asOfDate.slice(0, 4)) || 2026;
  const monthNum = Number(asOfDate.slice(5, 7)) || 3;
  const fyStart = monthNum >= 4 ? yearNum : yearNum - 1;
  const periodStart = `${fyStart}-04-01`;
  const periodEnd = `${fyStart + 1}-03-31`;

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (tab === 'movement') {
        if (!financialBookId) {
          setMovement(null);
          return;
        }
        setMovement(
          await fetchJson(
            `/api/financials/enterprise/reports/movement-schedule?company_id=${companyId}&financial_book_id=${financialBookId}&period_start=${periodStart}&period_end=${periodEnd}`
          )
        );
      } else if (tab === 'gl_recon') {
        if (!financialBookId) {
          setGlRecon(null);
          return;
        }
        setGlRecon(
          await fetchJson(
            `/api/financials/enterprise/reports/gl-reconciliation?company_id=${companyId}&financial_book_id=${financialBookId}`
          )
        );
      } else if (tab === 'opening_balances') {
        const bookQs = financialBookId ? `&financial_book_id=${financialBookId}` : '';
        setOpeningBalances(await fetchJson<any[]>(`/api/financials/enterprise/opening-balances?company_id=${companyId}${bookQs}`));
      } else if (tab === 'tax_ledger') {
        setTaxLedger(await fetchJson(`/api/financials/enterprise/tax-block-ledger?company_id=${companyId}`));
      } else if (tab === 'cwip') {
        setCwipReport(await fetchJson(`/api/financials/enterprise/reports/cwip-reconciliation?company_id=${companyId}`));
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to load enterprise financial schedule.');
    } finally {
      setLoading(false);
    }
  }, [companyId, financialBookId, periodStart, periodEnd, tab]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Schedule III Movement Waterfall series from exact BigInt-formatted server response
  const movementWaterfall = useMemo(() => {
    if (!movement) return [];
    const n = (v: any) => Number(String(v || '0').replace(/,/g, '')) || 0;
    const gOpen = n(movement.grossBlock?.opening);
    const gAdd = n(movement.grossBlock?.additions);
    const gAdj = n(movement.grossBlock?.adjustments);
    const gDisp = n(movement.grossBlock?.disposals);
    const gClose = n(movement.grossBlock?.closing);
    const accClose = n(movement.accumulatedDepreciation?.closing);
    const nbvClose = n(movement.netBookValue?.closing);

    const afterAdd = gOpen + gAdd;
    const afterAdj = afterAdd + gAdj;
    const adjBase = gAdj >= 0 ? afterAdd : Math.max(0, afterAdj);

    return [
      { step: 'Opening Gross', base: 0, delta: Math.max(0, gOpen), actual: gOpen, fill: '#64748b' },
      { step: '+ Additions', base: gOpen, delta: Math.max(0, gAdd), actual: gAdd, fill: '#0ea5e9' },
      { step: '± Adjustments', base: adjBase, delta: Math.abs(gAdj), actual: gAdj, fill: gAdj >= 0 ? '#6366f1' : '#f59e0b' },
      { step: '- Disposals', base: Math.max(0, gClose), delta: Math.max(0, gDisp), actual: -gDisp, fill: '#ef4444' },
      { step: 'Closing Gross', base: 0, delta: Math.max(0, gClose), actual: gClose, fill: '#4f46e5' },
      { step: '- Closing Dep.', base: Math.max(0, nbvClose), delta: Math.max(0, accClose), actual: -accClose, fill: '#f59e0b' },
      { step: 'Closing NBV', base: 0, delta: Math.max(0, nbvClose), actual: nbvClose, fill: '#10b981' },
    ];
  }, [movement]);

  // CWIP Schedule III Ageing Brackets (<1yr, 1-2yr, 2-3yr, >3yr) & Budget Overrun data
  const cwipVisuals = useMemo(() => {
    const projects = cwipReport?.projects || [];
    const asOfMs = Date.parse(`${asOfDate.slice(0, 10)}T00:00:00Z`) || Date.now();
    const buckets = [
      { bucket: '< 1 Year', inProgress: 0, capitalized: 0, count: 0 },
      { bucket: '1–2 Years', inProgress: 0, capitalized: 0, count: 0 },
      { bucket: '2–3 Years', inProgress: 0, capitalized: 0, count: 0 },
      { bucket: '> 3 Years', inProgress: 0, capitalized: 0, count: 0 },
    ];

    const projectBars: Array<{
      code: string;
      title: string;
      budget: number;
      accumulated: number;
      overrun: boolean;
      status: string;
    }> = [];

    for (const p of projects) {
      const accum = Number(String(p.accumulated_cost || '0').replace(/,/g, '')) || 0;
      const budget = Number(String(p.budgeted_amount || '0').replace(/,/g, '')) || 0;
      const startIso = String(p.created_at || asOfDate).slice(0, 10);
      const startMs = Date.parse(`${startIso}T00:00:00Z`) || asOfMs;
      const ageDays = Math.max(0, Math.floor((asOfMs - startMs) / 86400000));
      const idx = ageDays < 365 ? 0 : ageDays < 730 ? 1 : ageDays < 1095 ? 2 : 3;

      if (p.status === 'CAPITALIZED') {
        buckets[idx].capitalized += accum;
      } else if (p.status !== 'CANCELLED') {
        buckets[idx].inProgress += accum;
      }
      buckets[idx].count += 1;

      projectBars.push({
        code: p.cwip_code,
        title: p.title,
        budget: Math.round(budget),
        accumulated: Math.round(accum),
        overrun: budget > 0 && accum > budget,
        status: p.status,
      });
    }

    return {
      buckets: buckets.map((b) => ({
        ...b,
        inProgress: Math.round(b.inProgress),
        capitalized: Math.round(b.capitalized),
      })),
      projectBars: projectBars.slice(0, 8),
    };
  }, [cwipReport, asOfDate]);

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
            <Scale className="w-4 h-4 text-indigo-600" /> Enterprise Accounting, Multi-Book Schedules & Indian Income Tax Ledger
          </h3>
          <p className="text-xs text-slate-500">
            Single-book isolated financial reporting with exact decimal arithmetic. Independent books are never combined into one portfolio total.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <StatutoryRuleTrigger
            category="COMPANIES_ACT"
            label="Schedule III & CWIP Rules"
            pageTitleHint="Movement, GL & CWIP Controls"
          />
          <button
            onClick={loadData}
            disabled={loading}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {[
          { id: 'movement', label: 'Asset Movement Schedule', icon: FileSpreadsheet },
          { id: 'gl_recon', label: 'GL Reconciliation', icon: ShieldCheck },
          { id: 'opening_balances', label: 'Opening Balances', icon: BookOpen },
          { id: 'tax_ledger', label: 'IT Act Block WDV Ledger', icon: Coins },
          { id: 'cwip', label: 'CWIP Reconciliation', icon: Scale },
        ].map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setTab(t.id as FinancePanelTab)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                active
                  ? 'bg-indigo-600 text-white'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {tab === 'movement' && (
        !financialBookId ? (
          <p className="text-xs text-amber-700 dark:text-amber-300">Select a single Financial Book above to view the book-isolated Asset Movement Schedule.</p>
        ) : movement && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 space-y-1">
                <div className="font-bold text-slate-700 dark:text-slate-200">Gross Block ({movement.book.book_code})</div>
                <div className="flex justify-between"><span>Opening ({movement.periodStart}):</span><span className="font-mono">{movement.grossBlock.opening}</span></div>
                <div className="flex justify-between"><span>Additions:</span><span className="font-mono">{movement.grossBlock.additions}</span></div>
                <div className="flex justify-between"><span>Adjustments:</span><span className="font-mono">{movement.grossBlock.adjustments}</span></div>
                <div className="flex justify-between"><span>Disposals:</span><span className="font-mono">({movement.grossBlock.disposals})</span></div>
                <div className="flex justify-between font-bold border-t border-slate-200 dark:border-slate-700 pt-1"><span>Closing ({movement.periodEnd}):</span><span className="font-mono">{movement.grossBlock.closing}</span></div>
              </div>
              <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 space-y-1">
                <div className="font-bold text-slate-700 dark:text-slate-200">Accumulated Depreciation</div>
                <div className="flex justify-between"><span>Opening:</span><span className="font-mono">{movement.accumulatedDepreciation.opening}</span></div>
                <div className="flex justify-between"><span>Period Depreciation:</span><span className="font-mono">{movement.accumulatedDepreciation.periodDepreciation}</span></div>
                <div className="flex justify-between"><span>Disposal Release:</span><span className="font-mono">({movement.accumulatedDepreciation.disposalsRelease})</span></div>
                <div className="flex justify-between font-bold border-t border-slate-200 dark:border-slate-700 pt-1"><span>Closing Acc Dep:</span><span className="font-mono">{movement.accumulatedDepreciation.closing}</span></div>
              </div>
              <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 space-y-1">
                <div className="font-bold text-slate-700 dark:text-slate-200">Net Book Value & Identity</div>
                <div className="flex justify-between"><span>Opening NBV:</span><span className="font-mono">{movement.netBookValue.opening}</span></div>
                <div className="flex justify-between font-bold"><span>Closing NBV:</span><span className="font-mono">{movement.netBookValue.closing}</span></div>
                <div className="pt-2 flex items-center gap-1.5 text-emerald-700 dark:text-emerald-300 font-semibold">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>{movement.netBookValue.reconciled ? 'Exact Reconciliation Verified (0.00 Variance)' : 'Reconciliation Check Required'}</span>
                </div>
              </div>
            </div>

            {movementWaterfall.length > 0 && (
              <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/30">
                <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
                  Schedule III Asset Movement Waterfall ({movement.periodStart} → {movement.periodEnd})
                </div>
                <div className="h-[190px] w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={movementWaterfall} margin={{ top: 6, right: 10, left: 0, bottom: 2 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} vertical={false} />
                      <XAxis dataKey="step" tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} />
                      <YAxis tickFormatter={formatCompactINR} tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} width={56} />
                      <Tooltip
                        content={({ active, payload }) => {
                          if (!active || !payload?.length) return null;
                          const row = payload[0].payload;
                          return (
                            <div className="bg-slate-900 border border-slate-700 text-white rounded-lg px-2.5 py-1.5 text-xs shadow-lg">
                              <div className="font-semibold">{row.step}</div>
                              <div className="font-mono text-emerald-300">
                                {row.actual < 0 ? '-' : ''}₹{Math.abs(row.actual).toLocaleString('en-IN')}
                              </div>
                            </div>
                          );
                        }}
                      />
                      <Bar dataKey="base" stackId="mwf" fill="transparent" isAnimationActive={false} />
                      <Bar dataKey="delta" stackId="mwf" radius={[3, 3, 3, 3]} maxBarSize={42}>
                        {movementWaterfall.map((entry) => (
                          <Cell key={entry.step} fill={entry.fill} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            )}
          </div>
        )
      )}

      {tab === 'gl_recon' && (
        !financialBookId ? (
          <p className="text-xs text-amber-700 dark:text-amber-300">Select a single Financial Book to view GL Reconciliation.</p>
        ) : glRecon && (
          <div className="space-y-3 text-xs">
            <div className="flex flex-wrap gap-4 p-3 rounded-lg bg-slate-50 dark:bg-slate-800/60">
              <div><span className="text-slate-500">Total Debit: </span><strong className="font-mono">{glRecon.summary.totalDebit}</strong></div>
              <div><span className="text-slate-500">Total Credit: </span><strong className="font-mono">{glRecon.summary.totalCredit}</strong></div>
              <div><span className="text-slate-500">Variance: </span><strong className="font-mono">{glRecon.summary.variance}</strong></div>
              <div className={glRecon.summary.isBalanced ? 'text-emerald-600 font-bold' : 'text-rose-600 font-bold'}>
                {glRecon.summary.isBalanced ? 'Balanced Double-Entry Ledger' : 'Unbalanced'}
              </div>
            </div>
            <EnterpriseCardTable className="w-full text-left">
              <thead className="bg-slate-50 dark:bg-slate-800/60">
                <tr><th className="px-3 py-2">Account</th><th className="px-3 py-2">Name</th><th className="px-3 py-2 text-right">Debit</th><th className="px-3 py-2 text-right">Credit</th><th className="px-3 py-2 text-right">Net</th></tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {glRecon.accounts.map((a: any) => (
                  <tr key={a.account_code}>
                    <td className="px-3 py-2 font-mono font-semibold">{a.account_code}</td>
                    <td className="px-3 py-2">{a.account_name}</td>
                    <td className="px-3 py-2 text-right font-mono">{a.total_debit}</td>
                    <td className="px-3 py-2 text-right font-mono">{a.total_credit}</td>
                    <td className="px-3 py-2 text-right font-mono">{a.net_balance}</td>
                  </tr>
                ))}
                {glRecon.accounts.length === 0 && <tr><td colSpan={5} className="px-3 py-4 text-center text-slate-400">No posted GL entries for this book yet.</td></tr>}
              </tbody>
            </EnterpriseCardTable>
          </div>
        )
      )}

      {tab === 'opening_balances' && (
        <div className="text-xs ap-table-scroll">
          <table className="w-full text-left">
            <thead className="bg-slate-50 dark:bg-slate-800/60">
              <tr><th className="px-3 py-2">Asset</th><th className="px-3 py-2">Book</th><th className="px-3 py-2">Effective Date</th><th className="px-3 py-2 text-right">Opening Acc Dep</th><th className="px-3 py-2 text-right">Opening NBV</th><th className="px-3 py-2">Status</th></tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {openingBalances.map((ob) => (
                <tr key={ob.id}>
                  <td className="px-3 py-2 font-mono">{ob.asset_number}</td>
                  <td className="px-3 py-2">{ob.book_code}</td>
                  <td className="px-3 py-2">{ob.opening_balance_effective_date}</td>
                  <td className="px-3 py-2 text-right font-mono">{ob.opening_accumulated_depreciation}</td>
                  <td className="px-3 py-2 text-right font-mono">{ob.opening_net_book_value}</td>
                  <td className="px-3 py-2 font-semibold">{ob.opening_balance_status}</td>
                </tr>
              ))}
              {openingBalances.length === 0 && <tr><td colSpan={6} className="px-3 py-4 text-center text-slate-400">No legacy opening balance entries recorded yet.</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'tax_ledger' && taxLedger && (
        <div className="space-y-3 text-xs">
          {taxLedger.statutoryDisclosure && (
            <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200">
              <div className="font-bold mb-1">Operational Tax Working — Not a Filing-Ready Statutory Return</div>
              <p>{taxLedger.statutoryDisclosure.disclaimer}</p>
            </div>
          )}
          <div className="ap-table-scroll">
            <table className="w-full text-left">
              <thead className="bg-slate-50 dark:bg-slate-800/60">
                <tr><th className="px-3 py-2">FY</th><th className="px-3 py-2">Block</th><th className="px-3 py-2 text-right">Opening WDV</th><th className="px-3 py-2 text-right">Normal Depr</th><th className="px-3 py-2 text-right">Closing WDV</th><th className="px-3 py-2 text-right">Sec 50 STCG/STCL</th><th className="px-3 py-2">Status</th></tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {taxLedger.entries.map((e) => (
                  <tr key={e.id}>
                    <td className="px-3 py-2 font-mono">{e.fiscal_year}</td>
                    <td className="px-3 py-2">{e.block_code} — {e.block_name}</td>
                    <td className="px-3 py-2 text-right font-mono">{e.opening_wdv}</td>
                    <td className="px-3 py-2 text-right font-mono">{e.normal_depreciation}</td>
                    <td className="px-3 py-2 text-right font-mono">{e.closing_wdv}</td>
                    <td className="px-3 py-2 text-right font-mono">+{e.short_term_capital_gain_sec50} / -{e.short_term_capital_loss_sec50}</td>
                    <td className="px-3 py-2 font-semibold">{e.status}</td>
                  </tr>
                ))}
                {taxLedger.entries.length === 0 && <tr><td colSpan={7} className="px-3 py-4 text-center text-slate-400">No company-specific IT Act WDV ledger entries saved yet.</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'cwip' && cwipReport && (
        <div className="space-y-4 text-xs">
          <div className="flex flex-wrap gap-4 p-3 rounded-lg bg-slate-50 dark:bg-slate-800/60">
            <div><span className="text-slate-500">Open CWIP Balance: </span><strong className="font-mono">{cwipReport.totals.openCwipBalance}</strong></div>
            {cwipReport.totals.suspendedCwipBalance && (
              <div><span className="text-slate-500">Temporarily Suspended: </span><strong className="font-mono text-amber-600">{cwipReport.totals.suspendedCwipBalance}</strong></div>
            )}
            <div><span className="text-slate-500">Capitalized Total: </span><strong className="font-mono">{cwipReport.totals.capitalizedTotal}</strong></div>
            {typeof cwipReport.totals.overrunCount === 'number' && cwipReport.totals.overrunCount > 0 && (
              <div className="text-rose-600 font-semibold">{cwipReport.totals.overrunCount} Over-Budget</div>
            )}
            {typeof cwipReport.totals.overdueCount === 'number' && cwipReport.totals.overdueCount > 0 && (
              <div className="text-amber-600 font-semibold">{cwipReport.totals.overdueCount} Overdue</div>
            )}
          </div>

          {cwipReport.scheduleIIIAgeing && (
            <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
              <div className="px-3 py-2 bg-slate-50 dark:bg-slate-800/60 font-bold text-[11px] uppercase tracking-wider text-slate-600 dark:text-slate-300">
                Schedule III (Amended 2021) CWIP Ageing Schedule
              </div>
              <EnterpriseCardTable className="w-full text-left">
                <thead className="bg-slate-50/70 dark:bg-slate-900/60 text-[10px] uppercase text-slate-500">
                  <tr>
                    <th className="px-3 py-2">CWIP Classification</th>
                    <th className="px-3 py-2 text-right">&lt; 1 Year</th>
                    <th className="px-3 py-2 text-right">1–2 Years</th>
                    <th className="px-3 py-2 text-right">2–3 Years</th>
                    <th className="px-3 py-2 text-right">&gt; 3 Years</th>
                    <th className="px-3 py-2 text-right">Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800 font-mono">
                  <tr>
                    <td className="px-3 py-2 font-sans font-semibold">Projects in progress</td>
                    <td className="px-3 py-2 text-right">{cwipReport.scheduleIIIAgeing.projectsInProgress?.lt1Year}</td>
                    <td className="px-3 py-2 text-right">{cwipReport.scheduleIIIAgeing.projectsInProgress?.year1To2}</td>
                    <td className="px-3 py-2 text-right">{cwipReport.scheduleIIIAgeing.projectsInProgress?.year2To3}</td>
                    <td className="px-3 py-2 text-right">{cwipReport.scheduleIIIAgeing.projectsInProgress?.gt3Years}</td>
                    <td className="px-3 py-2 text-right font-bold">{cwipReport.scheduleIIIAgeing.projectsInProgress?.total}</td>
                  </tr>
                  <tr>
                    <td className="px-3 py-2 font-sans font-semibold text-amber-700 dark:text-amber-300">Projects temporarily suspended</td>
                    <td className="px-3 py-2 text-right">{cwipReport.scheduleIIIAgeing.projectsTemporarilySuspended?.lt1Year}</td>
                    <td className="px-3 py-2 text-right">{cwipReport.scheduleIIIAgeing.projectsTemporarilySuspended?.year1To2}</td>
                    <td className="px-3 py-2 text-right">{cwipReport.scheduleIIIAgeing.projectsTemporarilySuspended?.year2To3}</td>
                    <td className="px-3 py-2 text-right">{cwipReport.scheduleIIIAgeing.projectsTemporarilySuspended?.gt3Years}</td>
                    <td className="px-3 py-2 text-right font-bold">{cwipReport.scheduleIIIAgeing.projectsTemporarilySuspended?.total}</td>
                  </tr>
                </tbody>
              </EnterpriseCardTable>
            </div>
          )}

          {(cwipReport.projects?.length || 0) > 0 && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800">
                <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
                  Schedule III CWIP Ageing Buckets
                </div>
                <div className="h-[190px] w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={cwipVisuals.buckets} margin={{ top: 6, right: 10, left: 0, bottom: 2 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} vertical={false} />
                      <XAxis dataKey="bucket" tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} />
                      <YAxis tickFormatter={formatCompactINR} tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} width={56} />
                      <Tooltip />
                      <Legend wrapperStyle={{ fontSize: 10 }} />
                      <Bar dataKey="inProgress" name="In Progress (CWIP)" stackId="age" fill="#6366f1" radius={[3, 3, 0, 0]} maxBarSize={36} />
                      <Bar dataKey="capitalized" name="Capitalized" stackId="age" fill="#10b981" radius={[3, 3, 0, 0]} maxBarSize={36} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>

              <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800">
                <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
                  Project Budget vs. Accumulated Spend
                </div>
                <div className="h-[190px] w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={cwipVisuals.projectBars} margin={{ top: 6, right: 10, left: 0, bottom: 2 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} vertical={false} />
                      <XAxis dataKey="code" tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} />
                      <YAxis tickFormatter={formatCompactINR} tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} width={56} />
                      <Tooltip />
                      <Legend wrapperStyle={{ fontSize: 10 }} />
                      <Bar dataKey="budget" name="Budgeted" fill="#94a3b8" radius={[3, 3, 0, 0]} maxBarSize={24} />
                      <Bar dataKey="accumulated" name="Accumulated Cost" fill="#0ea5e9" radius={[3, 3, 0, 0]} maxBarSize={24}>
                        {cwipVisuals.projectBars.map((p) => (
                          <Cell key={p.code} fill={p.overrun ? '#ef4444' : '#0ea5e9'} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </div>
          )}

          <EnterpriseCardTable className="w-full text-left">
            <thead className="bg-slate-50 dark:bg-slate-800/60">
              <tr><th className="px-3 py-2">CWIP Code</th><th className="px-3 py-2">Title</th><th className="px-3 py-2 text-right">Budget</th><th className="px-3 py-2 text-right">Accumulated Cost</th><th className="px-3 py-2">Status</th></tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {cwipReport.projects.map((p: any) => (
                <tr key={p.id}>
                  <td className="px-3 py-2 font-mono font-semibold">{p.cwip_code}</td>
                  <td className="px-3 py-2">{p.title}</td>
                  <td className="px-3 py-2 text-right font-mono">{p.budgeted_amount}</td>
                  <td className="px-3 py-2 text-right font-mono">{p.accumulated_cost}</td>
                  <td className="px-3 py-2 font-semibold">{p.status}</td>
                </tr>
              ))}
              {cwipReport.projects.length === 0 && <tr><td colSpan={5} className="px-3 py-4 text-center text-slate-400">No CWIP projects recorded yet.</td></tr>}
            </tbody>
          </EnterpriseCardTable>
        </div>
      )}
    </div>
  );
};
