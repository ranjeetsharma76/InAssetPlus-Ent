import React, { useState, useEffect, useRef } from 'react';
import { Asset, BuybackEvaluation, DisposalType, User } from '../types/inasset.ts';
import { fetchJson, createIdempotencyKey } from '../lib/api.ts';
import {
  Trash2,
  AlertTriangle,
  Calculator,
  FileCheck,
  Laptop,
  X,
  Lock,
  Loader2,
  ShieldAlert,
} from 'lucide-react';
import { CurrencyInput, CurrencyContextBadge } from './ui/CurrencyInput.tsx';
import { StatutoryRuleTrigger } from './help/StatutoryRuleTrigger.tsx';

interface DisposalModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (disposedAssetId?: number) => void;
  asset: Asset | null;
  availableAssets?: Asset[];
  initialDisposalType?: DisposalType;
  currentUser?: User | null;
  domain?: 'ITAM' | 'EAM' | 'ALL';
}

interface AuthoritativeValuationPreview {
  asOfDate: string;
  effectiveCalculationDate: string;
  acquisitionCost: number;
  depreciableCost: number;
  accumulatedDepreciation: number;
  approvedAdjustmentsTotal: number;
  netBookValue: number;
  isDisposedAsOf: boolean;
  capitalizationDate: string | null;
}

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

function readStoredUser(): User | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem('inasset_user');
    return raw ? (JSON.parse(raw) as User) : null;
  } catch {
    return null;
  }
}

