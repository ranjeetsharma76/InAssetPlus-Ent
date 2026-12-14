import { EnterpriseCardTable } from '../ui/EnterprisePrimitives.tsx';
import React, { useState, useEffect, useCallback } from 'react';
import {
  Building2,
  Coins,
  Database,
  FileWarning,
  Layers,
  MapPin,
  Plus,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Calendar,
  Download,
} from 'lucide-react';
import { fetchJson, downloadAuthenticatedFile } from '../../lib/api.ts';
import { Company, Site, User } from '../../types/inasset.ts';

type SubSection = 'locations' | 'cost_centers' | 'equipment' | 'gl_finance' | 'legacy_migration';

interface Props {
  companies: Company[];
  sites: Site[];
  selectedCompanyId: number | null;
  currentUser: User | null;
}

export const EnterpriseMasterGovernancePanel: React.FC<Props> = ({
  companies,
  sites,
  selectedCompanyId,
  currentUser,
}) => {
  const effectiveCompanyId = selectedCompanyId || companies[0]?.id || 1;
  const [section, setSection] = useState<SubSection>('locations');
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [locations, setLocations] = useState<any[]>([]);
  const [costCenters, setCostCenters] = useState<any[]>([]);
  const [profitCenters, setProfitCenters] = useState<any[]>([]);
  const [manufacturers, setManufacturers] = useState<any[]>([]);
  const [uoms, setUoms] = useState<any[]>([]);
  const [classifications, setClassifications] = useState<any[]>([]);
  const [glAccounts, setGlAccounts] = useState<any[]>([]);
  const [glMappings, setGlMappings] = useState<any[]>([]);
  const [periods, setPeriods] = useState<any[]>([]);
  const [exceptions, setExceptions] = useState<any[]>([]);
  const [migrationSummary, setMigrationSummary] = useState<any | null>(null);

  // Quick-add form states
  const [locCode, setLocCode] = useState('');
  const [locName, setLocName] = useState('');
  const [locType, setLocType] = useState('BUILDING');
  const [locSiteId, setLocSiteId] = useState<number>(sites[0]?.id || 1);

  const [ccCode, setCcCode] = useState('');
  const [ccName, setCcName] = useState('');

  const [glCode, setGlCode] = useState('');
  const [glName, setGlName] = useState('');
  const [glType, setGlType] = useState('ASSET');

  const companySites = sites.filter((s) => Number(s.company_id) === Number(effectiveCompanyId));

  const loadSectionData = useCallback(async () => {
    setLoading(true);
    setNotice(null);
    try {
      const qs = `?company_id=${effectiveCompanyId}`;
      if (section === 'locations') {
        setLocations(await fetchJson<any[]>(`/api/master/enterprise/locations${qs}`));
      } else if (section === 'cost_centers') {
        const [cc, pc] = await Promise.all([
          fetchJson<any[]>(`/api/master/enterprise/cost-centers${qs}`),
          fetchJson<any[]>(`/api/master/enterprise/profit-centers${qs}`),
        ]);
        setCostCenters(cc);
        setProfitCenters(pc);
      } else if (section === 'equipment') {
        const [mfgs, u, cls] = await Promise.all([
          fetchJson<any[]>(`/api/master/enterprise/manufacturers${qs}`),
          fetchJson<any[]>('/api/master/enterprise/uom'),
          fetchJson<any[]>(`/api/master/enterprise/classifications${qs}`),
        ]);
        setManufacturers(mfgs);
        setUoms(u);
        setClassifications(cls);
      } else if (section === 'gl_finance') {
        const [gl, maps, per] = await Promise.all([
          fetchJson<any[]>(`/api/master/enterprise/gl-accounts${qs}`),
          fetchJson<any[]>(`/api/master/enterprise/gl-mappings${qs}`),
          fetchJson<any[]>(`/api/master/enterprise/financial-periods${qs}`),
        ]);
        setGlAccounts(gl);
        setGlMappings(maps);
        setPeriods(per);
      } else if (section === 'legacy_migration') {
        setExceptions(await fetchJson<any[]>(`/api/master/enterprise/legacy-migration/exceptions${qs}`));
      }
    } catch (err: any) {
      setNotice({ type: 'error', text: err?.message || 'Failed to load enterprise master records.' });
    } finally {
      setLoading(false);
    }
  }, [effectiveCompanyId, section]);

  useEffect(() => {
    loadSectionData();
  }, [loadSectionData]);

  useEffect(() => {
    if (companySites.length > 0 && !companySites.some((s) => s.id === locSiteId)) {
      setLocSiteId(companySites[0].id);
    }
  }, [companySites, locSiteId]);

  const handleCreateLocation = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await fetchJson('/api/master/enterprise/locations', {
        method: 'POST',
        body: JSON.stringify({
          company_id: effectiveCompanyId,
          site_id: locSiteId,
          location_type: locType,
          code: locCode,
          name: locName,
        }),
      });
      setLocCode('');
      setLocName('');
      setNotice({ type: 'success', text: 'Physical location created.' });
      await loadSectionData();
    } catch (err: any) {
      setNotice({ type: 'error', text: err?.message || 'Failed to create location.' });
    }
  };

  const handleCreateCostCenter = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await fetchJson('/api/master/enterprise/cost-centers', {
        method: 'POST',
        body: JSON.stringify({ company_id: effectiveCompanyId, code: ccCode, name: ccName }),
      });
      setCcCode('');
      setCcName('');
      setNotice({ type: 'success', text: 'Cost centre created.' });
      await loadSectionData();
    } catch (err: any) {
      setNotice({ type: 'error', text: err?.message || 'Failed to create cost centre.' });
    }
  };

  const handleCreateGlAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await fetchJson('/api/master/enterprise/gl-accounts', {
        method: 'POST',
        body: JSON.stringify({
          company_id: effectiveCompanyId,
          account_code: glCode,
          account_name: glName,
          account_type: glType,
        }),
      });
      setGlCode('');
      setGlName('');
      setNotice({ type: 'success', text: 'GL account created.' });
      await loadSectionData();
    } catch (err: any) {
      setNotice({ type: 'error', text: err?.message || 'Failed to create GL account.' });
    }
  };

  const handleRunLegacyMigration = async (dryRun: boolean) => {
    setLoading(true);
    setNotice(null);
    try {
      const res = await fetchJson<any>('/api/master/enterprise/legacy-migration/run', {
        method: 'POST',
        body: JSON.stringify({ company_id: effectiveCompanyId, dry_run: dryRun }),
      });
      setMigrationSummary(res);
      setNotice({
        type: 'success',
        text: dryRun
          ? `Dry-run completed: ${res.mappedCount} exact matches, ${res.unmappedCount} unmapped, ${res.ambiguousCount} ambiguous.`
          : `Migration committed: ${res.mappedCount} asset references normalized, ${res.exceptions.length} exceptions logged.`,
      });
      await loadSectionData();
    } catch (err: any) {
      setNotice({ type: 'error', text: err?.message || 'Legacy reference migration failed.' });
    } finally {
      setLoading(false);
    }
  };

  const canWrite = currentUser?.role_code !== 'Viewer';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: 'locations', label: 'Location Hierarchy', icon: MapPin },
            { id: 'cost_centers', label: 'Cost & Profit Centres', icon: Building2 },
            { id: 'equipment', label: 'Equipment Masters', icon: Layers },
            { id: 'gl_finance', label: 'GL Accounts & Periods', icon: Coins },
            { id: 'legacy_migration', label: 'Data Normalization Cleanup', icon: FileWarning },
          ].map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setSection(item.id as SubSection)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                  active
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
        <button
          onClick={loadSectionData}
          disabled={loading}
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {notice && (
        <div
          className={`p-3 rounded-xl border text-xs flex items-center gap-2 ${
            notice.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
              : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
          }`}
        >
          {notice.type === 'success' ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
          <span>{notice.text}</span>
        </div>
      )}

      {section === 'locations' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Physical Location Hierarchy</h3>
              <p className="text-xs text-slate-500">Normalized Buildings, Floors, Rooms, Zones, and Storage nodes scoped per site.</p>
            </div>
            <button
              onClick={() => downloadAuthenticatedFile(`/api/master/enterprise/locations/export.csv?company_id=${effectiveCompanyId}`, 'assetplus-locations.csv')}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" /> Export CSV
            </button>
          </div>
          {canWrite && (
            <form onSubmit={handleCreateLocation} className="grid grid-cols-1 md:grid-cols-5 gap-2">
              <select value={locSiteId} onChange={(e) => setLocSiteId(Number(e.target.value))} className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs">
                {companySites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <select value={locType} onChange={(e) => setLocType(e.target.value)} className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs">
                {['BUILDING', 'FLOOR', 'ROOM', 'ZONE', 'STOCKROOM', 'STORAGE', 'PHYSICAL'].map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
              <input value={locCode} onChange={(e) => setLocCode(e.target.value)} placeholder="Code (e.g. BLD-A)" required className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs" />
              <input value={locName} onChange={(e) => setLocName(e.target.value)} placeholder="Location Name" required className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs" />
              <button type="submit" className="flex items-center justify-center gap-1 px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-xs font-bold cursor-pointer">
                <Plus className="w-3.5 h-3.5" /> Add Location
              </button>
            </form>
          )}
          <div className="ap-table-scroll">
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300">
                <tr>
                  <th className="px-3 py-2">Code</th>
                  <th className="px-3 py-2">Name</th>
                  <th className="px-3 py-2">Type</th>
                  <th className="px-3 py-2">Site</th>
                  <th className="px-3 py-2">Parent</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {locations.map((l) => (
                  <tr key={l.id}>
                    <td className="px-3 py-2 font-mono font-semibold">{l.code}</td>
                    <td className="px-3 py-2">{l.name}</td>
                    <td className="px-3 py-2">{l.location_type}</td>
                    <td className="px-3 py-2">{l.site_name}</td>
                    <td className="px-3 py-2 text-slate-500">{l.parent_name || '—'}</td>
                  </tr>
                ))}
                {locations.length === 0 && (
                  <tr><td colSpan={5} className="px-3 py-6 text-center text-slate-400">No physical locations configured for this company yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {section === 'cost_centers' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Cost Centres & Profit Centres</h3>
              <p className="text-xs text-slate-500">Company-owned financial responsibility centres with duplicate code protection.</p>
            </div>
            <button
              onClick={() => downloadAuthenticatedFile(`/api/master/enterprise/cost-centers/export.csv?company_id=${effectiveCompanyId}`, 'assetplus-cost-centers.csv')}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" /> Export CSV
            </button>
          </div>
          {canWrite && (
            <form onSubmit={handleCreateCostCenter} className="grid grid-cols-1 md:grid-cols-3 gap-2">
              <input value={ccCode} onChange={(e) => setCcCode(e.target.value)} placeholder="Cost Centre Code (e.g. CC-MFG-01)" required className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs" />
              <input value={ccName} onChange={(e) => setCcName(e.target.value)} placeholder="Cost Centre Name" required className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs" />
              <button type="submit" className="flex items-center justify-center gap-1 px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-xs font-bold cursor-pointer">
                <Plus className="w-3.5 h-3.5" /> Add Cost Centre
              </button>
            </form>
          )}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">Cost Centres ({costCenters.length})</h4>
              <EnterpriseCardTable className="w-full text-xs text-left border border-slate-100 dark:border-slate-800 rounded-lg overflow-hidden">
                <thead className="bg-slate-50 dark:bg-slate-800/60">
                  <tr><th className="px-3 py-2">Code</th><th className="px-3 py-2">Name</th><th className="px-3 py-2">Site</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {costCenters.map((cc) => (
                    <tr key={cc.id}><td className="px-3 py-2 font-mono font-semibold">{cc.code}</td><td className="px-3 py-2">{cc.name}</td><td className="px-3 py-2 text-slate-500">{cc.site_name || 'Company-Wide'}</td></tr>
                  ))}
                  {costCenters.length === 0 && <tr><td colSpan={3} className="px-3 py-4 text-center text-slate-400">No cost centres yet.</td></tr>}
                </tbody>
              </EnterpriseCardTable>
            </div>
            <div>
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">Profit Centres ({profitCenters.length})</h4>
              <EnterpriseCardTable className="w-full text-xs text-left border border-slate-100 dark:border-slate-800 rounded-lg overflow-hidden">
                <thead className="bg-slate-50 dark:bg-slate-800/60">
                  <tr><th className="px-3 py-2">Code</th><th className="px-3 py-2">Name</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {profitCenters.map((pc) => (
                    <tr key={pc.id}><td className="px-3 py-2 font-mono font-semibold">{pc.code}</td><td className="px-3 py-2">{pc.name}</td></tr>
                  ))}
                  {profitCenters.length === 0 && <tr><td colSpan={2} className="px-3 py-4 text-center text-slate-400">No profit centres yet.</td></tr>}
                </tbody>
              </EnterpriseCardTable>
            </div>
          </div>
        </div>
      )}

      {section === 'equipment' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div>
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">Manufacturers ({manufacturers.length})</h4>
            <ul className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {manufacturers.map((m) => <li key={m.id} className="py-1.5 flex justify-between"><span className="font-mono font-semibold">{m.code}</span><span>{m.name}</span></li>)}
              {manufacturers.length === 0 && <li className="py-3 text-slate-400">No normalized manufacturers yet.</li>}
            </ul>
          </div>
          <div>
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">Units of Measurement ({uoms.length})</h4>
            <ul className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {uoms.map((u) => <li key={u.id} className="py-1.5 flex justify-between"><span className="font-mono font-semibold">{u.code}</span><span>{u.name} ({u.uom_group})</span></li>)}
            </ul>
          </div>
          <div>
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">Criticality & Condition ({classifications.length})</h4>
            <ul className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {classifications.map((c) => <li key={c.id} className="py-1.5 flex justify-between"><span className="font-semibold">{c.classification_type}: {c.name}</span><span className="font-mono text-slate-500">{c.code}</span></li>)}
            </ul>
          </div>
        </div>
      )}

      {section === 'gl_finance' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Chart of Accounts (GL), Mappings & Financial Periods</h3>
              <p className="text-xs text-slate-500">Company-specific GL accounts driving depreciation, CWIP, impairment, and disposal postings.</p>
            </div>
            <button
              onClick={() => downloadAuthenticatedFile(`/api/master/enterprise/gl-accounts/export.csv?company_id=${effectiveCompanyId}`, 'assetplus-gl-accounts.csv')}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" /> Export GL CSV
            </button>
          </div>
          {canWrite && (
            <form onSubmit={handleCreateGlAccount} className="grid grid-cols-1 md:grid-cols-4 gap-2">
              <input value={glCode} onChange={(e) => setGlCode(e.target.value)} placeholder="Account Code (e.g. 150100)" required className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs" />
              <input value={glName} onChange={(e) => setGlName(e.target.value)} placeholder="Account Name" required className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs" />
              <select value={glType} onChange={(e) => setGlType(e.target.value)} className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs">
                {['ASSET', 'ACCUMULATED_DEPRECIATION', 'DEPRECIATION_EXPENSE', 'CWIP', 'DISPOSAL_GAIN_LOSS', 'REVALUATION_RESERVE', 'IMPAIRMENT_LOSS', 'CLEARING'].map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
              <button type="submit" className="flex items-center justify-center gap-1 px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-xs font-bold cursor-pointer">
                <Plus className="w-3.5 h-3.5" /> Add GL Account
              </button>
            </form>
          )}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">GL Accounts ({glAccounts.length}) · Active Mappings ({glMappings.length})</h4>
              <EnterpriseCardTable className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-800/60">
                  <tr><th className="px-3 py-2">Code</th><th className="px-3 py-2">Name</th><th className="px-3 py-2">Type</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {glAccounts.map((g) => (
                    <tr key={g.id}><td className="px-3 py-2 font-mono font-semibold">{g.account_code}</td><td className="px-3 py-2">{g.account_name}</td><td className="px-3 py-2 text-slate-500">{g.account_type}</td></tr>
                  ))}
                  {glAccounts.length === 0 && <tr><td colSpan={3} className="px-3 py-4 text-center text-slate-400">No company GL accounts configured yet.</td></tr>}
                </tbody>
              </EnterpriseCardTable>
            </div>
            <div>
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2 flex items-center gap-1">
                <Calendar className="w-3.5 h-3.5" /> Financial Periods ({periods.length})
              </h4>
              <EnterpriseCardTable className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-800/60">
                  <tr><th className="px-3 py-2">Period</th><th className="px-3 py-2">Book</th><th className="px-3 py-2">Range</th><th className="px-3 py-2">Status</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {periods.slice(0, 12).map((p) => (
                    <tr key={p.id}>
                      <td className="px-3 py-2 font-mono font-semibold">{p.period_code}</td>
                      <td className="px-3 py-2">{p.book_code}</td>
                      <td className="px-3 py-2 text-slate-500">{p.period_start} → {p.period_end}</td>
                      <td className="px-3 py-2 font-semibold">{p.status}</td>
                    </tr>
                  ))}
                  {periods.length === 0 && <tr><td colSpan={4} className="px-3 py-4 text-center text-slate-400">No financial periods generated yet.</td></tr>}
                </tbody>
              </EnterpriseCardTable>
            </div>
          </div>
        </div>
      )}

      {section === 'legacy_migration' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                <Database className="w-4 h-4 text-indigo-600" /> Non-Destructive Legacy Reference Normalization
              </h3>
              <p className="text-xs text-slate-500">
                Matches legacy text fields (location, cost centre, GL account, manufacturer, model) strictly on exact unambiguous matches. Legacy columns are preserved; unmapped or ambiguous records are logged below without guessing.
              </p>
            </div>
            {canWrite && (
              <div className="flex items-center gap-2">
                <button
                  onClick={() => handleRunLegacyMigration(true)}
                  disabled={loading}
                  className="px-3 py-1.5 rounded-lg border border-indigo-300 dark:border-indigo-700 text-indigo-700 dark:text-indigo-300 text-xs font-bold cursor-pointer"
                >
                  Run Dry-Run Preview
                </button>
                <button
                  onClick={() => handleRunLegacyMigration(false)}
                  disabled={loading}
                  className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-bold cursor-pointer"
                >
                  Commit Exact Matches
                </button>
              </div>
            )}
          </div>

          {migrationSummary && (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
              <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700">
                <div className="text-slate-500">Scanned Assets</div>
                <div className="text-lg font-bold">{migrationSummary.scannedAssets}</div>
              </div>
              <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800">
                <div className="text-emerald-700 dark:text-emerald-300">Exact Matches</div>
                <div className="text-lg font-bold text-emerald-700 dark:text-emerald-300">{migrationSummary.mappedCount}</div>
              </div>
              <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800">
                <div className="text-amber-700 dark:text-amber-300">Unmapped Exceptions</div>
                <div className="text-lg font-bold text-amber-700 dark:text-amber-300">{migrationSummary.unmappedCount}</div>
              </div>
              <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800">
                <div className="text-rose-700 dark:text-rose-300">Ambiguous Exceptions</div>
                <div className="text-lg font-bold text-rose-700 dark:text-rose-300">{migrationSummary.ambiguousCount}</div>
              </div>
            </div>
          )}

          <div className="ap-table-scroll">
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-50 dark:bg-slate-800/60">
                <tr>
                  <th className="px-3 py-2">Asset</th>
                  <th className="px-3 py-2">Field</th>
                  <th className="px-3 py-2">Legacy Raw Value</th>
                  <th className="px-3 py-2">Exception</th>
                  <th className="px-3 py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {exceptions.slice(0, 50).map((ex) => (
                  <tr key={ex.id}>
                    <td className="px-3 py-2 font-mono">{ex.asset_number || `#${ex.source_record_id}`}</td>
                    <td className="px-3 py-2">{ex.source_field}</td>
                    <td className="px-3 py-2 font-semibold">{ex.raw_value}</td>
                    <td className="px-3 py-2">{ex.exception_type}</td>
                    <td className="px-3 py-2">{ex.status}</td>
                  </tr>
                ))}
                {exceptions.length === 0 && (
                  <tr><td colSpan={5} className="px-3 py-6 text-center text-slate-400">No open legacy reference exceptions.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
