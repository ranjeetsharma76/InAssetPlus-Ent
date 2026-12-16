export type GridDensity = 'compact' | 'comfortable';
export type GridColumnFilterType = 'text' | 'select' | 'numberRange' | 'dateRange';

export interface GridColumnSpec<T = any> {
  id: string;
  label: string;
  filterType?: GridColumnFilterType;
  accessor?: (row: T) => any;
  defaultVisible?: boolean;
  pinned?: 'left' | 'right';
  width?: number;
  minWidth?: number;
}

export interface GridSavedView {
  id: string;
  name: string;
  description?: string;
  isBuiltIn?: boolean;
  globalSearch?: string;
  columnFilters: Record<string, string>;
  sortField?: string | null;
  sortDirection?: 'asc' | 'desc';
  visibleColumnIds?: string[];
  columnOrder?: string[];
  pinnedColumnIds?: string[];
  density?: GridDensity;
  createdAt?: string;
}

export type GridBuiltInView = Omit<GridSavedView, 'isBuiltIn'> & {
  isBuiltIn?: true;
};

export interface GridStorageKeys {
  prefix: string;
  visible: string;
  order: string;
  widths: string;
  density: string;
  pinned: string;
  savedViews: string;
  activeView: string;
}

export function getGridStorageKeys(
  userId: number | string | null | undefined,
  moduleKey: string,
  companyId?: number | string | null
): GridStorageKeys {
  const resolvedUserId =
    userId !== undefined && userId !== null && String(userId).trim() !== ''
      ? String(userId).trim()
      : 'anon';
  const resolvedCompanyId =
    companyId !== undefined && companyId !== null && String(companyId).trim() !== ''
      ? String(companyId).trim()
      : '';
  const safeModuleKey = String(moduleKey || 'default').trim();
  const prefix = resolvedCompanyId
    ? `inasset_grid_${resolvedUserId}_c${resolvedCompanyId}_${safeModuleKey}`
    : `inasset_grid_${resolvedUserId}_${safeModuleKey}`;
  return {
    prefix,
    visible: `${prefix}_visible`,
    order: `${prefix}_order`,
    widths: `${prefix}_widths`,
    density: `${prefix}_density`,
    pinned: `${prefix}_pinned`,
    savedViews: `${prefix}_saved_views`,
    activeView: `${prefix}_active_view`,
  };
}

export function isNonEmptyFilterValue(val: string | undefined | null): boolean {
  if (!val) return false;
  const trimmed = val.trim();
  return trimmed.length > 0 && trimmed !== '~';
}

export function formatFilterDisplayValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.includes('~')) {
    const [left, right] = trimmed.split('~');
    if (left && right) return `${left} – ${right}`;
    if (left) return `≥ ${left}`;
    if (right) return `≤ ${right}`;
    return 'Any';
  }
  if (trimmed.includes('|')) {
    return trimmed
      .split('|')
      .map((s) => s.trim())
      .filter(Boolean)
      .join(', ');
  }
  return trimmed;
}

