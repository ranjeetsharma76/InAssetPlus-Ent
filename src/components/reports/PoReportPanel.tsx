import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Search,
  ChevronDown,
  ChevronRight,
  Clock,
  ArrowUpDown,
  Bookmark,
  BookmarkPlus,
  Trash2,
  RotateCcw,
  ChevronsUpDown,
  ChevronsDownUp,
  ChevronLeft,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { fetchJson } from '../../lib/api.ts';
import { formatCurrency } from '../../lib/currency.ts';
import { appToast } from '../ui/FeedbackProvider.tsx';

export interface PoReportFilterState {
  search: string;
  vendorId: string;
  hasPo: 'ALL' | 'WITH_PO' | 'DIRECT_ONLY';
  dateFrom: string;
  dateTo: string;
  sortBy: 'earliest_date' | 'total_acquisition_cost' | 'asset_count' | 'po_number' | 'vendor_name';
  sortDir: 'asc' | 'desc';
}

export const DEFAULT_PO_FILTERS: PoReportFilterState = {
  search: '',
  vendorId: 'ALL',
  hasPo: 'ALL',
  dateFrom: '',
  dateTo: '',
  sortBy: 'earliest_date',
  sortDir: 'desc',
};

interface SavedPoPreset {
  id: string;
  name: string;
  filters: PoReportFilterState;
}

interface PoGroupRow {
  raw_po: string;
  po_number: string;
  vendor_id: number | null;
  vendor_name: string;
  company_name: string;
  company_code: string;
  earliest_date: string | null;
  latest_date: string | null;
  asset_count: number;
  total_acquisition_cost: number;
  currency_code: string;
  category_summary?: string;
}

interface PoLineAsset {
  id: number;
  asset_number: string;
  asset_tag?: string;
  name: string;
  category_name: string;
  site_name: string;
  custodian_name?: string;
  acquisition_cost: number;
  currency_code?: string;
  status: string;
}

interface PoReportPanelProps {
  selectedCompanyId: number | null;
  asOfDate: string;
  domain: 'ITAM' | 'EAM' | 'ALL';
  currencyCode: string;
  userId?: number | null;
  refreshTrigger?: number;
  onSelectAsset: (assetId: number) => void;
  onFiltersChange: (filters: PoReportFilterState) => void;
}

export function buildPoQueryParams(
  filters: PoReportFilterState,
  opts: {
    asOfDate: string;
    companyId: number | null;
    domain: 'ITAM' | 'EAM' | 'ALL';
    page?: number;
    pageSize?: number;
    includeAssets?: boolean;
  }
): URLSearchParams {
  const qs = new URLSearchParams();
  qs.set('as_of_date', opts.asOfDate);
  if (opts.companyId) qs.set('company_id', String(opts.companyId));
  if (opts.domain === 'ITAM' || opts.domain === 'EAM') qs.set('asset_domain', opts.domain);
  if (filters.search.trim()) qs.set('search', filters.search.trim());
  if (filters.vendorId && filters.vendorId !== 'ALL') qs.set('vendor_id', filters.vendorId);
  if (filters.hasPo !== 'ALL') qs.set('has_po', filters.hasPo);
  if (filters.dateFrom) qs.set('date_from', filters.dateFrom);
  if (filters.dateTo) qs.set('date_to', filters.dateTo);
  qs.set('sort_by', filters.sortBy);
  qs.set('sort_dir', filters.sortDir);
  if (opts.page !== undefined) qs.set('page', String(opts.page));
  if (opts.pageSize !== undefined) qs.set('page_size', String(opts.pageSize));
  if (opts.includeAssets !== undefined) qs.set('include_assets', String(opts.includeAssets));
  return qs;
}

