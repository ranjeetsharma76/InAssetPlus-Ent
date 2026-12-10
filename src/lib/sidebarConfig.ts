import React from 'react';
import {
  LayoutDashboard,
  Boxes,
  BookOpen,
  Repeat,
  Calculator,
  FileBarChart2,
  Database,
  ShieldCheck,
  ShieldAlert,
  HardDriveDownload,
  Users,
  CheckCircle2,
  Landmark,
  LineChart,
  Layers,
  LockKeyhole,
  Receipt,
  UserCheck,
  ClipboardList,
  Laptop,
  KeyRound,
  Factory,
  Network,
  Gauge,
  Package,
  TrendingUp,
  FileText,
  Scale,
  ArrowRightLeft,
  Palette,
  Webhook,
  Home,
  BellRing,
  ShoppingCart,
  ClipboardCheck,
  Settings,
} from 'lucide-react';
import { InAssetAppId, InAssetWorkspace } from '../types/inasset.ts';
import { HUB_APP_MAP } from './hubApps.ts';
import {
  EditionProfile,
  filterAllowedAppsByEdition,
  isTabAllowedInEdition,
} from '../../shared/editionProfile.ts';

export interface SidebarNavItem {
  id: string;
  label: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
  badge?: string | null;
  badgeColor?: string;
}

export interface SidebarAppTheme {
  activeBg: string;
  activeSubtext: string;
  activeBadge: string;
  hoverIcon: string;
  headerIconColor: string;
  headerIcon: React.ComponentType<{ className?: string }>;
}

export type ConsolidatedSectionId =
  | 'WORKSPACE'
  | 'ASSET_MANAGEMENT'
  | 'OPERATIONS'
  | 'INTELLIGENCE'
  | 'CONFIGURATION';

export interface ConsolidatedSubNavItem {
  id: string;
  label: string;
  workspace: InAssetWorkspace;
  tab: string;
  matchTabs?: string[];
}

export interface ConsolidatedNavItem {
  id: string;
  label: string;
  workspaceHeading: string;
  section: ConsolidatedSectionId;
  workspace: InAssetWorkspace;
  tab: string;
  requiredApp?: InAssetAppId;
  icon: React.ComponentType<{ className?: string }>;
  count?: number | null;
  countTone?: 'neutral' | 'warning' | 'danger';
  matchTabs?: string[];
  subItems?: ConsolidatedSubNavItem[];
}

export interface ConsolidatedNavSection {
  id: ConsolidatedSectionId;
  title: string;
  items: ConsolidatedNavItem[];
}

export interface BreadcrumbTrailNode {
  label: string;
  workspace?: InAssetWorkspace;
  tab?: string;
}

/**
 * Standardized Wave 7A Module Naming Registry
 * Concise sidebar navigation labels mapped to authoritative workspace headings.
 */
export const STANDARD_MODULE_HEADINGS: Record<
  string,
  { navLabel: string; workspaceHeading: string; section: string }
> = {
  home: {
    navLabel: 'Home',
    workspaceHeading: 'Enterprise Asset Hub',
    section: 'WORKSPACE',
  },
  actionCentre: {
    navLabel: 'Action Centre',
    workspaceHeading: 'Action Centre & Alerts',
    section: 'WORKSPACE',
  },
  myCustody: {
    navLabel: 'My Custody',
    workspaceHeading: 'Employee Self-Service Portal',
    section: 'WORKSPACE',
  },
  assetRegister: {
    navLabel: 'Asset Register',
    workspaceHeading: 'Unified Asset Register',
    section: 'ASSET MANAGEMENT',
  },
  finance: {
    navLabel: 'Finance',
    workspaceHeading: 'Asset Finance & Accounting',
    section: 'ASSET MANAGEMENT',
  },
  itam: {
    navLabel: 'ITAM',
    workspaceHeading: 'IT & Software Asset Management',
    section: 'ASSET MANAGEMENT',
  },
  eam: {
    navLabel: 'EAM',
    workspaceHeading: 'Enterprise Asset & Maintenance Management',
    section: 'ASSET MANAGEMENT',
  },
  procurement: {
    navLabel: 'Procurement',
    workspaceHeading: 'Asset Procurement Management',
    section: 'OPERATIONS',
  },
  contracts: {
    navLabel: 'Contracts',
    workspaceHeading: 'Contracts, Warranty & AMC',
    section: 'OPERATIONS',
  },
  verification: {
    navLabel: 'Verification',
    workspaceHeading: 'Physical Asset Verification',
    section: 'OPERATIONS',
  },
  capexBudget: {
    navLabel: 'CAPEX & Budget',
    workspaceHeading: 'CAPEX Planning & Forecasting',
    section: 'OPERATIONS',
  },
  reportsAnalytics: {
    navLabel: 'Reports & Analytics',
    workspaceHeading: 'Enterprise Reporting & Analytics',
    section: 'INTELLIGENCE',
  },
  governance: {
    navLabel: 'Governance',
    workspaceHeading: 'Risk, Compliance & Audit',
    section: 'INTELLIGENCE',
  },
  masterData: {
    navLabel: 'Master Data',
    workspaceHeading: 'Enterprise Master Data',
    section: 'CONFIGURATION',
  },
  administration: {
    navLabel: 'Administration',
    workspaceHeading: 'Enterprise Administration',
    section: 'CONFIGURATION',
  },
};

