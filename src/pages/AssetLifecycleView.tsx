import React, { useState, useEffect, useMemo } from 'react';
import { Asset, User } from '../types/inasset.ts';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import { AssetAgeLifecycleView } from './AssetAgeLifecycleView.tsx';
import { AlertsRemindersView } from './AlertsRemindersView.tsx';
import { RepairsMaintenanceView } from './RepairsMaintenanceView.tsx';
import { DisposalRetirementView } from './DisposalRetirementView.tsx';
import { PhysicalVerificationView } from './PhysicalVerificationView.tsx';
import { EmployeeBuybackView } from './EmployeeBuybackView.tsx';
import { EnterpriseLifecycleWorkbench } from '../components/lifecycle/EnterpriseLifecycleWorkbench.tsx';
import { Hourglass, Bell, Wrench, Trash2, ClipboardList, Laptop, ArrowLeftRight } from 'lucide-react';

export type LifecycleTabId =
  | 'age-lifecycle'
  | 'lifecycle-operations'
  | 'alerts-reminders'
  | 'repairs-maintenance'
  | 'disposal-retirement'
  | 'physical-verification'
  | 'employee-buyback';

interface AssetLifecycleViewProps {
  currentUser: User | null;
  assets: Asset[];
  selectedCompanyId?: number | null;
  asOfDate: string;
  onSelectAsset: (assetId: number) => void;
  onOpenDisposalModal: (asset?: Asset | null) => void;
  onOpenAmcRenewalModal?: (asset: Asset) => void;
  refreshTrigger?: number;
  initialTab?: LifecycleTabId;
  onRefreshAssets?: () => void;
  onOpenContracts?: () => void;
  domain?: 'ITAM' | 'EAM' | 'ALL';
}

