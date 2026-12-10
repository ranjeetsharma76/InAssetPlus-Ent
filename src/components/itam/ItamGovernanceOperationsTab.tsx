import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  GitBranch,
  KeyRound,
  Play,
  Plus,
  RefreshCw,
  ScanLine,
  ShieldAlert,
  Trash2,
  Users,
} from 'lucide-react';
import { fetchJson } from '../../lib/api.ts';
import { Employee } from '../../types/inasset.ts';
import { ItamHardwareRecord, ItamSoftwareLicense } from '../../types/itamEam.ts';
import { InAssetPageHeader } from '../layout/InAssetPageHeader.tsx';
import { CmdbTopologyGraph } from './CmdbTopologyGraph.tsx';

interface ItamGovernanceOperationsTabProps {
  selectedCompanyId: number | null;
  hardware: ItamHardwareRecord[];
  licenses: ItamSoftwareLicense[];
  employees: Employee[];
  canMutate: boolean;
  onRefreshParent: () => void;
}

type SubView = 'sam' | 'discovery' | 'cmdb' | 'workflows' | 'incidents';

function formatCurrency(val: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
  }).format(Number(val) || 0);
}

export const ItamGovernanceOperationsTab: React.FC<ItamGovernanceOperationsTabProps> = ({
  selectedCompanyId,
  hardware,
  licenses,
  employees,
  canMutate,
  onRefreshParent,
}) => {
  const [subView, setSubView] = useState<SubView>('sam');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  const [samCompliance, setSamCompliance] = useState<any>(null);
  const [samPolicies, setSamPolicies] = useState<any[]>([]);
  const [reclamationCandidates, setReclamationCandidates] = useState<any[]>([]);
  const [selectedAllocIds, setSelectedAllocIds] = useState<number[]>([]);
  const [discoveryRuns, setDiscoveryRuns] = useState<any[]>([]);
  const [cmdbLinks, setCmdbLinks] = useState<any[]>([]);
  const [workflows, setWorkflows] = useState<any[]>([]);
  const [incidents, setIncidents] = useState<any[]>([]);

  // SAM policy form
  const [policyName, setPolicyName] = useState('Default 30-Day Idle License Policy');
  const [policyLicenseId, setPolicyLicenseId] = useState('');
  const [policyDays, setPolicyDays] = useState('30');

  // Discovery ingest form
  const [discSource, setDiscSource] = useState('INTUNE_MDM');
  const [discAssetId, setDiscAssetId] = useState('');
  const [discOsName, setDiscOsName] = useState('Windows 11 Enterprise');
  const [discOsVersion, setDiscOsVersion] = useState('24H2');
  const [discFirmware, setDiscFirmware] = useState('BIOS-2.14.0');
  const [discSoftwareList, setDiscSoftwareList] = useState('');

  // CMDB link form
  const [cmdbSourceId, setCmdbSourceId] = useState('');
  const [cmdbTargetId, setCmdbTargetId] = useState('');
  const [cmdbRelType, setCmdbRelType] = useState('DEPENDS_ON');
  const [cmdbCriticality, setCmdbCriticality] = useState('HIGH');
  const [cmdbNotes, setCmdbNotes] = useState('');

  // Workflow form
  const [wfType, setWfType] = useState<'ONBOARDING' | 'OFFBOARDING'>('ONBOARDING');
  const [wfEmployeeId, setWfEmployeeId] = useState('');
  const [wfEffectiveDate, setWfEffectiveDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [wfNotes, setWfNotes] = useState('');

  // Incident form
  const [incAssetId, setIncAssetId] = useState('');
  const [incPriority, setIncPriority] = useState('P2');
  const [incCategory, setIncCategory] = useState('HARDWARE_FAILURE');
  const [incTitle, setIncTitle] = useState('');
  const [incDesc, setIncDesc] = useState('');

  const loadAll = useCallback(async () => {
    if (!selectedCompanyId) return;
    setLoading(true);
    setError(null);
    try {
      const qs = `?company_id=${selectedCompanyId}`;
      const [samRes, polRes, discRes, cmdbRes, wfRes, incRes] = await Promise.all([
        fetchJson<any>(`/api/itam/sam/compliance${qs}`).catch(() => null),
        fetchJson<any[]>(`/api/itam/sam/policies${qs}`).catch(() => []),
        fetchJson<any>(`/api/itam/discovery/runs${qs}`).catch(() => ({ runs: [] })),
        fetchJson<any[]>(`/api/itam/cmdb/relationships${qs}`).catch(() => []),
        fetchJson<any[]>(`/api/itam/workflows${qs}`).catch(() => []),
        fetchJson<any[]>(`/api/itam/incidents${qs}`).catch(() => []),
      ]);
      setSamCompliance(samRes);
      setSamPolicies(Array.isArray(polRes) ? polRes : []);
      setDiscoveryRuns(Array.isArray(discRes?.runs) ? discRes.runs : Array.isArray(discRes) ? discRes : []);
      setCmdbLinks(Array.isArray(cmdbRes) ? cmdbRes : []);
      setWorkflows(Array.isArray(wfRes) ? wfRes : []);
      setIncidents(Array.isArray(incRes) ? incRes : []);
    } catch (err: any) {
      setError(err?.message || 'Failed to load ITAM governance operations');
    } finally {
      setLoading(false);
    }
  }, [selectedCompanyId]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCompanyId) return;
    setError(null);
    setBanner(null);
    try {
      await fetchJson('/api/itam/sam/policies', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId,
          license_id: policyLicenseId ? Number(policyLicenseId) : null,
          policy_name: policyName,
          inactivity_days_threshold: Number(policyDays),
          auto_flag_candidates: true,
        }),
      });
      setBanner('SAM idle-seat reclamation policy saved.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to save reclamation policy');
    }
  };

  const handleRunScan = async () => {
    if (!selectedCompanyId) return;
    setError(null);
    setBanner(null);
    try {
      const scan = await fetchJson<any>('/api/itam/sam/reclamation-scan', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId,
          default_inactivity_days: Number(policyDays) || 30,
          auto_flag: true,
        }),
      });
      const candidates = Array.isArray(scan?.candidates) ? scan.candidates : [];
      setReclamationCandidates(candidates);
      setSelectedAllocIds(candidates.map((c: any) => Number(c.allocation_id)));
      setBanner(`Scan completed: ${candidates.length} idle seat candidate(s) identified.`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to run idle license reclamation scan');
    }
  };

  const handleBatchReclaim = async () => {
    if (!selectedCompanyId || selectedAllocIds.length === 0) return;
    setError(null);
    setBanner(null);
    try {
      const out = await fetchJson<any>('/api/itam/sam/reclaim-batch', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId,
          allocation_ids: selectedAllocIds,
          reason: 'Automated idle-seat batch reclamation',
        }),
      });
      setBanner(`Reclaimed ${out?.reclaimed_count ?? selectedAllocIds.length} idle software seat(s).`);
      setReclamationCandidates([]);
      setSelectedAllocIds([]);
      await loadAll();
      onRefreshParent();
    } catch (err: any) {
      setError(err?.message || 'Failed to reclaim selected seats');
    }
  };

  const handleIngestDiscovery = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCompanyId || !discAssetId) return;
    setError(null);
    setBanner(null);
    try {
      const installedSoftware = discSoftwareList
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((name) => ({ software_name: name }));

      const res = await fetchJson<any>('/api/itam/discovery/ingest', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId,
          source_system: discSource,
          records: [
            {
              asset_id: Number(discAssetId),
              os_name: discOsName,
              os_version: discOsVersion,
              firmware_version: discFirmware,
              mdm_enrolled: true,
              installed_software: installedSoftware,
            },
          ],
        }),
      });
      setBanner(
        `Discovery run ${res?.run_number || ''} logged: ${res?.matched_count ?? 0} matched, ${res?.drifted_count ?? 0} drifted, ${res?.software_detected_count ?? 0} software title(s) observed.`
      );
      setDiscSoftwareList('');
      await loadAll();
      onRefreshParent();
    } catch (err: any) {
      setError(err?.message || 'Failed to ingest discovery snapshot');
    }
  };

  const handleCreateCmdbLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCompanyId || !cmdbSourceId || !cmdbTargetId) return;
    setError(null);
    setBanner(null);
    try {
      await fetchJson('/api/itam/cmdb/relationships', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId,
          source_asset_id: Number(cmdbSourceId),
          target_asset_id: Number(cmdbTargetId),
          relationship_type: cmdbRelType,
          criticality: cmdbCriticality,
          notes: cmdbNotes || null,
        }),
      });
      setBanner('CMDB dependency link created.');
      setCmdbNotes('');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to create CMDB dependency');
    }
  };

  const handleDeleteCmdbLink = async (id: number) => {
    if (!selectedCompanyId) return;
    setError(null);
    try {
      await fetchJson(`/api/itam/cmdb/relationships/${id}?company_id=${selectedCompanyId}`, {
        method: 'DELETE',
      });
      setBanner('CMDB relationship deactivated.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to remove CMDB relationship');
    }
  };

  const handleCreateWorkflow = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCompanyId || !wfEmployeeId) return;
    setError(null);
    setBanner(null);
    try {
      await fetchJson('/api/itam/workflows', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId,
          workflow_type: wfType,
          employee_id: Number(wfEmployeeId),
          effective_date: wfEffectiveDate,
          notes: wfNotes || null,
        }),
      });
      setBanner(`${wfType} workflow created.`);
      setWfNotes('');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to create ITAM workflow');
    }
  };

  const handleExecuteWorkflow = async (id: number) => {
    setError(null);
    setBanner(null);
    try {
      await fetchJson(`/api/itam/workflows/${id}/execute`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setBanner(`Workflow #${id} executed.`);
      await loadAll();
      onRefreshParent();
    } catch (err: any) {
      setError(err?.message || 'Failed to execute workflow');
    }
  };

  const handleCreateIncident = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCompanyId || !incTitle.trim()) return;
    setError(null);
    setBanner(null);
    try {
      await fetchJson('/api/itam/incidents', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId,
          asset_id: incAssetId ? Number(incAssetId) : null,
          priority: incPriority,
          category: incCategory,
          title: incTitle.trim(),
          description: incDesc.trim() || null,
        }),
      });
      setBanner('IT incident logged with SLA target.');
      setIncTitle('');
      setIncDesc('');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to create IT incident');
    }
  };

  const handleAdvanceIncident = async (inc: any, nextStatus: string) => {
    setError(null);
    setBanner(null);
    try {
      await fetchJson(`/api/itam/incidents/${inc.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          status: nextStatus,
          resolution_notes:
            nextStatus === 'RESOLVED' || nextStatus === 'CLOSED'
              ? 'Resolved via ITAM Governance Workbench'
              : undefined,
        }),
      });
      setBanner(`Incident ${inc.incident_number || `#${inc.id}`} updated to ${nextStatus}.`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to update incident status');
    }
  };

  const summary = samCompliance?.summary;

  return (
    <div className="space-y-6">
      <InAssetPageHeader
        title="CMDB, SAM Compliance & IT Operations"
        description="Software true-up & idle seat reclamation, endpoint discovery drift, CMDB dependency graph, joiner/leaver workflows, and SLA-tracked IT incidents."
        actions={
          <button
            type="button"
            onClick={loadAll}
            disabled={loading}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        }
      />

      {!selectedCompanyId && (
        <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 text-xs">
          Select a specific company from the top header scope selector to manage ITAM SAM compliance, discovery runs, CMDB links, workflows, and incidents.
        </div>
      )}

      {error && (
        <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {banner && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{banner}</span>
        </div>
      )}

      {/* Executive KPI Strip */}
      {summary && (
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              Entitlement Spend
            </div>
            <div className="mt-1 text-lg font-bold text-slate-900 dark:text-white">
              {formatCurrency(summary.total_entitlement_spend)}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {summary.total_licenses} software title(s)
            </div>
          </div>
          <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-rose-600 dark:text-rose-400">
              True-Up Exposure
            </div>
            <div className="mt-1 text-lg font-bold text-rose-700 dark:text-rose-300">
              {formatCurrency(summary.total_true_up_exposure)}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {summary.under_licensed_count} under-licensed
            </div>
          </div>
          <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-emerald-600 dark:text-emerald-400">
              Reclaimable Savings
            </div>
            <div className="mt-1 text-lg font-bold text-emerald-700 dark:text-emerald-300">
              {formatCurrency(summary.total_reclaimable_savings)}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {summary.over_licensed_count} over-licensed
            </div>
          </div>
          <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-amber-600 dark:text-amber-400">
              Unauthorized Titles
            </div>
            <div className="mt-1 text-lg font-bold text-slate-900 dark:text-white">
              {summary.unauthorized_software_titles}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {summary.expired_count} expired / {summary.expiring_soon_count} renewing
            </div>
          </div>
          <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-blue-600 dark:text-blue-400">
              CMDB & Discovery
            </div>
            <div className="mt-1 text-lg font-bold text-slate-900 dark:text-white">
              {cmdbLinks.length} links
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {discoveryRuns.length} discovery run(s)
            </div>
          </div>
        </div>
      )}

      {/* Sub-navigation Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
        {(
          [
            { id: 'sam', label: 'SAM Compliance & Reclamation', icon: KeyRound },
            { id: 'discovery', label: 'Discovery & Drift', icon: ScanLine },
            { id: 'cmdb', label: 'CMDB Dependencies', icon: GitBranch },
            { id: 'workflows', label: 'Joiner / Leaver Workflows', icon: Users },
            { id: 'incidents', label: 'IT Incidents & SLAs', icon: ShieldAlert },
          ] as Array<{ id: SubView; label: string; icon: React.ComponentType<{ className?: string }> }>
        ).map((tab) => {
          const Icon = tab.icon;
          const active = subView === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubView(tab.id)}
              className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold transition cursor-pointer ${
                active
                  ? 'bg-blue-600 text-white shadow-sm'
                  : 'bg-slate-100 dark:bg-slate-800/70 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* SAM Compliance & Reclamation */}
      {subView === 'sam' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <form
              onSubmit={handleSavePolicy}
              className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3"
            >
              <div className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200">
                Idle-Seat Reclamation Policy
              </div>
              <input
                type="text"
                value={policyName}
                onChange={(e) => setPolicyName(e.target.value)}
                placeholder="Policy Name"
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
                required
              />
              <select
                value={policyLicenseId}
                onChange={(e) => setPolicyLicenseId(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              >
                <option value="">Company Default (All Licenses)</option>
                {licenses.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.software_name} ({l.publisher || 'Publisher'})
                  </option>
                ))}
              </select>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={1}
                  max={3650}
                  value={policyDays}
                  onChange={(e) => setPolicyDays(e.target.value)}
                  className="w-28 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
                />
                <span className="text-xs text-slate-500">days idle threshold</span>
              </div>
              <div className="flex gap-2">
                {canMutate && (
                  <button
                    type="submit"
                    className="flex-1 px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold cursor-pointer"
                  >
                    Save Policy
                  </button>
                )}
                {canMutate && (
                  <button
                    type="button"
                    onClick={handleRunScan}
                    className="flex-1 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer"
                  >
                    Scan Idle Seats
                  </button>
                )}
              </div>
              {samPolicies.length > 0 && (
                <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-1">
                  {samPolicies.map((p) => (
                    <div
                      key={p.id}
                      className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-400"
                    >
                      <span className="truncate">{p.policy_name}</span>
                      <span className="font-semibold shrink-0">{p.inactivity_days_threshold}d</span>
                    </div>
                  ))}
                </div>
              )}
            </form>

            <div className="lg:col-span-2 p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
              <div className="flex items-center justify-between">
                <div className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200">
                  Entitlement Position & True-Up Ledger
                </div>
                {reclamationCandidates.length > 0 && canMutate && (
                  <button
                    type="button"
                    onClick={handleBatchReclaim}
                    disabled={selectedAllocIds.length === 0}
                    className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
                  >
                    Reclaim Selected ({selectedAllocIds.length})
                  </button>
                )}
              </div>

              {reclamationCandidates.length > 0 && (
                <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 space-y-2">
                  <div className="text-xs font-semibold text-amber-800 dark:text-amber-200">
                    Flagged Idle Reclamation Candidates ({reclamationCandidates.length})
                  </div>
                  <div className="max-h-36 overflow-y-auto space-y-1">
                    {reclamationCandidates.map((cand: any) => {
                      const id = Number(cand.allocation_id);
                      const checked = selectedAllocIds.includes(id);
                      return (
                        <label
                          key={id}
                          className="flex items-center justify-between text-xs text-slate-700 dark:text-slate-300 gap-2"
                        >
                          <span className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                setSelectedAllocIds((prev) =>
                                  e.target.checked ? [...prev, id] : prev.filter((x) => x !== id)
                                );
                              }}
                            />
                            <span>
                              {cand.software_name} — {cand.employee_name || cand.asset_number || `Alloc #${id}`}
                            </span>
                          </span>
                          <span className="text-[11px] text-amber-700 dark:text-amber-300 font-semibold">
                            Idle {cand.idle_days}d (limit {cand.threshold_days}d)
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-500 uppercase text-[10px]">
                    <tr>
                      <th className="px-3 py-2">Software</th>
                      <th className="px-3 py-2">Key</th>
                      <th className="px-3 py-2 text-right">Seats</th>
                      <th className="px-3 py-2 text-right">Effective Use</th>
                      <th className="px-3 py-2 text-right">True-Up</th>
                      <th className="px-3 py-2">Position</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {(samCompliance?.licenses || []).map((row: any) => (
                      <tr key={row.license_id}>
                        <td className="px-3 py-2 font-medium text-slate-900 dark:text-slate-100">
                          {row.software_name}
                          <div className="text-[10px] text-slate-500">{row.publisher || '—'}</div>
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-500">
                          {row.masked_license_key || '—'}
                        </td>
                        <td className="px-3 py-2 text-right">{row.total_seats}</td>
                        <td className="px-3 py-2 text-right">
                          {row.effective_usage}
                          <span className="text-[10px] text-slate-400 ml-1">
                            ({row.active_allocations}a / {row.discovered_installs}d)
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right font-semibold">
                          {formatCurrency(row.true_up_exposure)}
                        </td>
                        <td className="px-3 py-2">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                              row.compliance_position === 'UNDER_LICENSED' || row.compliance_position === 'EXPIRED'
                                ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                                : row.compliance_position === 'OVER_LICENSED' || row.compliance_position === 'EXPIRING_SOON'
                                ? 'bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
                                : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                            }`}
                          >
                            {row.compliance_position}
                          </span>
                        </td>
                      </tr>
                    ))}
                    {(!samCompliance?.licenses || samCompliance.licenses.length === 0) && (
                      <tr>
                        <td colSpan={6} className="px-3 py-6 text-center text-slate-500">
                          No software entitlements found for this company.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              {samCompliance?.unauthorized_installations?.length > 0 && (
                <div className="pt-3 border-t border-slate-200 dark:border-slate-800">
                  <div className="text-xs font-bold text-rose-700 dark:text-rose-300 mb-2">
                    Unauthorized Discovered Software ({samCompliance.unauthorized_installations.length})
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    {samCompliance.unauthorized_installations.map((u: any, idx: number) => (
                      <div
                        key={`${u.software_name}-${idx}`}
                        className="p-2.5 rounded-lg bg-rose-50/70 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800/60 flex items-center justify-between text-xs"
                      >
                        <div>
                          <div className="font-semibold text-rose-900 dark:text-rose-100">{u.software_name}</div>
                          <div className="text-[11px] text-rose-700/80 dark:text-rose-300/80">
                            {u.publisher || 'Unknown publisher'} {u.version ? `v${u.version}` : ''}
                          </div>
                        </div>
                        <span className="text-[11px] font-bold text-rose-700 dark:text-rose-300">
                          {u.endpoint_count} endpoint(s)
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Hardware Discovery & Drift */}
      {subView === 'discovery' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {canMutate && (
            <form
              onSubmit={handleIngestDiscovery}
              className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3"
            >
              <div className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200">
                Ingest Endpoint Discovery Snapshot
              </div>
              <input
                type="text"
                value={discSource}
                onChange={(e) => setDiscSource(e.target.value)}
                placeholder="Source System (e.g. INTUNE_MDM)"
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              />
              <select
                value={discAssetId}
                onChange={(e) => setDiscAssetId(e.target.value)}
                required
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              >
                <option value="">Select IT Hardware Endpoint...</option>
                {hardware.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.asset_number} — {h.name}
                  </option>
                ))}
              </select>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text"
                  value={discOsName}
                  onChange={(e) => setDiscOsName(e.target.value)}
                  placeholder="OS Name"
                  className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
                />
                <input
                  type="text"
                  value={discOsVersion}
                  onChange={(e) => setDiscOsVersion(e.target.value)}
                  placeholder="OS Version"
                  className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
                />
              </div>
              <input
                type="text"
                value={discFirmware}
                onChange={(e) => setDiscFirmware(e.target.value)}
                placeholder="Firmware / BIOS Version"
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              />
              <input
                type="text"
                value={discSoftwareList}
                onChange={(e) => setDiscSoftwareList(e.target.value)}
                placeholder="Observed Software (comma-separated)"
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              />
              <button
                type="submit"
                className="w-full px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold cursor-pointer"
              >
                Run Discovery Ingestion
              </button>
            </form>
          )}

          <div className={`${canMutate ? 'lg:col-span-2' : 'lg:col-span-3'} p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800`}>
            <div className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200 mb-3">
              Recent Discovery & Drift Runs
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-500 uppercase text-[10px]">
                  <tr>
                    <th className="px-3 py-2">Run #</th>
                    <th className="px-3 py-2">Source</th>
                    <th className="px-3 py-2 text-right">Matched</th>
                    <th className="px-3 py-2 text-right">Drifted</th>
                    <th className="px-3 py-2 text-right">Software</th>
                    <th className="px-3 py-2">Timestamp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {discoveryRuns.map((run: any) => (
                    <tr key={run.id}>
                      <td className="px-3 py-2 font-mono font-semibold">{run.run_number}</td>
                      <td className="px-3 py-2">{run.source_system}</td>
                      <td className="px-3 py-2 text-right">{run.matched_count}</td>
                      <td className="px-3 py-2 text-right font-semibold text-amber-600 dark:text-amber-400">
                        {run.drifted_count}
                      </td>
                      <td className="px-3 py-2 text-right">{run.software_detected_count}</td>
                      <td className="px-3 py-2 text-slate-500">
                        {String(run.completed_at || run.started_at || '').slice(0, 19).replace('T', ' ')}
                      </td>
                    </tr>
                  ))}
                  {discoveryRuns.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-3 py-6 text-center text-slate-500">
                        No discovery ingestion runs recorded yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* CMDB Asset Dependency Graph */}
      {subView === 'cmdb' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <CmdbTopologyGraph links={cmdbLinks} hardware={hardware} />
          {canMutate && (
            <form
              onSubmit={handleCreateCmdbLink}
              className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3"
            >
              <div className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200">
                Add CMDB Relationship
              </div>
              <select
                value={cmdbSourceId}
                onChange={(e) => setCmdbSourceId(e.target.value)}
                required
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              >
                <option value="">Source Asset...</option>
                {hardware.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.asset_number} — {h.name}
                  </option>
                ))}
              </select>
              <div className="grid grid-cols-2 gap-2">
                <select
                  value={cmdbRelType}
                  onChange={(e) => setCmdbRelType(e.target.value)}
                  className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
                >
                  <option value="DEPENDS_ON">DEPENDS_ON</option>
                  <option value="HOSTED_ON">HOSTED_ON</option>
                  <option value="CONNECTS_TO">CONNECTS_TO</option>
                  <option value="CLUSTER_MEMBER">CLUSTER_MEMBER</option>
                  <option value="BACKUP_FOR">BACKUP_FOR</option>
                  <option value="MANAGED_BY">MANAGED_BY</option>
                </select>
                <select
                  value={cmdbCriticality}
                  onChange={(e) => setCmdbCriticality(e.target.value)}
                  className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
                >
                  <option value="CRITICAL">CRITICAL</option>
                  <option value="HIGH">HIGH</option>
                  <option value="MEDIUM">MEDIUM</option>
                  <option value="LOW">LOW</option>
                </select>
              </div>
              <select
                value={cmdbTargetId}
                onChange={(e) => setCmdbTargetId(e.target.value)}
                required
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              >
                <option value="">Target Asset...</option>
                {hardware.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.asset_number} — {h.name}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={cmdbNotes}
                onChange={(e) => setCmdbNotes(e.target.value)}
                placeholder="Dependency rationale / notes"
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              />
              <button
                type="submit"
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Link Configuration Items
              </button>
            </form>
          )}

          <div className={`${canMutate ? 'lg:col-span-2' : 'lg:col-span-3'} p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800`}>
            <div className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200 mb-3">
              Active CMDB Asset Relationships
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-500 uppercase text-[10px]">
                  <tr>
                    <th className="px-3 py-2">Source CI</th>
                    <th className="px-3 py-2">Relationship</th>
                    <th className="px-3 py-2">Target CI</th>
                    <th className="px-3 py-2">Criticality</th>
                    {canMutate && <th className="px-3 py-2 text-right">Action</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {cmdbLinks.map((link: any) => (
                    <tr key={link.id}>
                      <td className="px-3 py-2 font-medium">
                        {link.source_asset_number || `#${link.source_asset_id}`}
                        <div className="text-[10px] text-slate-500">{link.source_asset_name || ''}</div>
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px] text-blue-600 dark:text-blue-400">
                        {link.relationship_type}
                      </td>
                      <td className="px-3 py-2 font-medium">
                        {link.target_asset_number || `#${link.target_asset_id}`}
                        <div className="text-[10px] text-slate-500">{link.target_asset_name || ''}</div>
                      </td>
                      <td className="px-3 py-2">
                        <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-bold">
                          {link.criticality}
                        </span>
                      </td>
                      {canMutate && (
                        <td className="px-3 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => handleDeleteCmdbLink(link.id)}
                            className="p-1.5 rounded text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                            title="Deactivate relationship"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                  {cmdbLinks.length === 0 && (
                    <tr>
                      <td colSpan={canMutate ? 5 : 4} className="px-3 py-6 text-center text-slate-500">
                        No active CMDB dependency relationships defined.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Onboarding / Offboarding Workflows */}
      {subView === 'workflows' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {canMutate && (
            <form
              onSubmit={handleCreateWorkflow}
              className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3"
            >
              <div className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200">
                Create Joiner / Leaver Request
              </div>
              <select
                value={wfType}
                onChange={(e) => setWfType(e.target.value as 'ONBOARDING' | 'OFFBOARDING')}
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              >
                <option value="ONBOARDING">ONBOARDING (Provision Hardware & Seats)</option>
                <option value="OFFBOARDING">OFFBOARDING (Revoke Seats & Return Hardware)</option>
              </select>
              <select
                value={wfEmployeeId}
                onChange={(e) => setWfEmployeeId(e.target.value)}
                required
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              >
                <option value="">Select Employee...</option>
                {employees.map((emp) => (
                  <option key={emp.id} value={emp.id}>
                    {emp.employee_number} — {emp.display_name}
                  </option>
                ))}
              </select>
              <input
                type="date"
                value={wfEffectiveDate}
                onChange={(e) => setWfEffectiveDate(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              />
              <input
                type="text"
                value={wfNotes}
                onChange={(e) => setWfNotes(e.target.value)}
                placeholder="Checklist notes"
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              />
              <button
                type="submit"
                className="w-full px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold cursor-pointer"
              >
                Create ITAM Workflow
              </button>
            </form>
          )}

          <div className={`${canMutate ? 'lg:col-span-2' : 'lg:col-span-3'} p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800`}>
            <div className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200 mb-3">
              Employee Onboarding & Offboarding Queue
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-500 uppercase text-[10px]">
                  <tr>
                    <th className="px-3 py-2">Type</th>
                    <th className="px-3 py-2">Employee</th>
                    <th className="px-3 py-2">Effective Date</th>
                    <th className="px-3 py-2">Status</th>
                    {canMutate && <th className="px-3 py-2 text-right">Execute</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {workflows.map((wf: any) => (
                    <tr key={wf.id}>
                      <td className="px-3 py-2 font-semibold">{wf.workflow_type}</td>
                      <td className="px-3 py-2">{wf.employee_name || `Employee #${wf.employee_id}`}</td>
                      <td className="px-3 py-2">{wf.effective_date || '—'}</td>
                      <td className="px-3 py-2">
                        <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-bold">
                          {wf.status}
                        </span>
                      </td>
                      {canMutate && (
                        <td className="px-3 py-2 text-right">
                          {wf.status !== 'COMPLETED' && (
                            <button
                              type="button"
                              onClick={() => handleExecuteWorkflow(wf.id)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold cursor-pointer"
                            >
                              <Play className="w-3 h-3" />
                              Execute
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                  {workflows.length === 0 && (
                    <tr>
                      <td colSpan={canMutate ? 5 : 4} className="px-3 py-6 text-center text-slate-500">
                        No onboarding or offboarding workflows queued.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* IT Incidents & SLAs */}
      {subView === 'incidents' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {canMutate && (
            <form
              onSubmit={handleCreateIncident}
              className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3"
            >
              <div className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200">
                Log IT Asset Incident
              </div>
              <input
                type="text"
                value={incTitle}
                onChange={(e) => setIncTitle(e.target.value)}
                placeholder="Incident Summary"
                required
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              />
              <select
                value={incAssetId}
                onChange={(e) => setIncAssetId(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              >
                <option value="">Optional Linked IT Asset...</option>
                {hardware.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.asset_number} — {h.name}
                  </option>
                ))}
              </select>
              <div className="grid grid-cols-2 gap-2">
                <select
                  value={incPriority}
                  onChange={(e) => setIncPriority(e.target.value)}
                  className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
                >
                  <option value="P1">P1 (4h SLA)</option>
                  <option value="P2">P2 (8h SLA)</option>
                  <option value="P3">P3 (24h SLA)</option>
                  <option value="P4">P4 (72h SLA)</option>
                </select>
                <select
                  value={incCategory}
                  onChange={(e) => setIncCategory(e.target.value)}
                  className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
                >
                  <option value="HARDWARE_FAILURE">HARDWARE_FAILURE</option>
                  <option value="OS_DRIFT">OS_DRIFT</option>
                  <option value="LICENSE_ACCESS">LICENSE_ACCESS</option>
                  <option value="SECURITY_COMPLIANCE">SECURITY_COMPLIANCE</option>
                </select>
              </div>
              <textarea
                value={incDesc}
                onChange={(e) => setIncDesc(e.target.value)}
                rows={2}
                placeholder="Diagnostics & impact..."
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              />
              <button
                type="submit"
                className="w-full px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold cursor-pointer"
              >
                Log Incident
              </button>
            </form>
          )}

          <div className={`${canMutate ? 'lg:col-span-2' : 'lg:col-span-3'} p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800`}>
            <div className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200 mb-3 flex items-center gap-2">
              <Activity className="w-4 h-4 text-blue-500" />
              Active & Historical IT Incidents
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-500 uppercase text-[10px]">
                  <tr>
                    <th className="px-3 py-2">Incident</th>
                    <th className="px-3 py-2">Priority</th>
                    <th className="px-3 py-2">SLA Target</th>
                    <th className="px-3 py-2">Status</th>
                    {canMutate && <th className="px-3 py-2 text-right">Transition</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {incidents.map((inc: any) => (
                    <tr key={inc.id}>
                      <td className="px-3 py-2">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">{inc.title}</div>
                        <div className="text-[10px] text-slate-500">
                          {inc.incident_number || `INC-${inc.id}`} • {inc.asset_number || 'Unlinked'}
                        </div>
                      </td>
                      <td className="px-3 py-2 font-bold">{inc.priority}</td>
                      <td className="px-3 py-2 text-[11px]">
                        {inc.sla_due_at ? String(inc.sla_due_at).slice(0, 16).replace('T', ' ') : '—'}
                        {Number(inc.sla_breached) === 1 && (
                          <span className="ml-1.5 px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300 text-[10px] font-bold">
                            BREACHED
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-bold">
                          {inc.status}
                        </span>
                      </td>
                      {canMutate && (
                        <td className="px-3 py-2 text-right space-x-1">
                          {inc.status === 'OPEN' && (
                            <button
                              type="button"
                              onClick={() => handleAdvanceIncident(inc, 'IN_PROGRESS')}
                              className="px-2 py-1 rounded bg-blue-600 text-white text-[10px] font-semibold cursor-pointer"
                            >
                              Start
                            </button>
                          )}
                          {(inc.status === 'OPEN' || inc.status === 'IN_PROGRESS') && (
                            <button
                              type="button"
                              onClick={() => handleAdvanceIncident(inc, 'RESOLVED')}
                              className="px-2 py-1 rounded bg-emerald-600 text-white text-[10px] font-semibold cursor-pointer"
                            >
                              Resolve
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                  {incidents.length === 0 && (
                    <tr>
                      <td colSpan={canMutate ? 5 : 4} className="px-3 py-6 text-center text-slate-500">
                        No IT incidents recorded for this company.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