export interface ConsolidatedSidebarCounts {
  assetCount: number;
  itamAssetCount?: number;
  eamAssetCount?: number;
  pendingCloseCount: number;
  criticalAlertsCount: number;
}

export function buildConsolidatedSidebarSections(params: {
  allowedApps: InAssetAppId[];
  counts: ConsolidatedSidebarCounts;
  edition?: EditionProfile;
}): ConsolidatedNavSection[] {
  const { counts, edition } = params;
  const allowedApps = edition
    ? filterAllowedAppsByEdition(params.allowedApps, edition)
    : params.allowedApps;
  const hasApp = (app: InAssetAppId) => allowedApps.includes(app);
  const isPortalOnly = allowedApps.length === 1 && allowedApps[0] === 'portal';

  if (isPortalOnly) {
    return [
      {
        id: 'WORKSPACE',
        title: 'WORKSPACE',
        items: [
          {
            id: 'portal-verification',
            label: 'My Verification',
            workspaceHeading: 'Personal Custody Verification',
            section: 'WORKSPACE',
            workspace: 'portal',
            tab: 'my-verification',
            requiredApp: 'portal',
            icon: CheckCircle2,
            matchTabs: ['my-verification'],
          },
          {
            id: 'portal-assets',
            label: 'My Assigned Assets',
            workspaceHeading: 'My Assigned Assets',
            section: 'WORKSPACE',
            workspace: 'portal',
            tab: 'my-assets',
            requiredApp: 'portal',
            icon: ClipboardList,
            matchTabs: ['my-assets'],
          },
        ],
      },
    ];
  }

  const sections: ConsolidatedNavSection[] = [];

  // 1. WORKSPACE
  const workspaceItems: ConsolidatedNavItem[] = [];
  if (allowedApps.length > 0) {
    const singleApp = allowedApps.length === 1 ? allowedApps[0] : null;
    workspaceItems.push({
      id: 'home',
      label: STANDARD_MODULE_HEADINGS.home.navLabel,
      workspaceHeading: STANDARD_MODULE_HEADINGS.home.workspaceHeading,
      section: 'WORKSPACE',
      workspace: singleApp ? singleApp : 'hub',
      tab: singleApp ? HUB_APP_MAP[singleApp]?.defaultTab || 'dashboard' : 'hub',
      icon: Home,
      matchTabs: ['hub'],
    });
  }
  if (hasApp('operations')) {
    workspaceItems.push({
      id: 'action-centre',
      label: STANDARD_MODULE_HEADINGS.actionCentre.navLabel,
      workspaceHeading: STANDARD_MODULE_HEADINGS.actionCentre.workspaceHeading,
      section: 'WORKSPACE',
      workspace: 'operations',
      tab: 'action-centre',
      requiredApp: 'operations',
      icon: BellRing,
      count: counts.criticalAlertsCount > 0 ? counts.criticalAlertsCount : null,
      countTone: counts.criticalAlertsCount > 0 ? 'danger' : 'neutral',
      matchTabs: ['action-centre', 'alerts-reminders'],
    });
  }
  if (hasApp('portal')) {
    workspaceItems.push({
      id: 'my-custody',
      label: STANDARD_MODULE_HEADINGS.myCustody.navLabel,
      workspaceHeading: STANDARD_MODULE_HEADINGS.myCustody.workspaceHeading,
      section: 'WORKSPACE',
      workspace: 'portal',
      tab: 'my-verification',
      requiredApp: 'portal',
      icon: UserCheck,
      matchTabs: ['my-verification', 'my-assets'],
      subItems: [
        { id: 'my-verification', label: 'My Verification', workspace: 'portal', tab: 'my-verification' },
        { id: 'my-assets', label: 'My Assigned Assets', workspace: 'portal', tab: 'my-assets' },
      ],
    });
  }
  if (workspaceItems.length > 0) {
    sections.push({ id: 'WORKSPACE', title: 'WORKSPACE', items: workspaceItems });
  }

  // 2. ASSET MANAGEMENT (Core Register -> Specialized ITAM/EAM -> Downstream Finance)
  const assetManagementItems: ConsolidatedNavItem[] = [];
  if (hasApp('operations')) {
    assetManagementItems.push({
      id: 'asset-register',
      label: STANDARD_MODULE_HEADINGS.assetRegister.navLabel,
      workspaceHeading: STANDARD_MODULE_HEADINGS.assetRegister.workspaceHeading,
      section: 'ASSET_MANAGEMENT',
      workspace: 'operations',
      tab: 'assets',
      requiredApp: 'operations',
      icon: Boxes,
      count: counts.assetCount > 0 ? counts.assetCount : null,
      countTone: 'neutral',
      matchTabs: [
        'assets',
        'dashboard',
        'catalog',
        'lifecycle',
        'age-lifecycle',
        'repairs-maintenance',
        'disposal-retirement',
        'disposals',
        'asset-detail',
      ],
      subItems: [
        { id: 'op-assets', label: 'Unified Register', workspace: 'operations', tab: 'assets', matchTabs: ['assets', 'asset-detail'] },
        { id: 'op-dashboard', label: 'Operations Overview', workspace: 'operations', tab: 'dashboard' },
        { id: 'op-lifecycle', label: 'Asset Lifecycle', workspace: 'operations', tab: 'lifecycle', matchTabs: ['lifecycle', 'age-lifecycle', 'repairs-maintenance', 'disposal-retirement', 'disposals'] },
        { id: 'op-catalog', label: 'Asset Catalog', workspace: 'operations', tab: 'catalog' },
      ],
    });
  }
  if (hasApp('itam')) {
    assetManagementItems.push({
      id: 'itam',
      label: STANDARD_MODULE_HEADINGS.itam.navLabel,
      workspaceHeading: STANDARD_MODULE_HEADINGS.itam.workspaceHeading,
      section: 'ASSET_MANAGEMENT',
      workspace: 'itam',
      tab: 'itam-overview',
      requiredApp: 'itam',
      icon: Laptop,
      count: (counts.itamAssetCount ?? 0) > 0 ? counts.itamAssetCount! : null,
      countTone: 'neutral',
      matchTabs: [
        'itam-overview',
        'itam-hardware',
        'itam-software',
        'itam-operations',
        'itam-lifecycle',
        'itam-age',
        'itam-alerts',
        'itam-repairs',
        'itam-disposals',
        'itam-verification',
        'itam-buyback',
        'itam-catalog',
        'itam-platform',
        'itam-reports',
        'asset-detail',
      ],
      subItems: [
        { id: 'itam-overview', label: 'Overview', workspace: 'itam', tab: 'itam-overview' },
        { id: 'itam-hardware', label: 'IT Hardware (HAM)', workspace: 'itam', tab: 'itam-hardware' },
        { id: 'itam-software', label: 'Software & Licenses (SAM)', workspace: 'itam', tab: 'itam-software' },
        { id: 'itam-operations', label: 'CMDB & IT Ops', workspace: 'itam', tab: 'itam-operations' },
        { id: 'itam-lifecycle', label: 'Lifecycle & Buyback', workspace: 'itam', tab: 'itam-lifecycle', matchTabs: ['itam-lifecycle', 'itam-age', 'itam-alerts', 'itam-repairs', 'itam-disposals', 'itam-verification', 'itam-buyback'] },
        { id: 'itam-catalog', label: 'Hardware Catalog', workspace: 'itam', tab: 'itam-catalog' },
        { id: 'itam-platform', label: 'IT Contracts', workspace: 'itam', tab: 'itam-platform' },
        { id: 'itam-reports', label: 'ITAM Reports', workspace: 'itam', tab: 'itam-reports' },
      ],
    });
  }
  if (hasApp('eam')) {
    assetManagementItems.push({
      id: 'eam',
      label: STANDARD_MODULE_HEADINGS.eam.navLabel,
      workspaceHeading: STANDARD_MODULE_HEADINGS.eam.workspaceHeading,
      section: 'ASSET_MANAGEMENT',
      workspace: 'eam',
      tab: 'eam-overview',
      requiredApp: 'eam',
      icon: Factory,
      count: (counts.eamAssetCount ?? 0) > 0 ? counts.eamAssetCount! : null,
      countTone: 'neutral',
      matchTabs: [
        'eam-overview',
        'eam-hierarchy',
        'eam-maintenance',
        'eam-meters',
        'eam-spare-parts',
        'eam-lifecycle',
        'eam-age',
        'eam-alerts',
        'eam-repairs',
        'eam-disposals',
        'eam-verification',
        'eam-catalog',
        'eam-platform',
        'eam-reports',
        'asset-detail',
      ],
      subItems: [
        { id: 'eam-overview', label: 'Overview', workspace: 'eam', tab: 'eam-overview' },
        { id: 'eam-hierarchy', label: 'Equipment & Hierarchy', workspace: 'eam', tab: 'eam-hierarchy' },
        { id: 'eam-maintenance', label: 'Maintenance & Reliability', workspace: 'eam', tab: 'eam-maintenance' },
        { id: 'eam-meters', label: 'PM, Meters & Safety', workspace: 'eam', tab: 'eam-meters' },
        { id: 'eam-spare-parts', label: 'Spare Parts (MRO)', workspace: 'eam', tab: 'eam-spare-parts' },
        { id: 'eam-lifecycle', label: 'Lifecycle & Audits', workspace: 'eam', tab: 'eam-lifecycle', matchTabs: ['eam-lifecycle', 'eam-age', 'eam-alerts', 'eam-repairs', 'eam-disposals', 'eam-verification'] },
        { id: 'eam-catalog', label: 'Equipment Catalog', workspace: 'eam', tab: 'eam-catalog' },
        { id: 'eam-platform', label: 'Plant Contracts', workspace: 'eam', tab: 'eam-platform' },
        { id: 'eam-reports', label: 'EAM Reports', workspace: 'eam', tab: 'eam-reports' },
      ],
    });
  }
  if (hasApp('finance')) {
    assetManagementItems.push({
      id: 'finance',
      label: STANDARD_MODULE_HEADINGS.finance.navLabel,
      workspaceHeading: STANDARD_MODULE_HEADINGS.finance.workspaceHeading,
      section: 'ASSET_MANAGEMENT',
      workspace: 'finance',
      tab: 'fin-overview',
      requiredApp: 'finance',
      icon: Landmark,
      count: counts.pendingCloseCount > 0 ? counts.pendingCloseCount : null,
      countTone: counts.pendingCloseCount > 0 ? 'warning' : 'neutral',
      matchTabs: [
        'fin-overview',
        'financial-centre',
        'finance-dashboard',
        'fin-schedules',
        'fin-tax',
        'fin-close',
        'closes',
        'fin-reconciliation',
        'fin-disposals',
        'fin-buyback',
        'fin-register',
        'fin-books',
        'asset-detail',
      ],
      subItems: [
        { id: 'fin-overview', label: 'Overview', workspace: 'finance', tab: 'fin-overview', matchTabs: ['fin-overview', 'financial-centre', 'finance-dashboard'] },
        { id: 'fin-schedules', label: 'Book Schedules', workspace: 'finance', tab: 'fin-schedules' },
        { id: 'fin-tax', label: 'Income Tax Blocks', workspace: 'finance', tab: 'fin-tax' },
        { id: 'fin-close', label: 'Financial Year Close', workspace: 'finance', tab: 'fin-close', matchTabs: ['fin-close', 'closes'] },
        { id: 'fin-reconciliation', label: 'Reconciliation', workspace: 'finance', tab: 'fin-reconciliation' },
        { id: 'fin-disposals', label: 'Disposal P&L & Buyback', workspace: 'finance', tab: 'fin-disposals', matchTabs: ['fin-disposals', 'fin-buyback'] },
        { id: 'fin-register', label: 'Valuation Register', workspace: 'finance', tab: 'fin-register' },
        { id: 'fin-books', label: 'Financial Books', workspace: 'finance', tab: 'fin-books' },
      ],
    });
  }
  if (assetManagementItems.length > 0) {
    sections.push({
      id: 'ASSET_MANAGEMENT',
      title: 'ASSET MANAGEMENT',
      items: assetManagementItems,
    });
  }

  // 3. OPERATIONS (Chronological Plan -> Procure -> Contracts -> Physical Audit)
  const operationsItems: ConsolidatedNavItem[] = [];
  if (hasApp('operations')) {
    operationsItems.push(
      {
        id: 'capex-budget',
        label: STANDARD_MODULE_HEADINGS.capexBudget.navLabel,
        workspaceHeading: STANDARD_MODULE_HEADINGS.capexBudget.workspaceHeading,
        section: 'OPERATIONS',
        workspace: 'operations',
        tab: 'budget-forecast',
        requiredApp: 'operations',
        icon: TrendingUp,
        matchTabs: ['budget-forecast', 'budget-forecast-itam', 'budget-forecast-eam'],
      },
      {
        id: 'procurement',
        label: STANDARD_MODULE_HEADINGS.procurement.navLabel,
        workspaceHeading: STANDARD_MODULE_HEADINGS.procurement.workspaceHeading,
        section: 'OPERATIONS',
        workspace: 'operations',
        tab: 'procurement',
        requiredApp: 'operations',
        icon: ShoppingCart,
        matchTabs: ['procurement'],
      },
      {
        id: 'contracts',
        label: STANDARD_MODULE_HEADINGS.contracts.navLabel,
        workspaceHeading: STANDARD_MODULE_HEADINGS.contracts.workspaceHeading,
        section: 'OPERATIONS',
        workspace: 'operations',
        tab: 'contracts',
        requiredApp: 'operations',
        icon: FileText,
        matchTabs: ['contracts', 'platform-shared'],
      },
      {
        id: 'verification',
        label: STANDARD_MODULE_HEADINGS.verification.navLabel,
        workspaceHeading: STANDARD_MODULE_HEADINGS.verification.workspaceHeading,
        section: 'OPERATIONS',
        workspace: 'operations',
        tab: 'physical-verification',
        requiredApp: 'operations',
        icon: ClipboardCheck,
        matchTabs: ['physical-verification', 'verification'],
      }
    );
  }
  if (operationsItems.length > 0) {
    sections.push({ id: 'OPERATIONS', title: 'OPERATIONS', items: operationsItems });
  }

  // 4. INTELLIGENCE
  const intelligenceItems: ConsolidatedNavItem[] = [];
  if (hasApp('operations')) {
    intelligenceItems.push({
      id: 'reports-analytics',
      label: STANDARD_MODULE_HEADINGS.reportsAnalytics.navLabel,
      workspaceHeading: STANDARD_MODULE_HEADINGS.reportsAnalytics.workspaceHeading,
      section: 'INTELLIGENCE',
      workspace: 'operations',
      tab: 'reports',
      requiredApp: 'operations',
      icon: FileBarChart2,
      matchTabs: ['reports'],
    });
  }
  if (hasApp('admin')) {
    intelligenceItems.push({
      id: 'governance',
      label: STANDARD_MODULE_HEADINGS.governance.navLabel,
      workspaceHeading: STANDARD_MODULE_HEADINGS.governance.workspaceHeading,
      section: 'INTELLIGENCE',
      workspace: 'admin',
      tab: 'admin-security',
      requiredApp: 'admin',
      icon: ShieldAlert,
      matchTabs: ['admin-security', 'governance'],
    });
  }
  if (intelligenceItems.length > 0) {
    sections.push({ id: 'INTELLIGENCE', title: 'INTELLIGENCE', items: intelligenceItems });
  }

  // 5. CONFIGURATION
  const configItems: ConsolidatedNavItem[] = [];
  if (hasApp('admin')) {
    configItems.push(
      {
        id: 'master-data',
        label: STANDARD_MODULE_HEADINGS.masterData.navLabel,
        workspaceHeading: STANDARD_MODULE_HEADINGS.masterData.workspaceHeading,
        section: 'CONFIGURATION',
        workspace: 'admin',
        tab: 'master-data',
        requiredApp: 'admin',
        icon: Database,
        matchTabs: ['master-data'],
      },
      {
        id: 'administration',
        label: STANDARD_MODULE_HEADINGS.administration.navLabel,
        workspaceHeading: STANDARD_MODULE_HEADINGS.administration.workspaceHeading,
        section: 'CONFIGURATION',
        workspace: 'admin',
        tab: 'admin-users',
        requiredApp: 'admin',
        icon: Settings,
        matchTabs: [
          'admin-users',
          'admin-appearance',
          'admin-backup',
          'admin-secrets',
          'admin-db-migration',
          'admin-automation',
        ],
        subItems: [
          { id: 'admin-users', label: 'Users & Access', workspace: 'admin', tab: 'admin-users' },
          { id: 'admin-appearance', label: 'Appearance & Branding', workspace: 'admin', tab: 'admin-appearance' },
          { id: 'admin-secrets', label: 'Secret Management', workspace: 'admin', tab: 'admin-secrets' },
          { id: 'admin-backup', label: 'Backup & Restore', workspace: 'admin', tab: 'admin-backup' },
          { id: 'admin-db-migration', label: 'Database Migration', workspace: 'admin', tab: 'admin-db-migration' },
          { id: 'admin-automation', label: 'Notifications & Integrations', workspace: 'admin', tab: 'admin-automation' },
        ],
      }
    );
  }
  if (configItems.length > 0) {
    sections.push({ id: 'CONFIGURATION', title: 'CONFIGURATION', items: configItems });
  }

  if (!edition) {
    return sections;
  }

  return sections.map((section) => ({
    ...section,
    items: section.items.map((item) =>
      item.subItems
        ? {
            ...item,
            subItems: item.subItems.filter((sub) => isTabAllowedInEdition(sub.tab, edition)),
          }
        : item
    ),
  }));
}

