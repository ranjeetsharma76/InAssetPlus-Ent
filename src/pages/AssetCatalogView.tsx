import React, { useState, useEffect } from 'react';
import { AssetCatalogItem, AssetCategory, AssetClass, Vendor, User, Company } from '../types/inasset.ts';
import { fetchJson } from '../lib/api.ts';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import { CatalogItemModal } from '../components/CatalogItemModal.tsx';
import { appConfirm, appToast } from '../components/ui/FeedbackProvider.tsx';
import {
  BookOpen,
  Search,
  PlusCircle,
  Cpu,
  Boxes,
  CheckCircle2,
  AlertCircle,
  Tag,
  Building,
  Clock,
  Sparkles,
  Layers,
  Edit2,
  Trash2,
  Plus,
  ArrowRight,
  ShieldCheck,
  Download,
} from 'lucide-react';
import { exportToCsv } from '../lib/exportService.ts';
import { isCategoryAllowedInDomain } from '../../shared/assetDomainPolicy.ts';

interface AssetCatalogViewProps {
  currentUser: User | null;
  categories: AssetCategory[];
  classes: AssetClass[];
  vendors: Vendor[];
  companies: Company[];
  selectedCompanyId: number | null;
  onRegisterFromCatalog: (catalogItem: AssetCatalogItem) => void;
  domain?: 'ITAM' | 'EAM' | 'ALL';
}

const EAM_CATEGORY_KEYWORDS = [
  'hvac',
  'machin',
  'plant',
  'vehicle',
  'fleet',
  'building',
  'facility',
  'furnit',
  'fixture',
  'generator',
  'genset',
  'dg set',
  'utility',
  'electrical',
  'transformer',
  'switchgear',
  'safety',
  'forklift',
  'crane',
  'hoist',
  'pump',
  'boiler',
  'elevator',
  'lift',
  'compressor',
  'chiller',
  'ups',
  'solar',
  'industrial',
  'office equipment',
  'cnc',
  'lathe',
  'motor',
  'turbine',
  'conveyor',
  'truck',
  'van',
  'bus',
  'car',
  'press',
  'molding',
  'welding',
  'weighbridge',
  'cctv',
  'air conditioner',
  'water treatment',
];

const ITAM_CATEGORY_KEYWORDS = [
  'laptop',
  'desktop',
  'workstation',
  'server',
  'network',
  'switch',
  'router',
  'firewall',
  'monitor',
  'display',
  'mobile',
  'tablet',
  'phone',
  'macbook',
  'computer',
  'it ',
  'it-',
  'hardware',
  'printer',
  'peripheral',
  'storage',
  'software',
  'endpoint',
];

function inferCatalogDomain(item: {
  category_name?: string;
  asset_class_name?: string;
  name?: string;
  catalog_code?: string;
}): 'ITAM' | 'EAM' {
  const haystack = `${item.category_name || ''} ${item.asset_class_name || ''} ${item.name || ''} ${item.catalog_code || ''}`.toLowerCase();
  if (EAM_CATEGORY_KEYWORDS.some((kw) => haystack.includes(kw))) return 'EAM';
  if (ITAM_CATEGORY_KEYWORDS.some((kw) => haystack.includes(kw))) return 'ITAM';
  return 'ITAM';
}