export function applyGridSearchAndFilters<T extends Record<string, any>>(
  data: T[],
  allColumns: GridColumnSpec<T>[],
  activeColumns: GridColumnSpec<T>[],
  globalSearch: string,
  columnFilters: Record<string, string>
): T[] {
  let result = [...data];
  const searchCols = activeColumns.length > 0 ? activeColumns : allColumns;

  // 1. Global quick search across active visible columns
  const q = globalSearch.toLowerCase().trim();
  if (q) {
    result = result.filter((row) =>
      searchCols.some((col) => {
        const val = col.accessor ? col.accessor(row) : row[col.id];
        return val !== undefined && val !== null && String(val).toLowerCase().includes(q);
      })
    );
  }

  // 2. Column-specific filters
  const filterEntries = Object.entries(columnFilters).filter(([, v]) =>
    isNonEmptyFilterValue(v)
  );
  if (filterEntries.length > 0) {
    result = result.filter((row) =>
      filterEntries.every(([colId, filterVal]) => {
        const rawFilter = filterVal.trim();
        const colDef = allColumns.find((c) => c.id === colId);
        const rawVal = colDef?.accessor ? colDef.accessor(row) : row[colId];

        if (colDef?.filterType === 'numberRange') {
          const [minStr, maxStr] = rawFilter.split('~');
          if (rawVal === undefined || rawVal === null || rawVal === '') return false;
          const num = Number(rawVal);
          if (!Number.isFinite(num)) return false;
          if (minStr && Number.isFinite(Number(minStr)) && num < Number(minStr)) return false;
          if (maxStr && Number.isFinite(Number(maxStr)) && num > Number(maxStr)) return false;
          return true;
        }

        if (colDef?.filterType === 'dateRange') {
          const [fromStr, toStr] = rawFilter.split('~');
          const valStr = rawVal ? String(rawVal).slice(0, 10) : '';
          if (!valStr) return false;
          if (fromStr && valStr < fromStr) return false;
          if (toStr && valStr > toStr) return false;
          return true;
        }

        if (colDef?.filterType === 'select') {
          const val =
            rawVal !== undefined && rawVal !== null ? String(rawVal).toLowerCase().trim() : '';
          // Support multi-option pipe syntax (e.g. OVERDUE|DISCREPANCY) for saved views / presets
          if (rawFilter.includes('|')) {
            const allowed = rawFilter
              .split('|')
              .map((part) => part.trim().toLowerCase())
              .filter(Boolean);
            return allowed.includes(val);
          }
          return val === rawFilter.toLowerCase();
        }

        const f = rawFilter.toLowerCase();
        const val = rawVal !== undefined && rawVal !== null ? String(rawVal).toLowerCase() : '';
        return val.includes(f);
      })
    );
  }

  return result;
}

export function applyGridSort<T extends Record<string, any>>(
  data: T[],
  columns: GridColumnSpec<T>[],
  sortField: string | null,
  sortDir: 'asc' | 'desc'
): T[] {
  if (!sortField) return data;
  const result = [...data];
  const colDef = columns.find((c) => c.id === sortField);
  const mult = sortDir === 'asc' ? 1 : -1;

  result.sort((a, b) => {
    const valA = colDef?.accessor ? colDef.accessor(a) : a[sortField];
    const valB = colDef?.accessor ? colDef.accessor(b) : b[sortField];

    const emptyA = valA === undefined || valA === null || valA === '';
    const emptyB = valB === undefined || valB === null || valB === '';
    if (emptyA && emptyB) return 0;
    if (emptyA) return 1;
    if (emptyB) return -1;

    if (valA === valB) return 0;

    if (typeof valA !== 'boolean' && typeof valB !== 'boolean') {
      const numA = Number(valA);
      const numB = Number(valB);
      if (Number.isFinite(numA) && Number.isFinite(numB)) {
        return (numA - numB) * mult;
      }
    }

    return String(valA).localeCompare(String(valB), undefined, { numeric: true }) * mult;
  });

  return result;
}

