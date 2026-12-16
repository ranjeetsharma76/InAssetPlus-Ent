import React, { useMemo } from 'react';
import { EditionProfile } from '../../../shared/editionProfile.ts';
import { InAssetWorkspace } from '../../types/inasset.ts';
import {
  ConsolidatedSubNavItem,
  getModuleSubTabs,
  isConsolidatedSubItemActive,
} from '../../lib/sidebarConfig.ts';
import { EnterpriseTabItem, EnterpriseTabs } from '../ui/EnterprisePrimitives.tsx';

interface WorkspaceModuleTabsProps {
  moduleId?: string;
  items?: ConsolidatedSubNavItem[];
  activeWorkspace: InAssetWorkspace;
  currentTab: string;
  onSelectTab: (tab: string) => void;
  edition?: EditionProfile;
  ariaLabel?: string;
}

export const WorkspaceModuleTabs: React.FC<WorkspaceModuleTabsProps> = ({
  moduleId,
  items,
  activeWorkspace,
  currentTab,
  onSelectTab,
  edition,
  ariaLabel = 'Module sections',
}) => {
  const subTabs = useMemo(() => {
    if (items) return items;
    if (!moduleId) return [];
    return getModuleSubTabs(moduleId, edition);
  }, [items, moduleId, edition]);

  if (subTabs.length <= 1) return null;

  const activeSub =
    subTabs.find((s) => isConsolidatedSubItemActive(s, activeWorkspace, currentTab)) || subTabs[0];

  const tabItems: EnterpriseTabItem[] = subTabs.map((sub) => ({
    id: sub.tab,
    label: sub.label,
  }));

  return (
    <div className="ap-workspace-tabs-container mb-5 -mt-1">
      <EnterpriseTabs
        items={tabItems}
        activeId={activeSub.tab}
        onChange={onSelectTab}
        ariaLabel={ariaLabel}
        className="ap-workspace-tabs"
      />
    </div>
  );
};