export const DisposalModal: React.FC<DisposalModalProps> = ({
  isOpen,
  onClose,
  onSuccess,
  asset,
  availableAssets = [],
  initialDisposalType = 'SCRAP',
  currentUser,
  domain = 'ALL',
}) => {
  // Hook declarations unconditionally at top per React 19 rules
  const [selectedAssetId, setSelectedAssetId] = useState<number | null>(asset?.id || null);
  const disposalIdempotencyKeyRef = useRef<string | null>(null);
  const [disposalType, setDisposalType] = useState<DisposalType>(initialDisposalType);
  const [disposalDate, setDisposalDate] = useState<string>(() => new Date().toISOString().split('T')[0]);
  const [saleProceeds, setSaleProceeds] = useState<string>('0.00');
  const [disposalExpenses, setDisposalExpenses] = useState<string>('0.00');
  const [buyerName, setBuyerName] = useState<string>('');
  const [invoiceRef, setInvoiceRef] = useState<string>('');
  const [certificateNumber, setCertificateNumber] = useState<string>('');
  const [reason, setReason] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  const [hsnCode, setHsnCode] = useState<string>('');
  const [gstRatePct, setGstRatePct] = useState<string>('18');
  const [itcClaimedOverride, setItcClaimedOverride] = useState<string>('');

  // Authoritative date-accurate valuation preview state (never falls back to parent list snapshot)
  const [valuationPreview, setValuationPreview] = useState<AuthoritativeValuationPreview | null>(null);
  const [valuationPreviewKey, setValuationPreviewKey] = useState<string | null>(null);
  const [valuationLoading, setValuationLoading] = useState<boolean>(false);
  const [valuationError, setValuationError] = useState<string | null>(null);

  // Authoritative buyback evaluation & Finance override state
  const [buybackEval, setBuybackEval] = useState<BuybackEvaluation | null>(null);
  const [buybackEvalKey, setBuybackEvalKey] = useState<string | null>(null);
  const [evaluatingBuyback, setEvaluatingBuyback] = useState<boolean>(false);
  const [buybackEvalError, setBuybackEvalError] = useState<string | null>(null);
  const [overrideEnabled, setOverrideEnabled] = useState<boolean>(false);
  const [overrideProceeds, setOverrideProceeds] = useState<string>('0.00');
  const [overrideReason, setOverrideReason] = useState<string>('');

  // Multi-book disposal preview, currency-consistency & cross-book period lock state
  const [multiBookPreview, setMultiBookPreview] = useState<{
    transaction_currency_code?: string;
    any_book_locked: boolean;
    any_currency_mismatch?: boolean;
    books: Array<{
      financial_book_id: number;
      book_code: string;
      book_name: string;
      book_type: string;
      is_primary: boolean;
      currency_code: string;
      source_currency_code?: string;
      currency_mismatch?: boolean;
      profile_currency_mismatch?: boolean;
      gross_book_value: number;
      accumulated_depreciation: number;
      net_book_value: number;
      profit_loss_amount: number | null;
      period_locked: boolean;
      locked_fiscal_year: string | null;
    }>;
  } | null>(null);

  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveUser = currentUser ?? readStoredUser();
  const canOverrideBuybackPrice =
    effectiveUser?.role_code === 'Finance' || effectiveUser?.role_code === 'Administrator';

  useEffect(() => {
    setDisposalType(initialDisposalType);
  }, [initialDisposalType]);

  useEffect(() => {
    if (asset) {
      setSelectedAssetId(asset.id);
      setReason(
        initialDisposalType === 'BUYBACK'
          ? `Employee IT Asset Buyback retirement for ${asset.name}`
          : `End-of-life decommission for ${asset.name}`
      );
    } else if (isOpen) {
      setSelectedAssetId(null);
      setValuationPreview(null);
      setValuationPreviewKey(null);
      setValuationError(null);
    }
  }, [asset, initialDisposalType, isOpen]);

  const scopedAvailableAssets = availableAssets.filter(
    (a) => a.status !== 'DISPOSED' && (domain === 'ALL' || (a.asset_domain || 'ITAM') === domain)
  );
  const activeAsset = asset || scopedAvailableAssets.find((a) => a.id === selectedAssetId) || null;
  const isEamAsset = domain === 'EAM' || (activeAsset?.asset_domain || 'ITAM') === 'EAM';
  const currentKey = activeAsset?.id ? `${activeAsset.id}:${disposalDate}` : null;

  useEffect(() => {
    if (isEamAsset && disposalType === 'BUYBACK') {
      setDisposalType('SCRAP');
    }
  }, [isEamAsset, disposalType]);

  useEffect(() => {
    if (!isOpen || !activeAsset) return;
    setHsnCode(activeAsset.hsn_code || '');
    setGstRatePct(
      activeAsset.gst_rate_pct !== undefined && activeAsset.gst_rate_pct !== null
        ? String(activeAsset.gst_rate_pct)
        : '18'
    );
    setItcClaimedOverride(
      activeAsset.itc_claimed_amount !== undefined && activeAsset.itc_claimed_amount !== null
        ? String(activeAsset.itc_claimed_amount)
        : ''
    );
  }, [isOpen, activeAsset?.id]);

  // Refresh authoritative backend valuation whenever asset or effective disposal date changes
  useEffect(() => {
    if (!isOpen || !activeAsset?.id) {
      setValuationPreview(null);
      setValuationPreviewKey(null);
      setValuationError(null);
      setValuationLoading(false);
      return;
    }

    if (!isValidStrictYmd(disposalDate)) {
      setValuationPreview(null);
      setValuationPreviewKey(null);
      setValuationLoading(false);
      setValuationError('Enter a valid calendar disposal date in YYYY-MM-DD format.');
      return;
    }

    let cancelled = false;
    const targetAssetId = activeAsset.id;
    const targetDate = disposalDate;
    const fetchKey = `${targetAssetId}:${targetDate}`;

    setValuationLoading(true);
    setValuationError(null);

    fetchJson<{
      asset?: { status?: string; acquisition_date?: string | null };
      activeProfile?: { capitalization_date?: string | null } | null;
      valuation?: {
        asOfDate: string;
        effectiveCalculationDate: string;
        acquisitionCost: number;
        depreciableCost: number;
        accumulatedDepreciation: number;
        netBookValue: number;
        approvedAdjustmentsTotal?: number;
        isDisposedAsOf?: boolean;
      };
    }>(`/api/assets/${targetAssetId}?as_of_date=${encodeURIComponent(targetDate)}`)
      .then((res) => {
        if (cancelled) return;
        if (!res?.valuation) {
          setValuationPreview(null);
          setValuationPreviewKey(null);
          setValuationError('Authoritative financial valuation was not returned for this asset.');
          return;
        }

        const capDateRaw =
          res.activeProfile?.capitalization_date || res.asset?.acquisition_date || null;
        const capDate = capDateRaw ? String(capDateRaw).slice(0, 10) : null;

        if (res.asset?.status === 'DISPOSED') {
          setValuationPreview(null);
          setValuationPreviewKey(null);
          setValuationError('Asset has already been decommissioned and disposed.');
          return;
        }

        if (capDate && isValidStrictYmd(capDate) && targetDate < capDate) {
          setValuationPreview(null);
          setValuationPreviewKey(null);
          setValuationError(
            `Disposal date (${targetDate}) cannot precede the asset capitalization date (${capDate}).`
          );
          return;
        }

        setValuationPreview({
          asOfDate: res.valuation.asOfDate,
          effectiveCalculationDate: res.valuation.effectiveCalculationDate,
          acquisitionCost: Number(res.valuation.acquisitionCost) || 0,
          depreciableCost: Number(res.valuation.depreciableCost) || 0,
          accumulatedDepreciation: Number(res.valuation.accumulatedDepreciation) || 0,
          approvedAdjustmentsTotal: Number(res.valuation.approvedAdjustmentsTotal) || 0,
          netBookValue: Number(res.valuation.netBookValue) || 0,
          isDisposedAsOf: Boolean(res.valuation.isDisposedAsOf),
          capitalizationDate: capDate,
        });
        setValuationPreviewKey(fetchKey);
        setValuationError(null);
      })
      .catch((err: any) => {
        if (cancelled) return;
        setValuationPreview(null);
        setValuationPreviewKey(null);
        setValuationError(err?.message || 'Failed to calculate asset valuation for the selected disposal date.');
      })
      .finally(() => {
        if (!cancelled) setValuationLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, activeAsset?.id, disposalDate]);

  // Refresh authoritative backend buyback eligibility whenever BUYBACK method, asset, or disposal date changes
  useEffect(() => {
    if (!isOpen || disposalType !== 'BUYBACK' || !activeAsset?.id) {
      setBuybackEval(null);
      setBuybackEvalKey(null);
      setBuybackEvalError(null);
      setEvaluatingBuyback(false);
      setOverrideEnabled(false);
      setOverrideReason('');
      return;
    }

    if (!isValidStrictYmd(disposalDate)) {
      setBuybackEval(null);
      setBuybackEvalKey(null);
      setEvaluatingBuyback(false);
      setBuybackEvalError('Valid disposal date (YYYY-MM-DD) is required for buyback evaluation.');
      return;
    }

    let cancelled = false;
    const targetAssetId = activeAsset.id;
    const targetDate = disposalDate;
    const fetchKey = `${targetAssetId}:${targetDate}`;

    setEvaluatingBuyback(true);
    setBuybackEvalError(null);
    setOverrideEnabled(false);
    setOverrideReason('');

    fetchJson<{ asOfDate?: string; buyback: BuybackEvaluation }>(
      `/api/buyback/evaluate/${targetAssetId}?as_of_date=${encodeURIComponent(targetDate)}`
    )
      .then((res) => {
        if (cancelled) return;
        setBuybackEval(res.buyback);
        setBuybackEvalKey(fetchKey);
        const offerStr = (Number(res.buyback.offerPrice) || 0).toFixed(2);
        setSaleProceeds(offerStr);
        setOverrideProceeds(offerStr);
        if (res.buyback.isEligible) {
          setReason(
            `Employee IT Asset Buyback retirement (${res.buyback.bracketLabel} @ ${res.buyback.valuationPercentFormatted})`
          );
        }
      })
      .catch((err: any) => {
        if (cancelled) return;
        setBuybackEval(null);
        setBuybackEvalKey(null);
        setBuybackEvalError(err?.message || 'Failed to evaluate buyback eligibility for this date.');
      })
      .finally(() => {
        if (!cancelled) setEvaluatingBuyback(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, disposalType, activeAsset?.id, disposalDate]);

  const isValuationFresh =
    Boolean(valuationPreview) &&
    Boolean(currentKey) &&
    valuationPreviewKey === currentKey &&
    valuationPreview?.asOfDate === disposalDate &&
    !valuationLoading &&
    !valuationError;

  const isBuybackFresh =
    disposalType !== 'BUYBACK' ||
    (Boolean(buybackEval) &&
      Boolean(currentKey) &&
      buybackEvalKey === currentKey &&
      !evaluatingBuyback &&
      !buybackEvalError);

  const calculatedOfferPrice = buybackEval ? Number(buybackEval.offerPrice) || 0 : 0;
  const isOverrideActive =
    disposalType === 'BUYBACK' && canOverrideBuybackPrice && overrideEnabled;

  const rawProceedsNum =
    disposalType === 'BUYBACK'
      ? isOverrideActive
        ? Number(overrideProceeds)
        : calculatedOfferPrice
      : Number(saleProceeds);
  const effectiveProceeds = Number.isFinite(rawProceedsNum) && rawProceedsNum >= 0 ? rawProceedsNum : 0;
  const priceDiffersFromOffer =
    disposalType === 'BUYBACK' && Math.abs(effectiveProceeds - calculatedOfferPrice) > 0.001;

  const rawExpensesNum = Number(disposalExpenses);
  const expenses = Number.isFinite(rawExpensesNum) && rawExpensesNum >= 0 ? rawExpensesNum : 0;

  const acquisitionCost = isValuationFresh ? valuationPreview!.acquisitionCost : 0;
  const depreciableCost = isValuationFresh ? valuationPreview!.depreciableCost : 0;
  const accDep = isValuationFresh ? valuationPreview!.accumulatedDepreciation : 0;
  const approvedAdjustments = isValuationFresh ? valuationPreview!.approvedAdjustmentsTotal : 0;
  const netBookVal = isValuationFresh ? valuationPreview!.netBookValue : 0;
  const netProceeds = effectiveProceeds - expenses;
  const estimatedProfitLoss = netProceeds - netBookVal;

  const formatMoney = (val: number, currencyCode = 'INR') => {
    const code = (currencyCode || 'INR').trim().toUpperCase();
    try {
      return new Intl.NumberFormat(code === 'INR' ? 'en-IN' : 'en-US', {
        style: 'currency',
        currency: code,
        maximumFractionDigits: 2,
      }).format(val);
    } catch {
      return `${code} ${val.toFixed(2)}`;
    }
  };
  const formatINR = (val: number) => formatMoney(val, activeAsset?.currency_code || 'INR');

  // Fetch multi-book disposal preview & cross-book period-lock status
  useEffect(() => {
    if (!isOpen || !activeAsset?.id || !isValidStrictYmd(disposalDate)) {
      setMultiBookPreview(null);
      return;
    }
    let cancelled = false;
    const qs = new URLSearchParams({
      disposal_date: disposalDate,
      sale_proceeds: String(effectiveProceeds),
      disposal_expenses: String(expenses),
    });
    fetchJson<any>(`/api/disposals/preview/${activeAsset.id}?${qs.toString()}`)
      .then((res) => {
        if (!cancelled && res && Array.isArray(res.books)) {
          setMultiBookPreview({
            transaction_currency_code: res.transaction_currency_code,
            any_book_locked: Boolean(res.any_book_locked),
            any_currency_mismatch: Boolean(res.any_currency_mismatch),
            books: res.books,
          });
        }
      })
      .catch(() => {
        if (!cancelled) setMultiBookPreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, activeAsset?.id, disposalDate, effectiveProceeds, expenses]);

  const anyBookLocked = Boolean(multiBookPreview?.any_book_locked);
  const anyCurrencyMismatch = Boolean(multiBookPreview?.any_currency_mismatch);

  // CGST Act Sec 18(6) & Rule 44(6) live GST Disposal Preview
  const parsedGstRate = Math.min(28, Math.max(0, Number(gstRatePct) || 0));
  const gstOutputPreview =
    disposalType === 'SALE' || disposalType === 'SCRAP' || disposalType === 'BUYBACK'
      ? Math.round(effectiveProceeds * (parsedGstRate / 100) * 100) / 100
      : 0;
  const itcEligibleFlag = String(activeAsset?.itc_eligibility || 'ELIGIBLE').toUpperCase() === 'ELIGIBLE';
  const parsedItcClaimed = itcEligibleFlag ? Math.max(0, Number(itcClaimedOverride) || 0) : 0;
  const capDateForGst =
    valuationPreview?.capitalizationDate || activeAsset?.capitalization_date || activeAsset?.acquisition_date || null;
  let quartersUsedPreview = 0;
  let gstItcReversalPreview = 0;
  if (parsedItcClaimed > 0 && capDateForGst && isValidStrictYmd(disposalDate)) {
    const startDt = new Date(`${String(capDateForGst).slice(0, 10)}T00:00:00Z`);
    const endDt = new Date(`${disposalDate}T00:00:00Z`);
    const monthsUsed =
      (endDt.getUTCFullYear() - startDt.getUTCFullYear()) * 12 + (endDt.getUTCMonth() - startDt.getUTCMonth()) + 1;
    quartersUsedPreview = Math.max(1, Math.ceil(Math.max(1, monthsUsed) / 3));
    const remainingPct = Math.max(0, 1 - quartersUsedPreview * 0.05);
    gstItcReversalPreview = Math.round(parsedItcClaimed * remainingPct * 100) / 100;
  }
  const gstNetPayablePreview = Math.round(Math.max(gstOutputPreview, gstItcReversalPreview) * 100) / 100;

  const canSubmit =
    Boolean(activeAsset) &&
    isValidStrictYmd(disposalDate) &&
    isValuationFresh &&
    isBuybackFresh &&
    !anyBookLocked &&
    !anyCurrencyMismatch &&
    (disposalType !== 'BUYBACK' || Boolean(buybackEval?.isEligible)) &&
    (!isOverrideActive ||
      (Number.isFinite(Number(overrideProceeds)) &&
        Number(overrideProceeds) >= 0 &&
        (!priceDiffersFromOffer || overrideReason.trim().length > 0))) &&
    reason.trim().length > 0 &&
    !submitting;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!activeAsset) {
      setError('Please select an asset to decommission.');
      return;
    }
    if (!isValidStrictYmd(disposalDate)) {
      setError('Effective disposal date must be a valid calendar date in YYYY-MM-DD format.');
      return;
    }
    if (valuationLoading || !isValuationFresh || !valuationPreview) {
      setError(
        valuationError ||
          'Financial preview is still loading or stale for the selected disposal date. Wait for recalculation before submitting.'
      );
      return;
    }
    if (disposalType === 'BUYBACK') {
      if (evaluatingBuyback || !isBuybackFresh || !buybackEval) {
        setError(buybackEvalError || 'Buyback eligibility evaluation is incomplete or stale.');
        return;
      }
      if (!buybackEval.isEligible) {
        setError(buybackEval.statusMessage || 'Asset is ineligible for Employee IT Asset Buyback on this date.');
        return;
      }
      if (isOverrideActive) {
        const ovNum = Number(overrideProceeds);
        if (!Number.isFinite(ovNum) || ovNum < 0) {
          setError('Override sale proceeds must be a valid non-negative amount.');
          return;
        }
        if (Math.abs(ovNum - calculatedOfferPrice) > 0.001 && !overrideReason.trim()) {
          setError('A mandatory override reason is required when modifying the calculated buyback offer price.');
          return;
        }
      }
    } else {
      if (!Number.isFinite(Number(saleProceeds)) || Number(saleProceeds) < 0) {
        setError('Gross sale proceeds must be a valid non-negative number.');
        return;
      }
    }
    if (!Number.isFinite(Number(disposalExpenses)) || Number(disposalExpenses) < 0) {
      setError('Disposal expenses must be a valid non-negative number.');
      return;
    }
    if (!reason.trim()) {
      setError('A statutory justification or reason for disposal is required.');
      return;
    }

    try {
      setSubmitting(true);

      const finalProceedsValue =
        disposalType === 'BUYBACK'
          ? isOverrideActive
            ? Number(overrideProceeds).toFixed(2)
            : calculatedOfferPrice.toFixed(2)
          : effectiveProceeds.toFixed(2);

      if (!disposalIdempotencyKeyRef.current) {
        disposalIdempotencyKeyRef.current = createIdempotencyKey();
      }
      await fetchJson('/api/disposals', {
        method: 'POST',
        idempotencyKey: disposalIdempotencyKeyRef.current,
        body: JSON.stringify({
          asset_id: activeAsset.id,
          disposal_type: disposalType,
          disposal_date: disposalDate,
          sale_proceeds: finalProceedsValue,
          disposal_expenses: expenses.toFixed(2),
          buyer_or_vendor_name: buyerName.trim() || undefined,
          invoice_reference: invoiceRef.trim() || undefined,
          certificate_number: certificateNumber.trim() || undefined,
          reason: reason.trim(),
          notes: notes.trim() || undefined,
          hsn_code: hsnCode.trim() || undefined,
          gst_rate_pct: parsedGstRate,
          itc_claimed_override: itcClaimedOverride.trim() !== '' ? parsedItcClaimed : undefined,
          override_reason:
            disposalType === 'BUYBACK' && isOverrideActive && priceDiffersFromOffer
              ? overrideReason.trim()
              : undefined,
        }),
      });

      disposalIdempotencyKeyRef.current = null;
      onSuccess(activeAsset.id);
      onClose();
    } catch (err: any) {
      if (err?.status === 409) {
        disposalIdempotencyKeyRef.current = null;
      }
      setError(err.message || 'Failed to record asset disposal');
    } finally {
      setSubmitting(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4 bg-slate-900/55 backdrop-blur-xs">
      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full max-w-2xl max-h-[94dvh] sm:max-h-[92vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-3.5 sm:py-4 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-rose-50 dark:bg-rose-950/45 text-rose-600 dark:text-rose-400 rounded-xl border border-rose-200 dark:border-rose-800/70">
              {disposalType === 'BUYBACK' ? <Laptop className="w-5 h-5" /> : <Trash2 className="w-5 h-5" />}
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100 tracking-tight">
                {disposalType === 'BUYBACK' ? 'Retire Asset via Employee Buyback' : 'Decommission & Dispose Asset'}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {disposalType === 'BUYBACK'
                  ? 'Authoritative Stage 1F-A1 BUYBACK disposal, date-accurate NBV, and policy offer controls'
                  : 'Authoritative date-accurate NBV valuation, sale proceeds, and statutory P&L write-off'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <StatutoryRuleTrigger
              category="GST"
              label="GST 18(6) & Rules"
              pageTitleHint="Asset Disposals & Employee Buyback"
            />
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5">
          {error && (
            <div className="p-3 bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 text-xs rounded-xl flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {/* Asset Selection / Details Banner */}
          {activeAsset ? (
            <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-2">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <span className="font-mono text-xs font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/70 px-2 py-0.5 rounded">
                  {activeAsset.asset_number}
                </span>
                <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                  {activeAsset.category_name} &bull; {activeAsset.site_name}
                </span>
              </div>
              <div className="font-bold text-sm text-slate-900 dark:text-slate-100">{activeAsset.name}</div>
              <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap gap-4">
                <span>
                  Serial:{' '}
                  <strong className="text-slate-700 dark:text-slate-300 font-mono">
                    {activeAsset.serial_number || 'N/A'}
                  </strong>
                </span>
                <span>
                  Current Custodian:{' '}
                  <strong className="text-slate-700 dark:text-slate-300">
                    {activeAsset.assigned_employee_name || 'In Stock'}
                  </strong>
                </span>
                {valuationPreview?.capitalizationDate && (
                  <span>
                    Capitalized:{' '}
                    <strong className="text-slate-700 dark:text-slate-300 font-mono">
                      {valuationPreview.capitalizationDate}
                    </strong>
                  </span>
                )}
              </div>
            </div>
          ) : (
            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                Select Asset to Decommission *
              </label>
              <select
                value={selectedAssetId || ''}
                onChange={(e) => setSelectedAssetId(e.target.value ? Number(e.target.value) : null)}
                className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                required
              >
                <option value="">-- Choose an active asset --</option>
                {scopedAvailableAssets.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.asset_number} — {a.name} ({a.category_name})
                    </option>
                  ))}
              </select>
            </div>
          )}

          {/* Disposal Type & Date */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                Disposal Method / Category *
              </label>
              <select
                value={disposalType}
                onChange={(e) => setDisposalType(e.target.value as DisposalType)}
                className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 font-medium"
              >
                <option value="SCRAP">SCRAP — Certified E-Waste / Metal Scrap</option>
                {!isEamAsset && (
                  <option value="BUYBACK">BUYBACK — Employee IT Asset Buyback</option>
                )}
                <option value="SALE">SALE — Commercial Sale / Auction to Third-Party</option>
                <option value="WRITE_OFF">WRITE_OFF — Damage, Obsolescence or Casualty</option>
                <option value="DONATION">DONATION — Non-profit / School Donation</option>
                <option value="LOST_THEFT">LOST_THEFT — Stolen, Missing or Insurance Claim</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                Effective Disposal Date *
              </label>
              <input
                type="date"
                value={disposalDate}
                onChange={(e) => setDisposalDate(e.target.value)}
                className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                required
              />
            </div>
          </div>

          {/* Buyback Policy Valuation Helper when BUYBACK is selected */}
          {disposalType === 'BUYBACK' && (
            <div
              className={`rounded-xl border p-4 text-xs space-y-2.5 ${
                evaluatingBuyback
                  ? 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                  : buybackEvalError
                  ? 'bg-rose-50 dark:bg-rose-950/45 border-rose-200 dark:border-rose-800/70 text-rose-800 dark:text-rose-300'
                  : buybackEval?.isEligible
                  ? 'bg-indigo-50/70 dark:bg-indigo-950/45 border-indigo-200 dark:border-indigo-800/70 text-indigo-950 dark:text-indigo-200'
                  : 'bg-amber-50 dark:bg-amber-950/45 border-amber-200 dark:border-amber-800/70 text-amber-900 dark:text-amber-200'
              }`}
            >
              {evaluatingBuyback ? (
                <div className="flex items-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                  <span>Evaluating Employee IT Asset Buyback eligibility as of {disposalDate}...</span>
                </div>
              ) : buybackEvalError ? (
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{buybackEvalError}</span>
                </div>
              ) : buybackEval ? (
                <>
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-bold flex items-center gap-1.5">
                      <span>
                        {buybackEval.isEligible
                          ? 'Eligible for Employee Buyback'
                          : 'Ineligible for Employee Buyback'}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                          buybackEval.isEligible
                            ? 'bg-emerald-100 dark:bg-emerald-950/70 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-700'
                            : 'bg-rose-100 dark:bg-rose-950/70 text-rose-800 dark:text-rose-300 border-rose-300 dark:border-rose-700'
                        }`}
                      >
                        {buybackEval.bracketLabel}
                      </span>
                    </span>
                    <span className="font-mono font-semibold tabular-nums">
                      Age: {buybackEval.ageYears.toFixed(2)} yrs ({buybackEval.ageMonths} mos) &middot; Rate:{' '}
                      {buybackEval.valuationPercentFormatted}
                    </span>
                  </div>
                  <p className="text-[11px] leading-relaxed opacity-90">{buybackEval.statusMessage}</p>
                  <div className="grid grid-cols-2 gap-3 pt-2 border-t border-current/15 text-[11px]">
                    <div>
                      <span className="opacity-75 block">Policy Basis (Original Acquisition Cost)</span>
                      <span className="font-mono font-bold tabular-nums">
                        {formatINR(buybackEval.capitalizedCost)}
                      </span>
                    </div>
                    <div>
                      <span className="opacity-75 block">System-Calculated Offer Price</span>
                      <span className="font-mono font-bold tabular-nums">
                        {buybackEval.isEligible ? formatINR(buybackEval.offerPrice) : 'Ineligible (₹0.00)'}
                      </span>
                    </div>
                  </div>
                  <p className="text-[11px] opacity-80">
                    Any employee may purchase an eligible asset. External HR/Finance approvals and payment settlement occur outside AssetPlus.
                  </p>
                </>
              ) : (
                <span>Select an active asset to evaluate buyback eligibility as of {disposalDate}.</span>
              )}
            </div>
          )}

          {/* Authoritative Date-Accurate Financial Preview Card */}
          <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between text-xs text-slate-700 dark:text-slate-300 font-semibold border-b border-slate-200 dark:border-slate-800 pb-2 gap-2 flex-wrap">
              <span className="flex items-center gap-1.5">
                <Calculator className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                Authoritative Disposal Financial Preview
              </span>
              <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300">
                {valuationLoading
                  ? `Calculating as of ${disposalDate}...`
                  : isValuationFresh
                  ? `Calculated As Of: ${valuationPreview!.asOfDate}`
                  : 'Preview Unavailable'}
              </span>
            </div>

            {valuationLoading ? (
              <div className="py-5 flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                <Loader2 className="w-4 h-4 animate-spin text-indigo-600 dark:text-indigo-400" />
                <span>Recalculating depreciation, adjustments, and NBV for {disposalDate}...</span>
              </div>
            ) : valuationError ? (
              <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 text-xs flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{valuationError}</span>
              </div>
            ) : !activeAsset ? (
              <div className="py-3 text-center text-xs text-slate-500 dark:text-slate-400">
                Select an asset above to calculate authoritative financial values for {disposalDate}.
              </div>
            ) : isValuationFresh ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                    Original Acquisition Cost
                  </div>
                  <div className="font-bold text-sm font-mono tabular-nums mt-0.5 text-slate-900 dark:text-slate-100">
                    {formatINR(acquisitionCost)}
                  </div>
                </div>

                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                    Depreciable Cost
                  </div>
                  <div className="font-bold text-sm font-mono tabular-nums mt-0.5 text-indigo-700 dark:text-indigo-300">
                    {formatINR(depreciableCost)}
                  </div>
                </div>

                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                    Accumulated Depreciation
                  </div>
                  <div className="font-bold text-sm font-mono tabular-nums mt-0.5 text-amber-700 dark:text-amber-300">
                    {formatINR(accDep)}
                  </div>
                </div>

                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                    Approved Adjustments
                  </div>
                  <div className="font-bold text-sm font-mono tabular-nums mt-0.5 text-slate-700 dark:text-slate-200">
                    {approvedAdjustments > 0 ? '+' : ''}
                    {formatINR(approvedAdjustments)}
                  </div>
                </div>

                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                    Net Book Value at Disposal
                  </div>
                  <div className="font-bold text-sm font-mono tabular-nums mt-0.5 text-slate-900 dark:text-slate-100">
                    {formatINR(netBookVal)}
                  </div>
                </div>

                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                    Estimated Gain / (Loss)
                  </div>
                  <div
                    className={`font-bold text-sm font-mono tabular-nums mt-0.5 ${
                      estimatedProfitLoss >= 0
                        ? 'text-emerald-700 dark:text-emerald-300'
                        : 'text-rose-700 dark:text-rose-300'
                    }`}
                  >
                    {estimatedProfitLoss >= 0 ? '+' : ''}
                    {formatINR(estimatedProfitLoss)}
                  </div>
                </div>
              </div>
            ) : (
              <div className="py-3 text-center text-xs text-amber-700 dark:text-amber-300">
                Financial preview is stale for {disposalDate}; waiting for recalculation.
              </div>
            )}

            {/* Multi-Book Disposal Impact & Cross-Book Period-Lock Breakdown */}
            {multiBookPreview && multiBookPreview.books.length > 0 && (
              <div className="pt-3 border-t border-slate-200 dark:border-slate-700 space-y-2">
                <div className="flex items-center justify-between text-[11px] font-bold text-slate-700 dark:text-slate-300">
                  <span>Multi-Book Financial Impact ({multiBookPreview.books.length} book{multiBookPreview.books.length === 1 ? '' : 's'})</span>
                  {anyBookLocked && (
                    <span className="text-rose-700 dark:text-rose-300 font-bold">
                      Period Lock Detected — Disposal Blocked
                    </span>
                  )}
                </div>
                {anyBookLocked && (
                  <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-[11px] text-rose-800 dark:text-rose-200 flex items-start gap-2">
                    <Lock className="w-3.5 h-3.5 shrink-0 mt-0.5 text-rose-600" />
                    <span>
                      One or more affected financial books have an approved closed period covering {disposalDate}. Reopen the locked financial close or select an open disposal date.
                    </span>
                  </div>
                )}
                {anyCurrencyMismatch && (
                  <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 text-[11px] text-amber-900 dark:text-amber-200 flex items-start gap-2">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600" />
                    <span>
                      One or more financial books use a different functional currency than the disposal transaction currency ({multiBookPreview.transaction_currency_code || activeAsset?.currency_code || 'INR'}). Amounts will not be silently relabelled across currencies; align book currency or post with an explicit FX rate.
                    </span>
                  </div>
                )}
                <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 ap-table-scroll">
                  <table className="w-full text-left text-[11px] border-collapse">
                    <thead className="bg-slate-100/70 dark:bg-slate-800/70 text-slate-500 dark:text-slate-400 uppercase text-[10px]">
                      <tr>
                        <th className="px-2.5 py-1.5">Book</th>
                        <th className="px-2.5 py-1.5 text-right">NBV</th>
                        <th className="px-2.5 py-1.5 text-right">Gain / (Loss)</th>
                        <th className="px-2.5 py-1.5 text-center">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800 font-mono tabular-nums">
                      {multiBookPreview.books.map((b) => (
                        <tr key={b.financial_book_id}>
                          <td className="px-2.5 py-1.5 font-sans">
                            <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300">{b.book_code}</span>
                            <span className="ml-1 text-[9px] font-mono text-slate-500">({b.currency_code})</span>
                            {b.is_primary && (
                              <span className="ml-1 px-1 py-0.5 rounded text-[9px] font-bold bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300">
                                PRIMARY
                              </span>
                            )}
                          </td>
                          <td className="px-2.5 py-1.5 text-right text-slate-800 dark:text-slate-200">
                            {formatMoney(b.net_book_value, b.currency_code)}
                          </td>
                          <td
                            className={`px-2.5 py-1.5 text-right font-bold ${
                              b.profit_loss_amount === null
                                ? 'text-amber-700 dark:text-amber-300'
                                : b.profit_loss_amount >= 0
                                ? 'text-emerald-700 dark:text-emerald-300'
                                : 'text-rose-700 dark:text-rose-300'
                            }`}
                          >
                            {b.profit_loss_amount === null
                              ? 'FX Required'
                              : `${b.profit_loss_amount >= 0 ? '+' : ''}${formatMoney(b.profit_loss_amount, b.currency_code)}`}
                          </td>
                          <td className="px-2.5 py-1.5 text-center font-sans">
                            {b.period_locked ? (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-900/50 text-rose-700 dark:text-rose-300 text-[10px] font-bold">
                                <Lock className="w-2.5 h-2.5" />
                                Locked (FY {b.locked_fiscal_year})
                              </span>
                            ) : b.currency_mismatch || b.profile_currency_mismatch ? (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300 text-[10px] font-bold">
                                FX Mismatch
                              </span>
                            ) : (
                              <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold">
                                Open
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>

          {/* Proceeds, Finance Override (for BUYBACK), Expenses, and Buyer */}
          {disposalType === 'BUYBACK' ? (
            <div className="space-y-4">
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div>
                    <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                      Buyback Offer vs. Final Sale Proceeds
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      System-calculated offer price is preserved separately from any Finance/Admin override.
                    </div>
                  </div>
                  {canOverrideBuybackPrice ? (
                    <label className="inline-flex items-center gap-2 text-xs font-semibold text-indigo-700 dark:text-indigo-300 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={overrideEnabled}
                        disabled={!buybackEval?.isEligible || evaluatingBuyback}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setOverrideEnabled(checked);
                          if (!checked) {
                            setOverrideProceeds(calculatedOfferPrice.toFixed(2));
                            setOverrideReason('');
                          } else {
                            setOverrideProceeds(calculatedOfferPrice.toFixed(2));
                          }
                        }}
                        className="rounded border-slate-300 dark:border-slate-700 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                      />
                      <span>Override Calculated Offer (Finance / Admin)</span>
                    </label>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 text-[11px] font-medium">
                      <Lock className="w-3 h-3" />
                      <span>Locked to Policy Offer ({effectiveUser?.role_code || 'Standard'})</span>
                    </span>
                  )}
                </div>

                <div className="flex items-center justify-end">
                  <CurrencyContextBadge currencyCode={activeAsset?.currency_code || 'INR'} prefix="Amounts in" />
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-end">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1 whitespace-nowrap">
                      Calculated Offer Price
                    </label>
                    <CurrencyInput
                      currencyCode={activeAsset?.currency_code || 'INR'}
                      readOnly
                      disabled
                      value={buybackEval?.isEligible ? calculatedOfferPrice.toFixed(2) : '0.00'}
                      inputClassName="font-semibold cursor-not-allowed"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1 whitespace-nowrap">
                      {isOverrideActive ? 'Final Sale Proceeds (Override) *' : 'Final Sale Proceeds'}
                    </label>
                    {isOverrideActive ? (
                      <CurrencyInput
                        currencyCode={activeAsset?.currency_code || 'INR'}
                        step="0.01"
                        min="0"
                        value={overrideProceeds}
                        onChange={(e) => setOverrideProceeds(e.target.value)}
                        placeholder="0.00"
                        inputClassName="border-indigo-400 dark:border-indigo-600 font-bold"
                        required
                      />
                    ) : (
                      <CurrencyInput
                        currencyCode={activeAsset?.currency_code || 'INR'}
                        readOnly
                        disabled
                        value={buybackEval?.isEligible ? calculatedOfferPrice.toFixed(2) : '0.00'}
                        inputClassName="font-bold cursor-not-allowed"
                      />
                    )}
                  </div>
                </div>

                {isOverrideActive && (
                  <div className="p-3 rounded-xl bg-amber-50/70 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-800/70 space-y-2">
                    <div className="flex items-center justify-between text-[11px] font-semibold text-amber-900 dark:text-amber-200">
                      <span className="flex items-center gap-1.5">
                        <ShieldAlert className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                        <span>Finance/Admin Price Override Active</span>
                      </span>
                      <span className="font-mono tabular-nums">
                        Delta: {effectiveProceeds - calculatedOfferPrice >= 0 ? '+' : ''}
                        {formatINR(effectiveProceeds - calculatedOfferPrice)}
                      </span>
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                        Mandatory Override Reason *
                      </label>
                      <input
                        type="text"
                        value={overrideReason}
                        onChange={(e) => setOverrideReason(e.target.value)}
                        placeholder="e.g. CFO approved buyback concession due to hardware damage / retention agreement"
                        className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                        required={priceDiffersFromOffer}
                      />
                    </div>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-end">
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1 whitespace-nowrap">
                    Disposal / Transportation Expenses
                  </label>
                  <CurrencyInput
                    currencyCode={activeAsset?.currency_code || 'INR'}
                    step="0.01"
                    min="0"
                    value={disposalExpenses}
                    onChange={(e) => setDisposalExpenses(e.target.value)}
                    placeholder="0.00"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1 whitespace-nowrap">
                    Purchasing Employee (Any Employee Eligible)
                  </label>
                  <input
                    type="text"
                    value={buyerName}
                    onChange={(e) => setBuyerName(e.target.value)}
                    placeholder="e.g. EMP-1005 · Rohan Gupta (Any Employee)"
                    className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                  />
                </div>

                <div className="md:col-span-2">
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    External HR / Finance Approval Ref #
                  </label>
                  <input
                    type="text"
                    value={invoiceRef}
                    onChange={(e) => setInvoiceRef(e.target.value)}
                    placeholder="e.g. HR-BB-2026-041"
                    className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center justify-end">
                <CurrencyContextBadge currencyCode={activeAsset?.currency_code || 'INR'} prefix="Amounts in" />
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-end">
              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1 whitespace-nowrap">
                  Gross Sale Proceeds Realized
                </label>
                <CurrencyInput
                  currencyCode={activeAsset?.currency_code || 'INR'}
                  step="0.01"
                  min="0"
                  value={saleProceeds}
                  onChange={(e) => setSaleProceeds(e.target.value)}
                  placeholder="0.00"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1 whitespace-nowrap">
                  Disposal / Transportation Expenses
                </label>
                <CurrencyInput
                  currencyCode={activeAsset?.currency_code || 'INR'}
                  step="0.01"
                  min="0"
                  value={disposalExpenses}
                  onChange={(e) => setDisposalExpenses(e.target.value)}
                  placeholder="0.00"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Buyer / Scrap Vendor Name
                </label>
                <input
                  type="text"
                  value={buyerName}
                  onChange={(e) => setBuyerName(e.target.value)}
                  placeholder="e.g. GreenTech E-Waste Recyclers Pvt Ltd"
                  className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Sale Invoice / Scrap Receipt Ref #
                </label>
                <input
                  type="text"
                  value={invoiceRef}
                  onChange={(e) => setInvoiceRef(e.target.value)}
                  placeholder="e.g. REC-2025-0912"
                  className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                />
              </div>
              </div>
            </div>
          )}

          {/* Certificate & Justification */}
          <div className="space-y-4">
            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                {disposalType === 'BUYBACK'
                  ? 'Data Sanitization / Handover Certificate #'
                  : 'Destruction / Decommissioning Certificate #'}
              </label>
              <input
                type="text"
                value={certificateNumber}
                onChange={(e) => setCertificateNumber(e.target.value)}
                placeholder={disposalType === 'BUYBACK' ? 'e.g. IT-WIPE-2026-041' : 'e.g. EWASTE-CERT-2025-998'}
                className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                Statutory Reason &amp; Business Justification *
              </label>
              <input
                type="text"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. Reached 60-month end-of-life; retired via Employee IT Asset Buyback"
                className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                required
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                Internal Audit Notes
              </label>
              <textarea
                rows={2}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Optional external approval or handover notes..."
                className="w-full text-xs p-2.5 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
              />
            </div>

            {/* CGST Act Sec 18(6) & Rule 44(6) Capital Goods Disposal Preview */}
            <div className="p-3.5 rounded-xl border border-sky-200 dark:border-sky-800/70 bg-sky-50/50 dark:bg-sky-950/30 space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="font-bold text-sky-900 dark:text-sky-200">
                  CGST Sec 18(6) Capital Goods ITC Reversal &amp; Output GST Impact
                </span>
                <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border border-sky-200 dark:border-sky-800 text-sky-700 dark:text-sky-300">
                  5% per quarter / 60 months
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">HSN / SAC Code</label>
                  <input
                    type="text"
                    value={hsnCode}
                    onChange={(e) => setHsnCode(e.target.value)}
                    placeholder="e.g. 84713010"
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">GST Rate (%)</label>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    max="28"
                    value={gstRatePct}
                    onChange={(e) => setGstRatePct(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Original ITC Claimed (₹)
                  </label>
                  <CurrencyInput
                    currencyCode={activeAsset?.currency_code || 'INR'}
                    step="0.01"
                    min="0"
                    disabled={!itcEligibleFlag}
                    value={itcEligibleFlag ? itcClaimedOverride : '0'}
                    onChange={(e) => setItcClaimedOverride(e.target.value)}
                    placeholder="0.00"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 border-t border-sky-200/70 dark:border-sky-800/50 text-[11px]">
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">Output GST ({parsedGstRate}%)</span>
                  <strong className="font-mono text-slate-900 dark:text-slate-100">{formatINR(gstOutputPreview)}</strong>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">
                    Sec 18(6) Reversal ({quartersUsedPreview > 0 ? `${Math.min(20, quartersUsedPreview)}/20 qtrs` : 'N/A'})
                  </span>
                  <strong className="font-mono text-slate-900 dark:text-slate-100">{formatINR(gstItcReversalPreview)}</strong>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">Higher Payable (Tax Liability)</span>
                  <strong className="font-mono text-sky-800 dark:text-sky-300">{formatINR(gstNetPayablePreview)}</strong>
                </div>
              </div>
            </div>
          </div>

          {/* Warning Notice */}
          <div className="p-3 bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-800/70 text-amber-800 dark:text-amber-300 rounded-xl text-xs flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="font-bold">Permanent Retirement &amp; Disposal Action</div>
              <div className="text-[11px] text-amber-700 dark:text-amber-300 leading-relaxed">
                Recording disposal will immediately release active employee custody, stop ongoing depreciation schedules, and preserve an immutable entry in the Disposals Register
                {disposalType === 'BUYBACK' ? ' and Buyback History' : ''}.
              </div>
            </div>
          </div>

          {/* Submit Actions */}
          <div className="flex flex-wrap items-center justify-end gap-2.5 sm:gap-3 pt-3 border-t border-slate-200 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-xs font-semibold rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className={`flex items-center gap-2 px-5 py-2 text-white text-xs font-bold rounded-xl shadow-sm transition disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${
                disposalType === 'BUYBACK' ? 'bg-indigo-600 hover:bg-indigo-700' : 'bg-rose-600 hover:bg-rose-700'
              }`}
            >
              {submitting ? (
                <span>Recording Disposal...</span>
              ) : (
                <>
                  <FileCheck className="w-4 h-4" />
                  <span>{disposalType === 'BUYBACK' ? 'Retire & Record Buyback' : 'Confirm Asset Decommissioning'}</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
