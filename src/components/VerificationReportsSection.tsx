import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { Company, Site, AssetCategory } from '../types/inasset.ts';
import {
  ClipboardList,
  Download,
  FileSpreadsheet,
  RefreshCw,
} from 'lucide-react';
import { fetchJson, downloadAuthenticatedFile } from '../lib/api.ts';
import { InAssetDataGrid, ExtendedColumnDefinition } from './grid/InAssetDataGrid.tsx';
import { appToast } from './ui/FeedbackProvider.tsx';

interface VerificationReportsSectionProps {
  selectedCompanyId: number | null;
  companies: Company[];
  sites: Site[];
  categories: AssetCategory[];
  asOfDate: string;
  userId?: number | null;
  domain?: 'ITAM' | 'EAM' | 'ALL';
}

const REPORT_OPTIONS = [
  { id: 'compliance-summary', label: '1. Fleet Audit Compliance Summary', desc: 'Enterprise wall-to-wall verification metrics & coverage' },
  { id: 'site-progress', label: '2. Site-Wise Verification Progress', desc: 'Audit completion rate by manufacturing plant & facility' },
  { id: 'category-compliance', label: '3. Category-Wise Verification Compliance', desc: 'IT, tooling, plant machinery & fixtures breakdown' },
  { id: 'custodian-register', label: '4. Custodian Asset Verification Register', desc: 'Asset possession status mapped by employee' },
  { id: 'overdue-audit', label: '5. Overdue Asset Verification List', desc: 'Assets exceeding statutory frequency audit period' },
  { id: 'missing-unlocated', label: '6. Missing & Unlocated Assets Report', desc: 'Assets flagged not found during physical campaigns' },
  { id: 'open-discrepancies', label: '7. Open Discrepancy & Mismatch Log', desc: 'Location, custodian, condition and tag mismatch tickets' },
  { id: 'reconciled-resolutions', label: '8. Discrepancy Resolution & Audit Log', desc: 'Reconciled tickets, master adjustments & write-offs' },
  { id: 'employee-self-declaration', label: '9. Employee Self-Declaration Status', desc: 'Custodian self-affirmation portal compliance rate' },
  { id: 'statutory-certificate', label: '10. Annual Wall-to-Wall Statutory Certificate', desc: 'Formal verification schedule for external statutory auditors' },
];

