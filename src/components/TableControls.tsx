import React, { useState, useMemo } from 'react';
import { ArrowUpDown, ArrowUp, ArrowDown, X, Filter } from 'lucide-react';

export type SortDirection = 'asc' | 'desc' | null;

export interface SortState {
  field: string | null;
  direction: SortDirection;
}

export interface UseTableSortAndFilterOptions<T> {
  defaultSortField?: string;
  defaultSortDirection?: 'asc' | 'desc';
  customFilterFns?: Record<string, (item: T, filterVal: string) => boolean>;
}

export function useTableSortAndFilter<T extends Record<string, any>>(
  data: T[],
  options: UseTableSortAndFilterOptions<T> = {}
) {
  const [sortState, setSortState] = useState<SortState>({
    field: options.defaultSortField || null,
    direction: options.defaultSortDirection || (options.defaultSortField ? 'asc' : null),
  });

  const [columnFilters, setColumnFilters] = useState<Record<string, string>>({});
  const [isFilterRowVisible, setIsFilterRowVisible] = useState<boolean>(true);

  const handleSort = (field: string) => {
    setSortState((prev) => {
      if (prev.field === field) {
        if (prev.direction === 'asc') return { field, direction: 'desc' };
        if (prev.direction === 'desc') return { field: null, direction: null };
        return { field, direction: 'asc' };
      }
      return { field, direction: 'asc' };
    });
  };

  const setColumnFilter = (field: string, value: string) => {
    setColumnFilters((prev) => {
      if (!value) {
        const next = { ...prev };
        delete next[field];
        return next;
      }
      return { ...prev, [field]: value };
    });
  };

  const clearAllFilters = () => {
    setColumnFilters({});
  };

  const hasActiveFilters = useMemo(() => {
    return Object.values(columnFilters).some((val) => val && val.trim().length > 0);
  }, [columnFilters]);

  const sortedAndFilteredData = useMemo(() => {
    let result = [...data];

    // 1. Apply column filters
    const filterKeys = Object.keys(columnFilters);
    if (filterKeys.length > 0) {
      result = result.filter((item) => {
        return filterKeys.every((key) => {
          const filterVal = columnFilters[key]?.trim().toLowerCase();
          if (!filterVal) return true;

          if (options.customFilterFns && options.customFilterFns[key]) {
            return options.customFilterFns[key](item, filterVal);
          }

          const itemVal = item[key];
          if (itemVal === undefined || itemVal === null) return false;
          return String(itemVal).toLowerCase().includes(filterVal);
        });
      });
    }

    // 2. Apply sorting
    if (sortState.field && sortState.direction) {
      const field = sortState.field;
      const dir = sortState.direction === 'asc' ? 1 : -1;

      result.sort((a, b) => {
        let valA = a[field];
        let valB = b[field];

        if (valA === valB) return 0;
        if (valA === undefined || valA === null) return 1 * dir;
        if (valB === undefined || valB === null) return -1 * dir;

        const numA = Number(valA);
        const numB = Number(valB);
        if (!isNaN(numA) && !isNaN(numB) && typeof valA !== 'boolean' && typeof valB !== 'boolean') {
          return (numA - numB) * dir;
        }

        return String(valA).localeCompare(String(valB)) * dir;
      });
    }

    return result;
  }, [data, columnFilters, sortState, options.customFilterFns]);

  return {
    data: sortedAndFilteredData,
    sortState,
    handleSort,
    columnFilters,
    setColumnFilter,
    clearAllFilters,
    hasActiveFilters,
    isFilterRowVisible,
    toggleFilterRow: () => setIsFilterRowVisible((prev) => !prev),
  };
}

interface SortableHeaderCellProps {
  label: string;
  field: string;
  sortState: SortState;
  onSort: (field: string) => void;
  className?: string;
  align?: 'left' | 'center' | 'right';
}

