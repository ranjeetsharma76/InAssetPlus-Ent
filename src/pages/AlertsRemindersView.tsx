import React, { useState } from 'react';
import { Asset, User } from '../types/inasset.ts';
import { AssetDomain } from '../types/itamEam.ts';
import { UnifiedAlertsConsole } from '../components/alerts/UnifiedAlertsConsole.tsx';
import { AutomationIntegrationsPanel } from '../components/automation/AutomationIntegrationsPanel.tsx';
import { Bell, Zap } from 'lucide-react';

interface AlertsRemindersViewProps {
  assets: Asset[];
  currentUser: User | null;
  selectedCompanyId?: number | null;
  asOfDate: string;
  domain?: AssetDomain | 'ALL';
  onSelectAsset: (assetId: number) => void;
  onOpenDisposalModal?: (asset: Asset) => void;
  onOpenAmcRenewalModal?: (asset: Asset) => void;
  onOpenContracts?: () => void;
  refreshTrigger?: number;
}

export const AlertsRemindersView: React.FC<AlertsRemindersViewProps> = ({
  assets,
  currentUser,
  selectedCompanyId,
  asOfDate,
  domain = 'ALL',
  onSelectAsset,
  onOpenDisposalModal,
  onOpenAmcRenewalModal,
  onOpenContracts,
  refreshTrigger = 0,
}) => {
  const [viewMode, setViewMode] = useState<'alerts' | 'automation'>('alerts');

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setViewMode('alerts')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
            viewMode === 'alerts'
              ? 'bg-indigo-600 text-white shadow-sm'
              : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-50'
          }`}
        >
          <Bell className="w-3.5 h-3.5" />
          Unified Alerts Console
        </button>
        <button
          type="button"
          onClick={() => setViewMode('automation')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
            viewMode === 'automation'
              ? 'bg-indigo-600 text-white shadow-sm'
              : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-50'
          }`}
        >
          <Zap className="w-3.5 h-3.5" />
          Notification Rules, Webhooks & Automation
        </button>
      </div>

      {viewMode === 'alerts' ? (
        <UnifiedAlertsConsole
          asOfDate={asOfDate}
          selectedCompanyId={selectedCompanyId}
          domain={domain}
          assets={assets}
          currentUser={currentUser}
          onSelectAsset={onSelectAsset}
          onOpenDisposalModal={onOpenDisposalModal}
          onOpenAmcRenewalModal={onOpenAmcRenewalModal}
          onOpenContracts={onOpenContracts}
          refreshTrigger={refreshTrigger}
        />
      ) : (
        <AutomationIntegrationsPanel
          selectedCompanyId={selectedCompanyId}
          currentUser={currentUser}
          defaultSubTab="rules"
        />
      )}
    </div>
  );
};
