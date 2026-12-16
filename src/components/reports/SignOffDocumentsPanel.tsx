import React, { useState, useEffect, useCallback } from 'react';
import { Employee } from '../../types/inasset.ts';
import { fetchJson, downloadAuthenticatedFile } from '../../lib/api.ts';
import { formatCurrency } from '../../lib/currency.ts';
import { appToast } from '../ui/FeedbackProvider.tsx';
import {
  Printer,
  ShieldCheck,
  UserCheck,
  Building2,
  FileSpreadsheet,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Fingerprint,
} from 'lucide-react';

interface SignOffDocumentsPanelProps {
  employees: Employee[];
  selectedCompanyId: number | null;
  asOfDate: string;
  domain: 'ITAM' | 'EAM' | 'ALL';
  currencyCode: string;
  initialMode?: 'clearance' | 'verification';
  initialEmployeeId?: number | null;
}

export const SignOffDocumentsPanel: React.FC<SignOffDocumentsPanelProps> = ({
  employees,
  selectedCompanyId,
  asOfDate,
  domain,
  currencyCode,
  initialMode = 'clearance',
  initialEmployeeId = null,
}) => {
  const [docMode, setDocMode] = useState<'clearance' | 'verification'>(initialMode);
  const [selectedEmpId, setSelectedEmpId] = useState<number | null>(
    initialEmployeeId || employees[0]?.id || null
  );
  const [loading, setLoading] = useState(false);
  const [clearanceCert, setClearanceCert] = useState<any>(null);
  const [verificationCert, setVerificationCert] = useState<any>(null);

  useEffect(() => {
    if (initialMode) setDocMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (initialEmployeeId) {
      setSelectedEmpId(initialEmployeeId);
    } else if (!selectedEmpId && employees.length > 0) {
      setSelectedEmpId(employees[0].id);
    }
  }, [initialEmployeeId, employees, selectedEmpId]);

  const loadDocument = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      qs.set('as_of_date', asOfDate);
      if (domain === 'ITAM' || domain === 'EAM') qs.set('asset_domain', domain);

      if (docMode === 'clearance') {
        if (!selectedEmpId) {
          setClearanceCert(null);
          return;
        }
        const data = await fetchJson<any>(`/api/reports/signoff/clearance/${selectedEmpId}?${qs.toString()}`);
        setClearanceCert(data);
      } else {
        if (selectedCompanyId) qs.set('company_id', String(selectedCompanyId));
        const data = await fetchJson<any>(`/api/reports/signoff/verification-certificate?${qs.toString()}`);
        setVerificationCert(data);
      }
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to generate sign-off certificate');
    } finally {
      setLoading(false);
    }
  }, [docMode, selectedEmpId, selectedCompanyId, asOfDate, domain]);

  useEffect(() => {
    loadDocument();
  }, [loadDocument]);

  const handlePrint = () => {
    window.print();
  };

  const handleDownloadCompanionExcel = () => {
    const qs = new URLSearchParams();
    qs.set('as_of_date', asOfDate);
    if (domain === 'ITAM' || domain === 'EAM') qs.set('asset_domain', domain);
    const domainPrefix = domain === 'ALL' ? '' : `${domain}_`;

    if (docMode === 'clearance' && selectedEmpId && clearanceCert) {
      const empCode = clearanceCert.employee?.employee_number || 'EMP';
      downloadAuthenticatedFile(
        `/api/employees/${selectedEmpId}/clearance-sheet/export.xlsx?${qs.toString()}`,
        `Clearance_${empCode}_${domainPrefix}${asOfDate}.xlsx`
      ).catch((err) => appToast.error(`Export failed: ${err.message}`));
    } else if (docMode === 'verification') {
      if (selectedCompanyId) qs.set('company_id', String(selectedCompanyId));
      downloadAuthenticatedFile(
        `/api/reports/verification/site-progress/export.xlsx?${qs.toString()}`,
        `${domainPrefix}Verification_Compliance_${asOfDate}.xlsx`
      ).catch((err) => appToast.error(`Export failed: ${err.message}`));
    }
  };

  const activeCert = docMode === 'clearance' ? clearanceCert : verificationCert;
  const activeCurrency = activeCert?.company?.currency_code || currencyCode;

  return (
    <div className="space-y-5">
      {/* Mode Selector & Action Toolbar (hidden when printing) */}
      <div className="print:hidden bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setDocMode('clearance')}
            className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold transition cursor-pointer ${
              docMode === 'clearance'
                ? 'bg-indigo-600 text-white shadow-xs'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
            }`}
          >
            <UserCheck className="w-3.5 h-3.5" />
            <span>Employee Clearance & Handover Certificate</span>
          </button>

          <button
            type="button"
            onClick={() => setDocMode('verification')}
            className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold transition cursor-pointer ${
              docMode === 'verification'
                ? 'bg-indigo-600 text-white shadow-xs'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Statutory Physical Verification Certificate</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {docMode === 'clearance' && (
            <select
              value={selectedEmpId || ''}
              onChange={(e) => setSelectedEmpId(Number(e.target.value))}
              className="px-3 py-2 text-xs bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-lg font-medium text-slate-800 dark:text-slate-200 max-w-xs"
            >
              {employees.map((emp) => (
                <option key={emp.id} value={emp.id}>
                  {emp.first_name} {emp.last_name || ''} ({emp.employee_number})
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            onClick={loadDocument}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            onClick={handleDownloadCompanionExcel}
            disabled={!activeCert}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50"
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            <span>Companion Excel</span>
          </button>

          <button
            type="button"
            onClick={handlePrint}
            disabled={!activeCert}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-900 dark:bg-indigo-600 hover:bg-slate-800 dark:hover:bg-indigo-700 text-white text-xs font-semibold shadow-xs cursor-pointer disabled:opacity-50"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>Print / Save as PDF</span>
          </button>
        </div>
      </div>

      {/* Printable Formal A4 Certificate Sheet */}
      {loading ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-16 text-center text-xs text-slate-500">
          Generating signed governance certificate...
        </div>
      ) : !activeCert ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-16 text-center text-xs text-slate-500">
          Select an employee or entity scope to render a formal sign-off document.
        </div>
      ) : (
        <div className="signoff-print-certificate bg-white text-slate-900 border border-slate-300 rounded-xl shadow-sm max-w-[960px] mx-auto p-8 sm:p-10 space-y-6">
          {/* Letterhead */}
          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 border-b-2 border-slate-900 pb-5">
            <div className="space-y-1">
              <div className="inline-flex items-center gap-2 text-[11px] font-bold uppercase tracking-widest text-indigo-700">
                <Building2 className="w-3.5 h-3.5" />
                <span>{activeCert.company?.code || 'CORP'} • Formal Governance Document</span>
              </div>
              <h2 className="text-xl font-extrabold tracking-tight text-slate-900">
                {activeCert.company?.legal_name || activeCert.company?.name}
              </h2>
              <p className="text-xs font-semibold text-slate-600 uppercase tracking-wider">
                {docMode === 'clearance'
                  ? 'Employee Asset Custody & No-Dues Clearance Certificate'
                  : 'Statutory Fixed Asset Physical Verification Certificate'}
              </p>
            </div>

            <div className="sm:text-right text-xs space-y-1 font-mono bg-slate-50 border border-slate-200 rounded-lg px-3.5 py-2.5">
              <div>
                <span className="text-slate-500">Ref #:</span>{' '}
                <strong className="text-slate-900">{activeCert.certificateRef}</strong>
              </div>
              <div>
                <span className="text-slate-500">Valuation Date:</span>{' '}
                <strong className="text-slate-900">{activeCert.asOfDate}</strong>
              </div>
              <div>
                <span className="text-slate-500">Scope:</span>{' '}
                <strong className="text-slate-900">{activeCert.domain}</strong>
              </div>
            </div>
          </div>

          {/* EMPLOYEE CLEARANCE BODY */}
          {docMode === 'clearance' && clearanceCert && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 bg-slate-50 border border-slate-200 rounded-lg p-4 text-xs">
                <div>
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block">
                    Custodian Name & ID
                  </span>
                  <div className="font-bold text-slate-900 mt-0.5">{clearanceCert.employee.display_name}</div>
                  <div className="font-mono text-slate-600">{clearanceCert.employee.employee_number}</div>
                </div>
                <div>
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block">
                    Department & Campus
                  </span>
                  <div className="font-semibold text-slate-900 mt-0.5">{clearanceCert.employee.department_name}</div>
                  <div className="text-slate-600">{clearanceCert.employee.site_name}</div>
                </div>
                <div>
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block">
                    Clearance Determination
                  </span>
                  <div className="mt-1">
                    {clearanceCert.clearanceStatus === 'CLEARED_NO_DUES' ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-bold text-[11px]">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        CLEARED — NO ACTIVE DUES
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-100 text-amber-900 font-bold text-[11px]">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        {clearanceCert.summary.totalAssetsCount} ASSET(S) TO HAND OVER
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3 text-center">
                <div className="border border-slate-200 rounded-lg p-3">
                  <div className="text-[10px] font-bold uppercase text-slate-500">Allocated Units</div>
                  <div className="text-lg font-extrabold font-mono text-slate-900 mt-0.5">
                    {clearanceCert.summary.totalAssetsCount}
                  </div>
                </div>
                <div className="border border-slate-200 rounded-lg p-3">
                  <div className="text-[10px] font-bold uppercase text-slate-500">Original Acquisition Value</div>
                  <div className="text-lg font-extrabold font-mono text-slate-900 mt-0.5">
                    {formatCurrency(clearanceCert.summary.totalAcquisitionCost, activeCurrency)}
                  </div>
                </div>
                <div className="border border-slate-200 rounded-lg p-3">
                  <div className="text-[10px] font-bold uppercase text-slate-500">Net Book Value (As Of)</div>
                  <div className="text-lg font-extrabold font-mono text-indigo-700 mt-0.5">
                    {formatCurrency(clearanceCert.summary.totalNetBookValue, activeCurrency)}
                  </div>
                </div>
              </div>

              <div className="border border-slate-300 rounded-lg overflow-hidden ap-table-scroll">
                <table className="w-full text-left text-xs border-collapse">
                  <thead className="bg-slate-100 border-b border-slate-300 text-slate-700 font-bold">
                    <tr>
                      <th className="py-2 px-3">Asset Tag</th>
                      <th className="py-2 px-3">Description & Serial #</th>
                      <th className="py-2 px-3">Category</th>
                      <th className="py-2 px-3">Condition</th>
                      <th className="py-2 px-3 text-right">Acq. Cost</th>
                      <th className="py-2 px-3 text-right">Book NBV</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {clearanceCert.assets.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-6 px-3 text-center text-slate-500 italic">
                          No enterprise assets remain assigned to this custodian as of {clearanceCert.asOfDate}. Employee is eligible for full asset clearance.
                        </td>
                      </tr>
                    ) : (
                      clearanceCert.assets.map((item: any) => (
                        <tr key={item.id}>
                          <td className="py-2 px-3 font-mono font-bold text-slate-900">{item.asset_tag}</td>
                          <td className="py-2 px-3">
                            <div className="font-semibold text-slate-900">{item.name}</div>
                            <div className="text-[10.5px] font-mono text-slate-500">
                              S/N: {item.serial_number} {item.model ? `• ${item.model}` : ''}
                            </div>
                          </td>
                          <td className="py-2 px-3 text-slate-700">{item.category_name}</td>
                          <td className="py-2 px-3 font-mono text-slate-700">{item.condition_code}</td>
                          <td className="py-2 px-3 text-right font-mono text-slate-700">
                            {formatCurrency(item.acquisition_cost, item.currency_code)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono font-bold text-slate-900">
                            {formatCurrency(item.net_book_value, item.currency_code)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              <p className="text-[11.5px] leading-relaxed text-slate-700 bg-slate-50 border border-slate-200 rounded-lg p-3.5">
                <strong>Custody & Handover Declaration:</strong> The custodian acknowledges accountability for all company-owned assets itemized above. Any pending handover items must be returned in serviceable condition or settled at approved Net Book Value / Buyback Policy valuation prior to final clearance release.
              </p>
            </>
          )}

          {/* STATUTORY VERIFICATION BODY */}
          {docMode === 'verification' && verificationCert && (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
                <div className="border border-slate-200 rounded-lg p-3">
                  <div className="text-[10px] font-bold uppercase text-slate-500">Active Asset Register</div>
                  <div className="text-lg font-extrabold font-mono text-slate-900 mt-0.5">
                    {verificationCert.summary.totalAssets}
                  </div>
                </div>
                <div className="border border-slate-200 rounded-lg p-3">
                  <div className="text-[10px] font-bold uppercase text-slate-500">Verified (≤ 12M)</div>
                  <div className="text-lg font-extrabold font-mono text-emerald-700 mt-0.5">
                    {verificationCert.summary.verifiedCount} ({verificationCert.summary.compliancePct}%)
                  </div>
                </div>
                <div className="border border-slate-200 rounded-lg p-3">
                  <div className="text-[10px] font-bold uppercase text-slate-500">Open Discrepancies</div>
                  <div className="text-lg font-extrabold font-mono text-amber-700 mt-0.5">
                    {verificationCert.summary.discrepancyAssetsCount}
                  </div>
                </div>
                <div className="border border-slate-200 rounded-lg p-3">
                  <div className="text-[10px] font-bold uppercase text-slate-500">NBV Verified</div>
                  <div className="text-lg font-extrabold font-mono text-indigo-700 mt-0.5">
                    {verificationCert.summary.verifiedNbvPct}%
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs bg-slate-50 border border-slate-200 rounded-lg p-3.5">
                <div className="flex items-center justify-between">
                  <span className="text-slate-600 font-medium">Total Active Gross Block:</span>
                  <span className="font-mono font-bold text-slate-900">
                    {formatCurrency(verificationCert.summary.totalGrossBlock, activeCurrency)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-600 font-medium">Total Active Net Book Value:</span>
                  <span className="font-mono font-bold text-slate-900">
                    {formatCurrency(verificationCert.summary.totalNetBookValue, activeCurrency)}
                  </span>
                </div>
              </div>

              <div className="border border-slate-300 rounded-lg overflow-hidden ap-table-scroll">
                <table className="w-full text-left text-xs border-collapse">
                  <thead className="bg-slate-100 border-b border-slate-300 text-slate-700 font-bold">
                    <tr>
                      <th className="py-2 px-3">Site / Campus</th>
                      <th className="py-2 px-3 text-right">Active</th>
                      <th className="py-2 px-3 text-right">Verified</th>
                      <th className="py-2 px-3 text-right">Overdue / Unverified</th>
                      <th className="py-2 px-3 text-right">Discrepancies</th>
                      <th className="py-2 px-3 text-right">Compliance</th>
                      <th className="py-2 px-3 text-right">Net Book Value</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {verificationCert.sites.map((s: any) => (
                      <tr key={s.site_id}>
                        <td className="py-2 px-3">
                          <div className="font-semibold text-slate-900">{s.site_name}</div>
                          <div className="text-[10.5px] font-mono text-slate-500">
                            {s.site_code} {s.city ? `• ${s.city}` : ''}
                          </div>
                        </td>
                        <td className="py-2 px-3 text-right font-mono">{s.totalAssets}</td>
                        <td className="py-2 px-3 text-right font-mono text-emerald-700 font-semibold">
                          {s.verifiedAssets}
                        </td>
                        <td className="py-2 px-3 text-right font-mono text-slate-600">
                          {s.overdueAssets + s.neverVerifiedAssets}
                        </td>
                        <td className="py-2 px-3 text-right font-mono font-semibold text-amber-700">
                          {s.openDiscrepancies}
                        </td>
                        <td className="py-2 px-3 text-right font-mono font-bold text-slate-900">
                          {s.compliancePct}%
                        </td>
                        <td className="py-2 px-3 text-right font-mono text-slate-900">
                          {formatCurrency(s.netBookValue, activeCurrency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <p className="text-[11.5px] leading-relaxed text-slate-700 bg-slate-50 border border-slate-200 rounded-lg p-3.5">
                <strong>Statutory Verification Assertion:</strong> {verificationCert.assertionText}
              </p>
            </>
          )}

          {/* Formal 3-Party Signature Blocks */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-6 pt-8">
            {(activeCert.signatories || []).map((sig: any, idx: number) => (
              <div key={idx} className="space-y-2">
                <div className="h-14 border-b border-slate-400" />
                <div className="text-xs font-bold text-slate-900">{sig.role}</div>
                <div className="text-[11px] text-slate-600">{sig.label}</div>
                <div className="text-[10px] text-slate-500">{sig.caption} • Date: ____________</div>
              </div>
            ))}
          </div>

          {/* Cryptographic Verification Footer */}
          <div className="border-t border-slate-200 pt-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-[10px] font-mono text-slate-500">
            <div className="flex items-center gap-1.5 break-all">
              <Fingerprint className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
              <span>SHA-256 Digest: {activeCert.sha256Digest}</span>
            </div>
            <div className="shrink-0">
              Generated {new Date(activeCert.generatedAt).toLocaleString()}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
