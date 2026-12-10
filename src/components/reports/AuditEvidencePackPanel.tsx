import React, { useState, useEffect, useCallback } from 'react';
import { fetchJson, downloadAuthenticatedFile } from '../../lib/api.ts';
import { appToast } from '../ui/FeedbackProvider.tsx';
import {
  ShieldCheck,
  FileSpreadsheet,
  FileJson,
  RefreshCw,
  Fingerprint,
  Layers,
  CheckCircle2,
  Clock,
} from 'lucide-react';

interface AuditEvidencePackPanelProps {
  selectedCompanyId: number | null;
  asOfDate: string;
  domain: 'ITAM' | 'EAM' | 'ALL';
}

interface SchedulePreview {
  sheetName: string;
  key: string;
  title: string;
  description: string;
  rowCount: number;
  sha256: string;
}

interface AuditPackManifest {
  packId: string;
  generatedAt: string;
  generatedBy: string;
  asOfDate: string;
  domain: string;
  company: {
    id: number;
    code: string;
    name: string;
    currency_code: string;
  };
  totalSchedules: number;
  totalRecords: number;
  packSha256: string;
  schedules: SchedulePreview[];
}

export const AuditEvidencePackPanel: React.FC<AuditEvidencePackPanelProps> = ({
  selectedCompanyId,
  asOfDate,
  domain,
}) => {
  const [manifest, setManifest] = useState<AuditPackManifest | null>(null);
  const [loading, setLoading] = useState(false);
  const [downloading, setDownloading] = useState<'xlsx' | 'json' | null>(null);

  const buildQuery = useCallback(() => {
    const qs = new URLSearchParams();
    qs.set('as_of_date', asOfDate);
    if (selectedCompanyId) qs.set('company_id', String(selectedCompanyId));
    if (domain === 'ITAM' || domain === 'EAM') qs.set('asset_domain', domain);
    return qs.toString();
  }, [selectedCompanyId, asOfDate, domain]);

  const loadPreview = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchJson<AuditPackManifest>(`/api/reports/audit-pack/preview?${buildQuery()}`);
      setManifest(data);
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to load audit evidence pack preview');
    } finally {
      setLoading(false);
    }
  }, [buildQuery]);

  useEffect(() => {
    loadPreview();
  }, [loadPreview]);

  const handleDownloadWorkbook = async () => {
    if (!manifest) return;
    setDownloading('xlsx');
    try {
      await downloadAuthenticatedFile(
        `/api/reports/audit-pack/export.xlsx?${buildQuery()}`,
        `${manifest.packId}_Audit_Evidence_Pack.xlsx`
      );
      appToast.success('Multi-sheet Audit Evidence Workbook downloaded');
    } catch (err: any) {
      appToast.error(`Workbook download failed: ${err?.message || 'Unknown error'}`);
    } finally {
      setDownloading(null);
    }
  };

  const handleDownloadManifest = async () => {
    if (!manifest) return;
    setDownloading('json');
    try {
      await downloadAuthenticatedFile(
        `/api/reports/audit-pack/manifest.json?${buildQuery()}`,
        `${manifest.packId}_Integrity_Manifest.json`
      );
      appToast.success('SHA-256 Integrity Manifest downloaded');
    } catch (err: any) {
      appToast.error(`Manifest download failed: ${err?.message || 'Unknown error'}`);
    } finally {
      setDownloading(null);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header Banner & Primary Pack Export Controls */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-2xs flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
            <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">
              Consolidated Statutory Audit Evidence Pack
            </h3>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-2xl leading-relaxed">
            Packages 7 reconciled audit schedules into a single tamper-evident Excel workbook with a Cover Manifest sheet and per-schedule SHA-256 integrity digests. Separated from ad-hoc CSV extracts for external and internal audit handoff.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={loadPreview}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Recalculate</span>
          </button>

          <button
            type="button"
            onClick={handleDownloadManifest}
            disabled={!manifest || downloading !== null}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50"
          >
            <FileJson className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
            <span>{downloading === 'json' ? 'Generating...' : 'Integrity Manifest (.json)'}</span>
          </button>

          <button
            type="button"
            onClick={handleDownloadWorkbook}
            disabled={!manifest || downloading !== null}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-xs cursor-pointer disabled:opacity-50"
          >
            <FileSpreadsheet className="w-4 h-4" />
            <span>{downloading === 'xlsx' ? 'Packaging Workbook...' : 'Download Audit Pack (.xlsx)'}</span>
          </button>
        </div>
      </div>

      {loading && !manifest ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-14 text-center text-xs text-slate-400">
          <Clock className="w-5 h-5 animate-spin mx-auto mb-2 text-indigo-600" />
          Assembling audit evidence schedules & computing checksums...
        </div>
      ) : manifest ? (
        <>
          {/* Pack Summary KPIs */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
              <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Pack Identifier</div>
              <div className="text-sm font-mono font-bold text-slate-900 dark:text-slate-100 mt-1">
                {manifest.packId}
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">{manifest.company.name}</div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
              <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Included Schedules</div>
              <div className="text-2xl font-mono font-extrabold text-indigo-600 dark:text-indigo-400 mt-0.5">
                {manifest.totalSchedules} <span className="text-xs font-semibold text-slate-400">+ Cover Sheet</span>
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
              <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Total Evidence Rows</div>
              <div className="text-2xl font-mono font-extrabold text-slate-900 dark:text-slate-100 mt-0.5">
                {manifest.totalRecords.toLocaleString()}
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
              <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider flex items-center gap-1">
                <Fingerprint className="w-3.5 h-3.5 text-emerald-600" />
                <span>Pack SHA-256 Digest</span>
              </div>
              <div className="text-[11px] font-mono font-bold text-emerald-700 dark:text-emerald-400 mt-1.5 break-all">
                {manifest.packSha256.slice(0, 28)}…
              </div>
              <div className="text-[10.5px] text-slate-500 mt-0.5">As of {manifest.asOfDate}</div>
            </div>
          </div>

          {/* 7 Canonical Schedules Table */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-2xs">
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-200">
                <Layers className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                <span>Workbook Worksheet Index & Cryptographic Checksums</span>
              </div>
              <span className="text-[11px] text-slate-500 font-mono">Domain: {manifest.domain}</span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-semibold">
                  <tr>
                    <th className="py-2.5 px-4">Worksheet Tab</th>
                    <th className="py-2.5 px-4">Audit Schedule & Scope</th>
                    <th className="py-2.5 px-4 text-right">Rows</th>
                    <th className="py-2.5 px-4">Schedule SHA-256</th>
                    <th className="py-2.5 px-4 text-center">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {manifest.schedules.map((s) => (
                    <tr key={s.key} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="py-3 px-4 font-mono font-bold text-indigo-600 dark:text-indigo-400 whitespace-nowrap">
                        {s.sheetName}
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">{s.title}</div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">{s.description}</div>
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-bold text-slate-900 dark:text-slate-100">
                        {s.rowCount.toLocaleString()}
                      </td>
                      <td className="py-3 px-4 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        {s.sha256.slice(0, 20)}…
                      </td>
                      <td className="py-3 px-4 text-center">
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60 text-[10.5px] font-semibold">
                          <CheckCircle2 className="w-3 h-3" />
                          Ready
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
};