export const PoReportPanel: React.FC<PoReportPanelProps> = ({
  selectedCompanyId,
  asOfDate,
  domain,
  currencyCode,
  userId,
  refreshTrigger = 0,
  onSelectAsset,
  onFiltersChange,
}) => {
  const [filters, setFilters] = useState<PoReportFilterState>(DEFAULT_PO_FILTERS);
  const [searchInput, setSearchInput] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);

  const [loading, setLoading] = useState(false);
  const [poRows, setPoRows] = useState<PoGroupRow[]>([]);
  const [vendors, setVendors] = useState<Array<{ id: number; name: string; vendor_code?: string }>>([]);
  const [totals, setTotals] = useState({ totalPos: 0, totalAssets: 0, totalSpend: 0 });
  const [pagination, setPagination] = useState({ page: 1, pageSize: 20, totalItems: 0, totalPages: 1 });

  // Multi-expand state + lazy-loaded line items cache
  const [expandedPos, setExpandedPos] = useState<Set<string>>(new Set());
  const [itemsByPo, setItemsByPo] = useState<Record<string, PoLineAsset[]>>({});
  const [loadingPos, setLoadingPos] = useState<Set<string>>(new Set());
  const [bulkExpanding, setBulkExpanding] = useState(false);

  // Saved filter presets
  const presetStorageKey = `inasset_po_report_presets_v1_${userId ?? 'anon'}_${domain}`;
  const [savedPresets, setSavedPresets] = useState<SavedPoPreset[]>([]);
  const [showSavePresetInput, setShowSavePresetInput] = useState(false);
  const [newPresetName, setNewPresetName] = useState('');
  const searchDebounceRef = useRef<number | null>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(presetStorageKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) setSavedPresets(parsed);
      } else {
        setSavedPresets([]);
      }
    } catch {
      setSavedPresets([]);
    }
  }, [presetStorageKey]);

  const persistPresets = (next: SavedPoPreset[]) => {
    setSavedPresets(next);
    try {
      localStorage.setItem(presetStorageKey, JSON.stringify(next));
    } catch {
      // ignore storage quota issues
    }
  };

  // Sync active filters to parent ReportsView for strict export parity
  useEffect(() => {
    onFiltersChange(filters);
  }, [filters, onFiltersChange]);

  // Debounce search input -> filters.search
  useEffect(() => {
    if (searchDebounceRef.current) window.clearTimeout(searchDebounceRef.current);
    searchDebounceRef.current = window.setTimeout(() => {
      setFilters((prev) => (prev.search === searchInput ? prev : { ...prev, search: searchInput }));
      setPage(1);
    }, 250);
    return () => {
      if (searchDebounceRef.current) window.clearTimeout(searchDebounceRef.current);
    };
  }, [searchInput]);

  // Fetch paginated PO summary list from server (without heavy nested asset arrays)
  const loadPoPage = useCallback(async () => {
    try {
      setLoading(true);
      const qs = buildPoQueryParams(filters, {
        asOfDate,
        companyId: selectedCompanyId,
        domain,
        page,
        pageSize,
        includeAssets: false,
      });
      const res = await fetchJson<any>(`/api/reports/po?${qs.toString()}`);
      setPoRows(res.reports || []);
      setVendors(res.vendors || []);
      setTotals({
        totalPos: res.totalPos ?? 0,
        totalAssets: res.totalAssets ?? 0,
        totalSpend: res.totalSpend ?? 0,
      });
      setPagination(
        res.pagination || {
          page,
          pageSize,
          totalItems: (res.reports || []).length,
          totalPages: 1,
        }
      );
      // Invalidate cached line items & reset expansions when query scope changes
      setExpandedPos(new Set());
      setItemsByPo({});
    } catch (err: any) {
      appToast.error(`Failed to load PO report: ${err.message || 'Unknown error'}`);
    } finally {
      setLoading(false);
    }
  }, [filters, asOfDate, selectedCompanyId, domain, page, pageSize, refreshTrigger]);

  useEffect(() => {
    loadPoPage();
  }, [loadPoPage]);

  const fetchItemsForPos = useCallback(
    async (rawPos: string[]) => {
      const missing = rawPos.filter((po) => itemsByPo[po] === undefined);
      if (missing.length === 0) return;

      setLoadingPos((prev) => {
        const next = new Set(prev);
        missing.forEach((p) => next.add(p));
        return next;
      });
      try {
        const qs = buildPoQueryParams(filters, {
          asOfDate,
          companyId: selectedCompanyId,
          domain,
        });
        qs.set('raw_pos', missing.join('||'));
        const res = await fetchJson<{ itemsByPo: Record<string, PoLineAsset[]> }>(
          `/api/reports/po/items?${qs.toString()}`
        );
        setItemsByPo((prev) => ({ ...prev, ...(res.itemsByPo || {}) }));
      } catch (err: any) {
        appToast.error(`Failed to load PO line items: ${err.message || 'Unknown error'}`);
      } finally {
        setLoadingPos((prev) => {
          const next = new Set(prev);
          missing.forEach((p) => next.delete(p));
          return next;
        });
      }
    },
    [itemsByPo, filters, asOfDate, selectedCompanyId, domain]
  );

  const toggleExpandPo = async (rawPo: string) => {
    const currentlyOpen = expandedPos.has(rawPo);
    if (currentlyOpen) {
      setExpandedPos((prev) => {
        const next = new Set(prev);
        next.delete(rawPo);
        return next;
      });
      return;
    }
    setExpandedPos((prev) => new Set(prev).add(rawPo));
    await fetchItemsForPos([rawPo]);
  };

  const allOnPageExpanded = useMemo(
    () => poRows.length > 0 && poRows.every((p) => expandedPos.has(p.raw_po)),
    [poRows, expandedPos]
  );

  const handleBulkTogglePage = async () => {
    if (poRows.length === 0) return;
    if (allOnPageExpanded) {
      setExpandedPos(new Set());
      return;
    }
    const allRawPos = poRows.map((p) => p.raw_po);
    setExpandedPos(new Set(allRawPos));
    setBulkExpanding(true);
    try {
      await fetchItemsForPos(allRawPos);
    } finally {
      setBulkExpanding(false);
    }
  };

  const updateFilter = <K extends keyof PoReportFilterState>(key: K, value: PoReportFilterState[K]) => {
    setFilters((prev) => ({ ...prev, [key]: value }));
    setPage(1);
  };

  const hasActiveFilters =
    Boolean(filters.search.trim()) ||
    filters.vendorId !== 'ALL' ||
    filters.hasPo !== 'ALL' ||
    Boolean(filters.dateFrom) ||
    Boolean(filters.dateTo) ||
    filters.sortBy !== DEFAULT_PO_FILTERS.sortBy ||
    filters.sortDir !== DEFAULT_PO_FILTERS.sortDir;

  const handleResetFilters = () => {
    setSearchInput('');
    setFilters(DEFAULT_PO_FILTERS);
    setPage(1);
  };

  const handleSavePreset = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newPresetName.trim();
    if (!trimmed) return;
    const next: SavedPoPreset[] = [
      ...savedPresets.filter((p) => p.name.toLowerCase() !== trimmed.toLowerCase()),
      { id: `${Date.now()}`, name: trimmed, filters: { ...filters } },
    ];
    persistPresets(next);
    setNewPresetName('');
    setShowSavePresetInput(false);
    appToast.success(`Saved PO filter view "${trimmed}".`);
  };

  const applyPreset = (preset: SavedPoPreset) => {
    setSearchInput(preset.filters.search || '');
    setFilters({ ...preset.filters });
    setPage(1);
    appToast.info(`Applied view "${preset.name}".`);
  };

  const deletePreset = (id: string) => {
    persistPresets(savedPresets.filter((p) => p.id !== id));
  };

  const rangeStart = pagination.totalItems === 0 ? 0 : (pagination.page - 1) * pagination.pageSize + 1;
  const rangeEnd = Math.min(pagination.totalItems, pagination.page * pagination.pageSize);

  return (
    <div className="space-y-4">
      {/* KPI & Context Strip */}
      <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex items-center justify-between flex-wrap gap-3">
        <div>
          <h3 className="text-xs font-bold text-slate-800 dark:text-slate-200 uppercase tracking-wider">
            Purchase Order Capitalization Register
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Server-paginated PO ledger with search, vendor/date filters, saved views, and lazy line-item drilldown.
          </p>
        </div>
        <div className="flex items-center gap-4 text-xs flex-wrap">
          <div className="text-right">
            <span className="text-[10px] uppercase font-semibold text-slate-400 block">Matching POs</span>
            <span className="font-mono font-bold text-slate-900 dark:text-slate-100">{totals.totalPos}</span>
          </div>
          <div className="h-6 w-px bg-slate-200 dark:bg-slate-700" />
          <div className="text-right">
            <span className="text-[10px] uppercase font-semibold text-slate-400 block">Assets Covered</span>
            <span className="font-mono font-bold text-slate-900 dark:text-slate-100">{totals.totalAssets}</span>
          </div>
          <div className="h-6 w-px bg-slate-200 dark:bg-slate-700" />
          <div className="text-right">
            <span className="text-[10px] uppercase font-semibold text-slate-400 block">
              Filtered PO Spend ({currencyCode})
            </span>
            <span className="font-mono font-extrabold text-indigo-700 dark:text-indigo-400">
              {formatCurrency(totals.totalSpend, currencyCode)}
            </span>
          </div>
        </div>
      </div>

      {/* Filter, Search, Sort & Saved Views Toolbar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-end">
          {/* Search */}
          <div className="lg:col-span-3">
            <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
              Search PO, Vendor, or Asset
            </label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="PO #, vendor, tag, serial..."
                className="w-full pl-8 pr-7 py-1.5 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-indigo-500 text-slate-900 dark:text-slate-100"
              />
              {searchInput && (
                <button
                  type="button"
                  onClick={() => setSearchInput('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                  title="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Vendor Filter */}
          <div className="lg:col-span-2">
            <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
              Vendor
            </label>
            <select
              value={filters.vendorId}
              onChange={(e) => updateFilter('vendorId', e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-indigo-500 font-medium text-slate-800 dark:text-slate-200"
            >
              <option value="ALL">All Vendors</option>
              {vendors.map((v) => (
                <option key={v.id} value={String(v.id)}>
                  {v.name}
                </option>
              ))}
            </select>
          </div>

          {/* PO Type Filter */}
          <div className="lg:col-span-2">
            <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
              Acquisition Basis
            </label>
            <select
              value={filters.hasPo}
              onChange={(e) => updateFilter('hasPo', e.target.value as PoReportFilterState['hasPo'])}
              className="w-full px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-indigo-500 font-medium text-slate-800 dark:text-slate-200"
            >
              <option value="ALL">All Acquisitions</option>
              <option value="WITH_PO">With PO Number</option>
              <option value="DIRECT_ONLY">Direct / No PO</option>
            </select>
          </div>

          {/* Date Range */}
          <div className="lg:col-span-3 grid grid-cols-2 gap-2">
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                From Date
              </label>
              <input
                type="date"
                value={filters.dateFrom}
                onChange={(e) => updateFilter('dateFrom', e.target.value)}
                className="w-full px-2 py-1.5 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-indigo-500 font-mono text-slate-800 dark:text-slate-200"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                To Date
              </label>
              <input
                type="date"
                value={filters.dateTo}
                onChange={(e) => updateFilter('dateTo', e.target.value)}
                className="w-full px-2 py-1.5 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-indigo-500 font-mono text-slate-800 dark:text-slate-200"
              />
            </div>
          </div>

          {/* Sort Controls */}
          <div className="lg:col-span-2">
            <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
              Sort POs
            </label>
            <div className="flex items-center gap-1">
              <select
                value={filters.sortBy}
                onChange={(e) => updateFilter('sortBy', e.target.value as PoReportFilterState['sortBy'])}
                className="flex-1 min-w-0 px-2 py-1.5 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-indigo-500 font-medium text-slate-800 dark:text-slate-200"
              >
                <option value="earliest_date">PO Date</option>
                <option value="total_acquisition_cost">Total Spend</option>
                <option value="asset_count">Asset Count</option>
                <option value="po_number">PO Number</option>
                <option value="vendor_name">Vendor</option>
              </select>
              <button
                type="button"
                onClick={() => updateFilter('sortDir', filters.sortDir === 'asc' ? 'desc' : 'asc')}
                className="px-2 py-1.5 border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer flex items-center gap-1 shrink-0"
                title={`Sort direction: ${filters.sortDir === 'asc' ? 'Ascending' : 'Descending'}`}
              >
                <ArrowUpDown className="w-3.5 h-3.5" />
                <span className="uppercase text-[10px]">{filters.sortDir}</span>
              </button>
            </div>
          </div>
        </div>

        {/* Saved Presets + Bulk Expand/Collapse Bar */}
        <div className="pt-2.5 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-3 flex-wrap text-xs">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1">
              <SlidersHorizontal className="w-3.5 h-3.5 text-indigo-500" />
              Saved Views:
            </span>
            {savedPresets.length === 0 && !showSavePresetInput && (
              <span className="text-[11px] text-slate-400 italic">None saved yet</span>
            )}
            {savedPresets.map((preset) => (
              <div
                key={preset.id}
                className="inline-flex items-center gap-1 bg-indigo-50/70 dark:bg-indigo-950/40 border border-indigo-200/80 dark:border-indigo-800/70 rounded-lg pl-2.5 pr-1 py-0.5 text-[11px] font-semibold text-indigo-700 dark:text-indigo-300"
              >
                <button
                  type="button"
                  onClick={() => applyPreset(preset)}
                  className="flex items-center gap-1 hover:underline cursor-pointer"
                >
                  <Bookmark className="w-3 h-3" />
                  <span>{preset.name}</span>
                </button>
                <button
                  type="button"
                  onClick={() => deletePreset(preset.id)}
                  className="p-0.5 text-indigo-400 hover:text-rose-600 cursor-pointer"
                  title="Delete saved view"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            ))}

            {showSavePresetInput ? (
              <form onSubmit={handleSavePreset} className="inline-flex items-center gap-1">
                <input
                  type="text"
                  value={newPresetName}
                  onChange={(e) => setNewPresetName(e.target.value)}
                  placeholder="View name..."
                  autoFocus
                  className="px-2 py-1 text-[11px] border border-indigo-300 dark:border-indigo-700 rounded-lg bg-white dark:bg-slate-900 focus:outline-hidden focus:ring-2 focus:ring-indigo-500 w-36"
                />
                <button
                  type="submit"
                  className="px-2 py-1 text-[11px] font-bold bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 cursor-pointer"
                >
                  Save
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowSavePresetInput(false);
                    setNewPresetName('');
                  }}
                  className="px-1.5 py-1 text-[11px] text-slate-500 hover:text-slate-700 cursor-pointer"
                >
                  Cancel
                </button>
              </form>
            ) : (
              <button
                type="button"
                onClick={() => setShowSavePresetInput(true)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 text-[11px] font-semibold cursor-pointer"
              >
                <BookmarkPlus className="w-3.5 h-3.5 text-indigo-500" />
                <span>Save Current View</span>
              </button>
            )}

            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleResetFilters}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Reset</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleBulkTogglePage}
              disabled={loading || poRows.length === 0 || bulkExpanding}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              {allOnPageExpanded ? (
                <>
                  <ChevronsDownUp className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                  <span>Collapse All ({poRows.length})</span>
                </>
              ) : (
                <>
                  <ChevronsUpDown className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                  <span>{bulkExpanding ? 'Expanding...' : `Expand All on Page (${poRows.length})`}</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Paginated PO Cards */}
      {loading ? (
        <div className="py-16 text-center text-slate-400 text-xs bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800">
          <Clock className="w-5 h-5 animate-spin mx-auto mb-2 text-indigo-600 dark:text-indigo-400" />
          Loading PO-wise asset register...
        </div>
      ) : poRows.length === 0 ? (
        <div className="py-16 text-center bg-white dark:bg-slate-900 rounded-xl border border-dashed border-slate-200 dark:border-slate-800 text-slate-400 text-xs space-y-2">
          <div>No Purchase Orders match the active filters.</div>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={handleResetFilters}
              className="px-3 py-1.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 font-semibold cursor-pointer"
            >
              Clear All Filters
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-2.5">
          {poRows.map((po) => {
            const isExpanded = expandedPos.has(po.raw_po);
            const isItemsLoading = loadingPos.has(po.raw_po);
            const assets = itemsByPo[po.raw_po] || [];
            const rowCurrency = po.currency_code || currencyCode;

            return (
              <div
                key={po.raw_po}
                className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden transition"
              >
                <div
                  onClick={() => toggleExpandPo(po.raw_po)}
                  className="p-4 flex items-center justify-between gap-4 cursor-pointer hover:bg-slate-50/80 dark:hover:bg-slate-800/70 transition flex-wrap"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span className="text-slate-400 shrink-0">
                      {isExpanded ? (
                        <ChevronDown className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                      ) : (
                        <ChevronRight className="w-4 h-4" />
                      )}
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-mono font-bold text-slate-900 dark:text-slate-100 text-sm">
                          {po.po_number}
                        </span>
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                          {po.company_code}
                        </span>
                        {po.category_summary && (
                          <span className="text-[10px] font-medium px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 truncate max-w-[260px]">
                            {po.category_summary}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                        Vendor: <strong className="text-slate-700 dark:text-slate-300">{po.vendor_name}</strong> • Earliest Date:{' '}
                        <span className="font-mono">{po.earliest_date || 'N/A'}</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-6 shrink-0">
                    <div className="text-right">
                      <span className="text-[10px] uppercase font-semibold text-slate-400 block">
                        Assets in PO
                      </span>
                      <span className="font-mono font-bold text-slate-800 dark:text-slate-200 text-xs">
                        {po.asset_count} {po.asset_count === 1 ? 'Unit' : 'Units'}
                      </span>
                    </div>
                    <div className="text-right min-w-[125px]">
                      <span className="text-[10px] uppercase font-semibold text-slate-400 block">
                        Total PO Spend
                      </span>
                      <span className="font-mono font-extrabold text-slate-900 dark:text-slate-100 text-sm">
                        {formatCurrency(po.total_acquisition_cost, rowCurrency)}
                      </span>
                    </div>
                  </div>
                </div>

                {isExpanded && (
                  <div className="border-t border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 p-4">
                    <div className="flex items-center justify-between mb-2">
                      <div className="text-xs font-bold text-slate-700 dark:text-slate-300">
                        Line-Item Assets under {po.po_number} ({assets.length || po.asset_count})
                      </div>
                    </div>
                    {isItemsLoading ? (
                      <div className="py-6 text-center text-xs text-slate-400">
                        <Clock className="w-4 h-4 animate-spin inline mr-1.5 text-indigo-500" />
                        Loading PO assets...
                      </div>
                    ) : (
                      <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto bg-white dark:bg-slate-900">
                        <table className="w-full text-left text-xs">
                          <thead className="bg-slate-100/70 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-semibold">
                            <tr>
                              <th className="py-2 px-3">Asset Tag</th>
                              <th className="py-2 px-3">Asset Name</th>
                              <th className="py-2 px-3">Category</th>
                              <th className="py-2 px-3">Location</th>
                              <th className="py-2 px-3">Custodian</th>
                              <th className="py-2 px-3 text-right">Acquisition Cost</th>
                              <th className="py-2 px-3 text-center">Status</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                            {assets.map((a) => (
                              <tr key={a.id} className="hover:bg-slate-50 dark:hover:bg-slate-800 transition">
                                <td className="py-2 px-3 font-mono font-bold text-indigo-600 dark:text-indigo-400">
                                  <button
                                    type="button"
                                    className="cursor-pointer hover:underline text-left"
                                    onClick={() => onSelectAsset(a.id)}
                                  >
                                    {a.asset_tag || a.asset_number}
                                  </button>
                                </td>
                                <td className="py-2 px-3 font-semibold text-slate-800 dark:text-slate-200">{a.name}</td>
                                <td className="py-2 px-3 text-slate-600 dark:text-slate-400">{a.category_name}</td>
                                <td className="py-2 px-3 text-slate-600 dark:text-slate-400">{a.site_name}</td>
                                <td className="py-2 px-3 text-slate-600 dark:text-slate-400">{a.custodian_name || 'Unassigned'}</td>
                                <td className="py-2 px-3 text-right font-mono font-semibold text-slate-900 dark:text-slate-100">
                                  {formatCurrency(a.acquisition_cost, a.currency_code || rowCurrency)}
                                </td>
                                <td className="py-2 px-3 text-center">
                                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                                    {a.status}
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Server Pagination Footer */}
      {pagination.totalItems > 0 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3 flex items-center justify-between flex-wrap gap-3 text-xs">
          <div className="text-slate-600 dark:text-slate-400">
            Showing <strong className="font-mono text-slate-900 dark:text-slate-100">{rangeStart}–{rangeEnd}</strong> of{' '}
            <strong className="font-mono text-slate-900 dark:text-slate-100">{pagination.totalItems}</strong> POs
          </div>

          <div className="flex items-center gap-3 flex-wrap">
            <div className="flex items-center gap-1.5">
              <span className="text-slate-500 dark:text-slate-400">Rows:</span>
              <select
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setPage(1);
                }}
                className="px-2 py-1 border border-slate-200 dark:border-slate-700 rounded-lg bg-slate-50 dark:bg-slate-800 font-mono font-semibold text-slate-800 dark:text-slate-200"
              >
                {[10, 20, 50, 100].map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={pagination.page <= 1 || loading}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer flex items-center gap-1 font-semibold"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                <span>Prev</span>
              </button>
              <span className="px-2.5 py-1 font-mono font-bold text-slate-800 dark:text-slate-200">
                Page {pagination.page} / {pagination.totalPages}
              </span>
              <button
                type="button"
                disabled={pagination.page >= pagination.totalPages || loading}
                onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
                className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer flex items-center gap-1 font-semibold"
              >
                <span>Next</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
