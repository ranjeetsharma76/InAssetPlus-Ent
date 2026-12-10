import React, { useEffect, useState } from 'react';
import { Upload, X, Download, CheckCircle2 } from 'lucide-react';
import { Company } from '../../types/inasset.ts';
import { fetchJson } from '../../lib/api.ts';
import {
  downloadEmployeeImportTemplate,
  downloadSiteImportTemplate,
  downloadCategoryImportTemplate,
  downloadVendorImportTemplate,
  downloadCompanyImportTemplate,
} from '../../lib/exportService.ts';
import { appToast } from '../ui/FeedbackProvider.tsx';

export type ImportEntityType = 'employees' | 'sites' | 'categories' | 'vendors' | 'companies';

interface MasterCsvImportModalProps {
  isOpen: boolean;
  entityType: ImportEntityType;
  companies: Company[];
  defaultCompanyId: number;
  onClose: () => void;
  onImported: () => Promise<void> | void;
}

export const MasterCsvImportModal: React.FC<MasterCsvImportModalProps> = ({
  isOpen,
  entityType,
  companies,
  defaultCompanyId,
  onClose,
  onImported,
}) => {
  const [importCompanyId, setImportCompanyId] = useState<number>(defaultCompanyId);
  const [importPreviewText, setImportPreviewText] = useState<string>('');
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<{ importedCount: number; updatedCount: number } | null>(null);

  useEffect(() => {
    if (isOpen) {
      setImportCompanyId(defaultCompanyId);
      setImportPreviewText('');
      setImportResult(null);
    }
  }, [isOpen, entityType, defaultCompanyId]);

  if (!isOpen) return null;

  const handleImportCsvSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!importPreviewText) {
      appToast.warning('Please select a CSV file to import.');
      return;
    }

    try {
      setImporting(true);
      const bodyPayload =
        entityType === 'employees' || entityType === 'sites'
          ? { company_id: importCompanyId, csv_content: importPreviewText }
          : { csv_content: importPreviewText };

      const res = await fetchJson<{ importedCount: number; updatedCount: number }>(
        `/api/master/${entityType}/import-csv`,
        {
          method: 'POST',
          body: JSON.stringify(bodyPayload),
        }
      );

      setImportResult(res);
      appToast.success(
        `CSV import complete: ${res.importedCount} added, ${res.updatedCount} updated.`
      );
      await onImported();
    } catch (err: any) {
      appToast.error(`Import failed: ${err.message}`);
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-xl w-full p-6 shadow-2xl space-y-4 text-xs border border-slate-200 dark:border-slate-800">
        <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <Upload className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
              {entityType === 'employees' && 'Bulk Import Employees via CSV'}
              {entityType === 'sites' && 'Bulk Import Sites & Facilities via CSV'}
              {entityType === 'categories' && 'Bulk Import Asset Categories via CSV'}
              {entityType === 'vendors' && 'Bulk Import Vendors via CSV'}
              {entityType === 'companies' && 'Bulk Import Legal Entities via CSV'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleImportCsvSubmit} className="space-y-4">
          {(entityType === 'employees' || entityType === 'sites') && (
            <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-lg border border-slate-200 dark:border-slate-800 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-700 dark:text-slate-300">1. Target Legal Entity</span>
                <select
                  value={importCompanyId}
                  onChange={(e) => setImportCompanyId(Number(e.target.value))}
                  className="p-1.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-bold"
                >
                  {companies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.code} — {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                {entityType === 'employees'
                  ? 'Imported employees will be scoped to this company. Department and site codes will be matched automatically.'
                  : 'Imported facilities and sites will be registered under this legal entity.'}
              </div>
            </div>
          )}

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="font-semibold text-slate-700 dark:text-slate-300">
                {entityType === 'employees' || entityType === 'sites' ? '2. Select CSV File' : '1. Select CSV File'}
              </label>
              <button
                type="button"
                onClick={() => {
                  if (entityType === 'employees') downloadEmployeeImportTemplate();
                  else if (entityType === 'sites') downloadSiteImportTemplate();
                  else if (entityType === 'categories') downloadCategoryImportTemplate();
                  else if (entityType === 'vendors') downloadVendorImportTemplate();
                  else downloadCompanyImportTemplate();
                }}
                className="text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 hover:underline font-semibold flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-xs"
                title="Download verified CSV import template"
              >
                <Download className="w-3 h-3" />
                <span>Download CSV Template</span>
              </button>
            </div>

            <input
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => {
                const file = e.target.files ? e.target.files[0] : null;
                if (file) {
                  const reader = new FileReader();
                  reader.onload = (event) => {
                    setImportPreviewText((event.target?.result as string) || '');
                  };
                  reader.readAsText(file);
                } else {
                  setImportPreviewText('');
                }
              }}
              className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
              required
            />
          </div>

          {importPreviewText && (
            <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-lg border border-slate-200 dark:border-slate-800">
              <span className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">CSV File Preview</span>
              <pre className="font-mono text-[10px] text-slate-600 dark:text-slate-400 max-h-32 overflow-y-auto whitespace-pre-wrap">
                {importPreviewText.substring(0, 500)}...
              </pre>
            </div>
          )}

          {importResult && (
            <div className="p-3 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/70 rounded-lg text-emerald-900 dark:text-emerald-200 text-xs space-y-1">
              <div className="flex items-center gap-2 font-bold">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                <span>Import Completed Successfully</span>
              </div>
              <div>
                Imported: <strong>{importResult.importedCount}</strong> new • Updated:{' '}
                <strong>{importResult.updatedCount}</strong> existing records
              </div>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              Close
            </button>
            <button
              type="submit"
              disabled={importing || !importPreviewText}
              className="px-5 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 font-bold shadow-xs cursor-pointer disabled:opacity-50"
            >
              {importing ? 'Importing Data...' : 'Start CSV Import'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