export function getModuleSubTabs(
  moduleId: string,
  edition?: EditionProfile
): ConsolidatedSubNavItem[] {
  const sections = buildConsolidatedSidebarSections({
    allowedApps: ['itam', 'eam', 'operations', 'finance', 'admin', 'portal'],
    counts: {
      assetCount: 0,
      itamAssetCount: 0,
      eamAssetCount: 0,
      pendingCloseCount: 0,
      criticalAlertsCount: 0,
    },
    edition,
  });
  for (const section of sections) {
    const found = section.items.find((item) => item.id === moduleId);
    if (found?.subItems) {
      return found.subItems;
    }
  }
  return [];
}

export function isConsolidatedItemActive(
  item: ConsolidatedNavItem,
  activeWorkspace: InAssetWorkspace,
  currentTab: string
): boolean {
  if (item.id === 'home') {
    return activeWorkspace === 'hub';
  }
  if (activeWorkspace !== item.workspace) return false;
  if (item.matchTabs && item.matchTabs.includes(currentTab)) return true;
  if (item.tab === currentTab) return true;
  return false;
}

export function isConsolidatedSubItemActive(
  sub: ConsolidatedSubNavItem,
  activeWorkspace: InAssetWorkspace,
  currentTab: string
): boolean {
  if (activeWorkspace !== sub.workspace) return false;
  if (sub.matchTabs && sub.matchTabs.includes(currentTab)) return true;
  return sub.tab === currentTab;
}