export const AssetLifecycleView: React.FC<AssetLifecycleViewProps> = ({
  currentUser,
  assets,
  selectedCompanyId,
  asOfDate,
  onSelectAsset,
  onOpenDisposalModal,
  onOpenAmcRenewalModal,
  refreshTrigger = 0,
  initialTab = 'age-lifecycle',
  onRefreshAssets,
  onOpenContracts,
  domain = 'ALL',
}) => {
  const domainAssets = useMemo(() => {
    if (domain === 'ITAM') {
      return assets.filter((a) => (a.asset_domain || 'ITAM') === 'ITAM');
    }
    if (domain === 'EAM') {
      return assets.filter((a) => a.asset_domain === 'EAM');
    }
    return assets;
  }, [assets, domain]);

  const availableTabs = useMemo(() => {
    const base = [
      {
        id: 'age-lifecycle' as LifecycleTabId,
        label: domain === 'ITAM' ? 'IT Age & Refresh Cohorts' : domain === 'EAM' ? 'Equipment Age & Useful Life' : 'Asset Age & Lifecycle',
        icon: Hourglass,
      },
      {
        id: 'lifecycle-operations' as LifecycleTabId,
        label: 'Transfers, Split/Merge & Governance',
        icon: ArrowLeftRight,
      },
      {
        id: 'alerts-reminders' as LifecycleTabId,
        label: domain === 'ITAM' ? 'Warranty & AMC Alerts' : domain === 'EAM' ? 'PM, Warranty & AMC Alerts' : 'Alerts & Reminders',
        icon: Bell,
      },
      {
        id: 'repairs-maintenance' as LifecycleTabId,
        label: domain === 'ITAM' ? 'IT Hardware Repairs' : domain === 'EAM' ? 'Plant & Workshop Repairs' : 'Repairs & Maintenance',
        icon: Wrench,
      },
      {
        id: 'disposal-retirement' as LifecycleTabId,
        label: 'Disposal & Retirement',
        icon: Trash2,
      },
      {
        id: 'physical-verification' as LifecycleTabId,
        label: domain === 'EAM' ? 'Plant & Site Verification' : 'Physical Verification',
        icon: ClipboardList,
      },
    ];
    if (domain !== 'EAM') {
      base.push({
        id: 'employee-buyback' as LifecycleTabId,
        label: 'Employee IT Buyback',
        icon: Laptop,
      });
    }
    return base;
  }, [domain]);

  const safeInitialTab: LifecycleTabId =
    domain === 'EAM' && initialTab === 'employee-buyback' ? 'age-lifecycle' : initialTab;

  const [subTab, setSubTab] = useState<LifecycleTabId>(safeInitialTab);

  useEffect(() => {
    const nextTab: LifecycleTabId =
      domain === 'EAM' && initialTab === 'employee-buyback' ? 'age-lifecycle' : initialTab;
    if (nextTab) {
      setSubTab(nextTab);
    }
  }, [initialTab, domain]);

  const headerConfig =
    domain === 'ITAM'
      ? {
          title: 'IT Asset Lifecycle & Buyback',
          badge: { label: 'ITAM · Refresh, Repairs & Buyback', tone: 'blue' as const },
          description:
            'Manage IT endpoint ageing cohorts, warranty/AMC expiry alerts, hardware servicing, physical verification, employee IT buyback, and retirement.',
        }
      : domain === 'EAM'
      ? {
          title: 'Enterprise Asset Lifecycle & Audits',
          badge: { label: 'EAM · Useful Life, Repairs & Audits', tone: 'amber' as const },
          description:
            'Track plant & facility equipment useful-life cohorts, statutory/AMC reminders, workshop repairs, physical site audits, and decommissioning.',
        }
      : {
          title: 'Unified Asset Lifecycle',
          badge: { label: 'Cross-Domain · ITAM & EAM', tone: 'indigo' as const },
          description:
            'Cross-domain roll-up of asset ageing, lifecycle cohorts, proactive alerts, repairs, physical verification, buyback, and statutory disposal.',
        };

  return (
    <div className="space-y-6">
      <InAssetPageHeader
        title={headerConfig.title}
        badge={headerConfig.badge}
        description={headerConfig.description}
        asOfDate={asOfDate}
        tabs={availableTabs}
        activeTab={subTab}
        onTabChange={(id) => setSubTab(id as LifecycleTabId)}
      />

      {/* 1. ASSET AGE & LIFECYCLE TAB */}
      {subTab === 'age-lifecycle' && (
        <AssetAgeLifecycleView
          assets={domainAssets}
          currentUser={currentUser}
          onSelectAsset={onSelectAsset}
          onOpenDisposalModal={(asset) => onOpenDisposalModal(asset)}
          asOfDate={asOfDate}
        />
      )}

      {/* 1B. ENTERPRISE LIFECYCLE OPERATIONS WORKBENCH (Wave 6C + Wave 6H Governance) */}
      {subTab === 'lifecycle-operations' && (
        <EnterpriseLifecycleWorkbench
          currentUser={currentUser}
          assets={domainAssets}
          selectedCompanyId={selectedCompanyId ?? null}
          domain={domain}
          onRefreshAssets={onRefreshAssets}
        />
      )}

      {/* 2. ALERTS & REMINDERS TAB */}
      {subTab === 'alerts-reminders' && (
        <AlertsRemindersView
          assets={domainAssets}
          currentUser={currentUser}
          selectedCompanyId={selectedCompanyId ?? null}
          asOfDate={asOfDate}
          domain={domain}
          onSelectAsset={onSelectAsset}
          onOpenDisposalModal={(asset) => onOpenDisposalModal(asset)}
          onOpenAmcRenewalModal={onOpenAmcRenewalModal}
          onOpenContracts={onOpenContracts}
          refreshTrigger={refreshTrigger}
        />
      )}

      {/* 3. REPAIRS & MAINTENANCE TAB */}
      {subTab === 'repairs-maintenance' && (
        <RepairsMaintenanceView
          assets={domainAssets}
          currentUser={currentUser}
          onSelectAsset={onSelectAsset}
          onOpenDisposalModal={(asset) => onOpenDisposalModal(asset)}
          onOpenAmcRenewalModal={onOpenAmcRenewalModal}
          asOfDate={asOfDate}
          onRefreshAssets={onRefreshAssets || (() => {})}
        />
      )}

      {/* 4. DISPOSAL & RETIREMENT TAB */}
      {subTab === 'disposal-retirement' && (
        <DisposalRetirementView
          currentUser={currentUser}
          selectedCompanyId={selectedCompanyId ?? null}
          onSelectAsset={onSelectAsset}
          onOpenDisposalModal={(asset) => onOpenDisposalModal(asset || null)}
          asOfDate={asOfDate}
          refreshTrigger={refreshTrigger}
          domain={domain}
        />
      )}

      {/* 5. PHYSICAL ASSET VERIFICATION TAB */}
      {subTab === 'physical-verification' && (
        <PhysicalVerificationView
          currentUser={currentUser}
          assets={domainAssets}
          selectedCompanyId={selectedCompanyId}
          domain={domain}
          asOfDate={asOfDate}
          onSelectAsset={onSelectAsset}
          onRefreshAssets={onRefreshAssets}
        />
      )}

      {/* 6. EMPLOYEE IT ASSET BUYBACK TAB (ITAM & Unified Operations only) */}
      {subTab === 'employee-buyback' && domain !== 'EAM' && (
        <EmployeeBuybackView
          currentUser={currentUser}
          selectedCompanyId={selectedCompanyId}
          asOfDate={asOfDate}
          onRefreshAssets={onRefreshAssets}
        />
      )}
    </div>
  );
};