export const VerificationReportsSection: React.FC<VerificationReportsSectionProps> = ({
  selectedCompanyId,
  companies,
  asOfDate,
  userId,
  domain = 'ALL',
}) => {
  const [reportType, setReportType] = useState<string>('compliance-summary');
  const [data, setData] = useState<any[]>([]);
  const [summary, setSummary] = useState<any>(null);
  const [loading, setLoading] = useState(false);

  const targetCompany = companies.find((c) => c.id === selectedCompanyId) || companies[0];

  const buildQueryString = useCallback(() => {
    const qs = new URLSearchParams();
    qs.set('as_of_date', asOfDate);
    if (selectedCompanyId) qs.set('company_id', String(selectedCompanyId));
    if (domain === 'ITAM' || domain === 'EAM') qs.set('asset_domain', domain);
    return qs.toString();
  }, [asOfDate, selectedCompanyId, domain]);

  const loadReportData = useCallback(async () => {
    try {
      setLoading(true);
      const res = await fetchJson<{ summary: any; rows: any[] }>(
        `/api/reports/verification/${reportType}?${buildQueryString()}`
      );
      setSummary(res.summary || null);
      setData((res.rows || []).map((row, idx) => ({ ...row, _rowKey: `${reportType}_${idx}` })));
    } catch (err: any) {
      console.error('Failed to load verification reports', err);
      appToast.error(`Failed to load verification report: ${err.message || 'Unknown error'}`);
      setData([]);
    } finally {
      setLoading(false);
    }
  }, [reportType, buildQueryString]);

  useEffect(() => {
    loadReportData();
  }, [loadReportData]);

  const handleServerExport = (format: 'csv' | 'xlsx') => {
    const domainPrefix = domain === 'ALL' ? '' : `${domain}_`;
    const url = `/api/reports/verification/${reportType}/export.${format}?${buildQueryString()}`;
    const filename = `${domainPrefix}Verification_${reportType}_${asOfDate}.${format}`;
    downloadAuthenticatedFile(url, filename).catch((err) =>
      appToast.error(`Export failed: ${err.message}`)
    );
  };

  const reportColumns: ExtendedColumnDefinition<any>[] = useMemo(() => {
    if (data.length === 0) return [];
    const keys = Object.keys(data[0]).filter((k) => k !== '_rowKey');
    return keys.map((key) => {
      const lower = key.toLowerCase();
      const filterType: ExtendedColumnDefinition['filterType'] =
        lower.includes('status') || lower.includes('outcome') || lower.includes('severity') || lower.includes('type') || lower.includes('condition')
          ? 'select'
          : lower.includes('cost') || lower.includes('value') || lower.includes('count') || lower.includes('total_assets') || lower.includes('open_discrepancies')
          ? 'numberRange'
          : lower.includes('date') || lower.includes('created_at') || lower.includes('resolved_at') || lower.includes('last_verified') || lower.includes('declared_at')
          ? 'dateRange'
          : 'text';

      return {
        id: key,
        label: key.replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase()),
        minWidth: 130,
        sortable: true,
        filterType,
        accessor: (row: any) => row[key] ?? '',
        cell: (row: any) => {
          const val = row[key];
          if (lower.includes('status') || lower.includes('outcome')) {
            return (
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                  String(val).includes('VERIFIED') || String(val).includes('RESOLVED')
                    ? 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300'
                    : String(val).includes('DISCREPANCY') || String(val).includes('OVERDUE')
                    ? 'bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-300'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                }`}
              >
                {String(val ?? '—')}
              </span>
            );
          }
          if (lower.includes('cost') || lower.includes('value')) {
            return <span className="font-mono font-medium text-slate-900 dark:text-slate-100">{val}</span>;
          }
          if (lower.includes('number') || lower.includes('code')) {
            return <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300">{val}</span>;
          }
          return <span className="text-slate-700 dark:text-slate-300">{String(val ?? '—')}</span>;
        },
      };
    });
  }, [data]);

  return (
    <div className="space-y-4">
      {/* Header & Report Selector */}
      <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4">
        <div className="flex items-center justify-between gap-4 flex-wrap pb-3 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/70 text-indigo-700 dark:text-indigo-300 flex items-center justify-center font-bold">
              <ClipboardList className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">Physical Asset Verification Reports</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Server-computed statutory compliance schedules, wall-to-wall fleet reconciliations, and discrepancy logs
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => handleServerExport('csv')}
              className="px-3 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-xs shadow-2xs flex items-center gap-1.5 transition cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" /> CSV
            </button>
            <button
              type="button"
              onClick={() => handleServerExport('xlsx')}
              className="px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 rounded-xl font-bold text-xs shadow-2xs flex items-center gap-1.5 transition cursor-pointer"
            >
              <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" /> Excel
            </button>
            <button
              type="button"
              onClick={loadReportData}
              className="p-2 border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-400 rounded-xl cursor-pointer"
              title="Refresh Report Data"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* 10 Report Options Grid */}
        <div className="space-y-2">
          <label className="block text-xs font-bold text-slate-700 dark:text-slate-300">Select Statutory Verification Schedule:</label>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
            {REPORT_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setReportType(opt.id)}
                className={`p-2.5 rounded-xl border text-left transition cursor-pointer ${
                  reportType === opt.id
                    ? 'border-indigo-600 bg-indigo-50/60 dark:bg-indigo-950/40 ring-2 ring-indigo-500/20 shadow-2xs'
                    : 'border-slate-200 dark:border-slate-800 bg-slate-50/40 dark:bg-slate-800/30 hover:bg-slate-100/60'
                }`}
              >
                <div className="font-bold text-slate-900 dark:text-slate-100 text-[11.5px] leading-tight">{opt.label}</div>
                <div className="text-[10px] text-slate-500 dark:text-slate-400 line-clamp-1 mt-0.5">{opt.desc}</div>
              </button>
            ))}
          </div>
        </div>

        {/* Context Bar */}
        <div className="flex items-center justify-between gap-4 pt-1 flex-wrap text-xs">
          <div className="text-slate-500 dark:text-slate-400 text-[11px]">
            Company: <strong>{targetCompany?.name || 'Enterprise'}</strong>
            {domain !== 'ALL' && (
              <>
                {' '}• Scope: <strong>{domain}</strong>
              </>
            )}{' '}
            • Records: <strong>{data.length}</strong>
          </div>
        </div>
      </div>

      {/* KPI Highlights Bar */}
      {summary && (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
          <div className="bg-white dark:bg-slate-900 p-3 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs">
            <span className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400">Fleet Inventory</span>
            <div className="text-lg font-extrabold text-slate-900 dark:text-slate-100 mt-0.5">{summary.totalAssets}</div>
          </div>
          <div className="bg-white dark:bg-slate-900 p-3 rounded-xl border border-emerald-200 dark:border-emerald-800/70 shadow-2xs">
            <span className="text-[10px] uppercase font-bold text-emerald-600 dark:text-emerald-400">Audit Verified</span>
            <div className="text-lg font-extrabold text-emerald-700 dark:text-emerald-300 mt-0.5">{summary.verifiedCount}</div>
          </div>
          <div className="bg-white dark:bg-slate-900 p-3 rounded-xl border border-indigo-200 dark:border-indigo-800/70 shadow-2xs">
            <span className="text-[10px] uppercase font-bold text-indigo-600 dark:text-indigo-400">Compliance Rate</span>
            <div className="text-lg font-extrabold text-indigo-700 dark:text-indigo-300 mt-0.5">{summary.complianceRate}%</div>
          </div>
          <div className="bg-white dark:bg-slate-900 p-3 rounded-xl border border-rose-200 dark:border-rose-800/70 shadow-2xs">
            <span className="text-[10px] uppercase font-bold text-rose-600 dark:text-rose-400">Open Discrepancies</span>
            <div className="text-lg font-extrabold text-rose-700 dark:text-rose-300 mt-0.5">{summary.openDiscrepancies}</div>
          </div>
          <div className="bg-white dark:bg-slate-900 p-3 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs col-span-2 sm:col-span-1">
            <span className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400">Active Campaigns</span>
            <div className="text-lg font-extrabold text-slate-800 dark:text-slate-200 mt-0.5">{summary.activeCampaigns}</div>
          </div>
        </div>
      )}

      {/* Standardized Enterprise DataGrid */}
      <InAssetDataGrid
        key={reportType}
        moduleKey={`verification_report_${reportType}`}
        userId={userId}
        data={data}
        columns={reportColumns}
        keyField={(row) => row._rowKey}
        loading={loading}
        onExportCsv={() => handleServerExport('csv')}
        searchPlaceholder="Search in this report..."
        emptyMessage="No data records found for this schedule selection."
      />
    </div>
  );
};