export function resolveBreadcrumbTrail(
  activeWorkspace: InAssetWorkspace,
  currentTab: string,
  allowedApps: InAssetAppId[],
  selectedAssetLabel?: string | null
): BreadcrumbTrailNode[] {
  const canOpenHub = allowedApps.length > 1;
  const trail: BreadcrumbTrailNode[] = [];

  if (activeWorkspace === 'hub') {
    return [{ label: 'Home' }, { label: STANDARD_MODULE_HEADINGS.home.workspaceHeading }];
  }

  if (canOpenHub) {
    trail.push({ label: 'Home', workspace: 'hub', tab: 'hub' });
  }

  const sections = buildConsolidatedSidebarSections({
    allowedApps,
    counts: {
      assetCount: 0,
      itamAssetCount: 0,
      eamAssetCount: 0,
      pendingCloseCount: 0,
      criticalAlertsCount: 0,
    },
  });

  for (const section of sections) {
    for (const item of section.items) {
      if (isConsolidatedItemActive(item, activeWorkspace, currentTab)) {
        trail.push({
          label: item.label,
          workspace: item.workspace,
          tab: item.tab,
        });
        if (currentTab === 'asset-detail') {
          trail.push({ label: selectedAssetLabel || 'Asset 360 Detail' });
        } else if (item.subItems) {
          const activeSub = item.subItems.find((s) =>
            isConsolidatedSubItemActive(s, activeWorkspace, currentTab)
          );
          if (activeSub && activeSub.label !== item.label) {
            trail.push({ label: activeSub.label });
          }
        }
        return trail;
      }
    }
  }

  // Fallback for Employee Self-Service when opened by multi-app user
  if (activeWorkspace === 'portal') {
    trail.push({ label: 'Employee Self-Service', workspace: 'portal', tab: 'my-verification' });
    trail.push({
      label: currentTab === 'my-assets' ? 'My Assigned Assets' : 'My Verification',
    });
    return trail;
  }

  trail.push({ label: currentTab });
  return trail;
}