export const AssetCatalogView: React.FC<AssetCatalogViewProps> = ({
  currentUser,
  categories,
  classes,
  vendors,
  companies,
  selectedCompanyId,
  onRegisterFromCatalog,
  domain = 'ALL',
}) => {
  const [catalogItems, setCatalogItems] = useState<AssetCatalogItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<number | 'ALL'>('ALL');
  const [editingItem, setEditingItem] = useState<AssetCatalogItem | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);

  const loadCatalog = async () => {
    try {
      setLoading(true);
      const params = new URLSearchParams();
      if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
      if (domain === 'ITAM' || domain === 'EAM') params.set('asset_domain', domain);
      const qs = params.toString() ? `?${params.toString()}` : '';
      const res = await fetchJson<{ items: AssetCatalogItem[] }>(`/api/catalog${qs}`);
      setCatalogItems(res.items || []);
    } catch (err) {
      console.error('Failed to load catalog items', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadCatalog();
  }, [selectedCompanyId, domain]);

  useEffect(() => {
    setSelectedCategory('ALL');
  }, [domain]);

  const formatCurrency = (amount: number, curr = 'INR') => {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: curr,
      maximumFractionDigits: 0,
    }).format(amount);
  };

  const domainItems =
    domain === 'ALL'
      ? catalogItems
      : catalogItems.filter((item) => inferCatalogDomain(item) === domain);

  const filteredItems = domainItems.filter((item) => {
    if (selectedCategory !== 'ALL' && item.category_id !== selectedCategory) {
      return false;
    }
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const matchBasic =
        item.name.toLowerCase().includes(q) ||
        item.model.toLowerCase().includes(q) ||
        item.manufacturer.toLowerCase().includes(q) ||
        item.catalog_code.toLowerCase().includes(q) ||
        (item.notes && item.notes.toLowerCase().includes(q));

      const matchSpecs =
        item.specifications &&
        Object.entries(item.specifications).some(
          ([k, v]) => k.toLowerCase().includes(q) || String(v).toLowerCase().includes(q)
        );

      return matchBasic || matchSpecs;
    }
    return true;
  });

  const headerMeta =
    domain === 'ITAM'
      ? {
          title: 'IT Hardware Catalog',
          badge: { label: `${domainItems.length} IT Standard Models`, tone: 'blue' as const },
          description:
            'Approved corporate laptops, workstations, servers, networking gear, and IT peripherals with benchmark pricing and stock counts.',
          primaryBtn: 'bg-blue-600 hover:bg-blue-700 text-white',
          activeChip: 'bg-blue-600 text-white shadow-2xs',
        }
      : domain === 'EAM'
      ? {
          title: 'Enterprise Equipment Catalog',
          badge: { label: `${domainItems.length} Equipment Standards`, tone: 'amber' as const },
          description:
            'Approved physical plant machinery, HVAC, utility systems, vehicles, and facility equipment specifications with benchmark acquisition costs.',
          primaryBtn: 'bg-amber-600 hover:bg-amber-700 text-white',
          activeChip: 'bg-amber-600 text-white shadow-2xs',
        }
      : {
          title: 'Unified Asset Catalog',
          badge: { label: `${domainItems.length} Standardized Models`, tone: 'indigo' as const },
          description:
            'Corporate benchmark IT hardware & enterprise equipment standards with technical specification sheets and stock availability.',
          primaryBtn: 'bg-indigo-600 hover:bg-indigo-700 text-white',
          activeChip: 'bg-indigo-600 text-white shadow-2xs',
        };

  const handleDeleteItem = async (item: AssetCatalogItem) => {
    const confirmed = await appConfirm({
      title: 'Deactivate Catalog Model',
      message: `Are you sure you want to deactivate standard model "${item.name}" (${item.catalog_code})?`,
      confirmLabel: 'Deactivate Model',
      variant: 'danger',
    });
    if (!confirmed) return;
    try {
      await fetchJson(`/api/catalog/${item.id}`, { method: 'DELETE' });
      await loadCatalog();
      appToast.success(`Deactivated standard model "${item.name}".`);
    } catch (err: any) {
      appToast.error(`Deactivation failed: ${err.message}`);
    }
  };

  return (
    <div className="space-y-6">
      <InAssetPageHeader
        title={headerMeta.title}
        badge={headerMeta.badge}
        description={headerMeta.description}
        actions={
          <>
            <button
              onClick={() => {
                exportToCsv(
                  `${domain === 'ALL' ? '' : `${domain}_`}Asset_Catalog_Standards`,
                  [
                    { label: 'Catalog Code', getValue: (c) => c.catalog_code },
                    { label: 'Item Name', getValue: (c) => c.name },
                    { label: 'Category', getValue: (c) => c.category_name || '' },
                    { label: 'Asset Class', getValue: (c) => c.asset_class_name || '' },
                    { label: 'Manufacturer', getValue: (c) => c.manufacturer || '' },
                    { label: 'Model', getValue: (c) => c.model || '' },
                    { label: 'Benchmark Price (INR)', getValue: (c) => c.benchmark_cost || 0 },
                    { label: 'Currency', getValue: (c) => c.currency_code || 'INR' },
                    { label: 'Standard Useful Life (Months)', getValue: (c) => c.standard_useful_life_months || 36 },
                    { label: 'Available In-Stock', getValue: (c) => c.available_stock_count || 0 },
                    { label: 'Total Fleet Units', getValue: (c) => c.total_fleet_count || 0 },
                    { label: 'Preferred Vendor', getValue: (c) => c.preferred_vendor_name || 'Standard Procurement' },
                    {
                      label: 'Specifications',
                      getValue: (c) => {
                        if (!c.specifications) return '';
                        return Object.entries(c.specifications)
                          .map(([k, v]) => `${k}: ${v}`)
                          .join('; ');
                      },
                    },
                    { label: 'Notes', getValue: (c) => c.notes || '' },
                  ],
                  filteredItems
                );
              }}
              className="flex items-center gap-1.5 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg text-xs font-semibold shadow-2xs cursor-pointer"
              title="Download standard catalog specifications and stock as formatted CSV"
            >
              <Download className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
              <span>Export Catalog (CSV)</span>
            </button>

            {currentUser?.role_code !== 'Viewer' && (
              <button
                onClick={() => {
                  setEditingItem(null);
                  setIsModalOpen(true);
                }}
                className={`flex items-center gap-2 px-3.5 py-2 rounded-lg font-semibold text-xs shadow-xs transition cursor-pointer ${headerMeta.primaryBtn}`}
              >
                <PlusCircle className="w-4 h-4" />
                <span>Define New Standard Model</span>
              </button>
            )}
          </>
        }
      />

      {/* Filter and Search Bar */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        {/* Category Filters */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 max-w-full">
          <button
            onClick={() => setSelectedCategory('ALL')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition cursor-pointer ${
              selectedCategory === 'ALL'
                ? headerMeta.activeChip
                : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800'
            }`}
          >
            All Categories ({domainItems.length})
          </button>
          {categories
            .filter((cat) => domain === 'ALL' || isCategoryAllowedInDomain(cat, domain))
            .map((cat) => {
            const count = domainItems.filter((i) => i.category_id === cat.id).length;
            if (count === 0 && selectedCategory !== cat.id) return null;
            return (
              <button
                key={cat.id}
                onClick={() => setSelectedCategory(cat.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition cursor-pointer ${
                  selectedCategory === cat.id
                    ? headerMeta.activeChip
                    : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                {cat.name} ({count})
              </button>
            );
          })}
        </div>

        {/* Search Input */}
        <div className="relative w-full md:w-72">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
          <input
            type="text"
            placeholder="Search standard models, specs, brands..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-9 pr-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-hidden shadow-2xs"
          />
        </div>
      </div>

      {/* Catalog Grid */}
      {loading ? (
        <div className="py-20 flex items-center justify-center text-slate-400 text-xs">
          <Clock className="w-5 h-5 animate-spin mr-2 text-indigo-600 dark:text-indigo-400" />
          Loading approved hardware catalog...
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="py-16 text-center bg-white dark:bg-slate-900 rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 p-8">
          <BookOpen className="w-10 h-10 text-slate-300 mx-auto mb-3" />
          <h3 className="text-sm font-bold text-slate-800 dark:text-slate-200">No Standard Models Found</h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-sm mx-auto">
            {searchQuery
              ? 'No approved equipment matches your search filter.'
              : 'Start by creating standard catalog models to enforce procurement specs and benchmark costs.'}
          </p>
          {currentUser?.role_code !== 'Viewer' && (
            <button
              onClick={() => {
                setEditingItem(null);
                setIsModalOpen(true);
              }}
              className="mt-4 px-4 py-2 bg-indigo-600 text-white text-xs font-bold rounded-lg hover:bg-indigo-700 shadow-2xs"
            >
              Add First Standard Model
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {filteredItems.map((item) => {
            const hasStock = (item.available_stock_count ?? 0) > 0;
            const specs = item.specifications || {};
            const specEntries = Object.entries(specs);

            return (
              <div
                key={item.id}
                className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 hover:border-indigo-300 shadow-xs hover:shadow-md transition flex flex-col justify-between overflow-hidden group"
              >
                {/* Card Top */}
                <div className="p-5 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2 mb-1 flex-wrap">
                        <span className="font-mono text-[10px] font-bold px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800">
                          {item.catalog_code}
                        </span>
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-md bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300">
                          {item.category_name || 'Standard Asset'}
                        </span>
                      </div>
                      <h3 className="text-base font-bold text-slate-900 dark:text-slate-100 group-hover:text-indigo-600 transition leading-snug">
                        {item.name}
                      </h3>
                      <div className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                        {item.manufacturer} • <span className="font-mono text-slate-600 dark:text-slate-400">{item.model}</span>
                      </div>
                    </div>

                    {/* Stock Pill */}
                    <div className="shrink-0 text-right">
                      {hasStock ? (
                        <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/70 text-emerald-700 dark:text-emerald-300 text-[11px] font-bold">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                          <span>{item.available_stock_count} In Stock</span>
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-800/70 text-amber-700 dark:text-amber-300 text-[11px] font-semibold">
                          <AlertCircle className="w-3 h-3 text-amber-500" />
                          <span>0 in Stock</span>
                        </div>
                      )}
                      <div className="text-[10px] text-slate-400 mt-1">
                        Fleet Total: {item.total_fleet_count ?? 0}
                      </div>
                    </div>
                  </div>

                  {/* Benchmark & Depreciation Details */}
                  <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs">
                    <div>
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block">
                        Benchmark Acquisition
                      </span>
                      <span className="font-mono font-extrabold text-slate-900 dark:text-slate-100 text-sm">
                        {formatCurrency(item.benchmark_cost, item.currency_code)}
                      </span>
                    </div>
                    <div className="text-right">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block">
                        Standard Economic Life
                      </span>
                      <span className="font-mono font-bold text-slate-700 dark:text-slate-300">
                        {item.standard_useful_life_months} Mos ({(item.standard_useful_life_months / 12).toFixed(1)} Yrs)
                      </span>
                    </div>
                  </div>

                  {/* Specification Sheet */}
                  {specEntries.length > 0 && (
                    <div className="space-y-1.5 pt-1">
                      <div className="text-[11px] font-bold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                        <Cpu className="w-3.5 h-3.5 text-indigo-500" />
                        <span>Specification Matrix</span>
                      </div>
                      <div className="grid grid-cols-1 gap-1 text-[11px] bg-slate-50/70 dark:bg-slate-800/45 p-2.5 rounded-lg border border-slate-200/70 dark:border-slate-800">
                        {specEntries.slice(0, 4).map(([k, v]) => (
                          <div key={k} className="flex items-center justify-between gap-2">
                            <span className="text-slate-500 dark:text-slate-400 truncate max-w-[40%] font-medium">{k}:</span>
                            <span className="text-slate-800 dark:text-slate-200 font-semibold text-right truncate max-w-[60%]">
                              {String(v)}
                            </span>
                          </div>
                        ))}
                        {specEntries.length > 4 && (
                          <div className="text-[10px] text-indigo-600 dark:text-indigo-400 font-semibold pt-1">
                            +{specEntries.length - 4} more technical parameters
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Notes / Vendor */}
                  {item.preferred_vendor_name && (
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                      <Building className="w-3 h-3 text-slate-400" />
                      <span>Preferred: <strong>{item.preferred_vendor_name}</strong></span>
                    </div>
                  )}
                  {item.notes && (
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 italic line-clamp-2">
                      "{item.notes}"
                    </p>
                  )}
                </div>

                {/* Card Actions Footer */}
                <div className="p-4 bg-slate-50/80 dark:bg-slate-800/50 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    {currentUser?.role_code !== 'Viewer' && (
                      <button
                        onClick={() => {
                          setEditingItem(item);
                          setIsModalOpen(true);
                        }}
                        className="p-1.5 text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 hover:bg-white dark:hover:bg-slate-800 rounded-md transition shadow-2xs"
                        title="Edit model specs"
                      >
                        <Edit2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                    {currentUser?.role_code === 'Administrator' && (
                      <button
                        onClick={() => handleDeleteItem(item)}
                        className="p-1.5 text-slate-400 hover:text-rose-600 dark:hover:text-rose-300 hover:bg-white dark:hover:bg-slate-800 rounded-md transition shadow-2xs"
                        title="Deactivate standard model"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  {/* Quick Action: Register Asset From Catalog Model */}
                  {currentUser?.role_code !== 'Viewer' && (
                    <button
                      onClick={() => onRegisterFromCatalog(item)}
                      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition shadow-xs cursor-pointer ${headerMeta.primaryBtn}`}
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Register from Model</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Catalog Modal */}
      {isModalOpen && (
        <CatalogItemModal
          isOpen={isModalOpen}
          onClose={() => setIsModalOpen(false)}
          item={editingItem}
          categories={categories}
          classes={classes}
          vendors={vendors}
          companyId={selectedCompanyId || companies[0]?.id || 1}
          domain={domain}
          onSaved={loadCatalog}
        />
      )}
    </div>
  );
};
