import React, { useState, useEffect } from 'react';
import { User, Asset } from '../types/inasset.ts';
import {
  ShieldCheck,
  CheckCircle2,
  AlertTriangle,
  Clock,
  Package,
  Check,
  X,
  RefreshCw,
  Info,
  Calendar,
  Building2,
  UserCheck,
} from 'lucide-react';
import { fetchJson } from '../lib/api.ts';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import { appToast } from '../components/ui/FeedbackProvider.tsx';

interface MyAssetVerificationViewProps {
  currentUser: User | null;
  onSelectAsset?: (assetId: number) => void;
}

export const MyAssetVerificationView: React.FC<MyAssetVerificationViewProps> = ({
  currentUser,
  onSelectAsset,
}) => {
  const [assignedAssets, setAssignedAssets] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Active Verification Modal
  const [activeAsset, setActiveAsset] = useState<any | null>(null);
  const [inPossession, setInPossession] = useState(true);
  const [locationMatches, setLocationMatches] = useState(true);
  const [condition, setCondition] = useState('GOOD');
  const [remarks, setRemarks] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const loadMyAssets = async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await fetchJson<{ employee_id: number; assets: any[] }>('/api/verification/my-assets');
      setAssignedAssets(res.assets || []);
    } catch (err: any) {
      console.error('Failed to load my assets:', err);
      setError(err.message || 'Could not load your assigned assets.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadMyAssets();
  }, [currentUser]);

  const handleOpenVerifyModal = (asset: any) => {
    setActiveAsset(asset);
    setInPossession(true);
    setLocationMatches(true);
    setCondition(asset.condition_code || 'GOOD');
    setRemarks('');
  };

  const handleSubmitSelfConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeAsset) return;

    try {
      setSubmitting(true);
      const res = await fetchJson<any>('/api/verification/self-confirm', {
        method: 'POST',
        body: JSON.stringify({
          asset_id: activeAsset.id,
          in_possession: inPossession,
          location_matches: locationMatches,
          condition_verified: condition,
          remarks: remarks.trim(),
        }),
      });

      if (res.outcome === 'MATCHED') {
        appToast.success(`Asset ${activeAsset.asset_number} confirmed in your possession.`);
      } else {
        appToast.warning(`Discrepancy logged for ${activeAsset.asset_number}. Asset management has been notified.`);
      }

      setActiveAsset(null);
      await loadMyAssets();
    } catch (err: any) {
      setError(err.message || 'Self-confirmation submission failed');
    } finally {
      setSubmitting(false);
    }
  };

  // Accurate per-asset verification status classification
  const getAssetVerifyState = (a: any): 'CONFIRMED' | 'DISCREPANCY' | 'PENDING' => {
    const openDiscs = Number(a.open_discrepancies_count || 0);
    const lastOutcome = String(a.last_verification?.outcome || '').toUpperCase();
    if (openDiscs > 0 || lastOutcome === 'DISCREPANCY') return 'DISCREPANCY';
    if (a.last_verification && lastOutcome === 'MATCHED') return 'CONFIRMED';
    return 'PENDING';
  };

  // Metrics
  const totalCount = assignedAssets.length;
  const confirmedCount = assignedAssets.filter((a) => getAssetVerifyState(a) === 'CONFIRMED').length;
  const discrepancyCount = assignedAssets.filter((a) => getAssetVerifyState(a) === 'DISCREPANCY').length;
  const pendingCount = assignedAssets.filter((a) => getAssetVerifyState(a) === 'PENDING').length;

  return (
    <div className="space-y-5">

      <InAssetPageHeader
        title="My Asset Self-Verification"
        badge={{ label: 'Custodian Self-Audit', tone: 'emerald' }}
        description="Annual & quarterly employee self-declaration of physical custody, asset condition, and active site location."
        actions={
          <button
            onClick={loadMyAssets}
            className="flex items-center gap-1.5 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 text-xs font-semibold shadow-2xs hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        }
      />

      {/* Compliance Notice Banner */}
      <div className="p-3.5 bg-blue-50/70 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800/70 rounded-xl flex items-start gap-3 text-xs text-blue-900 dark:text-blue-200">
        <Info className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
        <div className="leading-relaxed">
          <strong>Statutory Governance Notice:</strong> In accordance with company asset custody policy, all
          assigned enterprise equipment must be self-verified periodically by the named custodian. If an asset is
          damaged, misplaced, or transferred to another team member, report it using the checklist below.
        </div>
      </div>

      {error && (
        <div className="p-3 bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 text-xs rounded-xl flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            <span>{error}</span>
          </div>
          <button onClick={() => setError(null)} className="text-rose-500 hover:text-rose-800 dark:hover:text-rose-300 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Metrics Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs">
          <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase">Assigned Assets</span>
          <div className="text-2xl font-extrabold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1">{totalCount}</div>
          <span className="text-[10px] text-slate-400">Under your custody in corporate register</span>
        </div>

        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-emerald-200 dark:border-emerald-800/70 shadow-2xs">
          <span className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400 uppercase">Verified &amp; Matched</span>
          <div className="text-2xl font-extrabold font-mono tabular-nums text-emerald-700 dark:text-emerald-300 mt-1">{confirmedCount}</div>
          <span className="text-[10px] text-emerald-600 dark:text-emerald-400">Possession and condition verified</span>
        </div>

        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-amber-200 dark:border-amber-800/70 shadow-2xs">
          <span className="text-[11px] font-bold text-amber-600 dark:text-amber-400 uppercase">Pending Affirmation</span>
          <div className="text-2xl font-extrabold font-mono tabular-nums text-amber-700 dark:text-amber-300 mt-1">{pendingCount}</div>
          <span className="text-[10px] text-amber-600 dark:text-amber-400">Requires your review</span>
        </div>

        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-rose-200 dark:border-rose-800/70 shadow-2xs">
          <span className="text-[11px] font-bold text-rose-600 dark:text-rose-400 uppercase">Open Discrepancies</span>
          <div className="text-2xl font-extrabold font-mono tabular-nums text-rose-700 dark:text-rose-300 mt-1">{discrepancyCount}</div>
          <span className="text-[10px] text-rose-600 dark:text-rose-400">Flagged for asset management review</span>
        </div>
      </div>

      {/* Assigned Assets Grid */}
      <div className="space-y-3">
        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Your Assigned Equipment ({totalCount})</h3>

        {assignedAssets.length === 0 ? (
          <div className="p-12 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 text-center text-slate-400 space-y-2">
            <Package className="w-10 h-10 text-slate-300 mx-auto" />
            <div className="font-semibold text-slate-600 dark:text-slate-400 text-xs">No assets currently allocated to your profile.</div>
            <p className="text-[11px] text-slate-400">
              When equipment (laptops, monitors, tools) is checked out to you by Asset Management, it will appear here.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {assignedAssets.map((asset) => {
              const verifyState = getAssetVerifyState(asset);
              const isConfirmed = verifyState === 'CONFIRMED';
              const isDiscrepancy = verifyState === 'DISCREPANCY';
              return (
                <div
                  key={asset.id}
                  className={`bg-white dark:bg-slate-900 p-5 rounded-xl border shadow-2xs space-y-3 transition ${
                    isConfirmed
                      ? 'border-emerald-200 dark:border-emerald-800/70'
                      : isDiscrepancy
                      ? 'border-rose-200 dark:border-rose-800/70 ring-1 ring-rose-400/20'
                      : 'border-amber-200 dark:border-amber-800/70 ring-1 ring-amber-400/20'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <span className="font-mono text-xs font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/50 px-2 py-0.5 rounded border border-indigo-200 dark:border-indigo-800/70">
                        {asset.asset_number}
                      </span>
                      <h4 className="font-bold text-slate-900 dark:text-slate-100 text-sm mt-1">{asset.name}</h4>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        {asset.manufacturer} {asset.model} • SN:{' '}
                        <span className="font-mono">{asset.serial_number || 'N/A'}</span>
                      </div>
                    </div>
                    {isConfirmed ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[10px] font-bold bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300">
                        <CheckCircle2 className="w-3.5 h-3.5" /> Confirmed
                      </span>
                    ) : isDiscrepancy ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[10px] font-bold bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-300">
                        <AlertTriangle className="w-3.5 h-3.5" /> Discrepancy Open
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[10px] font-bold bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300">
                        <Clock className="w-3.5 h-3.5" /> Action Required
                      </span>
                    )}
                  </div>

                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 rounded-lg border border-slate-100 dark:border-slate-800 text-xs space-y-1">
                    <div className="flex justify-between text-slate-600 dark:text-slate-400">
                      <span>Registered Facility:</span>
                      <strong className="text-slate-800 dark:text-slate-200">{asset.site_name}</strong>
                    </div>
                    <div className="flex justify-between text-slate-600 dark:text-slate-400">
                      <span>Condition on Record:</span>
                      <strong className="text-slate-800 dark:text-slate-200">{asset.condition_code}</strong>
                    </div>
                    {asset.last_verification && (
                      <div className="flex justify-between text-slate-500 dark:text-slate-400 text-[11px] pt-1 border-t border-slate-200 dark:border-slate-800">
                        <span>Last Declaration ({String(asset.last_verification.outcome || 'LOGGED')}):</span>
                        <span className="font-mono tabular-nums">{String(asset.last_verification.verified_at || '').split('T')[0]}</span>
                      </div>
                    )}
                  </div>

                  <div className="flex items-center justify-between pt-1">
                    {onSelectAsset && (
                      <button
                        onClick={() => onSelectAsset(asset.id)}
                        className="text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 font-semibold text-xs cursor-pointer"
                      >
                        View Full Specs &rarr;
                      </button>
                    )}
                    <button
                      onClick={() => handleOpenVerifyModal(asset)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer flex items-center gap-1.5 ${
                        isConfirmed
                          ? 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                          : isDiscrepancy
                          ? 'bg-rose-600 hover:bg-rose-700 text-white shadow-xs'
                          : 'bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs'
                      }`}
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>
                        {isConfirmed
                          ? 'Update Self-Verification'
                          : isDiscrepancy
                          ? 'Re-Verify / Update Report'
                          : 'Verify & Affirm Possession'}
                      </span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Self-Verification Modal */}
      {activeAsset && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-4 text-xs">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">Affirm Asset Custody & Condition</h3>
                <span className="font-mono text-xs font-bold text-indigo-700 dark:text-indigo-300">{activeAsset.asset_number}</span>
              </div>
              <button onClick={() => setActiveAsset(null)} className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200">
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSubmitSelfConfirm} className="space-y-4">
              <div className="p-3 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl space-y-1">
                <div className="font-bold text-slate-900 dark:text-slate-100">{activeAsset.name}</div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  {activeAsset.manufacturer} {activeAsset.model} • Serial: {activeAsset.serial_number || 'N/A'}
                </div>
              </div>

              {/* Checklist Question 1: Possession */}
              <div className="space-y-1.5 p-3 rounded-xl border border-slate-200 dark:border-slate-800">
                <label className="block font-bold text-slate-800 dark:text-slate-200">
                  1. Is this asset currently in your physical custody / possession? *
                </label>
                <div className="flex gap-4 font-semibold">
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      name="possession"
                      checked={inPossession}
                      onChange={() => setInPossession(true)}
                    />
                    <span className="text-emerald-700 dark:text-emerald-300">Yes, In My Possession</span>
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      name="possession"
                      checked={!inPossession}
                      onChange={() => setInPossession(false)}
                    />
                    <span className="text-rose-700 dark:text-rose-300">No, Misplaced / Transferred</span>
                  </label>
                </div>
              </div>

              {/* Checklist Question 2: Location */}
              <div className="space-y-1.5 p-3 rounded-xl border border-slate-200 dark:border-slate-800">
                <label className="block font-bold text-slate-800 dark:text-slate-200">
                  2. Does the asset location match your primary facility ({activeAsset.site_name})? *
                </label>
                <div className="flex gap-4 font-semibold">
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      name="locMatch"
                      checked={locationMatches}
                      onChange={() => setLocationMatches(true)}
                    />
                    <span className="text-emerald-700 dark:text-emerald-300">Yes, Matches Office / Facility</span>
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      name="locMatch"
                      checked={!locationMatches}
                      onChange={() => setLocationMatches(false)}
                    />
                    <span className="text-amber-700 dark:text-amber-300">No, Remote / Different Site</span>
                  </label>
                </div>
              </div>

              {/* Checklist Question 3: Condition */}
              <div className="space-y-1.5">
                <label className="block font-bold text-slate-800 dark:text-slate-200">3. Operational Condition Assessment *</label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {['EXCELLENT', 'GOOD', 'FAIR', 'DAMAGED'].map((c) => (
                    <button
                      type="button"
                      key={c}
                      onClick={() => setCondition(c)}
                      className={`py-2 px-3 rounded-lg text-xs font-bold border transition cursor-pointer ${
                        condition === c
                          ? c === 'DAMAGED'
                            ? 'bg-rose-600 text-white border-rose-600'
                            : 'bg-indigo-600 text-white border-indigo-600'
                          : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                      }`}
                    >
                      {c}
                    </button>
                  ))}
                </div>
              </div>

              {/* Notes */}
              <div>
                <label className="block font-bold text-slate-800 dark:text-slate-200 mb-1">
                  Comments or Issue Description (if damaged or missing)
                </label>
                <textarea
                  rows={2}
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                  placeholder="e.g. Battery life degraded, keyboard replacement needed..."
                  className="w-full text-xs p-2 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setActiveAsset(null)}
                  className="px-3.5 py-2 border border-slate-300 dark:border-slate-700 rounded-xl font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl shadow-sm cursor-pointer transition flex items-center gap-1.5"
                >
                  <Check className="w-4 h-4" />
                  <span>{submitting ? 'Submitting...' : 'Sign & Submit Declaration'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
