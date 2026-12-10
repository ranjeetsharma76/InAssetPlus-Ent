import React from 'react';
import { Calendar } from 'lucide-react';

export type BadgeTone = 'indigo' | 'blue' | 'emerald' | 'amber' | 'rose' | 'slate';

export interface InAssetPageTab {
  id: string;
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  count?: number | string;
}

export interface InAssetPageHeaderProps {
  title: string;
  description: string;
  badge?: {
    label: string;
    tone?: BadgeTone;
  };
  actions?: React.ReactNode;
  asOfDate?: string;
  tabs?: InAssetPageTab[];
  activeTab?: string;
  onTabChange?: (tabId: string) => void;
}

const BADGE_TONE_STYLE: Record<BadgeTone, React.CSSProperties> = {
  indigo: {
    backgroundColor: 'var(--ap-primary-soft)',
    color: 'var(--ap-primary-soft-text)',
    borderColor: 'var(--ap-info-border)',
  },
  blue: {
    backgroundColor: 'var(--ap-info-soft)',
    color: 'var(--ap-info-text)',
    borderColor: 'var(--ap-info-border)',
  },
  emerald: {
    backgroundColor: 'var(--ap-success-soft)',
    color: 'var(--ap-success-text)',
    borderColor: 'var(--ap-success-border)',
  },
  amber: {
    backgroundColor: 'var(--ap-warning-soft)',
    color: 'var(--ap-warning-text)',
    borderColor: 'var(--ap-warning-border)',
  },
  rose: {
    backgroundColor: 'var(--ap-danger-soft)',
    color: 'var(--ap-danger-text)',
    borderColor: 'var(--ap-danger-border)',
  },
  slate: {
    backgroundColor: 'var(--ap-neutral-soft)',
    color: 'var(--ap-neutral-text)',
    borderColor: 'var(--ap-neutral-border)',
  },
};

export const InAssetPageHeader: React.FC<InAssetPageHeaderProps> = ({
  title,
  description,
  badge,
  actions,
  asOfDate,
  tabs,
  activeTab,
  onTabChange,
}) => {
  const badgeStyle = BADGE_TONE_STYLE[badge?.tone || 'indigo'];

  return (
    <div className="space-y-3">
      {/* Main Title, Optional Contextual Label, Description & Responsive Actions */}
      <div className="flex flex-col xl:flex-row xl:items-start xl:justify-between gap-3 pb-3 border-b ap-divider">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h1 className="text-lg sm:text-xl font-bold ap-text tracking-tight leading-tight">
              {title}
            </h1>
            {badge && (
              <span
                style={badgeStyle}
                className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold border whitespace-nowrap"
              >
                {badge.label}
              </span>
            )}
          </div>
          <p className="text-xs ap-text-muted mt-1 leading-relaxed max-w-3xl">
            {description}
          </p>
        </div>

        {(actions || asOfDate) && (
          <div className="flex items-center gap-2 flex-wrap w-full xl:w-auto xl:justify-end xl:max-w-[56%]">
            {asOfDate && (
              <div className="flex items-center gap-1.5 text-xs font-medium ap-surface px-2.5 py-1.5 rounded-md border whitespace-nowrap">
                <Calendar
                  className="w-3.5 h-3.5 shrink-0"
                  style={{ color: 'var(--ap-primary)' }}
                />
                <span className="hidden sm:inline ap-text-muted">As of</span>
                <span className="font-mono font-semibold ap-text tabular-nums">
                  {asOfDate}
                </span>
              </div>
            )}
            {actions}
          </div>
        )}
      </div>

      {/* Unified Horizontal Module Tabs */}
      {tabs && tabs.length > 0 && onTabChange && (
        <div
          className="flex items-center gap-1 overflow-x-auto ap-scroll-x ap-no-scrollbar border-b ap-divider text-xs -mx-1 px-1 sm:mx-0 sm:px-0"
          role="tablist"
          aria-label={`${title} sections`}
        >
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => onTabChange(tab.id)}
                style={
                  isActive
                    ? {
                        backgroundColor: 'var(--ap-primary)',
                        borderBottomColor: 'var(--ap-primary)',
                        color: 'var(--ap-primary-fg)',
                      }
                    : undefined
                }
                className={`flex items-center gap-1.5 px-3 py-2 rounded-t-md border-b-2 -mb-px transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  isActive
                    ? 'font-semibold shadow-2xs'
                    : 'border-transparent ap-text-muted hover:text-[var(--ap-text)] hover:bg-[var(--ap-surface-hover)] font-medium'
                }`}
              >
                {Icon && <Icon className="w-3.5 h-3.5 shrink-0" />}
                <span>{tab.label}</span>
                {tab.count !== undefined && tab.count !== null && (
                  <span
                    className={`text-[11px] font-mono tabular-nums ${
                      isActive ? 'opacity-90' : 'opacity-75'
                    }`}
                  >
                    ({tab.count})
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
