import React, { useState, useEffect } from 'react';
import { Asset, Vendor, AmcRenewalRecord } from '../types/inasset.ts';
import { X, ShieldCheck, Calendar, History, CheckCircle2, Clock } from 'lucide-react';
import { fetchJson } from '../lib/api.ts';
import { CurrencyInput } from './ui/CurrencyInput.tsx';

interface AmcRenewalModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  asset: Asset | null;
  vendors: Vendor[];
  asOfDate?: string;
}

function addDaysIso(dateStr: string, days: number): string {
  const d = new Date(dateStr + 'T00:00:00Z');
  if (isNaN(d.getTime())) return new Date().toISOString().split('T')[0];
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().split('T')[0];
}

function computeEndDateFromMonths(startDateStr: string, months: number): string {
  const d = new Date(startDateStr + 'T00:00:00Z');
  if (isNaN(d.getTime())) return '';
  d.setUTCMonth(d.getUTCMonth() + months);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().split('T')[0];
}

export const AmcRenewalModal: React.FC<AmcRenewalModalProps> = ({
  isOpen,
  onClose,
  onSuccess,
  asset,
  vendors,
  asOfDate,
}) => {
  const [amcVendorId, setAmcVendorId] = useState<string>('');
  const [contractNumber, setContractNumber] = useState('');
  const [durationMonths, setDurationMonths] = useState<number | 'CUSTOM'>(12);
  const [newStartDate, setNewStartDate] = useState('');
  const [newEndDate, setNewEndDate] = useState('');
  const [amcCost, setAmcCost] = useState('');
  const [poNumber, setPoNumber] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [slaTerms, setSlaTerms] = useState('');
  const [notes, setNotes] = useState('');

  const [history, setHistory] = useState<AmcRenewalRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen || !asset) return;

    const todayStr = asOfDate || new Date().toISOString().split('T')[0];
    let defaultStart = todayStr;

    if (asset.amc_end_date) {
      const endMs = new Date(asset.amc_end_date).getTime();
      const refMs = new Date(todayStr).getTime();
      const diffDays = Math.ceil((endMs - refMs) / (1000 * 60 * 60 * 24));
      // For active, expiring, or recently expired (within 90d) contracts, continue seamlessly from next day
      if (!isNaN(diffDays) && diffDays >= -90) {
        defaultStart = addDaysIso(asset.amc_end_date, 1);
      }
    }

    setAmcVendorId(
      asset.amc_vendor_id
        ? String(asset.amc_vendor_id)
        : asset.acquisition_vendor_id
        ? String(asset.acquisition_vendor_id)
        : ''
    );
    setContractNumber('');
    setDurationMonths(12);
    setNewStartDate(defaultStart);
    setNewEndDate(computeEndDateFromMonths(defaultStart, 12));
    setAmcCost(asset.amc_cost ? String(asset.amc_cost) : '');
    setPoNumber('');
    setInvoiceNumber('');
    setSlaTerms('Comprehensive On-Site Parts & Labor • 99.5% Uptime SLA');
    setNotes('');
    setError(null);

    setHistoryLoading(true);
    fetchJson<{ renewals: AmcRenewalRecord[] }>(`/api/assets/${asset.id}/amc-renewals`)
      .then((res) => setHistory(res.renewals || []))
      .catch(() => setHistory([]))
      .finally(() => setHistoryLoading(false));
  }, [isOpen, asset, asOfDate]);

  if (!isOpen || !asset) return null;

  const handleSelectDuration = (months: number | 'CUSTOM') => {
    setDurationMonths(months);
    if (months !== 'CUSTOM' && newStartDate) {
      setNewEndDate(computeEndDateFromMonths(newStartDate, months));
    }
  };

  const handleStartDateChange = (val: string) => {
    setNewStartDate(val);
    if (durationMonths !== 'CUSTOM' && val) {
      setNewEndDate(computeEndDateFromMonths(val, durationMonths));
    }
  };

  const handleEndDateChange = (val: string) => {
    setNewEndDate(val);
    setDurationMonths('CUSTOM');
  };

  const formatINR = (amount: string | number | undefined | null) => {
    if (amount === undefined || amount === null || amount === '') return '₹0.00';
    const num = Number(amount);
    if (isNaN(num)) return '₹0.00';
    return `₹${num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!newStartDate || !newEndDate) {
      setError('Both New AMC Start Date and New AMC End Date are required.');
      return;
    }

    if (newEndDate <= newStartDate) {
      setError('New AMC End Date must be after the Start Date.');
      return;
    }

    try {
      setSubmitting(true);
      await fetchJson(`/api/assets/${asset.id}/amc-renewal`, {
        method: 'POST',
        body: JSON.stringify({
          amc_vendor_id: amcVendorId ? Number(amcVendorId) : null,
          contract_number: contractNumber.trim() || null,
          new_amc_start_date: newStartDate,
          new_amc_end_date: newEndDate,
          amc_cost: amcCost.trim() !== '' ? amcCost.trim() : '0.00',
          renewal_duration_months: durationMonths !== 'CUSTOM' ? durationMonths : null,
          sla_terms: slaTerms.trim() || null,
          po_number: poNumber.trim() || null,
          invoice_number: invoiceNumber.trim() || null,
          notes: notes.trim() || null,
        }),
      });

      onSuccess();
      onClose();
    } catch (err: any) {
      setError(err.message || 'AMC renewal failed');
    } finally {
      setSubmitting(false);
    }
  };

  const hasCurrentAmc = Boolean(asset.amc_end_date);
  const daysLeft = asset.amcDaysRemaining;

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-3 sm:p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-2xl w-full shadow-2xl flex flex-col max-h-[92vh] overflow-hidden text-xs">
        {/* Modal Header */}
        <div className="flex items-center justify-between p-4 sm:p-5 border-b border-slate-200 dark:border-slate-800 shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-800/70 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                {hasCurrentAmc ? 'Renew Annual Maintenance Contract (AMC)' : 'Enroll Asset in AMC Coverage'}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                {asset.asset_number} • {asset.name}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {error && (
          <div className="m-4 mb-0 p-3 bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 rounded-lg text-xs shrink-0">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="flex flex-col flex-1 overflow-hidden min-h-0">
          <div className="p-4 sm:p-6 overflow-y-auto space-y-5 flex-1">
            {/* Current Contract Banner */}
            <div className="p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <span className="text-[10px] uppercase font-bold text-slate-400 block">Current AMC Period</span>
                <div className="font-mono font-semibold text-slate-800 dark:text-slate-200 mt-0.5 tabular-nums">
                  {hasCurrentAmc ? `${asset.amc_start_date || '—'} → ${asset.amc_end_date}` : 'No Active Contract'}
                </div>
                {typeof daysLeft === 'number' && (
                  <span
                    className={`inline-block mt-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      daysLeft > 30
                        ? 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300'
                        : daysLeft >= 0
                        ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300'
                        : 'bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-300'
                    }`}
                  >
                    {daysLeft >= 0 ? `${daysLeft} days remaining` : `Expired ${Math.abs(daysLeft)} days ago`}
                  </span>
                )}
              </div>

              <div>
                <span className="text-[10px] uppercase font-bold text-slate-400 block">Current Vendor</span>
                <div className="font-semibold text-slate-800 dark:text-slate-200 mt-0.5">
                  {asset.amc_vendor_name || asset.vendor_name || 'Unassigned Vendor'}
                </div>
              </div>

              <div className="sm:text-right">
                <span className="text-[10px] uppercase font-bold text-slate-400 block">Prior AMC Value</span>
                <div className="font-mono font-bold text-slate-900 dark:text-slate-100 mt-0.5 tabular-nums">
                  {asset.amc_cost ? formatINR(asset.amc_cost) : '—'}
                </div>
              </div>
            </div>

            {/* Renewal Term Presets */}
            <div>
              <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1.5">Renewal Term Preset</label>
              <div className="grid grid-cols-5 gap-2">
                {[
                  { label: '6 Months', value: 6 as const },
                  { label: '1 Year', value: 12 as const },
                  { label: '2 Years', value: 24 as const },
                  { label: '3 Years', value: 36 as const },
                  { label: 'Custom', value: 'CUSTOM' as const },
                ].map((opt) => (
                  <button
                    key={String(opt.value)}
                    type="button"
                    onClick={() => handleSelectDuration(opt.value)}
                    className={`py-2 px-2 rounded-lg border font-bold text-center cursor-pointer transition ${
                      durationMonths === opt.value
                        ? 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-500 text-indigo-700 dark:text-indigo-300 ring-1 ring-indigo-500'
                        : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* New Contract Dates & Vendor */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">AMC Service Vendor</label>
                <select
                  value={amcVendorId}
                  onChange={(e) => setAmcVendorId(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                >
                  <option value="">Select AMC Vendor...</option>
                  {vendors.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name} ({v.vendor_code})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Contract / Agreement #</label>
                <input
                  type="text"
                  placeholder="e.g. AMC-2026-8841"
                  value={contractNumber}
                  onChange={(e) => setContractNumber(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono"
                />
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">New AMC Start Date *</label>
                <input
                  type="date"
                  value={newStartDate}
                  onChange={(e) => handleStartDateChange(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono"
                  required
                />
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">New AMC End Date *</label>
                <input
                  type="date"
                  value={newEndDate}
                  onChange={(e) => handleEndDateChange(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono"
                  required
                />
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                  Renewal Cost *
                </label>
                <CurrencyInput
                  currencyCode={asset?.currency_code || 'INR'}
                  step="0.01"
                  min="0"
                  placeholder="e.g. 25000.00"
                  value={amcCost}
                  onChange={(e) => setAmcCost(e.target.value)}
                  inputClassName="font-bold"
                  required
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Renewal PO #</label>
                  <input
                    type="text"
                    placeholder="PO-2026-XXX"
                    value={poNumber}
                    onChange={(e) => setPoNumber(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Vendor Invoice #</label>
                  <input
                    type="text"
                    placeholder="INV-XXX"
                    value={invoiceNumber}
                    onChange={(e) => setInvoiceNumber(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono"
                  />
                </div>
              </div>
            </div>

            <div>
              <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">SLA &amp; Coverage Terms</label>
              <input
                type="text"
                value={slaTerms}
                onChange={(e) => setSlaTerms(e.target.value)}
                placeholder="e.g. 24x7 Priority Breakdown Support, Quarterly Preventive Maintenance"
                className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
              />
            </div>

            <div>
              <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Renewal Notes / Justification</label>
              <textarea
                rows={2}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Quote approval reference, coverage changes, or renewal remarks..."
                className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
              />
            </div>

            {/* Prior Renewal History */}
            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2">
              <div className="flex items-center gap-1.5 font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider text-[11px]">
                <History className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                <span>AMC Renewal History ({history.length})</span>
              </div>

              {historyLoading ? (
                <div className="text-slate-400 flex items-center gap-1.5 py-2">
                  <Clock className="w-3.5 h-3.5 animate-spin" />
                  <span>Loading renewal history...</span>
                </div>
              ) : history.length === 0 ? (
                <div className="text-slate-400 italic py-1">
                  No prior AMC renewals recorded via renewal workflow yet.
                </div>
              ) : (
                <div className="space-y-2 max-h-40 overflow-y-auto pr-1">
                  {history.map((item) => (
                    <div
                      key={item.id}
                      className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-lg flex items-center justify-between gap-3"
                    >
                      <div>
                        <div className="font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                          <Calendar className="w-3 h-3 text-indigo-500" />
                          <span className="font-mono tabular-nums">
                            {item.new_amc_start_date} &rarr; {item.new_amc_end_date}
                          </span>
                          {item.contract_number && (
                            <span className="px-1.5 py-0.5 bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 rounded text-[10px] font-mono">
                              {item.contract_number}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                          {item.amc_vendor_name || 'Vendor'} • Renewed by {item.renewed_by_name || 'User'} on{' '}
                          {item.renewed_at.split('T')[0]}
                        </div>
                      </div>
                      <div className="font-mono font-bold text-emerald-700 dark:text-emerald-300 shrink-0 tabular-nums">
                        {formatINR(item.amc_cost)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Footer */}
          <div className="flex items-center justify-end gap-3 p-3.5 sm:p-4 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 font-medium cursor-pointer transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-5 py-2 bg-amber-600 text-white rounded-lg hover:bg-amber-700 font-bold cursor-pointer shadow-xs transition flex items-center gap-1.5 disabled:opacity-60"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>{submitting ? 'Processing Renewal...' : 'Confirm AMC Renewal'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
