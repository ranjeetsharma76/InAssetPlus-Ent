import React, { useState, useEffect, useCallback, useRef } from 'react';
import { fetchJson, createIdempotencyKey } from '../../lib/api.ts';
import { Asset, VerificationCampaign } from '../../types/inasset.ts';
import {
  ScanBarcode,
  ShieldCheck,
  Ghost,
  CheckCircle2,
  AlertTriangle,
  Plus,
  RefreshCw,
  X,
} from 'lucide-react';

interface VerificationGovernancePanelProps {
  selectedCompanyId?: number | null;
  campaigns: VerificationCampaign[];
  selectedCampaign: VerificationCampaign | null;
  assets: Asset[];
  domain?: 'ITAM' | 'EAM' | 'ALL';
  canMutate: boolean;
  onCampaignChanged: () => void;
}

export const VerificationGovernancePanel: React.FC<VerificationGovernancePanelProps> = ({
  selectedCompanyId,
  campaigns,
  selectedCampaign,
  assets,
  domain = 'ALL',
  canMutate,
  onCampaignChanged,
}) => {
  const [activeCampaignId, setActiveCampaignId] = useState<number | ''>(selectedCampaign?.id || campaigns[0]?.id || '');
  const [foundAssets, setFoundAssets] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Batch scan state
  const [scanInput, setScanInput] = useState('');
  const [scanCondition, setScanCondition] = useState('GOOD');
  const [recordUnknownAsFound, setRecordUnknownAsFound] = useState(true);
  const [batchResult, setBatchResult] = useState<any | null>(null);

  // Manual found asset form
  const [showFoundForm, setShowFoundForm] = useState(false);
  const [foundTag, setFoundTag] = useState('');
  const [foundName, setFoundName] = useState('');
  const [foundLocation, setFoundLocation] = useState('');
  const [foundCondition, setFoundCondition] = useState('GOOD');

  // Resolution state
  const [resolvingId, setResolvingId] = useState<number | null>(null);
  const [resStatus, setResStatus] = useState<'MATCHED_TO_EXISTING' | 'REGISTERED_NEW_ASSET' | 'WRITTEN_OFF_UNOWNED'>('MATCHED_TO_EXISTING');
  const [resMatchedAssetId, setResMatchedAssetId] = useState('');
  const [resNotes, setResNotes] = useState('');

  // Campaign sign-off state
  const [signoffNotes, setSignoffNotes] = useState('');
  const [allowVarianceSignoff, setAllowVarianceSignoff] = useState(false);
  const [overrideMakerChecker, setOverrideMakerChecker] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');
  const [signoffCert, setSignoffCert] = useState<any | null>(null);
  const [signoffBusy, setSignoffBusy] = useState(false);
  const signoffIdempotencyKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (selectedCampaign?.id && !activeCampaignId) {
      setActiveCampaignId(selectedCampaign.id);
    }
  }, [selectedCampaign?.id, activeCampaignId]);

  const currentCampaign = campaigns.find((c) => c.id === Number(activeCampaignId)) || selectedCampaign || null;

  const loadFoundAssets = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
      if (activeCampaignId) params.set('campaign_id', String(activeCampaignId));
      if (domain === 'ITAM' || domain === 'EAM') params.set('asset_domain', domain);
      const rows = await fetchJson<any[]>(`/api/verification/found-assets?${params.toString()}`);
      setFoundAssets(rows || []);
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to load unrecorded found assets' });
    } finally {
      setLoading(false);
    }
  }, [selectedCompanyId, activeCampaignId, domain]);

  useEffect(() => {
    loadFoundAssets();
  }, [loadFoundAssets]);

  const handleBatchScan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeCampaignId) return;
    const codes = scanInput
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (codes.length === 0) {
      setBanner({ type: 'err', text: 'Enter at least one asset number, tag, or serial number.' });
      return;
    }
    try {
      const res = await fetchJson<any>(`/api/verification/campaigns/${activeCampaignId}/batch-scan`, {
        method: 'POST',
        body: JSON.stringify({
          scans: codes.map((code) => ({
            scanned_code: code,
            condition_verified: scanCondition,
          })),
          record_unknown_as_found: recordUnknownAsFound,
        }),
      });
      setBatchResult(res);
      setScanInput('');
      setBanner({
        type: 'ok',
        text: `Batch processed ${codes.length} scan(s): ${res.matched_count || 0} matched, ${res.discrepancy_count || 0} discrepancies, ${res.unknown_found_count || 0} unrecorded found.`,
      });
      await loadFoundAssets();
      onCampaignChanged();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Batch scan reconciliation failed' });
    }
  };

  const handleRecordFound = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeCampaignId) return;
    try {
      await fetchJson('/api/verification/found-assets', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId || undefined,
          campaign_id: Number(activeCampaignId),
          found_tag_or_serial: foundTag,
          observed_name: foundName,
          observed_location_text: foundLocation || null,
          condition_observed: foundCondition,
        }),
      });
      setBanner({ type: 'ok', text: `Unrecorded asset "${foundTag}" logged for audit resolution.` });
      setFoundTag('');
      setFoundName('');
      setFoundLocation('');
      setShowFoundForm(false);
      await loadFoundAssets();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to record found asset' });
    }
  };

  const handleResolveFound = async (id: number) => {
    try {
      await fetchJson(`/api/verification/found-assets/${id}/resolve`, {
        method: 'PUT',
        body: JSON.stringify({
          resolution_status: resStatus,
          matched_asset_id: resStatus === 'MATCHED_TO_EXISTING' && resMatchedAssetId ? Number(resMatchedAssetId) : null,
          resolution_notes: resNotes || null,
        }),
      });
      setBanner({ type: 'ok', text: `Found asset #${id} resolved as ${resStatus}.` });
      setResolvingId(null);
      setResMatchedAssetId('');
      setResNotes('');
      await loadFoundAssets();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to resolve found asset' });
    }
  };

  const handleSignoff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeCampaignId || signoffBusy) return;
    try {
      setSignoffBusy(true);
      if (!signoffIdempotencyKeyRef.current) {
        signoffIdempotencyKeyRef.current = createIdempotencyKey();
      }
      const res = await fetchJson<any>(`/api/verification/campaigns/${activeCampaignId}/signoff`, {
        method: 'POST',
        idempotencyKey: signoffIdempotencyKeyRef.current,
        body: JSON.stringify({
          signoff_notes: signoffNotes || 'Statutory physical verification sign-off completed.',
          allow_variance_signoff: allowVarianceSignoff,
          override_maker_checker: overrideMakerChecker,
          override_reason: overrideReason || undefined,
        }),
      });
      signoffIdempotencyKeyRef.current = null;
      setSignoffCert(res);
      setBanner({ type: 'ok', text: `Campaign signed off & closed. SHA-256 certificate generated.` });
      onCampaignChanged();
    } catch (err: any) {
      if (err?.status === 409) {
        signoffIdempotencyKeyRef.current = null;
      }
      setBanner({ type: 'err', text: err?.message || 'Campaign sign-off failed' });
    } finally {
      setSignoffBusy(false);
    }
  };

  return (
    <div className="space-y-5">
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

      {/* Campaign Selector Bar */}
      <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-3">
          <label className="font-bold text-slate-700 dark:text-slate-300">Target Campaign:</label>
          <select
            value={activeCampaignId}
            onChange={(e) => setActiveCampaignId(e.target.value ? Number(e.target.value) : '')}
            className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-semibold"
          >
            {campaigns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.campaign_number} — {c.title} ({c.status})
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          onClick={loadFoundAssets}
          className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-1.5 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Section 1: Batch Barcode / QR Scan Reconciliation */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <form
          onSubmit={handleBatchScan}
          className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3 text-xs"
        >
          <div className="flex items-center gap-2 font-bold text-slate-900 dark:text-slate-100">
            <ScanBarcode className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            Batch Barcode / QR Scan Reconciliation
          </div>
          <p className="text-slate-500 dark:text-slate-400">
            Paste scanned asset numbers, tags, or serial numbers (one per line or comma-separated). Unmatched codes can automatically log as unrecorded found assets.
          </p>
          <textarea
            rows={4}
            value={scanInput}
            onChange={(e) => setScanInput(e.target.value)}
            placeholder="INA-INBAN-000001&#10;TAG-0026&#10;SN-UNKNOWN-991"
            className="w-full p-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 font-mono"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3">
              <select
                value={scanCondition}
                onChange={(e) => setScanCondition(e.target.value)}
                className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
              >
                <option value="EXCELLENT">EXCELLENT</option>
                <option value="GOOD">GOOD</option>
                <option value="FAIR">FAIR</option>
                <option value="POOR">POOR</option>
                <option value="DAMAGED">DAMAGED</option>
              </select>
              <label className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={recordUnknownAsFound}
                  onChange={(e) => setRecordUnknownAsFound(e.target.checked)}
                />
                Auto-log unknown tags
              </label>
            </div>
            {canMutate && (
              <button
                type="submit"
                disabled={!activeCampaignId}
                className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-semibold cursor-pointer"
              >
                Reconcile Batch Scans
              </button>
            )}
          </div>
          {batchResult && (
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 grid grid-cols-3 gap-2 text-center font-mono">
              <div>
                <div className="text-[10px] text-slate-400">MATCHED</div>
                <div className="text-base font-bold text-emerald-600">{batchResult.matched_count ?? 0}</div>
              </div>
              <div>
                <div className="text-[10px] text-slate-400">DISCREPANCIES</div>
                <div className="text-base font-bold text-amber-600">{batchResult.discrepancy_count ?? 0}</div>
              </div>
              <div>
                <div className="text-[10px] text-slate-400">UNKNOWN FOUND</div>
                <div className="text-base font-bold text-rose-600">{batchResult.unknown_found_count ?? 0}</div>
              </div>
            </div>
          )}
        </form>

        {/* Section 2: Maker-Checker Campaign Closure & SHA-256 Sign-Off */}
        <form
          onSubmit={handleSignoff}
          className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3 text-xs"
        >
          <div className="flex items-center gap-2 font-bold text-slate-900 dark:text-slate-100">
            <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            Maker-Checker Audit Sign-Off &amp; Closure Certificate
          </div>
          <p className="text-slate-500 dark:text-slate-400">
            Finalizes the verification campaign with tamper-evident SHA-256 attestation hash. Blocks closure if open discrepancies or unresolved found assets remain unless variance sign-off is explicitly acknowledged.
          </p>
          <textarea
            rows={2}
            value={signoffNotes}
            onChange={(e) => setSignoffNotes(e.target.value)}
            placeholder="Statutory audit remarks and sign-off attestation..."
            className="w-full p-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
          />
          <div className="space-y-1.5">
            <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={allowVarianceSignoff}
                onChange={(e) => setAllowVarianceSignoff(e.target.checked)}
              />
              Acknowledge &amp; sign off with open variances / pending scans
            </label>
            <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={overrideMakerChecker}
                onChange={(e) => setOverrideMakerChecker(e.target.checked)}
              />
              Authorized Maker-Checker override (if same actor launched campaign)
            </label>
            {overrideMakerChecker && (
              <input
                value={overrideReason}
                onChange={(e) => setOverrideReason(e.target.value)}
                placeholder="Override justification reason..."
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
              />
            )}
          </div>
          <div className="flex items-center justify-between pt-1">
            <span className="text-[11px] text-slate-500">
              Status: <strong>{currentCampaign?.status || '—'}</strong>
            </span>
            {canMutate && (
              <button
                type="submit"
                disabled={!activeCampaignId || signoffBusy || currentCampaign?.status === 'COMPLETED'}
                className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-semibold cursor-pointer"
              >
                {signoffBusy ? 'Signing off...' : 'Close & Certify Campaign'}
              </button>
            )}
          </div>
          {(signoffCert?.signoff_hash || (currentCampaign as any)?.signoff_hash) && (
            <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 font-mono text-[10px] break-all text-emerald-800 dark:text-emerald-200">
              <strong>SHA-256 Sign-Off Hash:</strong> {signoffCert?.signoff_hash || (currentCampaign as any)?.signoff_hash}
            </div>
          )}
        </form>
      </div>

      {/* Section 3: Unrecorded / Ghost Found Assets Register */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <Ghost className="w-4 h-4 text-amber-600 dark:text-amber-400" />
            Unrecorded / Ghost Assets Found During Audit ({foundAssets.length})
          </h3>
          {canMutate && (
            <button
              type="button"
              onClick={() => setShowFoundForm((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Log Found Asset</span>
            </button>
          )}
        </div>

        {showFoundForm && canMutate && (
          <form
            onSubmit={handleRecordFound}
            className="p-4 rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50/40 dark:bg-amber-950/20 grid grid-cols-1 md:grid-cols-5 gap-3 text-xs"
          >
            <div>
              <label className="block font-semibold mb-1">Observed Tag / Serial *</label>
              <input
                required
                value={foundTag}
                onChange={(e) => setFoundTag(e.target.value)}
                placeholder="SN-FLOOR3-088"
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
              />
            </div>
            <div>
              <label className="block font-semibold mb-1">Observed Asset Name *</label>
              <input
                required
                value={foundName}
                onChange={(e) => setFoundName(e.target.value)}
                placeholder="Dell 27-inch Monitor"
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
              />
            </div>
            <div>
              <label className="block font-semibold mb-1">Location Observed</label>
              <input
                value={foundLocation}
                onChange={(e) => setFoundLocation(e.target.value)}
                placeholder="Bay B, 2nd Floor"
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
              />
            </div>
            <div>
              <label className="block font-semibold mb-1">Condition</label>
              <select
                value={foundCondition}
                onChange={(e) => setFoundCondition(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
              >
                <option value="EXCELLENT">EXCELLENT</option>
                <option value="GOOD">GOOD</option>
                <option value="FAIR">FAIR</option>
                <option value="POOR">POOR</option>
                <option value="DAMAGED">DAMAGED</option>
              </select>
            </div>
            <div className="flex items-end justify-end gap-2">
              <button type="button" onClick={() => setShowFoundForm(false)} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700">
                Cancel
              </button>
              <button type="submit" className="px-3 py-1.5 rounded-lg bg-amber-600 text-white font-semibold cursor-pointer">
                Save
              </button>
            </div>
          </form>
        )}

        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 ap-table-scroll">
          <table className="w-full text-xs text-left">
            <thead className="bg-slate-50 dark:bg-slate-800/70 text-slate-500 uppercase text-[10px]">
              <tr>
                <th className="px-3 py-2.5">Tag / Serial</th>
                <th className="px-3 py-2.5">Observed Asset</th>
                <th className="px-3 py-2.5">Location &amp; Condition</th>
                <th className="px-3 py-2.5">Resolution Status</th>
                <th className="px-3 py-2.5 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {foundAssets.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-5 text-center text-slate-400">
                    No unrecorded found assets logged for this campaign.
                  </td>
                </tr>
              ) : (
                foundAssets.map((f) => (
                  <tr key={f.id}>
                    <td className="px-3 py-2.5 font-mono font-bold">{f.found_tag_or_serial}</td>
                    <td className="px-3 py-2.5">
                      <div className="font-semibold">{f.observed_name}</div>
                      <div className="text-[10px] text-slate-500">{f.campaign_number}</div>
                    </td>
                    <td className="px-3 py-2.5">
                      {f.observed_location_text || f.observed_site_name || '—'} · <span className="font-semibold">{f.condition_observed}</span>
                    </td>
                    <td className="px-3 py-2.5">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                          f.resolution_status === 'OPEN'
                            ? 'bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300'
                            : 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-800 dark:text-emerald-300'
                        }`}
                      >
                        {f.resolution_status}
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      {canMutate && f.resolution_status === 'OPEN' ? (
                        <button
                          type="button"
                          onClick={() => setResolvingId(f.id)}
                          className="px-2.5 py-1 rounded bg-indigo-600 text-white text-[10px] font-semibold cursor-pointer"
                        >
                          Resolve
                        </button>
                      ) : (
                        <span className="text-slate-400 text-[10px]">{f.matched_asset_number || 'Resolved'}</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {resolvingId !== null && (
          <div className="p-3 rounded-xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50/40 dark:bg-indigo-950/20 grid grid-cols-1 md:grid-cols-4 gap-2 text-xs">
            <select
              value={resStatus}
              onChange={(e) => setResStatus(e.target.value as any)}
              className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
            >
              <option value="MATCHED_TO_EXISTING">Matched to Existing Asset</option>
              <option value="REGISTERED_NEW_ASSET">Registered as New Asset</option>
              <option value="WRITTEN_OFF_UNOWNED">Written Off / Unowned</option>
            </select>
            {resStatus === 'MATCHED_TO_EXISTING' && (
              <select
                value={resMatchedAssetId}
                onChange={(e) => setResMatchedAssetId(e.target.value)}
                className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
              >
                <option value="">Select Asset to Match</option>
                {assets.slice(0, 150).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.asset_number} — {a.name}
                  </option>
                ))}
              </select>
            )}
            <input
              value={resNotes}
              onChange={(e) => setResNotes(e.target.value)}
              placeholder="Resolution notes..."
              className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
            />
            <div className="flex items-center justify-end gap-2">
              <button type="button" onClick={() => setResolvingId(null)} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700">
                Cancel
              </button>
              <button
                type="button"
                onClick={() => handleResolveFound(resolvingId)}
                className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold cursor-pointer"
              >
                Confirm
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