export function sanitizeSavedViews(
  raw: unknown,
  validColumnIds: Set<string>
): GridSavedView[] {
  if (!Array.isArray(raw)) return [];
  const cleaned: GridSavedView[] = [];
  const seenIds = new Set<string>();

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Record<string, any>;
    const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
    const name = typeof candidate.name === 'string' ? candidate.name.trim() : '';
    if (!id || !name || seenIds.has(id)) continue;
    seenIds.add(id);

    const rawFilters =
      candidate.columnFilters && typeof candidate.columnFilters === 'object'
        ? (candidate.columnFilters as Record<string, unknown>)
        : {};
    const columnFilters: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawFilters)) {
      if (validColumnIds.has(k) && typeof v === 'string' && isNonEmptyFilterValue(v)) {
        columnFilters[k] = v;
      }
    }

    const visibleColumnIds = Array.isArray(candidate.visibleColumnIds)
      ? candidate.visibleColumnIds.filter(
          (cid): cid is string => typeof cid === 'string' && validColumnIds.has(cid)
        )
      : undefined;

    const columnOrder = Array.isArray(candidate.columnOrder)
      ? candidate.columnOrder.filter(
          (cid): cid is string => typeof cid === 'string' && validColumnIds.has(cid)
        )
      : undefined;

    const pinnedColumnIds = Array.isArray(candidate.pinnedColumnIds)
      ? candidate.pinnedColumnIds.filter(
          (cid): cid is string => typeof cid === 'string' && validColumnIds.has(cid)
        )
      : undefined;

    const sortField =
      typeof candidate.sortField === 'string' && validColumnIds.has(candidate.sortField)
        ? candidate.sortField
        : null;

    const sortDirection =
      candidate.sortDirection === 'desc' ? 'desc' : 'asc';

    const density: GridDensity | undefined =
      candidate.density === 'compact' || candidate.density === 'comfortable'
        ? candidate.density
        : undefined;

    cleaned.push({
      id,
      name: name.slice(0, 60),
      description:
        typeof candidate.description === 'string'
          ? candidate.description.trim().slice(0, 140)
          : undefined,
      isBuiltIn: false,
      globalSearch:
        typeof candidate.globalSearch === 'string' ? candidate.globalSearch : '',
      columnFilters,
      sortField,
      sortDirection,
      visibleColumnIds: visibleColumnIds && visibleColumnIds.length > 0 ? visibleColumnIds : undefined,
      columnOrder: columnOrder && columnOrder.length > 0 ? columnOrder : undefined,
      pinnedColumnIds,
      density,
      createdAt:
        typeof candidate.createdAt === 'string' ? candidate.createdAt : undefined,
    });

    if (cleaned.length >= 25) break;
  }

  return cleaned;
}

export function createSavedView(
  name: string,
  snapshot: {
    globalSearch: string;
    columnFilters: Record<string, string>;
    sortField: string | null;
    sortDirection: 'asc' | 'desc';
    visibleColumnIds: string[];
    columnOrder: string[];
    pinnedColumnIds: string[];
    density: GridDensity;
  }
): GridSavedView {
  const trimmedName = name.trim().slice(0, 60) || 'Custom View';
  const slug = trimmedName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 24);
  const cleanFilters: Record<string, string> = {};
  for (const [k, v] of Object.entries(snapshot.columnFilters)) {
    if (isNonEmptyFilterValue(v)) cleanFilters[k] = v;
  }
  return {
    id: `view_${slug || 'custom'}_${Date.now()}`,
    name: trimmedName,
    isBuiltIn: false,
    globalSearch: snapshot.globalSearch,
    columnFilters: cleanFilters,
    sortField: snapshot.sortField,
    sortDirection: snapshot.sortDirection,
    visibleColumnIds: [...snapshot.visibleColumnIds],
    columnOrder: [...snapshot.columnOrder],
    pinnedColumnIds: [...snapshot.pinnedColumnIds],
    density: snapshot.density,
    createdAt: new Date().toISOString(),
  };
}

const GRID_FORMULA_PREFIX_REGEX = /^[\t\r]|^[\s\u0000-\u001F]*[=+\-@]/;
const GRID_PURE_SIGNED_NUMBER_REGEX = /^-?\d+(\.\d+)?$/;

export function escapeCsvCell(value: unknown): string {
  if (value === undefined || value === null) return '';
  let str = String(value);
  if (GRID_FORMULA_PREFIX_REGEX.test(str) && !GRID_PURE_SIGNED_NUMBER_REGEX.test(str.trim())) {
    str = `'${str}`;
  }
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildCsvString<T extends Record<string, any>>(
  columns: GridColumnSpec<T>[],
  rows: T[]
): string {
  const exportable = columns.filter((c) => c.id !== 'actions' && c.id !== 'action');
  const headerLine = exportable.map((c) => escapeCsvCell(c.label)).join(',');
  const dataLines = rows.map((row) =>
    exportable
      .map((col) => {
        const val = col.accessor ? col.accessor(row) : row[col.id];
        return escapeCsvCell(val);
      })
      .join(',')
  );
  return [headerLine, ...dataLines].join('\r\n');
}