/* -------------------------------------------------------------------------- */
/* Backward-Compatible Legacy Exports (preserved for existing callers)         */
/* -------------------------------------------------------------------------- */

export const APP_SIDEBAR_THEME: Record<InAssetAppId, SidebarAppTheme> = {
  itam: {
    activeBg: 'ap-sidebar-item-active font-semibold',
    activeSubtext: 'opacity-85',
    activeBadge: 'opacity-90',
    hoverIcon: '',
    headerIconColor: '',
    headerIcon: Laptop,
  },
  eam: {
    activeBg: 'ap-sidebar-item-active font-semibold',
    activeSubtext: 'opacity-85',
    activeBadge: 'opacity-90',
    hoverIcon: '',
    headerIconColor: '',
    headerIcon: Factory,
  },
  operations: {
    activeBg: 'ap-sidebar-item-active font-semibold',
    activeSubtext: 'opacity-85',
    activeBadge: 'opacity-90',
    hoverIcon: '',
    headerIconColor: '',
    headerIcon: Boxes,
  },
  finance: {
    activeBg: 'ap-sidebar-item-active font-semibold',
    activeSubtext: 'opacity-85',
    activeBadge: 'opacity-90',
    hoverIcon: '',
    headerIconColor: '',
    headerIcon: Landmark,
  },
  admin: {
    activeBg: 'ap-sidebar-item-active font-semibold',
    activeSubtext: 'opacity-85',
    activeBadge: 'opacity-90',
    hoverIcon: '',
    headerIconColor: '',
    headerIcon: ShieldCheck,
  },
  portal: {
    activeBg: 'ap-sidebar-item-active font-semibold',
    activeSubtext: 'opacity-85',
    activeBadge: 'opacity-90',
    hoverIcon: '',
    headerIconColor: '',
    headerIcon: UserCheck,
  },
};

