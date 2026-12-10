import React, { useState, useEffect } from 'react';
import { Company, AssetCategory, Site, Employee, Vendor } from '../types/inasset.ts';
import {
  X,
  Upload,
  Download,
  AlertCircle,
  AlertTriangle,
  ShieldCheck,
  FileSpreadsheet,
  Check,
} from 'lucide-react';
import { fetchJson, downloadAuthenticatedFile } from '../lib/api.ts';
import { downloadAssetImportTemplate, exportToCsv } from '../lib/exportService.ts';

interface BulkAssetImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  companies: Company[];
  selectedCompanyId: number | null;
  categories: AssetCategory[];
  sites: Site[];
  employees: Employee[];
  vendors: Vendor[];
  domain?: 'ITAM' | 'EAM' | 'ALL';
}

type PreviewTab = 'all' | 'valid' | 'duplicate' | 'error';

export const BulkAssetImportModal: React.FC<BulkAssetImportModalProps> = ({
  isOpen,
  onClose,
  onSuccess,
  companies,
  selectedCompanyId,
  domain = 'ALL',
}) => {
  const [targetCompanyId, setTargetCompanyId] = useState<number>(selectedCompanyId || companies[0]?.id || 1);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [csvContent, setCsvContent] = useState<string>('');
  const [fileBase64, setFileBase64] = useState<string>('');
  const [autoCreateLocations, setAutoCreateLocations] = useState<boolean>(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [previewData, setPreviewData] = useState<any | null>(null);
  const [activeTab, setActiveTab] = useState<PreviewTab>('all');
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setTargetCompanyId(selectedCompanyId || companies[0]?.id || 1);
    }
  }, [isOpen, selectedCompanyId, companies]);

  if (!isOpen) return null;

  const isExcelFilename = (name: string) => /\.(xlsx|xls)$/i.test(name);

  const runPreview = async (
    payload: { csv_content?: string; file_base64?: string; filename: string },
    autoCreateOverride?: boolean
  ) => {
    try {
      setAnalyzing(true);
      setError(null);
      const previewRes = await fetchJson<any>('/api/assets/import-preview', {
        method: 'POST',
        body: JSON.stringify({
          company_id: targetCompanyId,
          auto_create_locations: autoCreateOverride !== undefined ? autoCreateOverride : autoCreateLocations,
          ...(domain !== 'ALL' ? { asset_domain: domain } : {}),
          ...payload,
        }),
      });
      setPreviewData(previewRes);
      if (previewRes.summary?.validNewCount > 0) {
        setActiveTab('all');
      } else if (previewRes.summary?.duplicateCount > 0) {
        setActiveTab('duplicate');
      } else if (previewRes.summary?.errorCount > 0) {
        setActiveTab('error');
      }
    } catch (err: any) {
      setError(err.message || 'Failed to inspect spreadsheet');
    } finally {
      setAnalyzing(false);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files ? e.target.files[0] : null;
    setSelectedFile(file);
    setError(null);
    setResult(null);
    setPreviewData(null);
    setCsvContent('');
    setFileBase64('');

    if (!file) return;

    const reader = new FileReader();
    if (isExcelFilename(file.name)) {
      reader.onload = async (event) => {
        const dataUrl = (event.target?.result as string) || '';
        const base64Only = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
        if (!base64Only) {
          setError('Unable to read Excel workbook binary data.');
          return;
        }
        setFileBase64(base64Only);
        await runPreview({ file_base64: base64Only, filename: file.name });
      };
      reader.readAsDataURL(file);
    } else {
      reader.onload = async (event) => {
        const text = (event.target?.result as string) || '';
        if (!text.trim()) {
          setError('CSV file appears empty.');
          return;
        }
        setCsvContent(text);
        await runPreview({ csv_content: text, filename: file.name });
      };
      reader.readAsText(file);
    }
  };

  const handleDownloadFinanceTemplate = async () => {
    try {
      setError(null);
      await downloadAuthenticatedFile('/api/assets/template.xlsx', 'InAsset_Finance_Master_Template.xlsx');
    } catch (err: any) {
      setError(err.message || 'Failed to download Finance Excel template');
    }
  };

  const handleExecuteImport = async () => {
    if (!csvContent.trim() && !fileBase64) {
      setError('Please select a valid .xlsx or .csv file.');
      return;
    }

    try {
      setLoading(true);
      setError(null);
      const res = await fetchJson<any>('/api/assets/import-csv', {
        method: 'POST',
        body: JSON.stringify({
          company_id: targetCompanyId,
          csv_content: csvContent || undefined,
          file_base64: fileBase64 || undefined,
          filename: selectedFile?.name || 'bulk_import',
          auto_create_locations: autoCreateLocations,
          ...(domain !== 'ALL' ? { asset_domain: domain } : {}),
        }),
      });
      setResult(res);
      onSuccess();
    } catch (err: any) {
      setError(err.message || 'Import failed');
    } finally {
      setLoading(false);
    }
  };

  const downloadSkippedDuplicatesReport = () => {
    const skipped =
      result?.skippedRows ||
      result?.errorRows ||
      previewData?.previewRows?.filter((r: any) => r.status === 'DUPLICATE' || r.status === 'ERROR') ||
      [];
    if (skipped.length === 0) return;

    const dataToExport = skipped.map((r: any) => {
      const rowNum = r.rowNumber || r.row;
      const d = r.data || {};
      return {
        'Row Number': rowNum,
        Status: r.status || 'SKIPPED',
        'Asset Name': d.name || d.AssetName || r.name || '',
        'Asset Tag / Barcode': d.asset_tag || d.BarcodeNo || r.tag || '',
        'Serial Number': d.serial_number || d.SerialNumber || r.serial || '',
        Manufacturer: d.manufacturer || d.Manufacturer || r.manufacturer || '',
        Reason: r.reason || 'Duplicate or validation failure',
      };
    });

    exportToCsv(
      dataToExport,
      undefined,
      `InAsset_Import_Exceptions_${new Date().toISOString().split('T')[0]}`
    );
  };

  const targetCompany = companies.find((c) => c.id === targetCompanyId);
  const summary = previewData?.summary;
  const filteredRows = (previewData?.previewRows || []).filter((r: any) => {
    if (activeTab === 'valid') return r.status === 'VALID_NEW';
    if (activeTab === 'duplicate') return r.status === 'DUPLICATE';
    if (activeTab === 'error') return r.status === 'ERROR';
    return true;
  });

  const hasFilePayload = Boolean(csvContent.trim() || fileBase64);

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-2.5 sm:p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-4xl w-full p-4 sm:p-6 shadow-2xl space-y-4 max-h-[94dvh] sm:max-h-[92vh] flex flex-col text-xs border border-slate-200 dark:border-slate-800">
        {/* Modal Header */}
        <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800 shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/70 text-indigo-700 dark:text-indigo-300">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">Finance Excel & Bulk Asset Import</h2>
                <span className="px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/70 text-emerald-700 dark:text-emerald-300 font-semibold text-[10px] flex items-center gap-1">
                  <ShieldCheck className="w-3 h-3" /> 49-Column Finance Master & CSV Guard
                </span>
                {domain !== 'ALL' && (
                  <span
                    className={`px-2 py-0.5 rounded font-bold text-[10px] border ${
                      domain === 'EAM'
                        ? 'bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-800/70 text-amber-700 dark:text-amber-300'
                        : 'bg-blue-50 dark:bg-blue-950/50 border-blue-200 dark:border-blue-800/70 text-blue-700 dark:text-blue-300'
                    }`}
                  >
                    {domain} Domain Enforced
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Supports .xlsx / .xls Finance Fixed Asset Master workbooks and legacy .csv templates with duplicate prevention.
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto space-y-4 pr-1">
          {error && (
            <div className="p-3 bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 text-xs rounded-xl flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Success Result View */}
          {result ? (
            <div className="space-y-4">
              <div className="p-5 bg-emerald-50/80 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800/70 rounded-xl space-y-3">
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-full bg-emerald-500 text-white flex items-center justify-center font-bold">
                    <Check className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="font-bold text-emerald-900 dark:text-emerald-200 text-sm">
                      Import Batch Completed {result.batchNumber ? `(${result.batchNumber})` : ''}
                    </h3>
                    <p className="text-xs text-emerald-700 dark:text-emerald-300">
                      Processed <strong>{result.totalRows || result.count}</strong> rows for{' '}
                      <strong>{targetCompany?.name}</strong>.
                      {result.fileSha256 && (
                        <span className="ml-2 font-mono text-[10px] opacity-80">
                          SHA-256: {String(result.fileSha256).slice(0, 12)}
                        </span>
                      )}
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 tabular-nums">
                  <div className="bg-white dark:bg-slate-900 p-3 rounded-lg border border-emerald-200 dark:border-emerald-800/70">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">Assets Registered</span>
                    <div className="text-xl font-extrabold text-emerald-700 dark:text-emerald-300 mt-0.5">{result.importedCount ?? result.count}</div>
                  </div>
                  <div className="bg-white dark:bg-slate-900 p-3 rounded-lg border border-amber-200 dark:border-amber-800/70">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">Duplicates Skipped</span>
                    <div className="text-xl font-extrabold text-amber-700 dark:text-amber-300 mt-0.5">{result.duplicateCount ?? result.skippedCount ?? 0}</div>
                  </div>
                  <div className="bg-white dark:bg-slate-900 p-3 rounded-lg border border-rose-200 dark:border-rose-800/70">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">Validation Errors</span>
                    <div className="text-xl font-extrabold text-rose-700 dark:text-rose-300 mt-0.5">{result.errorCount || 0}</div>
                  </div>
                  <div className="bg-white dark:bg-slate-900 p-3 rounded-lg border border-slate-200 dark:border-slate-800">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">Batch Ledger</span>
                    <div className="text-xs font-bold text-slate-800 dark:text-slate-200 mt-1 flex items-center gap-1">
                      <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" /> {result.batchNumber || 'Verified'}
                    </div>
                  </div>
                </div>

                {((result.skippedCount || 0) > 0 || (result.errorCount || 0) > 0) && (
                  <div className="pt-2 flex items-center justify-between flex-wrap gap-2">
                    <span className="text-xs text-amber-800 dark:text-amber-300 font-medium">
                      Skipped duplicates or validation exceptions can be downloaded for remediation.
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        if (result.batchId) {
                          downloadAuthenticatedFile(
                            `/api/assets/import-batches/${result.batchId}/exceptions.csv`,
                            `${result.batchNumber || 'import'}_exceptions.csv`
                          ).catch(() => downloadSkippedDuplicatesReport());
                        } else {
                          downloadSkippedDuplicatesReport();
                        }
                      }}
                      className="px-3 py-1.5 bg-amber-100 dark:bg-amber-900/50 hover:bg-amber-200 text-amber-900 dark:text-amber-200 rounded-lg font-semibold text-xs flex items-center gap-1.5 transition cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5 text-amber-700 dark:text-amber-300" /> Download Exceptions CSV
                    </button>
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setResult(null);
                    setSelectedFile(null);
                    setPreviewData(null);
                    setCsvContent('');
                    setFileBase64('');
                  }}
                  className="px-3.5 py-2 border border-slate-300 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 font-semibold cursor-pointer"
                >
                  Import Another File
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold cursor-pointer"
                >
                  Done & View Register
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Step 1: Company Selection & Templates */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    1. Target Legal Entity / Operating Company *
                  </label>
                  <select
                    value={targetCompanyId}
                    onChange={(e) => setTargetCompanyId(Number(e.target.value))}
                    className="w-full p-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg font-medium text-xs cursor-pointer focus:ring-2 focus:ring-indigo-500"
                  >
                    {companies.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.code} — {c.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex flex-col justify-end gap-1.5">
                  <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 gap-2 flex-wrap">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">2. Select Workbook (.xlsx / .csv)</span>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={handleDownloadFinanceTemplate}
                        className="text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 font-bold flex items-center gap-1 cursor-pointer transition whitespace-nowrap"
                      >
                        <Download className="w-3.5 h-3.5" /> Finance Template (.xlsx)
                      </button>
                      <button
                        type="button"
                        onClick={downloadAssetImportTemplate}
                        className="text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 font-semibold flex items-center gap-1 cursor-pointer transition whitespace-nowrap"
                      >
                        <Download className="w-3.5 h-3.5" /> CSV Template
                      </button>
                    </div>
                  </div>
                  <input
                    type="file"
                    accept=".xlsx,.xls,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
                    onChange={handleFileChange}
                    className="w-full p-1.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 file:mr-3 file:py-1 file:px-2.5 file:rounded-md file:border-0 file:text-xs file:font-semibold file:bg-indigo-600 file:text-white hover:file:bg-indigo-700 cursor-pointer text-slate-700 dark:text-slate-300"
                  />
                </div>
                <div className="sm:col-span-2 pt-2 border-t border-slate-200 dark:border-slate-700/70 flex items-center justify-between flex-wrap gap-2">
                  <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoCreateLocations}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setAutoCreateLocations(next);
                        if (selectedFile && (csvContent || fileBase64)) {
                          runPreview(
                            {
                              csv_content: csvContent || undefined,
                              file_base64: fileBase64 || undefined,
                              filename: selectedFile.name,
                            },
                            next
                          );
                        }
                      }}
                      className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                    />
                    <span className="font-medium">
                      Auto-create missing structured locations (Main / Sub / Physical) under target site
                    </span>
                  </label>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Supports Cost Center, GL Account, Bulk Qty, Opening Acc. Dep, Tax WDV &amp; Procurement Dates
                  </span>
                </div>
              </div>

              {analyzing && (
                <div className="p-4 border border-indigo-200 dark:border-indigo-800/70 bg-indigo-50/50 dark:bg-indigo-950/40 rounded-xl flex items-center gap-3">
                  <div className="w-4 h-4 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin shrink-0" />
                  <span className="text-xs font-medium text-indigo-900 dark:text-indigo-200">
                    Parsing workbook and validating categories, locations, vendors, and duplicate keys...
                  </span>
                </div>
              )}

              {summary && (
                <div className="space-y-3">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 tabular-nums">
                    <div className="p-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-800 text-center">
                      <span className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400">Total Rows</span>
                      <div className="text-lg font-extrabold text-slate-800 dark:text-slate-200">{summary.totalRows}</div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/70 text-center">
                      <span className="text-[10px] uppercase font-bold text-emerald-600 dark:text-emerald-400">Valid New</span>
                      <div className="text-lg font-extrabold text-emerald-700 dark:text-emerald-300">{summary.validNewCount}</div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-800/70 text-center">
                      <span className="text-[10px] uppercase font-bold text-amber-600 dark:text-amber-400">Duplicates (Skip)</span>
                      <div className="text-lg font-extrabold text-amber-700 dark:text-amber-300">{summary.duplicateCount}</div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-center">
                      <span className="text-[10px] uppercase font-bold text-rose-600 dark:text-rose-400">Errors</span>
                      <div className="text-lg font-extrabold text-rose-700 dark:text-rose-300">{summary.errorCount}</div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-1 flex-wrap gap-2">
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => setActiveTab('all')}
                        className={`px-3 py-1 font-semibold rounded-lg text-xs transition cursor-pointer ${
                          activeTab === 'all' ? 'bg-slate-900 dark:bg-indigo-600 text-white' : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                      >
                        All ({summary.totalRows})
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveTab('valid')}
                        className={`px-3 py-1 font-semibold rounded-lg text-xs transition cursor-pointer ${
                          activeTab === 'valid' ? 'bg-emerald-600 text-white' : 'text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/60'
                        }`}
                      >
                        Valid ({summary.validNewCount})
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveTab('duplicate')}
                        className={`px-3 py-1 font-semibold rounded-lg text-xs transition cursor-pointer ${
                          activeTab === 'duplicate' ? 'bg-amber-600 text-white' : 'text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/60'
                        }`}
                      >
                        Duplicates ({summary.duplicateCount})
                      </button>
                      {summary.errorCount > 0 && (
                        <button
                          type="button"
                          onClick={() => setActiveTab('error')}
                          className={`px-3 py-1 font-semibold rounded-lg text-xs transition cursor-pointer ${
                            activeTab === 'error' ? 'bg-rose-600 text-white' : 'text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/60'
                          }`}
                        >
                          Errors ({summary.errorCount})
                        </button>
                      )}
                    </div>

                    {(summary.duplicateCount > 0 || summary.errorCount > 0) && (
                      <button
                        type="button"
                        onClick={downloadSkippedDuplicatesReport}
                        className="text-amber-700 dark:text-amber-300 hover:text-amber-900 font-semibold flex items-center gap-1 cursor-pointer transition text-xs"
                      >
                        <Download className="w-3.5 h-3.5" /> Export Exceptions
                      </button>
                    )}
                  </div>

                  <div className="max-h-60 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead className="bg-slate-50 dark:bg-slate-800/60 sticky top-0 text-[11px] font-bold text-slate-700 dark:text-slate-300 border-b border-slate-200 dark:border-slate-800">
                        <tr>
                          <th className="py-2 px-3">Row</th>
                          <th className="py-2 px-3">Status</th>
                          <th className="py-2 px-3">Asset Name</th>
                          <th className="py-2 px-3">Tag / Barcode</th>
                          <th className="py-2 px-3">Serial / Mfr</th>
                          <th className="py-2 px-3">Validation Notes</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                        {filteredRows.map((row: any, idx: number) => {
                          const d = row.data || {};
                          return (
                            <tr
                              key={idx}
                              className={
                                row.status === 'DUPLICATE'
                                  ? 'bg-amber-50/40 dark:bg-amber-950/30'
                                  : row.status === 'ERROR'
                                  ? 'bg-rose-50/40 dark:bg-rose-950/35'
                                  : 'hover:bg-slate-50/60 dark:hover:bg-slate-800/60'
                              }
                            >
                              <td className="py-2 px-3 font-mono font-bold text-slate-500 dark:text-slate-400 tabular-nums">#{row.rowNumber}</td>
                              <td className="py-2 px-3 whitespace-nowrap">
                                {row.status === 'VALID_NEW' && (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300 text-[10px] font-bold">
                                    <Check className="w-3 h-3" /> Valid
                                  </span>
                                )}
                                {row.status === 'DUPLICATE' && (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-100 dark:bg-amber-900/50 text-amber-900 dark:text-amber-200 text-[10px] font-bold">
                                    <AlertTriangle className="w-3 h-3" /> Duplicate
                                  </span>
                                )}
                                {row.status === 'ERROR' && (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-300 text-[10px] font-bold">
                                    <AlertCircle className="w-3 h-3" /> Error
                                  </span>
                                )}
                              </td>
                              <td className="py-2 px-3 font-semibold text-slate-800 dark:text-slate-200 max-w-[170px] truncate">
                                {d.name || d.AssetName || d.description || '—'}
                              </td>
                              <td className="py-2 px-3 font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
                                {d.asset_tag || d.BarcodeNo || '—'}
                              </td>
                              <td className="py-2 px-3 text-slate-600 dark:text-slate-400">
                                <span className="font-mono">{d.serial_number || d.SerialNumber || '—'}</span>
                                {(d.manufacturer || d.Manufacturer) && (
                                  <span className="text-slate-400 block text-[10px]">
                                    {d.manufacturer || d.Manufacturer}
                                  </span>
                                )}
                              </td>
                              <td className="py-2 px-3 text-[11px]">
                                {row.status === 'VALID_NEW' && (
                                  <div className="space-y-0.5">
                                    <span className="text-emerald-700 dark:text-emerald-300 font-medium block">
                                      Ready for registration
                                    </span>
                                    {row.resolved && (
                                      <span className="text-[10px] text-slate-500 dark:text-slate-400 block">
                                        Qty: {row.resolved.quantity ?? 1}
                                        {row.resolved.costCenterText ? ` · CC: ${row.resolved.costCenterText}` : ''}
                                        {row.resolved.glAccountText ? ` · GL: ${row.resolved.glAccountText}` : ''}
                                        {row.resolved.openingAccumulatedDepreciation > 0
                                          ? ` · Open Dep: ${row.resolved.openingAccumulatedDepreciation}`
                                          : ''}
                                      </span>
                                    )}
                                  </div>
                                )}
                                {row.status === 'DUPLICATE' && (
                                  <span className="text-amber-800 dark:text-amber-300 font-semibold">{row.reason}</span>
                                )}
                                {row.status === 'ERROR' && (
                                  <span className="text-rose-700 dark:text-rose-300 font-semibold">{row.reason}</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Footer */}
              <div className="flex items-center justify-between pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 border border-slate-300 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 font-semibold cursor-pointer"
                >
                  Cancel
                </button>

                <button
                  type="button"
                  disabled={loading || !hasFilePayload || (summary && summary.validNewCount === 0)}
                  onClick={handleExecuteImport}
                  className={`px-5 py-2 rounded-xl text-white font-bold flex items-center gap-2 shadow-sm transition cursor-pointer ${
                    loading || !hasFilePayload || (summary && summary.validNewCount === 0)
                      ? 'bg-slate-300 cursor-not-allowed'
                      : 'bg-indigo-600 hover:bg-indigo-700'
                  }`}
                >
                  {loading ? (
                    <>
                      <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      <span>Importing Assets...</span>
                    </>
                  ) : (
                    <>
                      <Upload className="w-4 h-4" />
                      <span>
                        {summary
                          ? `Import ${summary.validNewCount} Valid Assets`
                          : 'Execute Safe Import'}
                      </span>
                    </>
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
