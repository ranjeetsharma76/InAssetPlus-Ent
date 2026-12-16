import React, { useState, useMemo, useEffect, useRef } from 'react';
import { ColumnDefinition, InAssetColumnSettings } from './InAssetColumnSettings.tsx';
import {
  GridDensity,
  GridSavedView,
  GridBuiltInView,
  getGridStorageKeys,
  isNonEmptyFilterValue,
  formatFilterDisplayValue,
  applyGridSearchAndFilters,
  applyGridSort,
  sanitizeSavedViews,
  createSavedView,
  buildCsvString,
} from './gridEngine.ts';
import { getActiveCompanyHeader } from '../../lib/api.ts';
import { useDebouncedValue } from '../../lib/useDebouncedValue.ts';
export type { ColumnDefinition, GridDensity, GridSavedView, GridBuiltInView };
import {
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  Filter,
  X,
  Search,
  Settings,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Download,
  Upload,
  Bookmark,
  BookmarkPlus,
  Trash2,
  Check,
  Rows3,
  Rows4,
  Pin,
} from 'lucide-react';

export interface ExtendedColumnDefinition<T = any> extends ColumnDefinition<T> {
  filterType?: 'text' | 'select' | 'numberRange' | 'dateRange';
  filterOptions?: { label: string; value: string }[];
  width?: number;
  pinned?: 'left' | 'right';
}

export interface DataGridBulkAction<T = any> {
  id: string;
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  variant?: 'primary' | 'secondary' | 'danger';
  onAction: (selectedRows: T[], clearSelection: () => void) => void;
}

export interface InAssetDataGridProps<T> {
  moduleKey: string;
  data: T[];
  columns: ExtendedColumnDefinition<T>[];
  keyField?: keyof T | ((row: T) => string | number);
  defaultSortField?: string;
  defaultSortDirection?: 'asc' | 'desc';
  pageSize?: number;
  density?: GridDensity;
  userId?: number | string | null;
  companyId?: number | string | null;
  loading?: boolean;
  onRowClick?: (row: T) => void;
  getRowClassName?: (row: T) => string;
  toolbarActions?: React.ReactNode;
  exportFileName?: string;
  onImport?: () => void;
  importLabel?: string;
  importTitle?: string;
  onExportCsv?: () => void;
  searchPlaceholder?: string;
  emptyMessage?: string;
  /** Wave 7C DataGrid 2.0 optional enhancements */
  selectable?: boolean;
  bulkActions?: DataGridBulkAction<T>[];
  builtInViews?: GridBuiltInView[];
  enableSavedViews?: boolean;
  enableDensityToggle?: boolean;
  emptyAction?: React.ReactNode;
}

