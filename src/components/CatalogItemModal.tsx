import React, { useState, useEffect } from 'react';
import { AssetCatalogItem, AssetCategory, AssetClass, Vendor, Company } from '../types/inasset.ts';
import { fetchJson } from '../lib/api.ts';
import { X, BookOpen, Plus, Trash2, CheckCircle2 } from 'lucide-react';
import { isCategoryAllowedInDomain } from '../../shared/assetDomainPolicy.ts';

interface CatalogItemModalProps {
  isOpen: boolean;
  onClose: () => void;
  item: AssetCatalogItem | null;
  categories: AssetCategory[];
  classes: AssetClass[];
  vendors: Vendor[];
  companyId: number;
  domain?: 'ITAM' | 'EAM' | 'ALL';
  onSaved: () => void;
}

export const CatalogItemModal: React.FC<CatalogItemModalProps> = ({
  isOpen,
  onClose,
  item,
  categories,
  classes,
  vendors,
  companyId,
  domain = 'ALL',
  onSaved,
}) => {
  const [catalogCode, setCatalogCode] = useState('');
  const [name, setName] = useState('');
  const [manufacturer, setManufacturer] = useState('');
  const [model, setModel] = useState('');
  const [categoryId, setCategoryId] = useState<number | ''>('');
  const [classId, setClassId] = useState<number | ''>('');
  const [benchmarkCost, setBenchmarkCost] = useState('');
  const [currencyCode, setCurrencyCode] = useState('INR');
  const [usefulLifeMonths, setUsefulLifeMonths] = useState('36');
  const [preferredVendorId, setPreferredVendorId] = useState<number | ''>('');
  const [notes, setNotes] = useState('');
  const [specsList, setSpecsList] = useState<{ key: string; value: string }[]>([
    { key: 'Processor', value: '' },
    { key: 'Memory', value: '' },
    { key: 'Storage', value: '' },
  ]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scopedCategories = React.useMemo(
    () =>
      domain === 'ALL'
        ? categories
        : categories.filter((c) => isCategoryAllowedInDomain(c, domain)),
    [categories, domain]
  );

  useEffect(() => {
    if (item) {
      setCatalogCode(item.catalog_code);
      setName(item.name);
      setManufacturer(item.manufacturer);
      setModel(item.model);
      setCategoryId(item.category_id || (scopedCategories[0]?.id ?? ''));
      setClassId(item.asset_class_id || (classes[0]?.id ?? ''));
      setBenchmarkCost(String(item.benchmark_cost || 0));
      setCurrencyCode(item.currency_code || 'INR');
      setUsefulLifeMonths(String(item.standard_useful_life_months || 36));
      setPreferredVendorId(item.preferred_vendor_id || '');
      setNotes(item.notes || '');

      if (item.specifications && Object.keys(item.specifications).length > 0) {
        setSpecsList(
          Object.entries(item.specifications).map(([key, value]) => ({
            key,
            value: String(value),
          }))
        );
      } else {
        setSpecsList([
          { key: 'Processor / Power', value: '' },
          { key: 'Capacity / RAM', value: '' },
          { key: 'Dimensions / Interface', value: '' },
        ]);
      }
    } else {
      const randomSuffix = Math.floor(100 + Math.random() * 900);
      setCatalogCode(`CAT-STD-${randomSuffix}`);
      setName('');
      setManufacturer('');
      setModel('');
      setCategoryId(scopedCategories[0]?.id || '');
      setClassId(classes[0]?.id || '');
      setBenchmarkCost('50000');
      setCurrencyCode('INR');
      setUsefulLifeMonths('36');
      setPreferredVendorId(vendors[0]?.id || '');
      setNotes('');
      setSpecsList([
        { key: 'Processor / Power', value: '' },
        { key: 'Capacity / RAM', value: '' },
        { key: 'Dimensions / Interface', value: '' },
      ]);
    }
    setError(null);
  }, [item, isOpen]);

  if (!isOpen) return null;

  const handleAddSpecRow = () => {
    setSpecsList([...specsList, { key: '', value: '' }]);
  };

  const handleRemoveSpecRow = (idx: number) => {
    setSpecsList(specsList.filter((_, i) => i !== idx));
  };

  const handleSpecChange = (idx: number, field: 'key' | 'value', val: string) => {
    const updated = [...specsList];
    updated[idx][field] = val;
    setSpecsList(updated);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!catalogCode || !name || !manufacturer || !model) {
      setError('Please fill in Catalog Code, Standard Name, Manufacturer, and Model.');
      return;
    }

    const specsObj: Record<string, string> = {};
    for (const s of specsList) {
      if (s.key.trim() && s.value.trim()) {
        specsObj[s.key.trim()] = s.value.trim();
      }
    }

    const payload = {
      company_id: companyId,
      catalog_code: catalogCode,
      name,
      manufacturer,
      model,
      category_id: categoryId || null,
      asset_class_id: classId || null,
      specifications: specsObj,
      benchmark_cost: Number(benchmarkCost) || 0,
      currency_code: currencyCode,
      standard_useful_life_months: Number(usefulLifeMonths) || 36,
      preferred_vendor_id: preferredVendorId || null,
      notes,
      ...(domain !== 'ALL' ? { asset_domain: domain } : {}),
    };

    try {
      setSaving(true);
      if (item) {
        await fetchJson(`/api/catalog/${item.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
      } else {
        await fetchJson('/api/catalog', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }
      onSaved();
      onClose();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 w-full max-w-2xl rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        <div className="bg-slate-900 dark:bg-slate-950 dark:border-b dark:border-slate-800 text-white p-5 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-indigo-600 flex items-center justify-center text-white">
              <BookOpen className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white">
                {item ? 'Edit Standard Model' : 'Define Corporate Standard Model'}
              </h3>
              <p className="text-xs text-slate-400">
                Approved hardware specification and benchmark procurement baseline
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {error && (
          <div className="mx-6 mt-4 p-3 bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 rounded-lg text-xs">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="p-6 space-y-4 max-h-[80vh] overflow-y-auto text-xs">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Catalog Item Code *</label>
              <input
                type="text"
                required
                value={catalogCode}
                onChange={(e) => setCatalogCode(e.target.value)}
                placeholder="e.g. CAT-IT-005"
                className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono focus:ring-2 focus:ring-indigo-500 focus:outline-hidden"
              />
            </div>
            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Standard Item Name *</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. ThinkPad X1 Carbon Gen 11"
                className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:outline-hidden"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Manufacturer / Brand *</label>
              <input
                type="text"
                required
                value={manufacturer}
                onChange={(e) => setManufacturer(e.target.value)}
                placeholder="e.g. Lenovo, Dell, Haas"
                className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:outline-hidden"
              />
            </div>
            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Exact Model Designation *</label>
              <input
                type="text"
                required
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="e.g. 21HM0045US"
                className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:outline-hidden"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Category</label>
              <select
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value ? Number(e.target.value) : '')}
                className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 focus:ring-2 focus:ring-indigo-500 focus:outline-hidden"
              >
                {scopedCategories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Preferred Vendor</label>
              <select
                value={preferredVendorId}
                onChange={(e) => setPreferredVendorId(e.target.value ? Number(e.target.value) : '')}
                className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 focus:ring-2 focus:ring-indigo-500 focus:outline-hidden"
              >
                <option value="">None / Open Procurement</option>
                {vendors.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-4">
            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Benchmark Price</label>
              <input
                type="number"
                step="any"
                value={benchmarkCost}
                onChange={(e) => setBenchmarkCost(e.target.value)}
                placeholder="50000"
                className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono focus:ring-2 focus:ring-indigo-500 focus:outline-hidden"
              />
            </div>
            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Currency</label>
              <select
                value={currencyCode}
                onChange={(e) => setCurrencyCode(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 focus:ring-2 focus:ring-indigo-500 focus:outline-hidden font-mono"
              >
                <option value="INR">INR (₹)</option>
                <option value="USD">USD ($)</option>
                <option value="EUR">EUR (€)</option>
                <option value="GBP">GBP (£)</option>
              </select>
            </div>
            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Expected Life (Months)</label>
              <input
                type="number"
                value={usefulLifeMonths}
                onChange={(e) => setUsefulLifeMonths(e.target.value)}
                placeholder="36"
                className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono focus:ring-2 focus:ring-indigo-500 focus:outline-hidden"
              />
            </div>
          </div>

          {/* Technical Specifications Sheet Builder */}
          <div className="border border-slate-200 dark:border-slate-800 rounded-xl p-4 bg-slate-50 dark:bg-slate-800/60 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <span className="font-bold text-slate-800 dark:text-slate-200 block text-xs">Technical Specification Parameters</span>
                <span className="text-[11px] text-slate-500 dark:text-slate-400">Key specs displayed on catalog cards</span>
              </div>
              <button
                type="button"
                onClick={handleAddSpecRow}
                className="flex items-center gap-1 text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 bg-white dark:bg-slate-900 border border-indigo-200 dark:border-indigo-800/70 px-2.5 py-1 rounded-md shadow-2xs"
              >
                <Plus className="w-3 h-3" />
                <span>Add Specification</span>
              </button>
            </div>

            <div className="space-y-2">
              {specsList.map((spec, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    type="text"
                    placeholder="Spec Name (e.g. RAM, Spindle)"
                    value={spec.key}
                    onChange={(e) => handleSpecChange(idx, 'key', e.target.value)}
                    className="w-1/3 px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-hidden font-medium"
                  />
                  <input
                    type="text"
                    placeholder="Value (e.g. 64GB DDR5, 8100 RPM)"
                    value={spec.value}
                    onChange={(e) => handleSpecChange(idx, 'value', e.target.value)}
                    className="flex-1 px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-hidden"
                  />
                  <button
                    type="button"
                    onClick={() => handleRemoveSpecRow(idx)}
                    className="p-1.5 text-slate-400 hover:text-rose-600 dark:hover:text-rose-300 rounded-lg hover:bg-white dark:hover:bg-slate-800 transition"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Catalog Notes & Usage Policy</label>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Approved standard for development engineering teams..."
              className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:outline-hidden text-xs"
            />
          </div>

          <div className="pt-4 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 font-semibold rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-lg transition shadow-xs disabled:opacity-50 cursor-pointer"
            >
              {saving ? 'Saving...' : item ? 'Update Standard' : 'Save Standard Model'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
