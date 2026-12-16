import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  X,
  PlusCircle,
} from 'lucide-react';
import { InAssetAppId, InAssetWorkspace, RoleCode, User } from '../types/inasset.ts';
import { EditionProfile } from '../../shared/editionProfile.ts';
import { getPrimaryRoleLabel, hasPermission } from '../lib/rbacClient.ts';
import {
  buildConsolidatedSidebarSections,
  isConsolidatedItemActive,
} from '../lib/sidebarConfig.ts';

interface SidebarProps {
  activeWorkspace: InAssetWorkspace;
  allowedApps: InAssetAppId[];
  currentTab: string;
  onSelectTab: (tab: string) => void;
  onOpenHub: () => void;
  onOpenApp: (appId: InAssetAppId, targetTab?: string) => void;
  onOpenRegisterModal?: () => void;
  assetCount: number;
  itamAssetCount?: number;
  eamAssetCount?: number;
  pendingCloseCount: number;
  criticalAlertsCount?: number;
  userRole?: RoleCode;
  currentUser?: User | null;
  isCollapsed?: boolean;
  onToggleCollapse?: () => void;
  isMobileOpen?: boolean;
  onCloseMobile?: () => void;
  edition?: EditionProfile;
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeWorkspace,
  allowedApps,
  currentTab,
  onSelectTab,
  onOpenHub,
  onOpenApp,
  onOpenRegisterModal,
  assetCount,
  itamAssetCount = 0,
  eamAssetCount = 0,
  pendingCloseCount,
  criticalAlertsCount = 0,
  userRole,
  currentUser,
  isCollapsed = false,
  onToggleCollapse,
  isMobileOpen = false,
  onCloseMobile,
  edition,
}) => {
  const showLabels = !isCollapsed || isMobileOpen;
  const [toggledIds, setToggledIds] = useState<Record<string, boolean>>({});
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!isMobileOpen) return;
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      const trigger = document.getElementById('mobile-navigation-toggle');
      if (trigger?.getClientRects().length) trigger.focus({ preventScroll: true });
    };
  }, [isMobileOpen]);

  const toggleExpanded = (itemId: string) => {
    setToggledIds((prev) => ({ ...prev, [itemId]: !prev[itemId] }));
  };

  const sections = useMemo(
    () =>
      buildConsolidatedSidebarSections({
        allowedApps,
        counts: {
          assetCount,
          itamAssetCount,
          eamAssetCount,
          pendingCloseCount,
          criticalAlertsCount,
        },
        edition,
      }),
    [allowedApps, assetCount, itamAssetCount, eamAssetCount, pendingCloseCount, criticalAlertsCount, edition]
  );

  const canCreateAsset =
    (allowedApps.includes('operations') || allowedApps.includes('itam') || allowedApps.includes('eam')) &&
    hasPermission(currentUser, 'assets.create');

  const navigateTo = (workspace: InAssetWorkspace, tab: string) => {
    if (workspace === 'hub') {
      onOpenHub();
    } else if (workspace === activeWorkspace) {
      onSelectTab(tab);
    } else {
      onOpenApp(workspace, tab);
    }
    if (isMobileOpen && onCloseMobile) onCloseMobile();
  };

  return (
    <>
      {isMobileOpen && (
        <div
          onClick={onCloseMobile}
          style={{ backgroundColor: 'var(--ap-overlay-backdrop)' }}
          className="fixed inset-0 backdrop-blur-xs z-40 lg:hidden transition-opacity"
          aria-hidden="true"
        />
      )}

      <aside
        id="primary-enterprise-navigation"
        aria-label="Primary enterprise navigation"
        onKeyDown={(event) => {
          if (isMobileOpen && event.key === 'Escape') {
            event.preventDefault();
            onCloseMobile?.();
          }
        }}
        className={`ap-sidebar ap-sidebar-border border-r flex flex-col shrink-0 select-none h-full overflow-y-auto ${
          isMobileOpen
            ? 'fixed inset-y-0 left-0 z-50 w-[min(18rem,85vw)] shadow-2xl lg:static lg:w-60 lg:shadow-none'
            : isCollapsed
            ? 'hidden lg:flex w-16'
            : 'hidden lg:flex w-60'
        }`}
      >
        {/* Top Compact Navigation Header */}
        <div
          className={`h-11 px-3 border-b ap-sidebar-border flex items-center shrink-0 ${
            showLabels ? 'justify-between gap-2' : 'justify-center'
          }`}
        >
          {showLabels && (
            <span className="text-[11px] font-semibold uppercase tracking-wider ap-sidebar-muted truncate">
              Navigation
            </span>
          )}

          {onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              className="hidden lg:flex p-1.5 rounded-md ap-sidebar-item transition cursor-pointer shrink-0"
              title={isCollapsed ? 'Expand navigation' : 'Collapse navigation'}
              aria-label={isCollapsed ? 'Expand navigation' : 'Collapse navigation'}
            >
              {isCollapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
            </button>
          )}

          {isMobileOpen && onCloseMobile && (
            <button
              type="button"
              onClick={onCloseMobile}
              ref={closeButton}
              className="lg:hidden grid place-items-center size-10 rounded-md ap-sidebar-item transition cursor-pointer"
              aria-label="Close navigation menu"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Consolidated 5-Section Role-Aware Navigation */}
        <nav className={`flex-1 min-h-0 py-2.5 px-2 space-y-4 overflow-y-auto ${showLabels ? '[scrollbar-gutter:stable]' : ''}`}>
          {sections.map((section) => (
            <div key={section.id} className="space-y-0.5">
              {showLabels ? (
                <div className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider ap-sidebar-muted">
                  {section.title}
                </div>
              ) : (
                <div className="mx-2 my-1 border-t ap-sidebar-border" aria-hidden="true" />
              )}

              <ul className="space-y-0.5">
                {section.items.map((item) => {
                  const Icon = item.icon;
                  const isActive = isConsolidatedItemActive(item, activeWorkspace, currentTab);
                  const hasSubItems = Boolean(showLabels && item.subItems && item.subItems.length > 0);
                  const isExpanded = hasSubItems && Boolean(toggledIds[item.id]);

                  return (
                    <li key={item.id}>
                      <div className="flex items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => navigateTo(item.workspace, item.tab)}
                          title={
                            showLabels
                              ? item.workspaceHeading
                              : `${item.label} — ${item.workspaceHeading}`
                          }
                          aria-current={isActive ? 'page' : undefined}
                          className={`flex-1 min-w-0 rounded-md flex items-center transition-colors cursor-pointer relative ${
                            showLabels
                              ? 'justify-between px-2.5 py-2 text-xs'
                              : 'justify-center p-2.5 my-0.5'
                          } ${
                            isActive
                              ? 'ap-sidebar-item-active font-semibold'
                              : 'ap-sidebar-item font-medium'
                          }`}
                        >
                          <span
                            className={`flex items-center min-w-0 ${
                              showLabels ? 'gap-2.5' : 'justify-center'
                            }`}
                          >
                            <Icon className="w-4 h-4 shrink-0" />
                            {showLabels && <span className="truncate">{item.label}</span>}
                          </span>

                          {showLabels && item.count !== undefined && item.count !== null && item.count > 0 && (
                            <span
                              className="ml-2 text-[11px] font-mono tabular-nums shrink-0 opacity-85"
                              style={
                                !isActive && item.countTone === 'danger'
                                  ? { color: 'var(--ap-danger)' }
                                  : !isActive && item.countTone === 'warning'
                                  ? { color: 'var(--ap-warning)' }
                                  : undefined
                              }
                            >
                              {item.count}
                            </span>
                          )}

                          {!showLabels && isActive && (
                            <span
                              style={{ backgroundColor: 'var(--ap-sidebar-active-fg)' }}
                              className="absolute left-0.5 top-1/2 -translate-y-1/2 w-1 h-4 rounded-r"
                            />
                          )}
                        </button>

                        {hasSubItems && (
                          <button
                            type="button"
                            onClick={() => toggleExpanded(item.id)}
                            aria-expanded={isExpanded}
                            aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${item.label} sub-modules`}
                            className="p-1.5 rounded-md ap-sidebar-item transition cursor-pointer shrink-0 opacity-75 hover:opacity-100"
                          >
                            {isExpanded ? (
                              <ChevronDown className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5" />
                            )}
                          </button>
                        )}
                      </div>

                      {isExpanded && item.subItems && (
                        <ul className="mt-0.5 ml-3 pl-2.5 border-l ap-sidebar-border space-y-0.5">
                          {item.subItems.map((sub) => {
                            const subActive =
                              activeWorkspace === sub.workspace &&
                              (sub.tab === currentTab || Boolean(sub.matchTabs?.includes(currentTab)));
                            return (
                              <li key={sub.id}>
                                <button
                                  type="button"
                                  onClick={() => navigateTo(sub.workspace, sub.tab)}
                                  aria-current={subActive ? 'page' : undefined}
                                  className={`w-full text-left px-2 py-1.5 rounded-md text-[11.5px] transition-colors cursor-pointer truncate ${
                                    subActive
                                      ? 'ap-sidebar-item-active font-semibold'
                                      : 'ap-sidebar-item ap-sidebar-muted hover:opacity-100'
                                  }`}
                                >
                                  {sub.label}
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>

        {/* Footer: Quick Register Action + Role Scope */}
        <div className="mt-auto border-t ap-sidebar-border shrink-0 p-2 space-y-2">
          {canCreateAsset && onOpenRegisterModal && (
            <button
              type="button"
              onClick={() => {
                if (activeWorkspace !== 'operations' || currentTab !== 'assets') {
                  onOpenApp('operations', 'assets');
                }
                onOpenRegisterModal();
                if (isMobileOpen && onCloseMobile) onCloseMobile();
              }}
              title="Register New Asset"
              className={`w-full rounded-md ap-btn-primary flex items-center justify-center transition cursor-pointer ${
                showLabels ? 'gap-2 px-3 py-2 text-xs font-semibold' : 'p-2'
              }`}
            >
              <PlusCircle className="w-4 h-4 shrink-0" />
              {showLabels && <span className="truncate">Register Asset</span>}
            </button>
          )}

          {showLabels && (
            <div className="px-2 py-1 flex items-center justify-between gap-2 text-[11px] ap-sidebar-muted">
              <span className="truncate">Role</span>
              <span className="font-mono font-medium truncate max-w-[130px]">
                {currentUser ? getPrimaryRoleLabel(currentUser) : userRole || 'Authorized'}
              </span>
            </div>
          )}
        </div>
      </aside>
    </>
  );
};