export const SortableHeaderCell: React.FC<SortableHeaderCellProps> = ({
  label,
  field,
  sortState,
  onSort,
  className = '',
  align = 'left',
}) => {
  const isSorted = sortState.field === field;
  const direction = isSorted ? sortState.direction : null;

  const alignClass =
    align === 'right' ? 'justify-end text-right' : align === 'center' ? 'justify-center text-center' : 'justify-start text-left';

  return (
    <th
      onClick={() => onSort(field)}
      className={`py-3 px-3.5 select-none cursor-pointer transition hover:bg-slate-100 dark:hover:bg-slate-800 group ${className}`}
      title={`Click to sort by ${label}`}
    >
      <div className={`flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-300 uppercase tracking-wider text-[11px] ${alignClass}`}>
        <span className="truncate">{label}</span>
        <span className="shrink-0">
          {direction === 'asc' ? (
            <ArrowUp className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 stroke-[2.5]" />
          ) : direction === 'desc' ? (
            <ArrowDown className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 stroke-[2.5]" />
          ) : (
            <ArrowUpDown className="w-3 h-3 text-slate-300 group-hover:text-slate-500 dark:group-hover:text-slate-300 transition" />
          )}
        </span>
      </div>
    </th>
  );
};

interface ColumnFilterInputProps {
  value: string;
  onChange: (val: string) => void;
  placeholder?: string;
  options?: { label: string; value: string }[];
  className?: string;
}

export const ColumnFilterInput: React.FC<ColumnFilterInputProps> = ({
  value,
  onChange,
  placeholder = 'Filter...',
  options,
  className = '',
}) => {
  if (options) {
    return (
      <div className={`relative ${className}`}>
        <select
          value={value || ''}
          onChange={(e) => onChange(e.target.value)}
          className="w-full py-1 px-2 text-[11px] border border-slate-200 dark:border-slate-800 rounded bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 focus:outline-none focus:ring-1 focus:ring-indigo-500 font-normal"
        >
          <option value="">All</option>
          {options.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        {value && (
          <button
            onClick={() => onChange('')}
            className="absolute right-6 top-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 cursor-pointer"
            title="Clear filter"
          >
            <X className="w-3 h-3" />
          </button>
        )}
      </div>
    );
  }

  return (
    <div className={`relative flex items-center ${className}`}>
      <input
        type="text"
        value={value || ''}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full py-1 pl-2 pr-6 text-[11px] border border-slate-200 dark:border-slate-800 rounded bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 placeholder:text-slate-300 dark:placeholder:text-slate-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 font-normal"
      />
      {value && (
        <button
          onClick={() => onChange('')}
          className="absolute right-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 cursor-pointer"
          title="Clear filter"
        >
          <X className="w-3 h-3" />
        </button>
      )}
    </div>
  );
};

interface FilterToolbarToggleProps {
  isVisible: boolean;
  onToggle: () => void;
  hasActiveFilters: boolean;
  onClearAll: () => void;
  count?: number;
  total?: number;
}

export const FilterToolbarToggle: React.FC<FilterToolbarToggleProps> = ({
  isVisible,
  onToggle,
  hasActiveFilters,
  onClearAll,
  count,
  total,
}) => {
  return (
    <div className="flex items-center gap-2">
      <button
        onClick={onToggle}
        className={`flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-lg border transition cursor-pointer shadow-2xs ${
          isVisible
            ? 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-200 dark:border-indigo-800/70 text-indigo-700 dark:text-indigo-300'
            : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800'
        }`}
        title="Toggle column filters row"
      >
        <Filter className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
        <span>Column Filters</span>
      </button>

      {hasActiveFilters && (
        <button
          onClick={onClearAll}
          className="flex items-center gap-1 px-2 py-1 text-xs text-rose-600 dark:text-rose-400 hover:text-rose-800 dark:hover:text-rose-300 bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 rounded-md font-semibold cursor-pointer"
        >
          <X className="w-3 h-3" />
          <span>Clear Filters</span>
        </button>
      )}

      {typeof count === 'number' && typeof total === 'number' && (
        <span className="text-xs text-slate-500 dark:text-slate-400 ml-1">
          Showing <strong>{count}</strong> of {total}
        </span>
      )}
    </div>
  );
};
