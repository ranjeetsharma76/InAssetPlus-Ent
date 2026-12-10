import React, { useMemo, useState } from 'react';
import {
  RotateCcw,
  ArrowUp,
  ArrowDown,
  Pin,
  PinOff,
  Search,
  X,
} from 'lucide-react';
import { EnterpriseDialog, EnterpriseButton } from '../ui/EnterprisePrimitives.tsx';

export interface ColumnDefinition<T = any> {
  id: string;
  label: string;
  minWidth?: number;
  defaultVisible?: boolean;
  sortable?: boolean;
  align?: 'left' | 'center' | 'right';
  accessor?: (row: T) => any;
  cell?: (row: T) => React.ReactNode;
}

interface InAssetColumnSettingsProps<T> {
  isOpen: boolean;
  onClose: () => void;
  columns: ColumnDefinition<T>[];
  visibleColumnIds: string[];
  columnOrder: string[];
  pinnedColumnIds?: string[];
  onUpdateVisibility: (columnIds: string[]) => void;
  onUpdateOrder: (columnIds: string[]) => void;
  onTogglePin?: (columnId: string) => void;
  onResetDefaults: () => void;
}

export function InAssetColumnSettings<T>({
  isOpen,
  onClose,
  columns,
  visibleColumnIds,
  columnOrder,
  pinnedColumnIds = [],
  onUpdateVisibility,
  onUpdateOrder,
  onTogglePin,
  onResetDefaults,
}: InAssetColumnSettingsProps<T>) {
  const [searchQuery, setSearchQuery] = useState('');

  const orderedColumns = useMemo(
    () =>
      columnOrder
        .map((id) => columns.find((c) => c.id === id))
        .filter(Boolean) as ColumnDefinition<T>[],
    [columnOrder, columns]
  );

  const filteredColumns = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return orderedColumns;
    return orderedColumns.filter(
      (col) =>
        col.label.toLowerCase().includes(q) || col.id.toLowerCase().includes(q)
    );
  }, [orderedColumns, searchQuery]);

  if (!isOpen) return null;

  const toggleColumn = (colId: string) => {
    if (visibleColumnIds.includes(colId)) {
      if (visibleColumnIds.length <= 1) return; // Maintain at least 1 visible column
      onUpdateVisibility(visibleColumnIds.filter((id) => id !== colId));
    } else {
      onUpdateVisibility([...visibleColumnIds, colId]);
    }
  };

  const moveColumn = (colId: string, direction: 'up' | 'down') => {
    const index = columnOrder.indexOf(colId);
    if (index === -1) return;
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= columnOrder.length) return;
    const newOrder = [...columnOrder];
    const [moved] = newOrder.splice(index, 1);
    newOrder.splice(targetIndex, 0, moved);
    onUpdateOrder(newOrder);
  };

  const canPinMore = pinnedColumnIds.length < 3;

  return (
    <EnterpriseDialog
      open={isOpen}
      onClose={onClose}
      title="Customise Grid Columns"
      description="Toggle visibility, pin up to 3 columns left, and reorder fields. Preferences save automatically per user."
      size="sm"
      footer={
        <div className="flex items-center justify-between w-full gap-2">
          <EnterpriseButton
            variant="ghost"
            size="sm"
            icon={RotateCcw}
            onClick={onResetDefaults}
          >
            Reset Defaults
          </EnterpriseButton>
          <div className="flex items-center gap-2">
            <span className="text-[11px] ap-text-subtle tabular-nums">
              {visibleColumnIds.length} of {columns.length} visible
            </span>
            <EnterpriseButton variant="primary" size="sm" onClick={onClose}>
              Done
            </EnterpriseButton>
          </div>
        </div>
      }
    >
      <div className="space-y-3">
        {columns.length > 6 && (
          <div className="relative">
            <Search className="w-3.5 h-3.5 ap-text-subtle absolute left-2.5 top-2.5 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search columns..."
              aria-label="Search columns"
              className="ap-input w-full h-8 pl-8 pr-7 rounded-md text-xs"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear column search"
                className="absolute right-2 top-2 ap-text-subtle hover:text-[var(--ap-text)] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        )}

        <div className="max-h-80 overflow-y-auto divide-y ap-divider border rounded-md ap-surface">
          {filteredColumns.length === 0 ? (
            <div className="py-6 text-center text-xs ap-text-muted">
              No columns match "{searchQuery}".
            </div>
          ) : (
            filteredColumns.map((col) => {
              const orderIdx = columnOrder.indexOf(col.id);
              const isVisible = visibleColumnIds.includes(col.id);
              const isPinned = pinnedColumnIds.includes(col.id);
              const isActionCol = col.id === 'actions' || col.id === 'action';

              return (
                <div
                  key={col.id}
                  className="flex items-center justify-between gap-2 px-2.5 py-2 hover:bg-[var(--ap-surface-hover)] transition-colors text-xs"
                >
                  <label className="flex items-center gap-2.5 cursor-pointer select-none min-w-0 flex-1">
                    <input
                      type="checkbox"
                      checked={isVisible}
                      onChange={() => toggleColumn(col.id)}
                      style={{ accentColor: 'var(--ap-primary)' }}
                      className="w-3.5 h-3.5 rounded cursor-pointer shrink-0"
                    />
                    <span
                      className={`truncate font-medium ${
                        isVisible ? 'ap-text' : 'ap-text-subtle line-through'
                      }`}
                    >
                      {col.label}
                    </span>
                    {isPinned && (
                      <span
                        style={{
                          backgroundColor: 'var(--ap-primary-soft)',
                          color: 'var(--ap-primary)',
                        }}
                        className="text-[10px] font-semibold px-1.5 py-0.5 rounded shrink-0"
                      >
                        Pinned
                      </span>
                    )}
                  </label>

                  <div className="flex items-center gap-0.5 shrink-0">
                    {onTogglePin && !isActionCol && (
                      <button
                        type="button"
                        onClick={() => onTogglePin(col.id)}
                        disabled={!isPinned && (!isVisible || !canPinMore)}
                        title={
                          isPinned
                            ? 'Unpin column'
                            : !isVisible
                            ? 'Show column before pinning'
                            : !canPinMore
                            ? 'Maximum 3 pinned columns reached'
                            : 'Pin column to left'
                        }
                        style={isPinned ? { color: 'var(--ap-primary)' } : undefined}
                        className="p-1 rounded ap-btn-ghost disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
                      >
                        {isPinned ? (
                          <PinOff className="w-3.5 h-3.5" />
                        ) : (
                          <Pin className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => moveColumn(col.id, 'up')}
                      disabled={orderIdx <= 0}
                      title="Move column left / up"
                      aria-label={`Move ${col.label} up`}
                      className="p-1 rounded ap-btn-ghost disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
                    >
                      <ArrowUp className="w-3.5 h-3.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => moveColumn(col.id, 'down')}
                      disabled={orderIdx === -1 || orderIdx >= columnOrder.length - 1}
                      title="Move column right / down"
                      aria-label={`Move ${col.label} down`}
                      className="p-1 rounded ap-btn-ghost disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
                    >
                      <ArrowDown className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </EnterpriseDialog>
  );
}
