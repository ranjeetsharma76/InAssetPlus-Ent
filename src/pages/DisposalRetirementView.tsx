import React from 'react';
import { User, Asset } from '../types/inasset.ts';
import { DisposalsView } from './DisposalsView.tsx';

interface DisposalRetirementViewProps {
  currentUser: User | null;
  selectedCompanyId?: number | null;
  onSelectAsset: (assetId: number) => void;
  onOpenDisposalModal: (asset?: Asset | null) => void;
  asOfDate: string;
  refreshTrigger?: number;
  domain?: 'ITAM' | 'EAM' | 'ALL';
}

export const DisposalRetirementView: React.FC<DisposalRetirementViewProps> = ({
  currentUser,
  selectedCompanyId = null,
  onSelectAsset,
  onOpenDisposalModal,
  refreshTrigger = 0,
  domain = 'ALL',
}) => {
  return (
    <div className="space-y-6">
      <DisposalsView
        currentUser={currentUser}
        selectedCompanyId={selectedCompanyId}
        onSelectAsset={onSelectAsset}
        onOpenDisposalModal={() => onOpenDisposalModal(null)}
        refreshTrigger={refreshTrigger}
        domain={domain}
      />
    </div>
  );
};
