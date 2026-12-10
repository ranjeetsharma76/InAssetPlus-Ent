import React, { useEffect, useState } from 'react';
import { Lock, ShieldCheck, X } from 'lucide-react';
import {
  getCategoryConfig,
  SanitizedSecretSummary,
  SECRET_CATEGORIES,
  SecretCategory,
} from './SecretManagementTypes.ts';

interface SecretEntryModalProps {
  open: boolean;
  editingEntry: SanitizedSecretSummary | null;
  defaultCategory: SecretCategory;
  saving: boolean;
  onClose: () => void;
  onSave: (payload: {
    id: string;
    name: string;
    category: SecretCategory;
    description?: string;
    metadata: Record<string, string | number | boolean | null>;
    sensitiveValues: Record<string, string>;
    preserveExistingSensitiveFields: boolean;
  }) => Promise<void>;
}

export const SecretEntryModal: React.FC<SecretEntryModalProps> = ({
  open,
  editingEntry,
  defaultCategory,
  saving,
  onClose,
  onSave,
}) => {
  const [category, setCategory] = useState<SecretCategory>(defaultCategory);
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [metadata, setMetadata] = useState<Record<string, string>>({});
  const [sensitiveValues, setSensitiveValues] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!open) return;
    if (editingEntry) {
      setCategory(editingEntry.category);
      setId(editingEntry.id);
      setName(editingEntry.name);
      setDescription(editingEntry.description || '');
      const nextMeta: Record<string, string> = {};
      for (const [k, v] of Object.entries(editingEntry.metadata || {})) {
        nextMeta[k] = v === null || v === undefined ? '' : String(v);
      }
      setMetadata(nextMeta);
      // NEVER pre-populate sensitive inputs (strictly write-only)
      setSensitiveValues({});
    } else {
      const cfg = getCategoryConfig(defaultCategory);
      setCategory(defaultCategory);
      setId(cfg.defaultIdPrefix);
      setName('');
      setDescription('');
      setMetadata({});
      setSensitiveValues({});
    }
  }, [open, editingEntry, defaultCategory]);

  if (!open) return null;

  const categoryCfg = getCategoryConfig(category);
  const metaFields = categoryCfg.fields.filter((f) => !f.sensitive);
  const secretFields = categoryCfg.fields.filter((f) => f.sensitive);

  const handleCategoryChange = (nextCat: SecretCategory) => {
    if (editingEntry) return;
    setCategory(nextCat);
    const cfg = getCategoryConfig(nextCat);
    if (!id || SECRET_CATEGORIES.some((c) => id === c.defaultIdPrefix)) {
      setId(cfg.defaultIdPrefix);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const typedMeta: Record<string, string | number | boolean | null> = {};
    for (const field of metaFields) {
      const val = (metadata[field.key] || '').trim();
      if (!val) continue;
      if (field.type === 'number' && !Number.isNaN(Number(val))) {
        typedMeta[field.key] = Number(val);
      } else {
        typedMeta[field.key] = val;
      }
    }
    const cleanSensitive: Record<string, string> = {};
    for (const field of secretFields) {
      const val = sensitiveValues[field.key];
      if (typeof val === 'string' && val.length > 0) {
        cleanSensitive[field.key] = val;
      }
    }

    await onSave({
      id: id.trim(),
      name: name.trim(),
      category,
      description: description.trim() || undefined,
      metadata: typedMeta,
      sensitiveValues: cleanSensitive,
      preserveExistingSensitiveFields: Boolean(editingEntry),
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-[1px]">
      <div className="w-full max-w-2xl rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div>
            <h3 className="text-base font-semibold text-slate-900">
              {editingEntry ? 'Update Encrypted Secret' : 'Store New Encrypted Secret'}
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Sensitive values are encrypted with AES-256-GCM under the active Data Encryption Key and never displayed again.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
            aria-label="Close modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="max-h-[80vh] overflow-y-auto px-6 py-5 space-y-5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-700">Secret Category</label>
              <select
                value={category}
                disabled={Boolean(editingEntry)}
                onChange={(e) => handleCategoryChange(e.target.value as SecretCategory)}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-violet-500 focus:outline-none disabled:bg-slate-50 disabled:text-slate-500"
              >
                {SECRET_CATEGORIES.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-700">Secret Identifier (Key ID)</label>
              <input
                type="text"
                required
                disabled={Boolean(editingEntry)}
                value={id}
                onChange={(e) => setId(e.target.value)}
                placeholder="e.g. smtp.primary or api.sap_erp"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-violet-500 focus:outline-none disabled:bg-slate-50 disabled:text-slate-500"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="mb-1.5 block text-xs font-medium text-slate-700">Display Name</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Production Corporate SMTP Relay"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-violet-500 focus:outline-none"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="mb-1.5 block text-xs font-medium text-slate-700">Description (Optional)</label>
              <input
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Usage purpose and rotation owner"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-violet-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="border-t border-slate-100 pt-4">
            <h4 className="mb-3 text-xs font-semibold text-slate-700">Non-Sensitive Configuration Metadata</h4>
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              {metaFields.map((field) => (
                <div key={field.key}>
                  <label className="mb-1 block text-xs font-medium text-slate-600">{field.label}</label>
                  <input
                    type={field.type === 'number' ? 'number' : 'text'}
                    value={metadata[field.key] || ''}
                    onChange={(e) => setMetadata((prev) => ({ ...prev, [field.key]: e.target.value }))}
                    placeholder={field.placeholder}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-violet-500 focus:outline-none"
                  />
                </div>
              ))}
            </div>
          </div>

          <div className="border-t border-slate-100 pt-4">
            <div className="mb-3 flex items-center justify-between">
              <h4 className="flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                <Lock className="h-3.5 w-3.5 text-violet-600" />
                Encrypted Secret Fields (Write-Only)
              </h4>
              {editingEntry && (
                <span className="text-xs text-slate-500">
                  Leave blank to keep existing encrypted value
                </span>
              )}
            </div>

            <div className="space-y-3.5">
              {secretFields.map((field) => {
                const isAlreadyStored = editingEntry?.sensitiveFieldNames.includes(field.key);
                return (
                  <div key={field.key}>
                    <div className="mb-1 flex items-center justify-between">
                      <label className="text-xs font-medium text-slate-700">{field.label}</label>
                      {isAlreadyStored && (
                        <span className="text-xs text-emerald-700">Encrypted value stored</span>
                      )}
                    </div>
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={sensitiveValues[field.key] || ''}
                      onChange={(e) =>
                        setSensitiveValues((prev) => ({ ...prev, [field.key]: e.target.value }))
                      }
                      placeholder={
                        isAlreadyStored ? '•••••••••••• (leave blank to retain current secret)' : field.placeholder
                      }
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-violet-500 focus:outline-none"
                    />
                  </div>
                );
              })}
            </div>
          </div>

          <div className="flex items-center justify-between border-t border-slate-200 pt-4">
            <span className="flex items-center gap-1.5 text-xs text-slate-500">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
              AES-256-GCM authenticated encryption with AAD binding
            </span>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-violet-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-violet-700 disabled:opacity-50"
              >
                {saving ? 'Encrypting...' : editingEntry ? 'Save Encrypted Update' : 'Encrypt & Store Secret'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
