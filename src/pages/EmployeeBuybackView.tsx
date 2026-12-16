import React, { useState, useEffect, useMemo } from 'react';
import {
  User,
  AssetDisposal,
  BuybackEligibleAsset,
  BuybackEvaluation,
  BuybackPolicy,
} from '../types/inasset.ts';
import { fetchJson } from '../lib/api.ts';
import { exportToCsv } from '../lib/exportService.ts';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../components/grid/InAssetDataGrid.tsx';
import {
  Laptop,
  History,
  Sliders,
  CheckCircle2,
  AlertCircle,
  FileText,
  X,
  Lock,
  Info,
  Trash2,
  Loader2,
  ShieldAlert,
  Calendar,
} from 'lucide-react';

function isValidStrictYmd(value: string): boolean {
  const trimmed = String(value || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

interface EligibleAssetsApiResponse {
  asOfDate: string;
  policy: BuybackPolicy;
  assets: BuybackEligibleAsset[];
  summary: {
    assessedCount: number;
    eligibleCount: number;
    ineligibleCount: number;
    tier5To6Count: number;
    tierOver6Count: number;
    totalEstimatedValue: number;
  };
}

interface BuybackHistoryApiResponse {
  history: AssetDisposal[];
  summary: {
    count: number;
    totalProceeds: number;
    totalCapitalizedCost: number;
    totalProfitLoss: number;
  };
}

interface PolicyAuditLog {
  id: number;
  company_id?: number;
  target_type: string;
  target_id: number;
  event_type: string;
  actor_user_id?: number;
  actor_name?: string;
  actor_username?: string;
  actor_role?: string;
  occurred_at: string;
  before_json?: string | null;
  after_json?: string | null;
  reason?: string | null;
}

interface BuybackPoliciesApiResponse {
  activePolicy: BuybackPolicy;
  policies: BuybackPolicy[];
  auditHistory: PolicyAuditLog[];
}

export const EmployeeBuybackView: React.FC<{
  currentUser: User | null;
  selectedCompanyId?: number | null;
  asOfDate?: string;
  onRefreshAssets?: () => void;
}> = ({ currentUser, selectedCompanyId, asOfDate, onRefreshAssets }) => {
  const [activeTab, setActiveTab] = useState<'eligible' | 'history' | 'policy'>('eligible');
  const [loading, setLoading] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const [policy, setPolicy] = useState<BuybackPolicy | null>(null);
  const [eligibleAssets, setEligibleAssets] = useState<BuybackEligibleAsset[]>([]);
  const [eligibleSummary, setEligibleSummary] = useState<EligibleAssetsApiResponse['summary'] | null>(null);

  const [history, setHistory] = useState<AssetDisposal[]>([]);
  const [historySummary, setHistorySummary] = useState<BuybackHistoryApiResponse['summary'] | null>(null);

  const [policyAuditHistory, setPolicyAuditHistory] = useState<PolicyAuditLog[]>([]);

  // Buyback Fleet Evaluation Date (re-evaluates fleet eligibility as of any chosen date)
  const [evalDate, setEvalDate] = useState<string>(() =>
    asOfDate && isValidStrictYmd(asOfDate) ? asOfDate : new Date().toISOString().split('T')[0]
  );

  // Retire via Buyback Modal State
  const [retireTarget, setRetireTarget] = useState<BuybackEligibleAsset | null>(null);
  const [retireDate, setRetireDate] = useState<string>(() =>
    asOfDate && isValidStrictYmd(asOfDate) ? asOfDate : new Date().toISOString().split('T')[0]
  );
  const [retireEval, setRetireEval] = useState<BuybackEvaluation | null>(null);
  const [retireEvalKey, setRetireEvalKey] = useState<string | null>(null);
  const [retireEvalLoading, setRetireEvalLoading] = useState<boolean>(false);
  const [retireEvalError, setRetireEvalError] = useState<string | null>(null);
  const [overrideEnabled, setOverrideEnabled] = useState<boolean>(false);
  const [overrideProceeds, setOverrideProceeds] = useState<string>('0.00');
  const [overrideReason, setOverrideReason] = useState<string>('');
  const [retireError, setRetireError] = useState<string | null>(null);
  const [retireBuyerRef, setRetireBuyerRef] = useState<string>('');
  const [retireApprovalRef, setRetireApprovalRef] = useState<string>('');
  const [retireCertNo, setRetireCertNo] = useState<string>('');
  const [retireNotes, setRetireNotes] = useState<string>('');

  // History Certificate Preview Modal
  const [selectedHistoryItem, setSelectedHistoryItem] = useState<AssetDisposal | null>(null);

  // Configurable Policy Form State
  const [minAgeYears, setMinAgeYears] = useState<string>('5');
  const [midTierMaxYears, setMidTierMaxYears] = useState<string>('6');
  const [tier5To6Pct, setTier5To6Pct] = useState<string>('7.5');
  const [tierOver6Pct, setTierOver6Pct] = useState<string>('5.0');
  const [policyEffectiveFrom, setPolicyEffectiveFrom] = useState<string>(
    () => asOfDate || new Date().toISOString().split('T')[0]
  );
  const [policyReason, setPolicyReason] = useState<string>('');

  const canRetireAssets =
    currentUser?.role_code === 'Administrator' ||
    currentUser?.role_code === 'Finance' ||
    currentUser?.role_code === 'AssetManager';

  const canConfigurePolicy =
    currentUser?.role_code === 'Administrator' || currentUser?.role_code === 'Finance';

  const canOverrideBuybackPrice =
    currentUser?.role_code === 'Administrator' || currentUser?.role_code === 'Finance';

  useEffect(() => {
    if (asOfDate && isValidStrictYmd(asOfDate)) {
      setEvalDate(asOfDate);
    }
  }, [asOfDate]);

  const formatINR = (val: number | string | undefined | null) => {
    const num = Number(val) || 0;
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 2,
    }).format(num);
  };

  const loadData = async (dateOverride?: string) => {
    const effectiveEvalDate = dateOverride ?? evalDate;
    if (!isValidStrictYmd(effectiveEvalDate)) {
      setFeedback({
        type: 'error',
        message: 'Evaluation date must be a valid calendar date in YYYY-MM-DD format.',
      });
      return;
    }

    try {
      setLoading(true);
      const params = new URLSearchParams();
      if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
      params.set('as_of_date', effectiveEvalDate);
      const qs = `?${params.toString()}`;

      const histParams = selectedCompanyId ? `?company_id=${selectedCompanyId}` : '';

      const [eligRes, histRes, polRes] = await Promise.all([
        fetchJson<EligibleAssetsApiResponse>(`/api/buyback/eligible-assets${qs}`),
        fetchJson<BuybackHistoryApiResponse>(`/api/buyback/history${histParams}`),
        fetchJson<BuybackPoliciesApiResponse>(`/api/buyback/policies${qs}`),
      ]);

      setPolicy(eligRes.policy || polRes.activePolicy || null);
      setEligibleAssets(eligRes.assets || []);
      setEligibleSummary(eligRes.summary || null);
      setHistory(histRes.history || []);
      setHistorySummary(histRes.summary || null);
      setPolicyAuditHistory(polRes.auditHistory || []);

      const activePol = polRes.activePolicy || eligRes.policy;
      if (activePol) {
        setMinAgeYears(String(activePol.min_age_years ?? 5));
        setMidTierMaxYears(String(activePol.mid_tier_max_years ?? 6));
        setTier5To6Pct(String(activePol.tier_5_to_6_pct ?? 7.5));
        setTierOver6Pct(String(activePol.tier_over_6_pct ?? 5.0));
      }
    } catch (err: any) {
      console.error('Failed to load buyback data:', err);
      setFeedback({ type: 'error', message: err.message || 'Failed to load buyback data' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isValidStrictYmd(evalDate)) {
      loadData(evalDate);
    }
  }, [selectedCompanyId, evalDate]);

  // Live backend buyback re-evaluation whenever retire modal asset or retirement date changes
  useEffect(() => {
    if (!retireTarget?.id) {
      setRetireEval(null);
      setRetireEvalKey(null);
      setRetireEvalError(null);
      setRetireEvalLoading(false);
      return;
    }

    if (!isValidStrictYmd(retireDate)) {
      setRetireEval(null);
      setRetireEvalKey(null);
      setRetireEvalLoading(false);
      setRetireEvalError('Enter a valid retirement date in YYYY-MM-DD format.');
      return;
    }

    let cancelled = false;
    const assetId = retireTarget.id;
    const targetDate = retireDate;
    const fetchKey = `${assetId}:${targetDate}`;

    setRetireEvalLoading(true);
    setRetireEvalError(null);
    setRetireError(null);
    setOverrideEnabled(false);
    setOverrideReason('');

    fetchJson<{ asOfDate?: string; buyback: BuybackEvaluation }>(
      `/api/buyback/evaluate/${assetId}?as_of_date=${encodeURIComponent(targetDate)}`
    )
      .then((res) => {
        if (cancelled) return;
        setRetireEval(res.buyback);
        setRetireEvalKey(fetchKey);
        const offerStr = (Number(res.buyback.offerPrice) || 0).toFixed(2);
        setOverrideProceeds(offerStr);
      })
      .catch((err: any) => {
        if (cancelled) return;
        setRetireEval(null);
        setRetireEvalKey(null);
        setRetireEvalError(err?.message || 'Failed to re-evaluate buyback eligibility for this date.');
      })
      .finally(() => {
        if (!cancelled) setRetireEvalLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [retireTarget?.id, retireDate]);

  const openRetireModal = (asset: BuybackEligibleAsset) => {
    const initialDate = isValidStrictYmd(evalDate)
      ? evalDate
      : asOfDate && isValidStrictYmd(asOfDate)
      ? asOfDate
      : new Date().toISOString().split('T')[0];
    setRetireTarget(asset);
    setRetireDate(initialDate);
    setRetireEval(asset.buyback);
    setRetireEvalKey(`${asset.id}:${initialDate}`);
    setRetireEvalError(null);
    setRetireError(null);
    setOverrideEnabled(false);
    setOverrideProceeds(asset.buyback.offerPrice.toFixed(2));
    setOverrideReason('');
    setRetireBuyerRef(asset.assigned_employee_name ? `${asset.employee_number || ''} ${asset.assigned_employee_name}`.trim() : '');
    setRetireApprovalRef('');
    setRetireCertNo('');
    setRetireNotes('Employee selection, payment, and HR/Finance approvals completed outside AssetPlus.');
  };

  const retireCurrentKey = retireTarget?.id ? `${retireTarget.id}:${retireDate}` : null;
  const isRetireEvalFresh =
    Boolean(retireEval) &&
    Boolean(retireCurrentKey) &&
    retireEvalKey === retireCurrentKey &&
    !retireEvalLoading &&
    !retireEvalError;
  const calculatedRetireOffer = retireEval ? Number(retireEval.offerPrice) || 0 : 0;
  const isRetireOverrideActive = canOverrideBuybackPrice && overrideEnabled;
  const rawRetireProceeds = isRetireOverrideActive ? Number(overrideProceeds) : calculatedRetireOffer;
  const effectiveRetireProceeds =
    Number.isFinite(rawRetireProceeds) && rawRetireProceeds >= 0 ? rawRetireProceeds : 0;
  const retirePriceDiffers = Math.abs(effectiveRetireProceeds - calculatedRetireOffer) > 0.001;

  const canConfirmRetire =
    Boolean(retireTarget) &&
    isValidStrictYmd(retireDate) &&
    isRetireEvalFresh &&
    Boolean(retireEval?.isEligible) &&
    (!isRetireOverrideActive ||
      (Number.isFinite(Number(overrideProceeds)) &&
        Number(overrideProceeds) >= 0 &&
        (!retirePriceDiffers || overrideReason.trim().length > 0))) &&
    !submitting;

  const handleConfirmRetire = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!retireTarget) return;
    setRetireError(null);

    if (!isValidStrictYmd(retireDate)) {
      setRetireError('Retirement date must be a valid calendar date in YYYY-MM-DD format.');
      return;
    }
    if (retireEvalLoading || !isRetireEvalFresh || !retireEval) {
      setRetireError(
        retireEvalError || 'Buyback eligibility re-evaluation is still loading or stale for the selected date.'
      );
      return;
    }
    if (!retireEval.isEligible) {
      setRetireError(
        retireEval.statusMessage || 'This asset is ineligible for Employee IT Asset Buyback on the selected date.'
      );
      return;
    }
    if (isRetireOverrideActive) {
      const ovNum = Number(overrideProceeds);
      if (!Number.isFinite(ovNum) || ovNum < 0) {
        setRetireError('Override sale proceeds must be a valid non-negative amount.');
        return;
      }
      if (Math.abs(ovNum - calculatedRetireOffer) > 0.001 && !overrideReason.trim()) {
        setRetireError('A mandatory override reason is required when modifying the calculated buyback offer price.');
        return;
      }
    }

    try {
      setSubmitting(true);
      setFeedback(null);
      const finalProceedsValue = isRetireOverrideActive
        ? Number(overrideProceeds).toFixed(2)
        : calculatedRetireOffer.toFixed(2);

      const res = await fetchJson<{
        disposalNumber: string;
        saleProceeds: number;
        calculatedOfferPrice?: number;
        priceOverridden?: boolean;
        buybackRatePct: number;
      }>('/api/buyback/retire', {
        method: 'POST',
        body: JSON.stringify({
          asset_id: retireTarget.id,
          disposal_date: retireDate,
          sale_proceeds: finalProceedsValue,
          buyer_or_vendor_name: retireBuyerRef.trim() || undefined,
          invoice_reference: retireApprovalRef.trim() || undefined,
          certificate_number: retireCertNo.trim() || undefined,
          reason: `Employee IT Asset Buyback retirement (${retireEval.bracketLabel} @ ${retireEval.valuationPercentFormatted})`,
          notes: retireNotes.trim() || undefined,
          override_reason:
            isRetireOverrideActive && retirePriceDiffers ? overrideReason.trim() : undefined,
        }),
      });

      setFeedback({
        type: 'success',
        message: `Asset ${retireTarget.asset_number} retired via BUYBACK (${res.disposalNumber}). Proceeds recorded: ${formatINR(res.saleProceeds)}${res.priceOverridden ? ' (Finance Override Applied)' : ''}.`,
      });
      setRetireTarget(null);
      await loadData();
      if (onRefreshAssets) onRefreshAssets();
      setActiveTab('history');
    } catch (err: any) {
      const msg = err.message || 'Failed to retire asset via buyback';
      setRetireError(msg);
      setFeedback({ type: 'error', message: msg });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canConfigurePolicy) return;
    if (!policyReason.trim()) {
      setFeedback({
        type: 'error',
        message: 'Please enter a policy change justification or Finance/HR approval reference.',
      });
      return;
    }

    try {
      setSubmitting(true);
      setFeedback(null);
      await fetchJson('/api/buyback/policies', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId || undefined,
          min_age_years: Number(minAgeYears),
          mid_tier_max_years: Number(midTierMaxYears),
          tier_5_to_6_pct: Number(tier5To6Pct),
          tier_over_6_pct: Number(tierOver6Pct),
          effective_from: policyEffectiveFrom,
          change_reason: policyReason.trim(),
        }),
      });
      setPolicyReason('');
      setFeedback({
        type: 'success',
        message: `Buyback policy updated (5–6 yrs: ${tier5To6Pct}%, >6 yrs: ${tierOver6Pct}%, effective ${policyEffectiveFrom}) and logged to audit history.`,
      });
      await loadData();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to update buyback policy' });
    } finally {
      setSubmitting(false);
    }
  };

  const minAgeNum = Number(policy?.min_age_years ?? 5);
  const midMaxNum = Number(policy?.mid_tier_max_years ?? 6);
  const pct5To6 = Number(policy?.tier_5_to_6_pct ?? 7.5);
  const pctOver6 = Number(policy?.tier_over_6_pct ?? 5.0);

  // Grid Columns: Eligible Assets
  const eligibleColumns = useMemo<ExtendedColumnDefinition<BuybackEligibleAsset>[]>(() => {
    return [
      {
        id: 'asset_number',
        label: 'Asset & Model',
        minWidth: 220,
        sortable: true,
        accessor: (a) => `${a.asset_number} ${a.name} ${a.serial_number || ''}`,
        cell: (a) => (
          <div>
            <div className="font-semibold text-slate-900 dark:text-slate-100">{a.name}</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
              {a.asset_number}
              {a.serial_number ? ` · S/N: ${a.serial_number}` : ''}
            </div>
          </div>
        ),
      },
      {
        id: 'category_name',
        label: 'Category',
        minWidth: 150,
        sortable: true,
        accessor: (a) => a.category_name || '',
        cell: (a) => <span className="text-slate-700 dark:text-slate-300">{a.category_name}</span>,
      },
      {
        id: 'assigned_employee_name',
        label: 'Custodian / Site',
        minWidth: 180,
        sortable: true,
        accessor: (a) => `${a.assigned_employee_name || 'In Stock'} ${a.site_name || ''}`,
        cell: (a) => (
          <div>
            <div className="text-slate-800 dark:text-slate-200 font-medium">
              {a.assigned_employee_name || <span className="text-slate-400">In Stock</span>}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">{a.site_name}</div>
          </div>
        ),
      },
      {
        id: 'capitalization_date',
        label: 'Capitalized Date',
        minWidth: 125,
        sortable: true,
        accessor: (a) => a.buyback.capitalizationDate,
        cell: (a) => (
          <span className="font-mono tabular-nums text-slate-700 dark:text-slate-300">
            {a.buyback.capitalizationDate}
          </span>
        ),
      },
      {
        id: 'age_years',
        label: 'Asset Age',
        minWidth: 130,
        align: 'right',
        sortable: true,
        accessor: (a) => a.buyback.ageYears,
        cell: (a) => (
          <div className="font-mono tabular-nums text-slate-800 dark:text-slate-200">
            <span className="font-semibold">{a.buyback.ageYears.toFixed(2)} yrs</span>
            <span className="text-[11px] text-slate-400 block">{a.buyback.ageMonths} mos</span>
          </div>
        ),
      },
      {
        id: 'capitalized_cost',
        label: 'Orig. Acquisition Cost',
        minWidth: 155,
        align: 'right',
        sortable: true,
        accessor: (a) => a.buyback.capitalizedCost,
        cell: (a) => (
          <span className="font-mono tabular-nums text-slate-800 dark:text-slate-200">
            {formatINR(a.buyback.capitalizedCost)}
          </span>
        ),
      },
      {
        id: 'rate_pct',
        label: 'Policy Rate',
        minWidth: 105,
        align: 'center',
        sortable: true,
        accessor: (a) => a.buyback.ratePct,
        cell: (a) => (
          <span
            className={`font-mono tabular-nums font-bold ${
              a.buyback.isEligible ? 'text-indigo-700 dark:text-indigo-300' : 'text-slate-400'
            }`}
          >
            {a.buyback.valuationPercentFormatted}
          </span>
        ),
      },
      {
        id: 'offer_price',
        label: 'Buyback Value',
        minWidth: 140,
        align: 'right',
        sortable: true,
        accessor: (a) => a.buyback.offerPrice,
        cell: (a) => (
          <span
            className={`font-mono tabular-nums font-bold ${
              a.buyback.isEligible ? 'text-indigo-700 dark:text-indigo-300' : 'text-slate-400'
            }`}
          >
            {a.buyback.isEligible ? formatINR(a.buyback.offerPrice) : '—'}
          </span>
        ),
      },
      {
        id: 'bracket_label',
        label: 'Eligibility Tier',
        minWidth: 165,
        align: 'center',
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: `${minAgeNum} to ${midMaxNum} Years Inclusive`, value: `${minAgeNum} to ${midMaxNum} Years Inclusive` },
          { label: `More than ${midMaxNum} Years`, value: `More than ${midMaxNum} Years` },
          { label: `< ${minAgeNum} Years (Not Eligible)`, value: `< ${minAgeNum} Years (Not Eligible)` },
          { label: 'Expensed (Non-Capitalized)', value: 'Expensed (Non-Capitalized)' },
        ],
        accessor: (a) => a.buyback.bracketLabel,
        cell: (a) => {
          const code = a.buyback.bracketCode;
          const badgeClass =
            code === 'TIER_5_TO_6'
              ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70'
              : code === 'TIER_OVER_6'
              ? 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800/70'
              : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-800';
          return (
            <span
              title={a.buyback.statusMessage}
              className={`inline-block px-2 py-0.5 rounded-full text-[11px] font-semibold border whitespace-nowrap ${badgeClass}`}
            >
              {a.buyback.bracketLabel}
            </span>
          );
        },
      },
      {
        id: 'actions',
        label: 'Disposal Action',
        minWidth: 150,
        align: 'center',
        sortable: false,
        cell: (a) =>
          a.buyback.isEligible ? (
            canRetireAssets ? (
              <button
                type="button"
                onClick={() => openRetireModal(a)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white shadow-2xs transition cursor-pointer whitespace-nowrap"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Retire via Buyback</span>
              </button>
            ) : (
              <span className="text-[11px] text-emerald-700 dark:text-emerald-300 font-semibold">Eligible</span>
            )
          ) : (
            <span className="text-[11px] text-slate-400">Not Eligible</span>
          ),
      },
    ];
  }, [canRetireAssets, minAgeNum, midMaxNum]);

  // Grid Columns: Buyback History
  const historyColumns = useMemo<ExtendedColumnDefinition<AssetDisposal>[]>(() => {
    return [
      {
        id: 'disposal_number',
        label: 'Disposal #',
        minWidth: 140,
        sortable: true,
        accessor: (d) => d.disposal_number,
        cell: (d) => (
          <div>
            <div className="font-mono font-bold text-indigo-700 dark:text-indigo-300">{d.disposal_number}</div>
            <div className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">Method: {d.disposal_type}</div>
          </div>
        ),
      },
      {
        id: 'disposal_date',
        label: 'Retired Date',
        minWidth: 115,
        sortable: true,
        accessor: (d) => d.disposal_date,
        cell: (d) => <span className="font-mono tabular-nums text-slate-700 dark:text-slate-300">{d.disposal_date}</span>,
      },
      {
        id: 'asset_name',
        label: 'Retired Asset',
        minWidth: 210,
        sortable: true,
        accessor: (d) => `${d.asset_name} ${d.asset_number} ${d.serial_number || ''}`,
        cell: (d) => (
          <div>
            <div className="font-semibold text-slate-900 dark:text-slate-100">{d.asset_name}</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
              {d.asset_number} · {d.category_name}
            </div>
          </div>
        ),
      },
      {
        id: 'asset_age_years',
        label: 'Age at Exit',
        minWidth: 115,
        align: 'right',
        sortable: true,
        accessor: (d) => Number(d.asset_age_years || 0),
        cell: (d) => (
          <span className="font-mono tabular-nums text-slate-700 dark:text-slate-300">
            {d.asset_age_years !== null && d.asset_age_years !== undefined
              ? `${Number(d.asset_age_years).toFixed(2)} yrs`
              : '—'}
          </span>
        ),
      },
      {
        id: 'capitalized_cost_snapshot',
        label: 'Orig. Acquisition Cost',
        minWidth: 150,
        align: 'right',
        sortable: true,
        accessor: (d) => Number(d.capitalized_cost_snapshot || d.gross_book_value || 0),
        cell: (d) => (
          <span className="font-mono tabular-nums text-slate-700 dark:text-slate-300">
            {formatINR(d.capitalized_cost_snapshot || d.gross_book_value)}
          </span>
        ),
      },
      {
        id: 'buyback_rate_pct',
        label: 'Policy Rate',
        minWidth: 105,
        align: 'center',
        sortable: true,
        accessor: (d) => Number(d.buyback_rate_pct || 0),
        cell: (d) => (
          <span className="font-mono tabular-nums font-semibold text-indigo-700 dark:text-indigo-300">
            {d.buyback_rate_pct !== null && d.buyback_rate_pct !== undefined
              ? `${Number(d.buyback_rate_pct).toFixed(1)}%`
              : '—'}
          </span>
        ),
      },
      {
        id: 'calculated_offer_price',
        label: 'Calculated Offer',
        minWidth: 135,
        align: 'right',
        sortable: true,
        accessor: (d) => Number(d.calculated_offer_price ?? d.sale_proceeds ?? 0),
        cell: (d) => (
          <span className="font-mono tabular-nums text-slate-700 dark:text-slate-300">
            {d.calculated_offer_price !== null && d.calculated_offer_price !== undefined
              ? formatINR(d.calculated_offer_price)
              : '—'}
          </span>
        ),
      },
      {
        id: 'sale_proceeds',
        label: 'Final Proceeds',
        minWidth: 155,
        align: 'right',
        sortable: true,
        accessor: (d) => Number(d.sale_proceeds || 0),
        cell: (d) => (
          <div className="inline-flex flex-col items-end">
            <span className="font-mono tabular-nums font-bold text-emerald-700 dark:text-emerald-300">
              {formatINR(d.sale_proceeds)}
            </span>
            {d.price_overridden && (
              <span
                title={canOverrideBuybackPrice && d.override_reason ? d.override_reason : 'Finance price override applied'}
                className="mt-0.5 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 text-amber-700 dark:text-amber-300 text-[10px] font-semibold"
              >
                Finance Override
              </span>
            )}
          </div>
        ),
      },
      {
        id: 'profit_loss_amount',
        label: 'Net Gain / Loss',
        minWidth: 125,
        align: 'right',
        sortable: true,
        accessor: (d) => Number(d.profit_loss_amount || 0),
        cell: (d) => {
          const pnl = Number(d.profit_loss_amount || 0);
          return (
            <span className={`font-mono tabular-nums font-bold ${pnl >= 0 ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300'}`}>
              {pnl >= 0 ? '+' : ''}
              {formatINR(pnl)}
            </span>
          );
        },
      },
      {
        id: 'buyer_or_vendor_name',
        label: 'Purchasing Employee / Ref',
        minWidth: 185,
        sortable: true,
        accessor: (d) => `${d.buyer_or_vendor_name || ''} ${d.invoice_reference || ''}`,
        cell: (d) => (
          <div>
            <div className="text-slate-800 dark:text-slate-200 font-medium">{d.buyer_or_vendor_name || 'External Settlement'}</div>
            {d.invoice_reference && (
              <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">Ref: {d.invoice_reference}</div>
            )}
          </div>
        ),
      },
      {
        id: 'actions',
        label: 'Record',
        minWidth: 90,
        align: 'center',
        sortable: false,
        cell: (d) => (
          <button
            type="button"
            onClick={() => setSelectedHistoryItem(d)}
            className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
            title="View Buyback Disposal Record"
          >
            <FileText className="w-4 h-4" />
          </button>
        ),
      },
    ];
  }, [canOverrideBuybackPrice]);

  // Grid Columns: Policy Audit History
  const policyAuditColumns = useMemo<ExtendedColumnDefinition<PolicyAuditLog>[]>(() => {
    return [
      {
        id: 'occurred_at',
        label: 'Timestamp',
        minWidth: 165,
        sortable: true,
        accessor: (l) => l.occurred_at,
        cell: (l) => (
          <span className="font-mono tabular-nums text-[11px] text-slate-700 dark:text-slate-300">
            {l.occurred_at.replace('T', ' ').slice(0, 19)} UTC
          </span>
        ),
      },
      {
        id: 'event_type',
        label: 'Event',
        minWidth: 135,
        sortable: true,
        accessor: (l) => l.event_type,
        cell: (l) => (
          <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/70">
            {l.event_type === 'POLICY_INITIALIZED' ? 'Initialized' : 'Rate Updated'}
          </span>
        ),
      },
      {
        id: 'actor_name',
        label: 'Authorized User',
        minWidth: 170,
        sortable: true,
        accessor: (l) => `${l.actor_name || ''} ${l.actor_role || ''}`,
        cell: (l) => (
          <div>
            <div className="font-medium text-slate-900 dark:text-slate-100">{l.actor_name || 'System'}</div>
            {l.actor_role && <div className="text-[11px] text-slate-500 dark:text-slate-400">{l.actor_role}</div>}
          </div>
        ),
      },
      {
        id: 'rates_change',
        label: 'Policy Rates & Effective Date',
        minWidth: 260,
        sortable: false,
        accessor: (l) => l.after_json || '',
        cell: (l) => {
          let before: any = null;
          let after: any = null;
          try { before = l.before_json ? JSON.parse(l.before_json) : null; } catch {}
          try { after = l.after_json ? JSON.parse(l.after_json) : null; } catch {}
          return (
            <div className="text-xs space-y-0.5 font-mono tabular-nums">
              {after ? (
                <>
                  <div className="text-slate-900 dark:text-slate-100 font-semibold">
                    {after.min_age_years}–{after.mid_tier_max_years} yrs: {Number(after.tier_5_to_6_pct).toFixed(1)}% · &gt;{after.mid_tier_max_years} yrs: {Number(after.tier_over_6_pct).toFixed(1)}%
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    Effective: {after.effective_from}
                    {before ? ` (Prior: ${Number(before.tier_5_to_6_pct).toFixed(1)}% / ${Number(before.tier_over_6_pct).toFixed(1)}%)` : ''}
                  </div>
                </>
              ) : (
                <span className="text-slate-500 dark:text-slate-400">—</span>
              )}
            </div>
          );
        },
      },
      {
        id: 'reason',
        label: 'Change Justification / Approval Ref',
        minWidth: 240,
        sortable: true,
        accessor: (l) => l.reason || '',
        cell: (l) => <span className="text-xs text-slate-700 dark:text-slate-300">{l.reason || '—'}</span>,
      },
    ];
  }, []);

  const handleExportEligibleCsv = () => {
    exportToCsv(
      `Buyback_Eligible_Assets_${new Date().toISOString().split('T')[0]}`,
      [
        { header: 'Asset Number', accessor: (a) => a.asset_number },
        { header: 'Asset Name', accessor: (a) => a.name },
        { header: 'Category', accessor: (a) => a.category_name || '' },
        { header: 'Site', accessor: (a) => a.site_name || '' },
        { header: 'Custodian', accessor: (a) => a.assigned_employee_name || 'In Stock' },
        { header: 'Capitalized Date', accessor: (a) => a.buyback.capitalizationDate },
        { header: 'Age (Years)', accessor: (a) => a.buyback.ageYears },
        { header: 'Original Capitalized Cost (INR)', accessor: (a) => a.buyback.capitalizedCost },
        { header: 'Policy Rate (%)', accessor: (a) => a.buyback.ratePct },
        { header: 'Calculated Buyback Value (INR)', accessor: (a) => a.buyback.offerPrice },
        { header: 'Eligibility Bracket', accessor: (a) => a.buyback.bracketLabel },
      ],
      eligibleAssets
    );
  };

  const handleExportHistoryCsv = () => {
    exportToCsv(
      `Buyback_Disposal_History_${new Date().toISOString().split('T')[0]}`,
      [
        { header: 'Disposal Number', accessor: (d) => d.disposal_number },
        { header: 'Disposal Method', accessor: (d) => d.disposal_type },
        { header: 'Disposal Date', accessor: (d) => d.disposal_date },
        { header: 'Asset Number', accessor: (d) => d.asset_number || '' },
        { header: 'Asset Name', accessor: (d) => d.asset_name || '' },
        { header: 'Category', accessor: (d) => d.category_name || '' },
        { header: 'Original Acquisition Cost (INR)', accessor: (d) => d.capitalized_cost_snapshot || d.gross_book_value },
        { header: 'Age at Retirement (Years)', accessor: (d) => d.asset_age_years ?? '' },
        { header: 'Policy Rate (%)', accessor: (d) => d.buyback_rate_pct ?? '' },
        { header: 'Calculated Offer Price (INR)', accessor: (d) => d.calculated_offer_price ?? d.sale_proceeds },
        { header: 'Final Sale Proceeds (INR)', accessor: (d) => d.sale_proceeds },
        { header: 'Price Overridden', accessor: (d) => (d.price_overridden ? 'Yes' : 'No') },
        ...(canOverrideBuybackPrice
          ? [
              { header: 'Override Reason', accessor: (d: AssetDisposal) => d.override_reason || '' },
              { header: 'Overridden By', accessor: (d: AssetDisposal) => d.overridden_by_name || '' },
            ]
          : []),
        { header: 'Net Book Value (INR)', accessor: (d) => d.net_book_value },
        { header: 'Net P&L (INR)', accessor: (d) => d.profit_loss_amount },
        { header: 'Purchasing Employee / Ref', accessor: (d) => d.buyer_or_vendor_name || '' },
        { header: 'External HR/Finance Ref', accessor: (d) => d.invoice_reference || '' },
        { header: 'Recorded By', accessor: (d) => d.recorded_by_name || '' },
      ],
      history
    );
  };

  return (
    <div className="space-y-6">
      {/* Policy & Integration Overview Card */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-2xs">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 flex-wrap">
              <span className="font-semibold text-indigo-700 dark:text-indigo-300">Asset Lifecycle &amp; Disposal Integration</span>
              <span aria-hidden="true">·</span>
              <span>Disposal Method: <strong className="font-mono text-slate-800 dark:text-slate-200">BUYBACK</strong></span>
              <span aria-hidden="true">·</span>
              <span>Policy Effective From: <strong className="font-mono text-slate-800 dark:text-slate-200">{policy?.effective_from || '2024-04-01'}</strong></span>
            </div>
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">Employee IT Asset Buyback Valuation &amp; Retirement</h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 max-w-3xl leading-relaxed">
              Eligible IT asset categories (Laptops, Workstations, Monitors) are automatically valued against their original capitalized acquisition cost:
              <strong className="text-slate-900 dark:text-slate-100"> &lt; {minAgeNum} yrs: Not eligible</strong> ·{' '}
              <strong className="text-slate-900 dark:text-slate-100">{minAgeNum} to {midMaxNum} yrs inclusive: {pct5To6.toFixed(1)}%</strong> ·{' '}
              <strong className="text-slate-900 dark:text-slate-100">&gt; {midMaxNum} yrs: {pctOver6.toFixed(1)}%</strong>. Any employee may purchase an eligible asset.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 shrink-0">
            <div className="bg-slate-50 dark:bg-slate-800/60 px-3.5 py-2.5 rounded-lg border border-slate-200 dark:border-slate-800">
              <label className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                <Calendar className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                <span>Eligibility Evaluation Date</span>
              </label>
              <input
                type="date"
                value={evalDate}
                onChange={(e) => setEvalDate(e.target.value)}
                className="text-xs px-2.5 py-1.5 border border-slate-300 dark:border-slate-700 rounded-md font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
              />
            </div>

            <div className="flex items-start gap-2.5 bg-slate-50 dark:bg-slate-800/60 px-4 py-3 rounded-lg border border-slate-200 dark:border-slate-800 max-w-sm shrink-0">
              <Info className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
              <div className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                <strong className="text-slate-900 dark:text-slate-100 block mb-0.5">External HR &amp; Finance Settlement</strong>
                Employee selection, payment collection, and HR/Finance approvals happen outside AssetPlus. Record finalized buybacks here via the <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">BUYBACK</span> disposal method.
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Eligible IT Assets</div>
          <div className="text-2xl font-extrabold text-indigo-700 dark:text-indigo-300 mt-1.5 font-mono tabular-nums">
            {eligibleSummary?.eligibleCount ?? 0}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5 tabular-nums">
            {eligibleSummary?.tier5To6Count ?? 0} in {minAgeNum}–{midMaxNum} yr · {eligibleSummary?.tierOver6Count ?? 0} in &gt;{midMaxNum} yr
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Calculated Buyback Pool</div>
          <div className="text-2xl font-extrabold text-slate-900 dark:text-slate-100 mt-1.5 font-mono tabular-nums">
            {formatINR(eligibleSummary?.totalEstimatedValue ?? 0)}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">Based on active policy rates</div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Retired via Buyback</div>
          <div className="text-2xl font-extrabold text-emerald-700 dark:text-emerald-300 mt-1.5 font-mono tabular-nums">
            {historySummary?.count ?? history.length}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            Proceeds: {formatINR(historySummary?.totalProceeds ?? 0)}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Configured Policy Schedule</div>
          <div className="text-lg font-bold text-slate-900 dark:text-slate-100 mt-1.5 font-mono tabular-nums">
            {pct5To6.toFixed(1)}% / {pctOver6.toFixed(1)}%
          </div>
          <div className="text-[11px] text-slate-400 mt-1">
            {minAgeNum}–{midMaxNum} yrs incl. / &gt;{midMaxNum} yrs
          </div>
        </div>
      </div>

      {feedback && (
        <div
          className={`p-3.5 rounded-xl border text-xs flex items-center justify-between gap-3 ${
            feedback.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800/70 text-emerald-800 dark:text-emerald-300'
              : 'bg-rose-50 dark:bg-rose-950/45 border-rose-200 dark:border-rose-800/70 text-rose-800 dark:text-rose-300'
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            )}
            <span>{feedback.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="font-semibold underline text-[11px] cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Sub-Tabs */}
      <div className="flex items-center gap-2 border-b border-slate-200 dark:border-slate-800 pb-2.5 flex-wrap">
        <button
          type="button"
          onClick={() => setActiveTab('eligible')}
          className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap shrink-0 ${
            activeTab === 'eligible'
              ? 'bg-indigo-600 text-white shadow-2xs'
              : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
          }`}
        >
          <Laptop className="w-3.5 h-3.5" />
          <span>Eligible Assets ({eligibleSummary?.eligibleCount ?? 0})</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('history')}
          className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap shrink-0 ${
            activeTab === 'history'
              ? 'bg-indigo-600 text-white shadow-2xs'
              : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
          }`}
        >
          <History className="w-3.5 h-3.5" />
          <span>Buyback History ({history.length})</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('policy')}
          className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap shrink-0 ${
            activeTab === 'policy'
              ? 'bg-indigo-600 text-white shadow-2xs'
              : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
          }`}
        >
          <Sliders className="w-3.5 h-3.5" />
          <span>Policy Settings &amp; Audit</span>
        </button>
      </div>

      {/* Tab Content */}
      {loading ? (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 py-14 text-center text-xs text-slate-500 dark:text-slate-400">
          Evaluating IT asset fleet against configured buyback policy...
        </div>
      ) : activeTab === 'eligible' ? (
        <InAssetDataGrid<BuybackEligibleAsset>
          moduleKey="buyback_eligible"
          userId={currentUser?.id}
          data={eligibleAssets}
          columns={eligibleColumns}
          keyField="id"
          defaultSortField="age_years"
          defaultSortDirection="desc"
          pageSize={25}
          onExportCsv={handleExportEligibleCsv}
          searchPlaceholder="Search asset #, model, serial, category, or custodian..."
          emptyMessage="No buyback-eligible category assets found for this company."
        />
      ) : activeTab === 'history' ? (
        <InAssetDataGrid<AssetDisposal>
          moduleKey="buyback_history"
          userId={currentUser?.id}
          data={history}
          columns={historyColumns}
          keyField="id"
          defaultSortField="disposal_date"
          defaultSortDirection="desc"
          pageSize={25}
          onExportCsv={handleExportHistoryCsv}
          searchPlaceholder="Search disposal #, asset #, model, external reference, or recorder..."
          emptyMessage="No assets have been retired via the BUYBACK disposal method yet."
        />
      ) : (
        <div className="space-y-6">
          {/* Authorized Policy Configuration Form */}
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-6 shadow-2xs space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Configurable Buyback Rate Schedule</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Update age brackets, policy percentages, and effective date without modifying application code. All changes are logged to the immutable audit trail.
                </p>
              </div>
              {!canConfigurePolicy && (
                <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 text-xs font-medium shrink-0">
                  <Lock className="w-3.5 h-3.5" />
                  <span>View Only (Requires Administrator or Finance)</span>
                </div>
              )}
            </div>

            <form onSubmit={handleSavePolicy} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Min Eligibility Age (Yrs)
                  </label>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    max="30"
                    value={minAgeYears}
                    onChange={(e) => setMinAgeYears(e.target.value)}
                    disabled={!canConfigurePolicy || submitting}
                    className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg font-mono tabular-nums bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 disabled:bg-slate-50 dark:disabled:bg-slate-800/60 disabled:text-slate-500 dark:disabled:text-slate-400"
                    required
                  />
                  <span className="text-[11px] text-slate-400 mt-1 block">Below threshold = Ineligible</span>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Mid-Tier Upper Bound (Yrs)
                  </label>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    max="30"
                    value={midTierMaxYears}
                    onChange={(e) => setMidTierMaxYears(e.target.value)}
                    disabled={!canConfigurePolicy || submitting}
                    className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg font-mono tabular-nums bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 disabled:bg-slate-50 dark:disabled:bg-slate-800/60 disabled:text-slate-500 dark:disabled:text-slate-400"
                    required
                  />
                  <span className="text-[11px] text-slate-400 mt-1 block">Inclusive boundary (e.g. 6 yrs)</span>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    {minAgeYears}–{midTierMaxYears} Yrs Inclusive Rate (%)
                  </label>
                  <input
                    type="number"
                    step="0.1"
                    min="0"
                    max="100"
                    value={tier5To6Pct}
                    onChange={(e) => setTier5To6Pct(e.target.value)}
                    disabled={!canConfigurePolicy || submitting}
                    className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg font-mono tabular-nums font-bold bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 disabled:bg-slate-50 dark:disabled:bg-slate-800/60 disabled:text-slate-500 dark:disabled:text-slate-400"
                    required
                  />
                  <span className="text-[11px] text-slate-400 mt-1 block">% of orig. acquisition cost</span>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    &gt; {midTierMaxYears} Years Rate (%)
                  </label>
                  <input
                    type="number"
                    step="0.1"
                    min="0"
                    max="100"
                    value={tierOver6Pct}
                    onChange={(e) => setTierOver6Pct(e.target.value)}
                    disabled={!canConfigurePolicy || submitting}
                    className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg font-mono tabular-nums font-bold bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 disabled:bg-slate-50 dark:disabled:bg-slate-800/60 disabled:text-slate-500 dark:disabled:text-slate-400"
                    required
                  />
                  <span className="text-[11px] text-slate-400 mt-1 block">% of orig. acquisition cost</span>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Effective From Date
                  </label>
                  <input
                    type="date"
                    value={policyEffectiveFrom}
                    onChange={(e) => setPolicyEffectiveFrom(e.target.value)}
                    disabled={!canConfigurePolicy || submitting}
                    className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg font-mono tabular-nums bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 disabled:bg-slate-50 dark:disabled:bg-slate-800/60 disabled:text-slate-500 dark:disabled:text-slate-400"
                    required
                  />
                  <span className="text-[11px] text-slate-400 mt-1 block">Applies to valuations on/after date</span>
                </div>
              </div>

              {canConfigurePolicy && (
                <div className="flex flex-col sm:flex-row items-stretch sm:items-end gap-3 pt-2">
                  <div className="flex-1">
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Policy Change Reason / Authorization Reference *
                    </label>
                    <input
                      type="text"
                      value={policyReason}
                      onChange={(e) => setPolicyReason(e.target.value)}
                      placeholder="e.g. FY 2026-27 Finance & HR Committee approved rate revision"
                      className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                      required
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold rounded-lg shadow-2xs transition cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
                  >
                    {submitting ? 'Saving Policy...' : 'Save Policy Version'}
                  </button>
                </div>
              )}
            </form>
          </div>

          {/* Policy Audit History Grid */}
          <div className="space-y-3">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Policy Configuration Audit History</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Complete chronological audit trail of policy percentages, effective dates, actors, and justifications.
              </p>
            </div>
            <InAssetDataGrid<PolicyAuditLog>
              moduleKey="buyback_policy_audit"
              userId={currentUser?.id}
              data={policyAuditHistory}
              columns={policyAuditColumns}
              keyField="id"
              defaultSortField="occurred_at"
              defaultSortDirection="desc"
              pageSize={10}
              searchPlaceholder="Search policy changes, actors, or reasons..."
              emptyMessage="No buyback policy audit entries recorded yet."
            />
          </div>
        </div>
      )}

      {/* Retire Asset via BUYBACK Modal */}
      {retireTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/55 p-4 backdrop-blur-xs">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-xl w-full max-h-[92vh] flex flex-col shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="p-2 bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/70 rounded-xl text-indigo-600 dark:text-indigo-400">
                  <Laptop className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100">Retire Asset via Buyback Disposal</h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">Disposal Method: BUYBACK · Live policy re-evaluation &amp; Finance controls</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setRetireTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleConfirmRetire} className="p-6 space-y-4 overflow-y-auto flex-1">
              {retireError && (
                <div className="p-3 bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-800 dark:text-rose-300 text-xs rounded-xl flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
                  <span>{retireError}</span>
                </div>
              )}

              {/* Live Date-Specific Buyback Evaluation Summary */}
              <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-2.5 text-xs">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300">{retireTarget.asset_number}</span>
                  <span className="font-mono text-slate-500 dark:text-slate-400">{retireTarget.category_name}</span>
                </div>
                <div className="font-bold text-sm text-slate-900 dark:text-slate-100">{retireTarget.name}</div>

                {retireEvalLoading ? (
                  <div className="py-3 flex items-center gap-2 text-slate-500 dark:text-slate-400 border-t border-slate-200 dark:border-slate-800">
                    <Loader2 className="w-4 h-4 animate-spin text-indigo-600 dark:text-indigo-400" />
                    <span>Re-evaluating buyback eligibility as of {retireDate}...</span>
                  </div>
                ) : retireEvalError ? (
                  <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{retireEvalError}</span>
                  </div>
                ) : retireEval ? (
                  <>
                    <div className="flex items-center justify-between gap-2 flex-wrap pt-2 border-t border-slate-200 dark:border-slate-800">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[11px] font-bold border ${
                          retireEval.isEligible
                            ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                            : 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800'
                        }`}
                      >
                        {retireEval.isEligible ? 'Eligible' : 'Ineligible'} · {retireEval.bracketLabel}
                      </span>
                      <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        Evaluated As Of: {retireDate}
                      </span>
                    </div>

                    <div className="grid grid-cols-3 gap-2 pt-1">
                      <div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">Orig. Acquisition Cost</div>
                        <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                          {formatINR(retireEval.capitalizedCost)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">Age / Rate</div>
                        <div className="font-mono font-semibold text-indigo-700 dark:text-indigo-300 tabular-nums">
                          {retireEval.ageYears.toFixed(2)} yrs ({retireEval.ageMonths}m) · {retireEval.valuationPercentFormatted}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">Calculated Offer</div>
                        <div
                          className={`font-mono font-bold tabular-nums ${
                            retireEval.isEligible
                              ? 'text-emerald-700 dark:text-emerald-300'
                              : 'text-rose-700 dark:text-rose-300'
                          }`}
                        >
                          {retireEval.isEligible ? formatINR(retireEval.offerPrice) : 'Ineligible (₹0.00)'}
                        </div>
                      </div>
                    </div>

                    <div
                      className={`p-2.5 rounded-lg text-[11px] leading-relaxed border ${
                        retireEval.isEligible
                          ? 'bg-indigo-50/60 dark:bg-indigo-950/35 border-indigo-200 dark:border-indigo-800/60 text-indigo-900 dark:text-indigo-200'
                          : 'bg-rose-50 dark:bg-rose-950/45 border-rose-200 dark:border-rose-800/70 text-rose-800 dark:text-rose-300 font-medium'
                      }`}
                    >
                      {retireEval.statusMessage}
                    </div>
                  </>
                ) : null}
              </div>

              {/* Effective Date + Calculated vs Final Proceeds + Override Controls */}
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Effective Retirement / Disposal Date *
                    </label>
                    <input
                      type="date"
                      value={retireDate}
                      onChange={(e) => setRetireDate(e.target.value)}
                      className="text-xs p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                      required
                    />
                  </div>

                  {canOverrideBuybackPrice ? (
                    <label className="inline-flex items-center gap-2 text-xs font-semibold text-indigo-700 dark:text-indigo-300 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={overrideEnabled}
                        disabled={!retireEval?.isEligible || retireEvalLoading}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setOverrideEnabled(checked);
                          if (!checked) {
                            setOverrideProceeds(calculatedRetireOffer.toFixed(2));
                            setOverrideReason('');
                          } else {
                            setOverrideProceeds(calculatedRetireOffer.toFixed(2));
                          }
                        }}
                        className="rounded border-slate-300 dark:border-slate-700 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                      />
                      <span>Override Calculated Offer (Finance / Admin)</span>
                    </label>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 text-[11px] font-medium">
                      <Lock className="w-3 h-3" />
                      <span>Locked to Policy Offer ({currentUser?.role_code || 'Standard'})</span>
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Calculated Offer Price (INR)
                    </label>
                    <input
                      type="text"
                      readOnly
                      value={retireEval?.isEligible ? calculatedRetireOffer.toFixed(2) : '0.00'}
                      className="w-full text-xs p-2.5 border border-slate-200 dark:border-slate-800 rounded-lg bg-slate-100 dark:bg-slate-800/70 font-mono font-semibold text-slate-700 dark:text-slate-300 cursor-not-allowed"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      {isRetireOverrideActive ? 'Final Sale Proceeds (Override INR) *' : 'Final Sale Proceeds (INR)'}
                    </label>
                    {isRetireOverrideActive ? (
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={overrideProceeds}
                        onChange={(e) => setOverrideProceeds(e.target.value)}
                        className="w-full text-xs p-2.5 border border-indigo-400 dark:border-indigo-600 rounded-lg font-mono font-bold bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                        required
                      />
                    ) : (
                      <input
                        type="text"
                        readOnly
                        value={retireEval?.isEligible ? calculatedRetireOffer.toFixed(2) : '0.00'}
                        className="w-full text-xs p-2.5 border border-slate-200 dark:border-slate-800 rounded-lg bg-slate-100 dark:bg-slate-800/70 font-mono font-bold text-slate-900 dark:text-slate-100 cursor-not-allowed"
                      />
                    )}
                  </div>
                </div>

                {isRetireOverrideActive && (
                  <div className="p-3 rounded-xl bg-amber-50/70 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-800/70 space-y-2">
                    <div className="flex items-center justify-between text-[11px] font-semibold text-amber-900 dark:text-amber-200">
                      <span className="flex items-center gap-1.5">
                        <ShieldAlert className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                        <span>Finance / Administrator Override Active</span>
                      </span>
                      <span className="font-mono tabular-nums">
                        Delta: {effectiveRetireProceeds - calculatedRetireOffer >= 0 ? '+' : ''}
                        {formatINR(effectiveRetireProceeds - calculatedRetireOffer)}
                      </span>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Mandatory Override Reason *
                      </label>
                      <input
                        type="text"
                        value={overrideReason}
                        onChange={(e) => setOverrideReason(e.target.value)}
                        placeholder="e.g. Finance Director approved concession for battery wear"
                        className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                        required={retirePriceDiffers}
                      />
                    </div>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Purchasing Employee (Any Employee Eligible)
                  </label>
                  <input
                    type="text"
                    value={retireBuyerRef}
                    onChange={(e) => setRetireBuyerRef(e.target.value)}
                    placeholder="e.g. EMP-1005 · Rohan Gupta (Any Employee)"
                    className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    External HR / Finance Approval Ref
                  </label>
                  <input
                    type="text"
                    value={retireApprovalRef}
                    onChange={(e) => setRetireApprovalRef(e.target.value)}
                    placeholder="e.g. HR-BB-2026-092"
                    className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Data Wipe / Handover Reference (Optional)
                </label>
                <input
                  type="text"
                  value={retireCertNo}
                  onChange={(e) => setRetireCertNo(e.target.value)}
                  placeholder="e.g. IT-WIPE-2026-092"
                  className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Notes
                </label>
                <textarea
                  rows={2}
                  value={retireNotes}
                  onChange={(e) => setRetireNotes(e.target.value)}
                  className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setRetireTarget(null)}
                  disabled={submitting}
                  className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-xs font-semibold rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!canConfirmRetire}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold rounded-lg shadow-2xs transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {submitting
                    ? 'Retiring Asset...'
                    : !retireEval?.isEligible && isRetireEvalFresh
                    ? 'Ineligible for Buyback'
                    : 'Confirm BUYBACK Disposal'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Buyback History Detail Modal */}
      {selectedHistoryItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/55 p-4 backdrop-blur-xs">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-lg w-full p-6 shadow-2xl border border-slate-200 dark:border-slate-800 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
              <div>
                <h3 className="font-bold text-base text-slate-900 dark:text-slate-100">Employee IT Asset Buyback Record</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                  {selectedHistoryItem.disposal_number} · Method: {selectedHistoryItem.disposal_type}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedHistoryItem(null)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div className="bg-slate-50 dark:bg-slate-800/60 p-4 rounded-xl border border-slate-200 dark:border-slate-800 grid grid-cols-2 gap-3">
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block text-[11px]">Asset Name</span>
                  <span className="font-bold text-slate-900 dark:text-slate-100">{selectedHistoryItem.asset_name}</span>
                  <span className="block text-[11px] font-mono text-slate-500 dark:text-slate-400">{selectedHistoryItem.asset_number}</span>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block text-[11px]">Retirement Date</span>
                  <span className="font-mono font-bold text-slate-900 dark:text-slate-100">{selectedHistoryItem.disposal_date}</span>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block text-[11px]">Age at Retirement</span>
                  <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">
                    {selectedHistoryItem.asset_age_years !== null && selectedHistoryItem.asset_age_years !== undefined
                      ? `${Number(selectedHistoryItem.asset_age_years).toFixed(2)} yrs (${selectedHistoryItem.asset_age_months || 0} mos)`
                      : '—'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block text-[11px]">Applied Policy Rate</span>
                  <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300">
                    {selectedHistoryItem.buyback_rate_pct !== null && selectedHistoryItem.buyback_rate_pct !== undefined
                      ? `${Number(selectedHistoryItem.buyback_rate_pct).toFixed(1)}% of Original Acquisition Cost`
                      : 'Policy Snapshot'}
                  </span>
                </div>
              </div>

              <div className="bg-slate-50 dark:bg-slate-800/60 p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2">
                <div className="flex justify-between">
                  <span className="text-slate-600 dark:text-slate-400">Original Acquisition Cost Basis:</span>
                  <span className="font-mono tabular-nums font-medium">
                    {formatINR(selectedHistoryItem.capitalized_cost_snapshot || selectedHistoryItem.gross_book_value)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600 dark:text-slate-400">System-Calculated Offer Price:</span>
                  <span className="font-mono tabular-nums font-medium text-slate-800 dark:text-slate-200">
                    {selectedHistoryItem.calculated_offer_price !== null &&
                    selectedHistoryItem.calculated_offer_price !== undefined
                      ? formatINR(selectedHistoryItem.calculated_offer_price)
                      : formatINR(selectedHistoryItem.sale_proceeds)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600 dark:text-slate-400">Net Book Value at Retirement:</span>
                  <span className="font-mono tabular-nums font-medium">
                    {formatINR(selectedHistoryItem.net_book_value)}
                  </span>
                </div>
                <div className="flex justify-between items-center font-bold border-t border-slate-200 dark:border-slate-800 pt-2">
                  <span className="text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                    <span>Final Buyback Proceeds:</span>
                    {selectedHistoryItem.price_overridden && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 text-amber-700 dark:text-amber-300 text-[10px] font-semibold">
                        Finance Override
                      </span>
                    )}
                  </span>
                  <span className="font-mono tabular-nums text-emerald-700 dark:text-emerald-300">
                    {formatINR(selectedHistoryItem.sale_proceeds)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600 dark:text-slate-400">Net Gain / (Loss):</span>
                  <span
                    className={`font-mono tabular-nums font-bold ${
                      Number(selectedHistoryItem.profit_loss_amount) >= 0 ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300'
                    }`}
                  >
                    {Number(selectedHistoryItem.profit_loss_amount) >= 0 ? '+' : ''}
                    {formatINR(selectedHistoryItem.profit_loss_amount)}
                  </span>
                </div>
              </div>

              {selectedHistoryItem.price_overridden && (
                <div className="bg-amber-50/70 dark:bg-amber-950/35 p-3.5 rounded-xl border border-amber-200 dark:border-amber-800/70 space-y-1.5 text-[11px]">
                  <div className="font-bold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                    <ShieldAlert className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    <span>Finance Price Override Applied</span>
                  </div>
                  {canOverrideBuybackPrice ? (
                    <>
                      <div className="text-slate-700 dark:text-slate-300">
                        <strong>Override Reason:</strong> {selectedHistoryItem.override_reason || 'Recorded in audit log'}
                      </div>
                      <div className="flex flex-wrap gap-3 text-slate-600 dark:text-slate-400 font-mono">
                        {selectedHistoryItem.overridden_by_name && (
                          <span>By: {selectedHistoryItem.overridden_by_name}</span>
                        )}
                        {selectedHistoryItem.overridden_at && (
                          <span>At: {selectedHistoryItem.overridden_at.replace('T', ' ').slice(0, 19)} UTC</span>
                        )}
                      </div>
                    </>
                  ) : (
                    <div className="text-slate-600 dark:text-slate-400">
                      Override audit reason and approver metadata are restricted to Finance and Administrator roles.
                    </div>
                  )}
                </div>
              )}

              <div className="bg-slate-50 dark:bg-slate-800/60 p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Purchasing Employee / Ref:</span>
                  <span className="font-medium text-slate-900 dark:text-slate-100">{selectedHistoryItem.buyer_or_vendor_name || 'N/A'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">External HR / Finance Approval Ref:</span>
                  <span className="font-mono text-slate-900 dark:text-slate-100">{selectedHistoryItem.invoice_reference || 'N/A'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Sanitization / Handover Cert:</span>
                  <span className="font-mono text-slate-900 dark:text-slate-100">{selectedHistoryItem.certificate_number || 'N/A'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Recorded By:</span>
                  <span className="font-medium text-slate-900 dark:text-slate-100">{selectedHistoryItem.recorded_by_name || 'Administrator'}</span>
                </div>
                <div className="pt-1 border-t border-slate-200 dark:border-slate-800 text-[11px] text-slate-600 dark:text-slate-400">
                  <strong className="text-slate-700 dark:text-slate-300">Reason:</strong> {selectedHistoryItem.reason}
                </div>
              </div>
            </div>

            <div className="flex justify-end pt-2 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setSelectedHistoryItem(null)}
                className="px-4 py-2 bg-indigo-600 text-white text-xs font-semibold rounded-lg hover:bg-indigo-700 cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
