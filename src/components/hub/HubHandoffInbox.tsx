import React, { useMemo } from 'react';
import { Asset, InAssetAppId } from '../../types/inasset.ts';
import {
  ArrowLeftRight,
  AlertTriangle,
  LockKeyhole,
  Wrench,
  FileWarning,
  Receipt,
  ChevronRight,
  CheckCircle2,
} from 'lucide-react';

interface HubHandoffInboxProps {
  assets: Asset[];
  allowedApps: InAssetAppId[];
  criticalAlertsCount: number;
  pendingCloseCount: number;
  expiringCount: number;
  onOpenApp: (appId: InAssetAppId, targetTab?: string) => void;
}

interface HandoffItem {
  id: string;
  direction: string;
  title: string;
  detail: string;
  countLabel: string;
  tone: string;
  icon: React.ComponentType<{ className?: string }>;
  onClick: () => void;
}

export const HubHandoffInbox: React.FC<HubHandoffInboxProps> = ({
  assets,
  allowedApps,
  criticalAlertsCount,
  pendingCloseCount,
  expiringCount,
  onOpenApp,
}) => {
  const items = useMemo<HandoffItem[]>(() => {
    const queue: HandoffItem[] = [];
    const activeAssets = assets.filter((a) => a.status !== 'DISPOSED');

    // 1. Operations -> Finance: Capitalized assets missing a depreciation profile
    const missingFinProfileCount = activeAssets.filter(
      (a) =>
        a.capitalization_type === 'CAPITALIZED' &&
        Number(a.acquisition_cost) > 0 &&
        !a.book_method
    ).length;

    if (missingFinProfileCount > 0 && allowedApps.includes('finance')) {
      queue.push({
        id: 'missing-dep-profile',
        direction: 'Operations → Finance',
        title: 'Capitalized assets pending depreciation setup',
        detail: 'Assign SLM/WDV book policy and useful life in Book Schedules',
        countLabel: `${missingFinProfileCount} assets`,
        tone: 'text-emerald-600 dark:text-emerald-400',
        icon: FileWarning,
        onClick: () => onOpenApp('finance', 'fin-schedules'),
      });
    }

    // 2. Operations -> Finance: Assets queued for Disposal / Buyback Settlement
    const pendingDisposalCount = activeAssets.filter((a) => a.status === 'PENDING_DISPOSAL').length;
    if (pendingDisposalCount > 0 && (allowedApps.includes('finance') || allowedApps.includes('operations'))) {
      queue.push({
        id: 'pending-disposal',
        direction: 'Operations → Finance',
        title: 'Retirement & disposal write-offs pending sign-off',
        detail: 'Complete derecognition P&L posting, salvage recovery, or IT buyback',
        countLabel: `${pendingDisposalCount} pending`,
        tone: 'text-amber-600 dark:text-amber-400',
        icon: Receipt,
        onClick: () =>
          allowedApps.includes('finance')
            ? onOpenApp('finance', 'fin-disposals')
            : onOpenApp('operations', 'disposal-retirement'),
      });
    }

    // 3. Finance Maker -> Checker: Pending FY Closes
    if (pendingCloseCount > 0 && allowedApps.includes('finance')) {
      queue.push({
        id: 'pending-fy-close',
        direction: 'Finance Governance',
        title: 'Financial Year Close awaiting Maker-Checker sign-off',
        detail: 'Review audit adjustments and lock statutory closing snapshots',
        countLabel: `${pendingCloseCount} open`,
        tone: 'text-amber-600 dark:text-amber-400',
        icon: LockKeyhole,
        onClick: () => onOpenApp('finance', 'fin-close'),
      });
    }

    // 4. Operations: Critical EOL / AMC overdue alerts
    if (criticalAlertsCount > 0 && allowedApps.includes('operations')) {
      queue.push({
        id: 'critical-eol-alerts',
        direction: 'Operations Attention',
        title: 'Overdue End-of-Life or expired AMC coverage',
        detail: `${expiringCount > 0 ? `${expiringCount} more expiring within 30 days · ` : ''}Review renewal or retirement`,
        countLabel: `${criticalAlertsCount} overdue`,
        tone: 'text-rose-600 dark:text-rose-400',
        icon: AlertTriangle,
        onClick: () => onOpenApp('operations', 'alerts-reminders'),
      });
    }

    // 5. Operations: Workshop repairs in progress
    const inRepairCount = activeAssets.filter((a) => a.status === 'IN_REPAIR').length;
    if (inRepairCount > 0 && allowedApps.includes('operations')) {
      queue.push({
        id: 'workshop-repairs',
        direction: 'Operations Workshop',
        title: 'Active assets currently under repair',
        detail: 'Track vendor servicing costs and Return-to-Service clearance',
        countLabel: `${inRepairCount} in repair`,
        tone: 'text-indigo-600 dark:text-indigo-400',
        icon: Wrench,
        onClick: () => onOpenApp('operations', 'repairs-maintenance'),
      });
    }

    return queue;
  }, [assets, allowedApps, criticalAlertsCount, pendingCloseCount, expiringCount, onOpenApp]);

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ArrowLeftRight className="w-4 h-4 ap-text-subtle" />
          <h2 className="text-sm font-bold ap-text tracking-tight">
            Operations ↔ Finance Handoff &amp; Action Queue
          </h2>
        </div>
        <span className="text-xs font-mono tabular-nums ap-text-muted">
          {items.length === 0 ? 'All clear' : `${items.length} active`}
        </span>
      </div>

      <div className="ap-surface border rounded-2xl overflow-hidden">
        {items.length === 0 ? (
          <div className="px-5 py-6 flex items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
            <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>
              All operational handoffs, depreciation profiles, maintenance alerts, and financial year closes are up to date.
            </span>
          </div>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {items.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={item.onClick}
                  className="w-full flex items-center justify-between gap-4 px-5 py-3.5 text-left hover:bg-slate-50 dark:hover:bg-slate-800/60 transition cursor-pointer group"
                >
                  <div className="flex items-start gap-3.5 min-w-0">
                    <Icon className={`w-4 h-4 mt-0.5 shrink-0 ${item.tone}`} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                          {item.title}
                        </span>
                        <span className="text-[11px] text-slate-400 dark:text-slate-500">
                          · {item.direction}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                        {item.detail}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <span className={`text-xs font-mono tabular-nums font-bold ${item.tone}`}>
                      {item.countLabel}
                    </span>
                    <ChevronRight className="w-4 h-4 text-slate-400 group-hover:translate-x-0.5 transition-transform" />
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
};