export function buildSidebarNavItems(
  activeApp: InAssetAppId,
  counts: ConsolidatedSidebarCounts
): SidebarNavItem[] {
  const {
    assetCount,
    itamAssetCount = 0,
    eamAssetCount = 0,
    pendingCloseCount,
    criticalAlertsCount,
  } = counts;

  switch (activeApp) {
    case 'itam':
      return [
        { id: 'itam-overview', label: 'ITAM Overview', description: 'HAM/SAM KPIs, refresh & alerts', icon: LayoutDashboard, badge: null },
        { id: 'itam-hardware', label: 'IT Hardware (HAM)', description: 'Endpoints, OS, IP/MAC & custody', icon: Laptop, badge: itamAssetCount > 0 ? `${itamAssetCount}` : null },
        { id: 'itam-software', label: 'Software & Licenses (SAM)', description: 'Seats, renewals & reclamation', icon: KeyRound, badge: null },
        { id: 'itam-operations', label: 'CMDB & IT Ops', description: 'Discovery drift, CMDB, true-up & incidents', icon: ShieldCheck, badge: null },
        { id: 'itam-lifecycle', label: 'IT Lifecycle & Buyback', description: 'Refresh, alerts, repairs & buyback', icon: Repeat, badge: null },
        { id: 'itam-catalog', label: 'IT Hardware Catalog', description: 'Approved laptops, servers & specs', icon: BookOpen, badge: null },
        { id: 'itam-platform', label: 'IT Contracts & AMCs', description: 'WAN links, Cloud IaaS, AMCs & leases', icon: FileText, badge: null },
        { id: 'itam-reports', label: 'ITAM Reports', description: 'PO, refresh age & IT clearance', icon: FileBarChart2, badge: null },
      ];
    case 'eam':
      return [
        { id: 'eam-overview', label: 'EAM Overview', description: 'Physical fleet, PM & safety KPIs', icon: LayoutDashboard, badge: null },
        { id: 'eam-hierarchy', label: 'Equipment & Hierarchy', description: 'Asset table & Building > Floor tree', icon: Network, badge: eamAssetCount > 0 ? `${eamAssetCount}` : null },
        { id: 'eam-maintenance', label: 'Maintenance & Reliability', description: 'PM plans, WOs, MTBF/MTTR & recalls', icon: ClipboardList, badge: null },
        { id: 'eam-meters', label: 'PM, Meters & Safety', description: 'PM due dates, meters & calibration', icon: Gauge, badge: null },
        { id: 'eam-spare-parts', label: 'Spare Parts (MRO)', description: 'MRO storerooms & reorder alerts', icon: Package, badge: null },
        { id: 'eam-lifecycle', label: 'EAM Lifecycle & Audits', description: 'Useful life, alerts, repairs & audits', icon: Repeat, badge: null },
        { id: 'eam-catalog', label: 'Equipment Catalog', description: 'Plant, HVAC & fleet standards', icon: BookOpen, badge: null },
        { id: 'eam-platform', label: 'Plant Contracts & AMCs', description: 'Plant AMCs, leases & vendor SLAs', icon: FileText, badge: null },
        { id: 'eam-reports', label: 'EAM Reports', description: 'Site, PO & plant audit registers', icon: FileBarChart2, badge: null },
      ];
    case 'operations':
      return [
        { id: 'dashboard', label: 'Operations Overview', description: 'Fleet metrics, charts & alerts', icon: LayoutDashboard, badge: null },
        { id: 'assets', label: 'Asset Register', description: 'Unified Asset Register', icon: Boxes, badge: assetCount > 0 ? `${assetCount}` : null },
        { id: 'alerts-reminders', label: 'Action Centre', description: 'Action Centre & Alerts', icon: BellRing, badge: criticalAlertsCount > 0 ? `${criticalAlertsCount}` : null },
        { id: 'procurement', label: 'Procurement', description: 'Asset Procurement Management', icon: ShoppingCart, badge: null },
        { id: 'contracts', label: 'Contracts', description: 'Contracts, Warranty & AMC', icon: FileText, badge: null },
        { id: 'physical-verification', label: 'Verification', description: 'Physical Asset Verification', icon: ClipboardCheck, badge: null },
        { id: 'budget-forecast', label: 'CAPEX & Budget', description: 'CAPEX Planning & Forecasting', icon: TrendingUp, badge: null },
        { id: 'reports', label: 'Reports & Analytics', description: 'Enterprise Reporting & Analytics', icon: FileBarChart2, badge: null },
      ];
    case 'finance':
      return [
        { id: 'fin-overview', label: 'Finance Overview', description: 'Capitalization, charts & gate test', icon: LineChart, badge: null },
        { id: 'fin-schedules', label: 'Book Schedules', description: 'SLM vs WDV period modeling', icon: Calculator, badge: null },
        { id: 'fin-tax', label: 'Income Tax Blocks', description: 'Sec 32 WDV & half-year rules', icon: Layers, badge: null },
        { id: 'fin-close', label: 'Financial Year Close', description: 'Maker-Checker statutory lock', icon: LockKeyhole, badge: pendingCloseCount > 0 ? `${pendingCloseCount}` : null },
        { id: 'fin-reconciliation', label: 'Reconciliation', description: 'Book value vs physical audit', icon: Scale, badge: null },
        { id: 'fin-disposals', label: 'Disposal P&L & Buyback', description: 'Write-offs, salvage & IT buyback', icon: Receipt, badge: null },
        { id: 'fin-register', label: 'Valuation Register', description: 'Asset-level NBV & book drilldown', icon: Boxes, badge: assetCount > 0 ? `${assetCount}` : null },
        { id: 'fin-books', label: 'Financial Books', description: 'Multi-book ledgers & primary book', icon: Layers, badge: null },
      ];
    case 'admin':
      return [
        { id: 'admin-users', label: 'Users & Access', description: 'App access, roles & AD/SSO', icon: Users, badge: null },
        { id: 'master-data', label: 'Master Data', description: 'Enterprise Master Data', icon: Database, badge: null },
        { id: 'admin-security', label: 'Governance', description: 'Risk, Compliance & Audit', icon: ShieldAlert, badge: null },
        { id: 'admin-secrets', label: 'Secret Management', description: 'RMK/DEK keys, vault & DR recovery', icon: KeyRound, badge: null },
        { id: 'admin-backup', label: 'Backup & Restore', description: 'Snapshots, schedules & recovery', icon: HardDriveDownload, badge: null },
        { id: 'admin-appearance', label: 'Appearance & Branding', description: 'Org palettes, modes & company themes', icon: Palette, badge: null },
        { id: 'admin-db-migration', label: 'Database Migration', description: 'SQLite to SQL Server cutover & sync', icon: ArrowRightLeft, badge: null },
        { id: 'admin-automation', label: 'Notifications & Integrations', description: 'Webhooks, ERP hooks, DLQ & automation', icon: Webhook, badge: null },
      ];
    case 'portal':
      return [
        { id: 'my-verification', label: 'My Verification', description: 'Confirm physical custody audits', icon: CheckCircle2, badge: null },
        { id: 'my-assets', label: 'My Assigned Assets', description: 'Personal custody & clearance', icon: ClipboardList, badge: null },
      ];
  }
}