function readLocalJson<T>(key: string): T | null {
  if (typeof window === 'undefined') return null;
  const raw = localStorage.getItem(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function InAssetDataGrid<T extends Record<string, any>>({
  moduleKey,
  data,
  columns,
  keyField = 'id',
  defaultSortField,
  defaultSortDirection = 'asc',
  pageSize = 25,
  density: initialDensity = 'comfortable',
  userId,
  companyId,
  loading = false,
  onRowClick,
  getRowClassName,
  toolbarActions,
  exportFileName,
  onImport,
  importLabel = 'Import',
  importTitle = 'Import records from CSV',
  onExportCsv,
  searchPlaceholder = 'Quick search across visible columns...',
  emptyMessage = 'No matching records found.',
  selectable = false,
  bulkActions,
  builtInViews,
  enableSavedViews = true,
  enableDensityToggle = true,
  emptyAction,
}: InAssetDataGridProps<T>) {
  // 1. User- & Company-Isolated Preference Storage Keys
  const activeCompanyScope = companyId !== undefined ? companyId : getActiveCompanyHeader();
  const storageKeys = useMemo(
    () => getGridStorageKeys(userId, moduleKey, activeCompanyScope),
    [userId, moduleKey, activeCompanyScope]
  );

  const defaultPinnedIds = useMemo(
    () => columns.filter((c) => c.pinned === 'left').map((c) => c.id).slice(0, 3),
    [columns]
  );

  const defaultWidths = useMemo(() => {
    const initial: Record<string, number> = {};
    columns.forEach((c) => {
      if (c.width || c.minWidth) {
        initial[c.id] = c.width || c.minWidth || 140;
      }
    });
    return initial;
  }, [columns]);

  // Column Visibility
  const [visibleColumnIds, setVisibleColumnIds] = useState<string[]>(() => {
    const saved = readLocalJson<string[]>(storageKeys.visible);
    if (Array.isArray(saved) && saved.length > 0) return saved;
    return columns.filter((c) => c.defaultVisible !== false).map((c) => c.id);
  });

  // Column Order
  const [columnOrder, setColumnOrder] = useState<string[]>(() => {
    const saved = readLocalJson<string[]>(storageKeys.order);
    if (Array.isArray(saved) && saved.length > 0) return saved;
    return columns.map((c) => c.id);
  });

  // Column Widths
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>(() => {
    const saved = readLocalJson<Record<string, number>>(storageKeys.widths);
    return saved && typeof saved === 'object' ? saved : defaultWidths;
  });

  // Pinned Left Columns
  const [pinnedColumnIds, setPinnedColumnIds] = useState<string[]>(() => {
    const saved = readLocalJson<string[]>(storageKeys.pinned);
    if (Array.isArray(saved)) return saved.slice(0, 3);
    return defaultPinnedIds;
  });

  // User-selectable Density (persisted per user/module)
  const [gridDensity, setGridDensity] = useState<GridDensity>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem(storageKeys.density);
      if (saved === 'compact' || saved === 'comfortable') return saved;
    }
    return initialDensity;
  });

  // Saved Views (per user/module)
  const [savedViews, setSavedViews] = useState<GridSavedView[]>(() => {
    const validIds = new Set(columns.map((c) => c.id));
    return sanitizeSavedViews(readLocalJson<unknown>(storageKeys.savedViews), validIds);
  });
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [isViewsPopoverOpen, setIsViewsPopoverOpen] = useState(false);
  const [newViewName, setNewViewName] = useState('');
  const viewsPopoverRef = useRef<HTMLDivElement>(null);

  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  // Disable horizontal sticky column pinning on narrow mobile screens (<768px) so all columns scroll freely
  const [isTabletOrDesktop, setIsTabletOrDesktop] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
    return window.matchMedia('(min-width: 768px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 768px)');
    const sync = () => setIsTabletOrDesktop(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  // Re-sync preferences if userId/moduleKey or column schema changes
  const columnIdsSignature = useMemo(() => columns.map((c) => c.id).join('|'), [columns]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const validIds = new Set(columns.map((c) => c.id));

    const savedVis = readLocalJson<string[]>(storageKeys.visible);
    if (Array.isArray(savedVis)) {
      const valid = savedVis.filter((id) => validIds.has(id));
      setVisibleColumnIds(
        valid.length > 0
          ? valid
          : columns.filter((c) => c.defaultVisible !== false).map((c) => c.id)
      );
    } else {
      setVisibleColumnIds(columns.filter((c) => c.defaultVisible !== false).map((c) => c.id));
    }

    const savedOrd = readLocalJson<string[]>(storageKeys.order);
    if (Array.isArray(savedOrd)) {
      const valid = savedOrd.filter((id) => validIds.has(id));
      const missing = columns.map((c) => c.id).filter((id) => !valid.includes(id));
      setColumnOrder([...valid, ...missing]);
    } else {
      setColumnOrder(columns.map((c) => c.id));
    }

    const savedW = readLocalJson<Record<string, number>>(storageKeys.widths);
    setColumnWidths(savedW && typeof savedW === 'object' ? savedW : defaultWidths);

    const savedPin = readLocalJson<string[]>(storageKeys.pinned);
    if (Array.isArray(savedPin)) {
      setPinnedColumnIds(savedPin.filter((id) => validIds.has(id)).slice(0, 3));
    } else {
      setPinnedColumnIds(defaultPinnedIds);
    }

    const savedDensity = localStorage.getItem(storageKeys.density);
    if (savedDensity === 'compact' || savedDensity === 'comfortable') {
      setGridDensity(savedDensity);
    } else {
      setGridDensity(initialDensity);
    }

    setSavedViews(
      sanitizeSavedViews(readLocalJson<unknown>(storageKeys.savedViews), validIds)
    );
    setActiveViewId(null);
  }, [storageKeys, columnIdsSignature]);

  // Persist column preferences
  useEffect(() => {
    if (typeof window === 'undefined') return;
    localStorage.setItem(storageKeys.visible, JSON.stringify(visibleColumnIds));
    localStorage.setItem(storageKeys.order, JSON.stringify(columnOrder));
    localStorage.setItem(storageKeys.widths, JSON.stringify(columnWidths));
    localStorage.setItem(storageKeys.pinned, JSON.stringify(pinnedColumnIds));
    localStorage.setItem(storageKeys.density, gridDensity);
  }, [visibleColumnIds, columnOrder, columnWidths, pinnedColumnIds, gridDensity, storageKeys]);

  // Persist saved views
  useEffect(() => {
    if (typeof window === 'undefined') return;
    localStorage.setItem(storageKeys.savedViews, JSON.stringify(savedViews));
  }, [savedViews, storageKeys]);

  // Reset defaults
  const handleResetDefaults = () => {
    const defaultVis = columns.filter((c) => c.defaultVisible !== false).map((c) => c.id);
    const defaultOrd = columns.map((c) => c.id);

    setVisibleColumnIds(defaultVis);
    setColumnOrder(defaultOrd);
    setColumnWidths(defaultWidths);
    setPinnedColumnIds(defaultPinnedIds);
    setGridDensity(initialDensity);
    setActiveViewId(null);

    if (typeof window !== 'undefined') {
      localStorage.removeItem(storageKeys.visible);
      localStorage.removeItem(storageKeys.order);
      localStorage.removeItem(storageKeys.widths);
      localStorage.removeItem(storageKeys.pinned);
      localStorage.removeItem(storageKeys.density);
    }
  };

  const handleTogglePin = (colId: string) => {
    setPinnedColumnIds((prev) => {
      if (prev.includes(colId)) return prev.filter((id) => id !== colId);
      if (prev.length >= 3) return prev;
      return [...prev, colId];
    });
  };

  // 2. Global Search & Common Table Filter Panel
  const filterableColumns = useMemo(
    () => columns.filter((c) => c.id !== 'actions' && c.id !== 'action'),
    [columns]
  );

  const [globalSearch, setGlobalSearch] = useState('');
  const [columnFilters, setColumnFilters] = useState<Record<string, string>>({});
  const [isFilterPanelOpen, setIsFilterPanelOpen] = useState(false);
  const [selectedFilterColId, setSelectedFilterColId] = useState<string>(
    () => filterableColumns[0]?.id || ''
  );
  const filterPopoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!filterableColumns.some((c) => c.id === selectedFilterColId)) {
      setSelectedFilterColId(filterableColumns[0]?.id || '');
    }
  }, [filterableColumns, selectedFilterColId]);

  // Close popovers on outside click / Escape
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (filterPopoverRef.current && !filterPopoverRef.current.contains(e.target as Node)) {
        setIsFilterPanelOpen(false);
      }
      if (viewsPopoverRef.current && !viewsPopoverRef.current.contains(e.target as Node)) {
        setIsViewsPopoverOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsFilterPanelOpen(false);
        setIsViewsPopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, []);

  // 3. Sorting
  const [sortField, setSortField] = useState<string | null>(
    defaultSortField || columns[0]?.id || null
  );
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>(defaultSortDirection);

  // 4. Pagination
  const [currentPage, setCurrentPage] = useState(1);
  const [currentPageSize, setCurrentPageSize] = useState(pageSize);

  // 5. Multi-Row Selection
  const [selectedKeys, setSelectedKeys] = useState<Set<string | number>>(new Set());

  const getRowKey = (row: T, fallbackIndex: number): string | number =>
    typeof keyField === 'function' ? keyField(row) : (row[keyField] ?? fallbackIndex);

  // Prune stale selected keys when dataset updates
  useEffect(() => {
    if (!selectable || selectedKeys.size === 0) return;
    const validKeys = new Set(data.map((row, idx) => getRowKey(row, idx)));
    let changed = false;
    const next = new Set<string | number>();
    selectedKeys.forEach((k) => {
      if (validKeys.has(k)) next.add(k);
      else changed = true;
    });
    if (changed) setSelectedKeys(next);
  }, [data, selectable]);

  const handleSort = (fieldId: string) => {
    if (sortField === fieldId) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(fieldId);
      setSortDir('asc');
    }
  };

  const handleSetColumnFilter = (colId: string, value: string) => {
    setColumnFilters((prev) => {
      if (!value) {
        const next = { ...prev };
        delete next[colId];
        return next;
      }
      return { ...prev, [colId]: value };
    });
    setActiveViewId(null);
    setCurrentPage(1);
  };

  const clearColumnFilter = (colId: string) => {
    setColumnFilters((prev) => {
      const next = { ...prev };
      delete next[colId];
      return next;
    });
    setActiveViewId(null);
    setCurrentPage(1);
  };

  const clearAllFilters = () => {
    setColumnFilters({});
    setGlobalSearch('');
    setActiveViewId(null);
    setCurrentPage(1);
    setIsFilterPanelOpen(false);
  };

  // Apply Saved or Built-In View
  const allViews = useMemo<GridSavedView[]>(() => {
    const presets: GridSavedView[] = (builtInViews || []).map((v) => ({
      ...v,
      isBuiltIn: true,
    }));
    return [...presets, ...savedViews];
  }, [builtInViews, savedViews]);

  const activeView = useMemo(
    () => allViews.find((v) => v.id === activeViewId) || null,
    [allViews, activeViewId]
  );

  const handleApplyView = (view: GridSavedView | null) => {
    if (!view) {
      setColumnFilters({});
      setGlobalSearch('');
      setSortField(defaultSortField || columns[0]?.id || null);
      setSortDir(defaultSortDirection);
      setActiveViewId(null);
      setCurrentPage(1);
      setIsViewsPopoverOpen(false);
      return;
    }
    setGlobalSearch(view.globalSearch || '');
    setColumnFilters({ ...(view.columnFilters || {}) });
    if (view.sortField !== undefined) {
      setSortField(view.sortField);
    }
    if (view.sortDirection) {
      setSortDir(view.sortDirection);
    }
    if (view.visibleColumnIds && view.visibleColumnIds.length > 0) {
      setVisibleColumnIds(view.visibleColumnIds);
    }
    if (view.columnOrder && view.columnOrder.length > 0) {
      const missing = columns.map((c) => c.id).filter((id) => !view.columnOrder!.includes(id));
      setColumnOrder([...view.columnOrder, ...missing]);
    }
    if (view.pinnedColumnIds) {
      setPinnedColumnIds(view.pinnedColumnIds.slice(0, 3));
    }
    if (view.density) {
      setGridDensity(view.density);
    }
    setActiveViewId(view.id);
    setCurrentPage(1);
    setIsViewsPopoverOpen(false);
  };

  const handleSaveCurrentView = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newViewName.trim()) return;
    const created = createSavedView(newViewName, {
      globalSearch,
      columnFilters,
      sortField,
      sortDirection: sortDir,
      visibleColumnIds,
      columnOrder,
      pinnedColumnIds,
      density: gridDensity,
    });
    setSavedViews((prev) => [created, ...prev].slice(0, 25));
    setActiveViewId(created.id);
    setNewViewName('');
  };

  const handleDeleteSavedView = (viewId: string) => {
    setSavedViews((prev) => prev.filter((v) => v.id !== viewId));
    if (activeViewId === viewId) setActiveViewId(null);
  };

  const activeFilterEntries = useMemo(
    () => Object.entries(columnFilters).filter(([, v]) => isNonEmptyFilterValue(v)),
    [columnFilters]
  );
  const activeFilterCount = activeFilterEntries.length;

  const getSelectOptionsForColumn = (colDef?: ExtendedColumnDefinition<T>) => {
    if (!colDef) return [];
    if (colDef.filterOptions && colDef.filterOptions.length > 0) {
      return colDef.filterOptions;
    }
    const uniqueVals = new Set<string>();
    data.forEach((row) => {
      const rawVal = colDef.accessor ? colDef.accessor(row) : row[colDef.id];
      if (rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== '') {
        uniqueVals.add(String(rawVal).trim());
      }
    });
    return Array.from(uniqueVals)
      .sort((a, b) => a.localeCompare(b))
      .map((val) => ({ label: val, value: val }));
  };

  // 6. Column Resizing Handler
  const resizingRef = useRef<{
    colId: string;
    startX: number;
    startWidth: number;
  } | null>(null);

  const startResizing = (colId: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const currentW = columnWidths[colId] || 140;
    resizingRef.current = {
      colId,
      startX: e.clientX,
      startWidth: currentW,
    };

    const handleMouseMove = (moveEvent: MouseEvent) => {
      if (!resizingRef.current) return;
      const delta = moveEvent.clientX - resizingRef.current.startX;
      const newWidth = Math.max(80, Math.min(520, resizingRef.current.startWidth + delta));
      setColumnWidths((prev) => ({
        ...prev,
        [resizingRef.current!.colId]: newWidth,
      }));
    };

    const handleMouseUp = () => {
      resizingRef.current = null;
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
  };

  // Ordered visible columns — pinned left first, regular middle, pinned right last
  const activeColumns = useMemo(() => {
    const visible = columnOrder
      .filter((id) => visibleColumnIds.includes(id))
      .map((id) => columns.find((c) => c.id === id))
      .filter(Boolean) as ExtendedColumnDefinition<T>[];

    const rightPinnedSet = new Set(visible.filter((c) => c.pinned === 'right').map((c) => c.id));
    const pinnedLeftSet = new Set(pinnedColumnIds.filter((id) => !rightPinnedSet.has(id)));
    const pinnedCols = visible.filter((c) => pinnedLeftSet.has(c.id));
    const rightPinnedCols = visible.filter((c) => rightPinnedSet.has(c.id));
    const regularCols = visible.filter(
      (c) => !pinnedLeftSet.has(c.id) && !rightPinnedSet.has(c.id)
    );
    return [...pinnedCols, ...regularCols, ...rightPinnedCols];
  }, [columnOrder, visibleColumnIds, pinnedColumnIds, columns]);

  // Compute sticky left & right offsets for pinned columns (active at >=768px tablet/desktop)
  const stickyMeta = useMemo(() => {
    if (!isTabletOrDesktop) {
      return {
        leftOffsets: {} as Record<string, number>,
        lastPinnedId: null as string | null,
        rightOffsets: {} as Record<string, number>,
        firstRightPinnedId: null as string | null,
      };
    }
    const rightPinnedSet = new Set(
      activeColumns.filter((c) => c.pinned === 'right').map((c) => c.id)
    );
    const pinnedSet = new Set(pinnedColumnIds.filter((id) => !rightPinnedSet.has(id)));
    const leftOffsets: Record<string, number> = {};
    let runningLeft = selectable ? 40 : 0;
    let lastPinnedId: string | null = null;

    activeColumns.forEach((col) => {
      if (pinnedSet.has(col.id)) {
        leftOffsets[col.id] = runningLeft;
        const w = columnWidths[col.id] || col.width || col.minWidth || 140;
        runningLeft += w;
        lastPinnedId = col.id;
      }
    });

    const rightOffsets: Record<string, number> = {};
    let runningRight = 0;
    let firstRightPinnedId: string | null = null;
    for (let i = activeColumns.length - 1; i >= 0; i--) {
      const col = activeColumns[i];
      if (rightPinnedSet.has(col.id)) {
        rightOffsets[col.id] = runningRight;
        const w = columnWidths[col.id] || col.width || col.minWidth || 140;
        runningRight += w;
        firstRightPinnedId = col.id;
      }
    }

    return { leftOffsets, lastPinnedId, rightOffsets, firstRightPinnedId };
  }, [isTabletOrDesktop, activeColumns, pinnedColumnIds, columnWidths, selectable]);

  const debouncedGlobalSearch = useDebouncedValue(globalSearch, 300);
  const effectiveGlobalSearch = globalSearch === '' ? '' : debouncedGlobalSearch;

  // 7. Data Filtering, Search & Sorting via pure gridEngine
  const processedData = useMemo(() => {
    const filtered = applyGridSearchAndFilters(
      data,
      columns,
      activeColumns,
      effectiveGlobalSearch,
      columnFilters
    );
    return applyGridSort(filtered, columns, sortField, sortDir);
  }, [data, columns, activeColumns, effectiveGlobalSearch, columnFilters, sortField, sortDir]);

  // Pagination calculation
  const totalRows = processedData.length;
  const totalPages = Math.max(1, Math.ceil(totalRows / currentPageSize));
  const safePage = Math.min(currentPage, totalPages);
  const startIndex = (safePage - 1) * currentPageSize;
  const paginatedData = processedData.slice(startIndex, startIndex + currentPageSize);

  useEffect(() => {
    if (currentPage > totalPages) setCurrentPage(totalPages);
  }, [currentPage, totalPages]);

  // Selection helpers
  const pageKeys = useMemo(
    () => paginatedData.map((row, idx) => getRowKey(row, startIndex + idx)),
    [paginatedData, startIndex]
  );

  const allOnPageSelected =
    selectable &&
    pageKeys.length > 0 &&
    pageKeys.every((k) => selectedKeys.has(k));

  const someOnPageSelected =
    selectable &&
    !allOnPageSelected &&
    pageKeys.some((k) => selectedKeys.has(k));

  const selectedRows = useMemo(() => {
    if (!selectable || selectedKeys.size === 0) return [];
    return processedData.filter((row, idx) => selectedKeys.has(getRowKey(row, idx)));
  }, [selectable, selectedKeys, processedData]);

  const toggleRowSelection = (key: string | number) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const togglePageSelection = () => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (allOnPageSelected) {
        pageKeys.forEach((k) => next.delete(k));
      } else {
        pageKeys.forEach((k) => next.add(k));
      }
      return next;
    });
  };

  const selectAllFiltered = () => {
    setSelectedKeys(new Set(processedData.map((row, idx) => getRowKey(row, idx))));
  };

  const clearSelection = () => setSelectedKeys(new Set());

  const handleExportSelectedCsv = () => {
    if (selectedRows.length === 0) return;
    const csvContent = buildCsvString(activeColumns, selectedRows);
    const blob = new Blob([`\uFEFF${csvContent}`], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const baseName = exportFileName || `${moduleKey}_selected`;
    link.download = `${baseName}_${selectedRows.length}_rows.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // Density classes
  const cellPaddingClass = gridDensity === 'compact' ? 'py-1.5 px-3' : 'py-2.5 px-3';
  const skeletonRowHeight = gridDensity === 'compact' ? 'h-8' : 'h-11';
  const totalColSpan = activeColumns.length + (selectable ? 1 : 0);

  const hasActiveSearchOrFilters =
    Boolean(globalSearch.trim()) || activeFilterCount > 0;

  return (
    <div className="ap-surface rounded-lg border overflow-hidden flex flex-col">
      {/* 1. Enterprise Toolbar */}
      <div className="ap-table-toolbar px-3 sm:px-3.5 py-1.5 ap-surface-subtle border-b ap-divider flex items-center justify-between gap-2.5 flex-wrap">
        {/* Left: Quick Search Box */}
        <div className="relative w-full sm:w-auto sm:min-w-[240px] flex-1 max-w-md min-w-0">
          <Search className="w-3.5 h-3.5 ap-text-subtle absolute left-2.5 top-2.5 pointer-events-none" />
          <input
            type="text"
            value={globalSearch}
            onChange={(e) => {
              setGlobalSearch(e.target.value);
              setCurrentPage(1);
            }}
            placeholder={searchPlaceholder}
            aria-label="Quick search grid records"
            className="ap-input w-full h-8 pl-8 pr-7 rounded-md text-xs font-medium"
          />
          {globalSearch && (
            <button
              type="button"
              onClick={() => {
                setGlobalSearch('');
                setCurrentPage(1);
              }}
              aria-label="Clear search"
              className="absolute right-2 top-2 ap-text-subtle hover:text-[var(--ap-text)] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Right Controls: Custom Actions + Saved Views + Density + Filters + Columns + Import + Export */}
        <div className="flex items-center gap-1.5 flex-wrap ml-auto">
          {toolbarActions}

          {/* Saved Views Popover */}
          {enableSavedViews && (
            <div className="relative" ref={viewsPopoverRef}>
              <button
                type="button"
                onClick={() => setIsViewsPopoverOpen((prev) => !prev)}
                style={
                  activeView
                    ? {
                        backgroundColor: 'var(--ap-primary-soft)',
                        color: 'var(--ap-primary)',
                        borderColor: 'var(--ap-primary)',
                      }
                    : undefined
                }
                className={`h-8 px-2.5 rounded-md text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                  activeView ? 'border' : 'ap-btn-secondary'
                }`}
                title="Switch or save grid views"
              >
                <Bookmark className="w-3.5 h-3.5 shrink-0" />
                <span className="max-w-[120px] truncate hidden sm:inline">
                  {activeView ? activeView.name : 'Views'}
                </span>
                {allViews.length > 0 && !activeView && (
                  <span className="text-[10px] font-mono tabular-nums opacity-75">
                    ({allViews.length})
                  </span>
                )}
              </button>

              {isViewsPopoverOpen && (
                <div className="absolute right-0 top-full mt-1.5 z-50 w-72 sm:w-80 max-w-[calc(100vw-2rem)] ap-surface-elevated rounded-lg shadow-xl border p-3 text-left">
                  <div className="flex items-center justify-between pb-2 mb-2 border-b ap-divider">
                    <span className="text-xs font-semibold ap-text flex items-center gap-1.5">
                      <Bookmark className="w-3.5 h-3.5" style={{ color: 'var(--ap-primary)' }} />
                      <span>Saved Views</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setIsViewsPopoverOpen(false)}
                      aria-label="Close views menu"
                      className="p-0.5 rounded ap-btn-ghost cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {/* Default Unfiltered Option */}
                  <div className="space-y-1 max-h-56 overflow-y-auto pr-0.5">
                    <button
                      type="button"
                      onClick={() => handleApplyView(null)}
                      className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-md text-xs hover:bg-[var(--ap-surface-hover)] transition-colors cursor-pointer text-left"
                    >
                      <span className="font-medium ap-text truncate">Default View (All Rows)</span>
                      {!activeViewId && (
                        <Check className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--ap-primary)' }} />
                      )}
                    </button>

                    {/* Built-in Presets */}
                    {builtInViews && builtInViews.length > 0 && (
                      <div className="pt-1.5">
                        <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider ap-text-subtle">
                          Enterprise Presets
                        </div>
                        {builtInViews.map((view) => {
                          const isCurrent = activeViewId === view.id;
                          return (
                            <button
                              key={view.id}
                              type="button"
                              onClick={() => handleApplyView({ ...view, isBuiltIn: true })}
                              className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-md text-xs hover:bg-[var(--ap-surface-hover)] transition-colors cursor-pointer text-left"
                            >
                              <div className="min-w-0">
                                <div className="font-medium ap-text truncate">{view.name}</div>
                                {view.description && (
                                  <div className="text-[11px] ap-text-subtle truncate">
                                    {view.description}
                                  </div>
                                )}
                              </div>
                              {isCurrent && (
                                <Check
                                  className="w-3.5 h-3.5 shrink-0"
                                  style={{ color: 'var(--ap-primary)' }}
                                />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {/* Personal Saved Views */}
                    {savedViews.length > 0 && (
                      <div className="pt-1.5">
                        <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider ap-text-subtle">
                          My Saved Views
                        </div>
                        {savedViews.map((view) => {
                          const isCurrent = activeViewId === view.id;
                          return (
                            <div
                              key={view.id}
                              className="flex items-center justify-between gap-1 px-2 py-1 rounded-md hover:bg-[var(--ap-surface-hover)] transition-colors"
                            >
                              <button
                                type="button"
                                onClick={() => handleApplyView(view)}
                                className="flex-1 min-w-0 text-left text-xs font-medium ap-text truncate cursor-pointer py-0.5 flex items-center gap-1.5"
                              >
                                <span className="truncate">{view.name}</span>
                                {isCurrent && (
                                  <Check
                                    className="w-3.5 h-3.5 shrink-0"
                                    style={{ color: 'var(--ap-primary)' }}
                                  />
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteSavedView(view.id)}
                                title={`Delete view "${view.name}"`}
                                aria-label={`Delete view ${view.name}`}
                                className="p-1 rounded ap-btn-ghost hover:text-[var(--ap-danger-text)] cursor-pointer shrink-0"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Save Current View Form */}
                  <form
                    onSubmit={handleSaveCurrentView}
                    className="mt-2.5 pt-2.5 border-t ap-divider flex items-center gap-1.5"
                  >
                    <input
                      type="text"
                      value={newViewName}
                      onChange={(e) => setNewViewName(e.target.value)}
                      placeholder="Save current filters & layout..."
                      aria-label="New saved view name"
                      maxLength={60}
                      className="ap-input flex-1 h-7 px-2 rounded text-xs"
                    />
                    <button
                      type="submit"
                      disabled={!newViewName.trim()}
                      className="ap-btn-primary h-7 px-2 rounded text-xs font-semibold inline-flex items-center gap-1 disabled:opacity-40 cursor-pointer shrink-0"
                    >
                      <BookmarkPlus className="w-3.5 h-3.5" />
                      <span>Save</span>
                    </button>
                  </form>
                </div>
              )}
            </div>
          )}

          {/* Density Toggle */}
          {enableDensityToggle && (
            <button
              type="button"
              onClick={() =>
                setGridDensity((prev) => (prev === 'compact' ? 'comfortable' : 'compact'))
              }
              className="ap-btn-secondary h-8 px-2 rounded-md text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              title={
                gridDensity === 'compact'
                  ? 'Density: Compact (click for Comfortable)'
                  : 'Density: Comfortable (click for Compact)'
              }
              aria-label="Toggle row density"
            >
              {gridDensity === 'compact' ? (
                <Rows4 className="w-3.5 h-3.5" />
              ) : (
                <Rows3 className="w-3.5 h-3.5" />
              )}
              <span className="hidden lg:inline">
                {gridDensity === 'compact' ? 'Compact' : 'Comfortable'}
              </span>
            </button>
          )}

          {/* Common Table Filter Funnel Button */}
          {filterableColumns.length > 0 && (
            <div className="relative" ref={filterPopoverRef}>
              <button
                type="button"
                onClick={() => setIsFilterPanelOpen((prev) => !prev)}
                style={
                  activeFilterCount > 0 || isFilterPanelOpen
                    ? {
                        backgroundColor: 'var(--ap-primary-soft)',
                        color: 'var(--ap-primary)',
                        borderColor: 'var(--ap-primary)',
                      }
                    : undefined
                }
                className={`h-8 px-2.5 rounded-md text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                  activeFilterCount > 0 || isFilterPanelOpen
                    ? 'border'
                    : 'ap-btn-secondary'
                }`}
                title="Filter table columns"
              >
                <Filter className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden sm:inline">Filters</span>
                {activeFilterCount > 0 && (
                  <span
                    style={{
                      backgroundColor: 'var(--ap-primary)',
                      color: 'var(--ap-primary-fg)',
                    }}
                    className="px-1.5 py-0.5 rounded text-[10px] font-bold font-mono tabular-nums leading-none"
                  >
                    {activeFilterCount}
                  </span>
                )}
              </button>

              {/* Unified Common Filter Popover */}
              {isFilterPanelOpen && (
                <div className="absolute right-0 top-full mt-1.5 z-50 w-80 sm:w-96 max-w-[calc(100vw-2rem)] ap-surface-elevated rounded-lg shadow-xl border p-3.5 text-left">
                  <div className="flex items-center justify-between border-b ap-divider pb-2.5 mb-3">
                    <span className="font-semibold text-xs ap-text flex items-center gap-1.5">
                      <Filter className="w-3.5 h-3.5" style={{ color: 'var(--ap-primary)' }} />
                      <span>Filter Table Data</span>
                      {activeFilterCount > 0 && (
                        <span className="text-[11px] font-mono tabular-nums ap-text-muted">
                          ({activeFilterCount} active)
                        </span>
                      )}
                    </span>
                    <div className="flex items-center gap-2">
                      {activeFilterCount > 0 && (
                        <button
                          type="button"
                          onClick={clearAllFilters}
                          style={{ color: 'var(--ap-danger-text)' }}
                          className="text-[11px] font-semibold hover:underline cursor-pointer"
                        >
                          Clear All
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setIsFilterPanelOpen(false)}
                        aria-label="Close filters"
                        className="p-0.5 rounded ap-btn-ghost cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Column Selector & Dynamic Filter Control */}
                  {(() => {
                    const activeCol =
                      filterableColumns.find((c) => c.id === selectedFilterColId) ||
                      filterableColumns[0];
                    if (!activeCol) return null;
                    const currentVal = columnFilters[activeCol.id] || '';
                    const selectOpts =
                      activeCol.filterType === 'select'
                        ? getSelectOptionsForColumn(activeCol)
                        : [];

                    return (
                      <div className="space-y-2.5">
                        <div>
                          <label className="block text-[10px] font-semibold uppercase tracking-wider ap-text-subtle mb-1">
                            Column
                          </label>
                          <select
                            value={activeCol.id}
                            onChange={(e) => setSelectedFilterColId(e.target.value)}
                            className="ap-input w-full h-8 px-2.5 rounded-md text-xs font-medium"
                          >
                            {filterableColumns.map((col) => {
                              const isActive = isNonEmptyFilterValue(columnFilters[col.id]);
                              return (
                                <option key={col.id} value={col.id}>
                                  {col.label}
                                  {isActive ? ' (Filtered)' : ''}
                                </option>
                              );
                            })}
                          </select>
                        </div>

                        <div>
                          <label className="block text-[10px] font-semibold uppercase tracking-wider ap-text-subtle mb-1">
                            Condition — {activeCol.label}
                          </label>
                          {activeCol.filterType === 'select' ? (
                            <select
                              value={currentVal.includes('|') ? '' : currentVal}
                              onChange={(e) => handleSetColumnFilter(activeCol.id, e.target.value)}
                              className="ap-input w-full h-8 px-2.5 rounded-md text-xs font-medium"
                            >
                              <option value="">All {activeCol.label}</option>
                              {selectOpts.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          ) : activeCol.filterType === 'numberRange' ? (
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[10px] font-medium ap-text-subtle mb-1">
                                  Min
                                </label>
                                <input
                                  type="number"
                                  value={(currentVal || '~').split('~')[0] || ''}
                                  onChange={(e) => {
                                    const maxPart = (currentVal || '~').split('~')[1] || '';
                                    const next =
                                      e.target.value || maxPart
                                        ? `${e.target.value}~${maxPart}`
                                        : '';
                                    handleSetColumnFilter(activeCol.id, next);
                                  }}
                                  placeholder="0"
                                  className="ap-input w-full h-8 px-2 rounded-md text-xs font-mono tabular-nums"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-medium ap-text-subtle mb-1">
                                  Max
                                </label>
                                <input
                                  type="number"
                                  value={(currentVal || '~').split('~')[1] || ''}
                                  onChange={(e) => {
                                    const minPart = (currentVal || '~').split('~')[0] || '';
                                    const next =
                                      minPart || e.target.value
                                        ? `${minPart}~${e.target.value}`
                                        : '';
                                    handleSetColumnFilter(activeCol.id, next);
                                  }}
                                  placeholder="Any"
                                  className="ap-input w-full h-8 px-2 rounded-md text-xs font-mono tabular-nums"
                                />
                              </div>
                            </div>
                          ) : activeCol.filterType === 'dateRange' ? (
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[10px] font-medium ap-text-subtle mb-1">
                                  From Date
                                </label>
                                <input
                                  type="date"
                                  value={(currentVal || '~').split('~')[0] || ''}
                                  onChange={(e) => {
                                    const toPart = (currentVal || '~').split('~')[1] || '';
                                    const next =
                                      e.target.value || toPart
                                        ? `${e.target.value}~${toPart}`
                                        : '';
                                    handleSetColumnFilter(activeCol.id, next);
                                  }}
                                  className="ap-input w-full h-8 px-2 rounded-md text-xs font-mono tabular-nums"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-medium ap-text-subtle mb-1">
                                  To Date
                                </label>
                                <input
                                  type="date"
                                  value={(currentVal || '~').split('~')[1] || ''}
                                  onChange={(e) => {
                                    const fromPart = (currentVal || '~').split('~')[0] || '';
                                    const next =
                                      fromPart || e.target.value
                                        ? `${fromPart}~${e.target.value}`
                                        : '';
                                    handleSetColumnFilter(activeCol.id, next);
                                  }}
                                  className="ap-input w-full h-8 px-2 rounded-md text-xs font-mono tabular-nums"
                                />
                              </div>
                            </div>
                          ) : (
                            <div className="relative">
                              <Search className="w-3.5 h-3.5 ap-text-subtle absolute left-2.5 top-2.5 pointer-events-none" />
                              <input
                                type="text"
                                value={currentVal}
                                onChange={(e) => handleSetColumnFilter(activeCol.id, e.target.value)}
                                placeholder={`Contains in ${activeCol.label}...`}
                                className="ap-input w-full h-8 pl-8 pr-2 rounded-md text-xs"
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })()}

                  <div className="flex items-center justify-between pt-2.5 mt-3 border-t ap-divider text-[11px]">
                    <button
                      type="button"
                      onClick={() => clearColumnFilter(selectedFilterColId)}
                      disabled={!columnFilters[selectedFilterColId]}
                      className="ap-text-muted hover:text-[var(--ap-danger-text)] disabled:opacity-40 font-semibold cursor-pointer"
                    >
                      Clear Selected
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsFilterPanelOpen(false)}
                      className="ap-btn-primary px-3 py-1 rounded text-xs font-semibold cursor-pointer"
                    >
                      Done
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Column Settings Button */}
          <button
            type="button"
            onClick={() => setIsSettingsOpen(true)}
            className="ap-btn-secondary h-8 px-2.5 rounded-md text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            title="Customise column order, visibility & pinning"
          >
            <Settings className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden sm:inline">Columns</span>
          </button>

          {/* Import Action */}
          {onImport && (
            <button
              type="button"
              onClick={onImport}
              className="ap-btn-secondary h-8 px-2.5 rounded-md text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              title={importTitle}
            >
              <Upload className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--ap-primary)' }} />
              <span>{importLabel}</span>
            </button>
          )}

          {/* Export Action */}
          {onExportCsv && (
            <button
              type="button"
              onClick={onExportCsv}
              className="ap-btn-secondary h-8 px-2.5 rounded-md text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              title="Export grid data as CSV"
            >
              <Download
                className="w-3.5 h-3.5 shrink-0"
                style={{ color: 'var(--ap-success-text)' }}
              />
              <span className="hidden sm:inline">Export</span>
            </button>
          )}
        </div>
      </div>

      {/* 1B. Inline Active Filter Summary Strip */}
      {hasActiveSearchOrFilters && (
        <div className="px-3.5 py-2 border-b ap-divider ap-surface flex items-center justify-between gap-2 flex-wrap text-xs">
          <div className="flex items-center gap-1.5 flex-wrap min-w-0">
            <span className="text-[11px] font-semibold ap-text-subtle mr-1">
              Active filters:
            </span>

            {globalSearch.trim() && (
              <span
                style={{
                  backgroundColor: 'var(--ap-primary-soft)',
                  color: 'var(--ap-primary)',
                  borderColor: 'var(--ap-border)',
                }}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-medium"
              >
                <span>Search:</span>
                <span className="font-mono font-semibold">"{globalSearch.trim()}"</span>
                <button
                  type="button"
                  onClick={() => {
                    setGlobalSearch('');
                    setCurrentPage(1);
                  }}
                  aria-label="Remove search filter"
                  className="ml-0.5 hover:opacity-75 cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            )}

            {activeFilterEntries.map(([colId, filterVal]) => {
              const colDef = columns.find((c) => c.id === colId);
              const label = colDef?.label || colId;
              return (
                <span
                  key={colId}
                  style={{
                    backgroundColor: 'var(--ap-primary-soft)',
                    color: 'var(--ap-primary)',
                    borderColor: 'var(--ap-border)',
                  }}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-medium"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedFilterColId(colId);
                      setIsFilterPanelOpen(true);
                    }}
                    className="hover:underline cursor-pointer"
                    title={`Edit ${label} filter`}
                  >
                    <span>{label}:</span>{' '}
                    <span className="font-mono font-semibold">
                      {formatFilterDisplayValue(filterVal)}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => clearColumnFilter(colId)}
                    aria-label={`Remove ${label} filter`}
                    className="ml-0.5 hover:opacity-75 cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              );
            })}
          </div>

          <div className="flex items-center gap-3 shrink-0 ml-auto">
            <span className="text-[11px] ap-text-subtle font-mono tabular-nums">
              {totalRows} of {data.length} shown
            </span>
            <button
              type="button"
              onClick={clearAllFilters}
              style={{ color: 'var(--ap-danger-text)' }}
              className="text-[11px] font-semibold hover:underline cursor-pointer"
            >
              Reset all
            </button>
          </div>
        </div>
      )}

      {/* 1C. Contextual Bulk Action Bar (appears when rows are checked) */}
      {selectable && selectedKeys.size > 0 && (
        <div
          style={{
            backgroundColor: 'var(--ap-primary-soft)',
            borderColor: 'var(--ap-border)',
          }}
          className="px-3.5 py-2 border-b flex items-center justify-between gap-2 flex-wrap text-xs"
        >
          <div className="flex items-center gap-2.5 flex-wrap">
            <span
              style={{ color: 'var(--ap-primary)' }}
              className="font-semibold tabular-nums"
            >
              {selectedRows.length} row{selectedRows.length === 1 ? '' : 's'} selected
            </span>
            {selectedRows.length < totalRows && (
              <button
                type="button"
                onClick={selectAllFiltered}
                style={{ color: 'var(--ap-primary)' }}
                className="text-[11px] font-semibold underline cursor-pointer"
              >
                Select all {totalRows} matching
              </button>
            )}
            <button
              type="button"
              onClick={clearSelection}
              className="text-[11px] font-medium ap-text-muted hover:text-[var(--ap-text)] cursor-pointer"
            >
              Clear selection
            </button>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            {bulkActions?.map((action) => {
              const Icon = action.icon;
              const btnClass =
                action.variant === 'primary'
                  ? 'ap-btn-primary'
                  : action.variant === 'danger'
                  ? 'ap-btn-danger'
                  : 'ap-btn-secondary';
              return (
                <button
                  key={action.id}
                  type="button"
                  onClick={() => action.onAction(selectedRows, clearSelection)}
                  className={`${btnClass} h-7 px-2.5 rounded text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer`}
                >
                  {Icon && <Icon className="w-3.5 h-3.5 shrink-0" />}
                  <span>{action.label}</span>
                </button>
              );
            })}
            <button
              type="button"
              onClick={handleExportSelectedCsv}
              className="ap-btn-secondary h-7 px-2.5 rounded text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 shrink-0" />
              <span>Export Selected CSV</span>
            </button>
          </div>
        </div>
      )}

      {/* 2. Responsive Table Container */}
      <div className="ap-scroll-x w-full relative ap-table-scroll">
        {loading && paginatedData.length > 0 && (
          <div
            aria-hidden="true"
            className="sticky left-0 top-0 z-40 h-0.5 w-full overflow-hidden bg-[var(--ap-border)]"
          >
            <div className="h-full w-1/3 bg-[var(--ap-primary)] animate-pulse" />
          </div>
        )}
        <table className="w-full text-left border-collapse text-xs" aria-busy={loading}>
          <thead className="sticky top-0 z-20 select-none">
            <tr>
              {selectable && (
                <th
                  scope="col"
                  style={isTabletOrDesktop ? { left: 0, width: '40px', minWidth: '40px' } : { width: '40px', minWidth: '40px' }}
                  className={`ap-table-head py-2 px-3 text-center border-b ap-divider ${
                    isTabletOrDesktop ? 'sticky z-30' : ''
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={allOnPageSelected}
                    ref={(el) => {
                      if (el) el.indeterminate = someOnPageSelected;
                    }}
                    onChange={togglePageSelection}
                    aria-label="Select all rows on current page"
                    style={{ accentColor: 'var(--ap-primary)' }}
                    className="w-3.5 h-3.5 rounded cursor-pointer align-middle"
                  />
                </th>
              )}

              {activeColumns.map((col) => {
                const isSorted = sortField === col.id;
                const isLeftPinned = stickyMeta.leftOffsets[col.id] !== undefined;
                const isRightPinned = stickyMeta.rightOffsets[col.id] !== undefined;
                const isPinned = isLeftPinned || isRightPinned;
                const isLastPinned = stickyMeta.lastPinnedId === col.id;
                const isFirstRightPinned = stickyMeta.firstRightPinnedId === col.id;
                const widthStyle = columnWidths[col.id]
                  ? `${columnWidths[col.id]}px`
                  : col.width
                  ? `${col.width}px`
                  : undefined;

                const alignClass =
                  col.align === 'right'
                    ? 'text-right'
                    : col.align === 'center'
                    ? 'text-center'
                    : 'text-left';

                return (
                  <th
                    key={col.id}
                    scope="col"
                    aria-sort={
                      col.sortable === false
                        ? undefined
                        : isSorted
                        ? sortDir === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none'
                    }
                    className={`ap-table-head py-2 px-3 uppercase text-[11px] font-semibold tracking-wider group relative ${alignClass} ${
                      isPinned ? 'sticky z-30' : ''
                    }`}
                    style={{
                      width: widthStyle,
                      minWidth: col.minWidth ? `${col.minWidth}px` : widthStyle,
                      left: isLeftPinned ? `${stickyMeta.leftOffsets[col.id]}px` : undefined,
                      right: isRightPinned ? `${stickyMeta.rightOffsets[col.id]}px` : undefined,
                      boxShadow: isLastPinned
                        ? '2px 0 4px -2px rgba(15, 23, 42, 0.14)'
                        : isFirstRightPinned
                        ? '-2px 0 6px -2px rgba(15, 23, 42, 0.14)'
                        : undefined,
                    }}
                  >
                    <div
                      className={`flex items-center gap-1 ${
                        col.align === 'right'
                          ? 'justify-end'
                          : col.align === 'center'
                          ? 'justify-center'
                          : 'justify-start'
                      }`}
                    >
                      {isPinned && (
                        <Pin
                          className="w-2.5 h-2.5 shrink-0 opacity-70"
                          style={{ color: 'var(--ap-primary)' }}
                          aria-hidden="true"
                        />
                      )}

                      {col.sortable !== false ? (
                        <button
                          type="button"
                          onClick={() => handleSort(col.id)}
                          className="inline-flex items-center gap-1 min-w-0 cursor-pointer hover:text-[var(--ap-primary)] transition-colors"
                          title={`Sort by ${col.label}`}
                        >
                          <span className="truncate">{col.label}</span>
                          {isSorted ? (
                            sortDir === 'asc' ? (
                              <ArrowUp
                                className="w-3 h-3 shrink-0 stroke-[2.5]"
                                style={{ color: 'var(--ap-primary)' }}
                              />
                            ) : (
                              <ArrowDown
                                className="w-3 h-3 shrink-0 stroke-[2.5]"
                                style={{ color: 'var(--ap-primary)' }}
                              />
                            )
                          ) : (
                            <ArrowUpDown className="w-3 h-3 shrink-0 opacity-35 group-hover:opacity-80 transition-opacity" />
                          )}
                        </button>
                      ) : (
                        <span className="truncate">{col.label}</span>
                      )}
                    </div>

                    {/* Resizing Handle */}
                    <div
                      onMouseDown={(e) => startResizing(col.id, e)}
                      className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-[var(--ap-primary)]/40 transition-colors z-20"
                      title="Drag to resize column"
                    />
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody
            className={`divide-y ap-divider transition-opacity duration-150 ${
              loading && paginatedData.length > 0 ? 'opacity-60 pointer-events-none' : ''
            }`}
          >
            {loading && paginatedData.length === 0 ? (
              Array.from({ length: Math.min(currentPageSize, 8) }).map((_, rIdx) => (
                <tr key={`skeleton-${rIdx}`} className={skeletonRowHeight}>
                  {selectable && (
                    <td className="px-3 py-2 text-center">
                      <div className="w-3.5 h-3.5 mx-auto rounded bg-[var(--ap-border)] animate-pulse" />
                    </td>
                  )}
                  {activeColumns.map((col, cIdx) => (
                    <td key={`sk-${rIdx}-${col.id}`} className={cellPaddingClass}>
                      <div
                        className={`h-3.5 rounded bg-[var(--ap-border)]/70 animate-pulse ${
                          cIdx === 0 ? 'w-24' : col.align === 'right' ? 'w-16 ml-auto' : 'w-3/4'
                        }`}
                      />
                    </td>
                  ))}
                </tr>
              ))
            ) : paginatedData.length === 0 ? (
              <tr>
                <td colSpan={totalColSpan} className="py-12 px-4 text-center">
                  <div className="flex flex-col items-center justify-center gap-2 max-w-sm mx-auto">
                    <div className="w-9 h-9 rounded-md border ap-surface-subtle flex items-center justify-center ap-text-subtle">
                      <Filter className="w-4 h-4" />
                    </div>
                    <p className="text-xs font-medium ap-text-muted">{emptyMessage}</p>
                    <div className="flex items-center gap-2 mt-1">
                      {hasActiveSearchOrFilters && (
                        <button
                          type="button"
                          onClick={clearAllFilters}
                          className="ap-btn-secondary h-7 px-2.5 rounded text-xs font-semibold cursor-pointer"
                        >
                          Clear all filters
                        </button>
                      )}
                      {emptyAction}
                    </div>
                  </div>
                </td>
              </tr>
            ) : (
              paginatedData.map((row, index) => {
                const key = getRowKey(row, startIndex + index);
                const isSelected = selectable && selectedKeys.has(key);
                const customRowClass = getRowClassName ? getRowClassName(row) : '';

                return (
                  <tr
                    key={key}
                    onClick={() => onRowClick && onRowClick(row)}
                    onKeyDown={(e) => {
                      if (onRowClick && e.key === 'Enter' && e.target === e.currentTarget) {
                        onRowClick(row);
                      }
                    }}
                    tabIndex={onRowClick ? 0 : undefined}
                    style={
                      isSelected
                        ? { backgroundColor: 'var(--ap-primary-soft)' }
                        : undefined
                    }
                    className={`ap-table-row transition-colors ${customRowClass} ${
                      onRowClick
                        ? 'cursor-pointer focus:outline-none focus:ring-1 focus:ring-inset focus:ring-[var(--ap-primary)]'
                        : ''
                    }`}
                  >
                    {selectable && (
                      <td
                        onClick={(e) => e.stopPropagation()}
                        style={{
                          left: isTabletOrDesktop ? 0 : undefined,
                          backgroundColor: isSelected
                            ? 'var(--ap-primary-soft)'
                            : 'var(--ap-surface)',
                        }}
                        className={`px-3 py-2 text-center ${isTabletOrDesktop ? 'sticky z-10' : ''}`}
                      >
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleRowSelection(key)}
                          aria-label={`Select row ${key}`}
                          style={{ accentColor: 'var(--ap-primary)' }}
                          className="w-3.5 h-3.5 rounded cursor-pointer align-middle"
                        />
                      </td>
                    )}

                    {activeColumns.map((col) => {
                      const isLeftPinned = stickyMeta.leftOffsets[col.id] !== undefined;
                      const isRightPinned = stickyMeta.rightOffsets[col.id] !== undefined;
                      const isPinned = isLeftPinned || isRightPinned;
                      const isLastPinned = stickyMeta.lastPinnedId === col.id;
                      const isFirstRightPinned = stickyMeta.firstRightPinnedId === col.id;
                      const alignClass =
                        col.align === 'right'
                          ? 'text-right tabular-nums'
                          : col.align === 'center'
                          ? 'text-center'
                          : 'text-left';

                      return (
                        <td
                          key={`${key}-${col.id}`}
                          style={
                            isPinned
                              ? {
                                  left: isLeftPinned
                                    ? `${stickyMeta.leftOffsets[col.id]}px`
                                    : undefined,
                                  right: isRightPinned
                                    ? `${stickyMeta.rightOffsets[col.id]}px`
                                    : undefined,
                                  backgroundColor: isSelected
                                    ? 'var(--ap-primary-soft)'
                                    : 'var(--ap-surface)',
                                  boxShadow: isLastPinned
                                    ? '2px 0 4px -2px rgba(15, 23, 42, 0.12)'
                                    : isFirstRightPinned
                                    ? '-2px 0 6px -2px rgba(15, 23, 42, 0.12)'
                                    : undefined,
                                }
                              : undefined
                          }
                          className={`${cellPaddingClass} ${alignClass} ap-text align-middle ${
                            isPinned ? 'sticky z-10' : ''
                          }`}
                        >
                          {col.cell
                            ? col.cell(row)
                            : col.accessor
                            ? col.accessor(row)
                            : (row[col.id] ?? '—')}
                        </td>
                      );
                    })}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* 3. Pagination Footer */}
      <div className="px-3.5 py-2.5 ap-surface-subtle border-t ap-divider flex items-center justify-between text-xs ap-text-muted gap-3 flex-wrap">
        <div className="flex items-center gap-2.5 flex-wrap">
          <span className="tabular-nums">
            Showing <strong className="ap-text">{totalRows > 0 ? startIndex + 1 : 0}</strong>–
            <strong className="ap-text">
              {Math.min(startIndex + currentPageSize, totalRows)}
            </strong>{' '}
            of <strong className="ap-text">{totalRows}</strong>
          </span>

          <div className="h-3.5 w-px bg-[var(--ap-border)]" />

          <div className="flex items-center gap-1.5">
            <label htmlFor={`${moduleKey}-page-size`} className="ap-text-subtle">
              Rows:
            </label>
            <select
              id={`${moduleKey}-page-size`}
              value={currentPageSize}
              onChange={(e) => {
                setCurrentPageSize(Number(e.target.value));
                setCurrentPage(1);
              }}
              className="ap-input h-7 px-1.5 rounded text-xs font-semibold tabular-nums"
            >
              <option value={10}>10</option>
              <option value={25}>25</option>
              <option value={50}>50</option>
              <option value={100}>100</option>
            </select>
          </div>
        </div>

        {/* Pagination Navigation Controls */}
        <div className="flex items-center gap-1 ml-auto">
          <button
            type="button"
            onClick={() => setCurrentPage(1)}
            disabled={safePage <= 1}
            className="ap-btn-secondary p-1 rounded disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
            title="First page"
            aria-label="First page"
          >
            <ChevronsLeft className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
            disabled={safePage <= 1}
            className="ap-btn-secondary p-1 rounded disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
            title="Previous page"
            aria-label="Previous page"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
          </button>

          <span className="px-2 font-mono text-[11px] font-medium ap-text tabular-nums">
            Page {safePage} / {totalPages}
          </span>

          <button
            type="button"
            onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
            disabled={safePage >= totalPages}
            className="ap-btn-secondary p-1 rounded disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
            title="Next page"
            aria-label="Next page"
          >
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setCurrentPage(totalPages)}
            disabled={safePage >= totalPages}
            className="ap-btn-secondary p-1 rounded disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
            title="Last page"
            aria-label="Last page"
          >
            <ChevronsRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Column Customisation Dialog */}
      <InAssetColumnSettings
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        columns={columns}
        visibleColumnIds={visibleColumnIds}
        columnOrder={columnOrder}
        pinnedColumnIds={pinnedColumnIds}
        onUpdateVisibility={setVisibleColumnIds}
        onUpdateOrder={setColumnOrder}
        onTogglePin={handleTogglePin}
        onResetDefaults={handleResetDefaults}
      />
    </div>
  );
}
