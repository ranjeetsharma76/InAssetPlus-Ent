import React, { useState, useEffect } from 'react';
import { Asset, User } from '../types/inasset.ts';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import { DisposalRetirementView } from './DisposalRetirementView.tsx';
import { EmployeeBuybackView } from './EmployeeBuybackView.tsx';
import { Receipt, Laptop } from 'lucide-react';

interface FinanceDisposalBuybackViewProps {
  currentUser: User | null;
  selectedCompanyId?: number | null;
  asOfDate: string;
  onSelectAsset: (assetId: number) => void;
  onOpenDisposalModal: (asset?: Asset | null) => void;
  onRefreshAssets?: () => void;
  refreshTrigger?: number;
  initialSubTab?: 'disposals' | 'buyback';
}

export const FinanceDisposalBuybackView: React.FC<FinanceDisposalBuybackViewProps> = ({
  currentUser,
  selectedCompanyId = null,
  asOfDate,
  onSelectAsset,
  onOpenDisposalModal,
  onRefreshAssets,
  refreshTrigger = 0,
  initialSubTab = 'disposals',
}) => {
  const [activeSubTab, setActiveSubTab] = useState<'disposals' | 'buyback'>(initialSubTab);

  useEffect(() => {
    setActiveSubTab(initialSubTab);
  }, [initialSubTab]);

  return (
    <div className="space-y-6">
      <InAssetPageHeader
        title="Disposal P&L & Buyback Settlement"
        badge={{ label: 'Asset Finance', tone: 'emerald' }}
        description="Review fixed-asset derecognition gain/loss postings, scrap salvage proceeds, and employee IT buyback valuations."
        asOfDate={asOfDate}
        tabs={[
          { id: 'disposals', label: 'Disposal Write-Offs & P&L', icon: Receipt },
          { id: 'buyback', label: 'Employee IT Buyback Settlement', icon: Laptop },
        ]}
        activeTab={activeSubTab}
        onTabChange={(id) => setActiveSubTab(id as 'disposals' | 'buyback')}
      />

      {activeSubTab === 'disposals' && (
        <DisposalRetirementView
          currentUser={currentUser}
          selectedCompanyId={selectedCompanyId}
          onSelectAsset={onSelectAsset}
          onOpenDisposalModal={onOpenDisposalModal}
          asOfDate={asOfDate}
          refreshTrigger={refreshTrigger}
        />
      )}

      {activeSubTab === 'buyback' && (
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