export function isSidebarNavActive(itemId: string, currentTab: string): boolean {
  if (currentTab === itemId) return true;
  if (
    itemId === 'lifecycle' &&
    ['age-lifecycle', 'repairs-maintenance', 'disposal-retirement', 'disposals'].includes(currentTab)
  ) {
    return true;
  }
  if (itemId === 'alerts-reminders' && currentTab === 'action-centre') return true;
  if (itemId === 'contracts' && currentTab === 'platform-shared') return true;
  if (itemId === 'physical-verification' && currentTab === 'verification') return true;
  if (
    itemId === 'itam-lifecycle' &&
    ['itam-age', 'itam-alerts', 'itam-repairs', 'itam-disposals', 'itam-verification', 'itam-buyback'].includes(currentTab)
  ) {
    return true;
  }
  if (
    itemId === 'eam-lifecycle' &&
    ['eam-age', 'eam-alerts', 'eam-repairs', 'eam-disposals', 'eam-verification'].includes(currentTab)
  ) {
    return true;
  }
  if (itemId === 'fin-overview' && (currentTab === 'financial-centre' || currentTab === 'finance-dashboard')) {
    return true;
  }
  if (itemId === 'fin-close' && currentTab === 'closes') return true;
  if (itemId === 'budget-forecast' && ['budget-forecast-itam', 'budget-forecast-eam'].includes(currentTab)) {
    return true;
  }
  if (itemId === 'fin-disposals' && currentTab === 'fin-buyback') return true;
  if (itemId === 'admin-security' && currentTab === 'governance') return true;
  return false;
}
