import { InAssetAppId, RoleCode, User } from '../types/inasset.ts';

export interface HubAppDefinition {
  id: InAssetAppId;
  name: string;
  shortName: string;
  tagline: string;
  description: string;
  /** One-line summary shown on the Hub app card (full description is the tooltip). */
  summary: string;
  defaultTab: string;
  accentBg: string;
  accentText: string;
  accentBorder: string;
  accentSolid: string;
  accentHover: string;
  modules: string[];
}

export const HUB_APPS: HubAppDefinition[] = [
  {
    id: 'operations',
    name: 'Unified Asset Register',
    shortName: 'Asset Register',
    tagline: 'Unified Asset Operations, Procurement, Contracts & Verification',
    description:
      'Authoritative enterprise asset register across General, ITAM, and EAM assets: custody, procurement, contracts & AMCs, physical verification, CAPEX planning, and reporting.',
    summary: 'Register, custody, procurement, contracts and verification for every asset.',
    defaultTab: 'assets',
    accentBg: 'bg-indigo-50 dark:bg-indigo-950/50',
    accentText: 'text-indigo-600 dark:text-indigo-400',
    accentBorder: 'border-indigo-200 dark:border-indigo-800/70',
    accentSolid: 'bg-indigo-600',
    accentHover: 'hover:bg-indigo-700',
    modules: [
      'Unified Asset Register',
      'Action Centre & Alerts',
      'Asset Procurement Management',
      'Contracts, Warranty & AMC',
      'Physical Asset Verification',
      'CAPEX Planning & Forecasting',
      'Enterprise Reporting & Analytics',
    ],
  },
  {
    id: 'itam',
    name: 'IT & Software Asset Management',
    shortName: 'ITAM',
    tagline: 'Hardware (HAM), Software (SAM) & CMDB Operations',
    description:
      'Manage IT hardware endpoints, OS/firmware telemetry, software license entitlements, seat utilization, reclamation, discovery drift, CMDB relationships, and IT contracts.',
    summary: 'IT hardware, software licences, discovery and CMDB in one place.',
    defaultTab: 'itam-overview',
    accentBg: 'bg-blue-50 dark:bg-blue-950/50',
    accentText: 'text-blue-600 dark:text-blue-400',
    accentBorder: 'border-blue-200 dark:border-blue-800/70',
    accentSolid: 'bg-blue-600',
    accentHover: 'hover:bg-blue-700',
    modules: [
      'ITAM Overview',
      'IT Hardware (HAM)',
      'Software & Licenses (SAM)',
      'CMDB & IT Ops',
      'IT Lifecycle & Buyback',
      'ITAM Reports',
    ],
  },
  {
    id: 'eam',
    name: 'Enterprise Asset & Maintenance Management',
    shortName: 'EAM',
    tagline: 'Facilities, Plant Machinery, Preventive Maintenance & MRO',
    description:
      'Manage physical facilities and equipment hierarchies, preventive maintenance & calibration schedules, work orders, reliability metrics, meter logs, and MRO spare parts.',
    summary: 'Facilities and equipment, preventive maintenance, work orders and spares.',
    defaultTab: 'eam-overview',
    accentBg: 'bg-amber-50 dark:bg-amber-950/50',
    accentText: 'text-amber-600 dark:text-amber-400',
    accentBorder: 'border-amber-200 dark:border-amber-800/70',
    accentSolid: 'bg-amber-600',
    accentHover: 'hover:bg-amber-700',
    modules: [
      'EAM Overview',
      'Equipment & Hierarchy',
      'Maintenance & Reliability',
      'PM, Meters & Safety',
      'Spare Parts (MRO)',
      'EAM Reports',
    ],
  },
  {
    id: 'finance',
    name: 'Asset Finance & Accounting',
    shortName: 'Finance',
    tagline: 'Multi-Book Depreciation, Income Tax & Financial Close',
    description:
      'Dedicated fixed-asset financial workspace for multi-book SLM/WDV depreciation schedules, Income Tax Sec 32 blocks, Maker-Checker year close, reconciliation, and disposal P&L.',
    summary: 'Multi-book depreciation, income-tax blocks, year close and disposal P&L.',
    defaultTab: 'fin-overview',
    accentBg: 'bg-emerald-50 dark:bg-emerald-950/50',
    accentText: 'text-emerald-600 dark:text-emerald-400',
    accentBorder: 'border-emerald-200 dark:border-emerald-800/70',
    accentSolid: 'bg-emerald-600',
    accentHover: 'hover:bg-emerald-700',
    modules: [
      'Finance Overview',
      'Book Schedules (SLM/WDV)',
      'Income Tax Blocks (Sec 32)',
      'Financial Year Close',
      'Reconciliation & Disposal P&L',
      'Financial Books',
    ],
  },
  {
    id: 'admin',
    name: 'Enterprise Administration',
    shortName: 'Administration',
    tagline: 'Master Data, Risk & Audit Governance, Identity & Operations',
    description:
      'Centralized platform administration separated for Segregation of Duties: enterprise master data, RBAC & SSO, Merkle audit governance, Secret Vault, backups, appearance, migrations, and automation.',
    summary: 'Master data, access and SSO, audit, vault, backups and automation.',
    defaultTab: 'admin-users',
    accentBg: 'bg-violet-50 dark:bg-violet-950/50',
    accentText: 'text-violet-600 dark:text-violet-400',
    accentBorder: 'border-violet-200 dark:border-violet-800/70',
    accentSolid: 'bg-violet-600',
    accentHover: 'hover:bg-violet-700',
    modules: [
      'Enterprise Master Data',
      'Risk, Compliance & Audit',
      'Users & Access (RBAC)',
      'Appearance & Branding',
      'Backup & Restore',
      'Secret Management & Migration',
      'Notifications & Integrations',
    ],
  },
  {
    id: 'portal',
    name: 'Employee Self-Service',
    shortName: 'Self-Service',
    tagline: 'Personal Custody & Verification Portal',
    description:
      'Streamlined workspace for employees to view assigned corporate assets and complete scheduled physical verification confirmations.',
    summary: 'View your assigned assets and confirm verifications.',
    defaultTab: 'my-verification',
    accentBg: 'bg-sky-50 dark:bg-sky-950/50',
    accentText: 'text-sky-600 dark:text-sky-400',
    accentBorder: 'border-sky-200 dark:border-sky-800/70',
    accentSolid: 'bg-sky-600',
    accentHover: 'hover:bg-sky-700',
    modules: ['My Verification', 'My Assigned Assets'],
  },
];

export const HUB_APP_MAP: Record<InAssetAppId, HubAppDefinition> = HUB_APPS.reduce(
  (acc, app) => {
    acc[app.id] = app;
    return acc;
  },
  {} as Record<InAssetAppId, HubAppDefinition>
);

export const CANONICAL_APP_ORDER: InAssetAppId[] = [
  'operations',
  'itam',
  'eam',
  'finance',
  'admin',
  'portal',
];

export function sortAppsCanonicalOrder(apps: InAssetAppId[]): InAssetAppId[] {
  const unique = Array.from(new Set(apps));
  return unique.sort((a, b) => CANONICAL_APP_ORDER.indexOf(a) - CANONICAL_APP_ORDER.indexOf(b));
}

export function getDefaultAppAccessForRole(roleCode?: RoleCode | string): InAssetAppId[] {
  switch (roleCode) {
    case 'Administrator':
      return ['operations', 'itam', 'eam', 'finance', 'admin', 'portal'];
    case 'Finance':
      return ['finance', 'portal'];
    case 'AssetManager':
      return ['operations', 'itam', 'eam', 'portal'];
    case 'Viewer':
      return ['operations', 'itam', 'eam', 'finance', 'portal'];
    default:
      return ['portal'];
  }
}

export function getUserAllowedApps(user: User | null | undefined): InAssetAppId[] {
  if (!user) return [];
  const validIds: InAssetAppId[] = CANONICAL_APP_ORDER;
  if (Array.isArray(user.app_access)) {
    const filtered = user.app_access.filter((id): id is InAssetAppId => validIds.includes(id));
    if (user.authzSummary?.isGlobalAdmin && !filtered.includes('admin')) {
      filtered.push('admin');
    }
    return sortAppsCanonicalOrder(filtered);
  }
  return user.authzSummary?.isGlobalAdmin ? [...validIds] : [];
}

export function resolveAppForTab(tab: string, fallbackApp: InAssetAppId = 'operations'): InAssetAppId {
  if (tab.startsWith('itam-')) {
    return 'itam';
  }
  if (tab.startsWith('eam-')) {
    return 'eam';
  }
  if (
    tab === 'dashboard' ||
    tab === 'assets' ||
    tab === 'catalog' ||
    tab === 'lifecycle' ||
    tab === 'age-lifecycle' ||
    tab === 'alerts-reminders' ||
    tab === 'action-centre' ||
    tab === 'repairs-maintenance' ||
    tab === 'disposal-retirement' ||
    tab === 'disposals' ||
    tab === 'physical-verification' ||
    tab === 'verification' ||
    tab === 'procurement' ||
    tab === 'contracts' ||
    tab === 'reports' ||
    tab === 'platform-shared' ||
    tab === 'budget-forecast' ||
    tab === 'budget-forecast-itam' ||
    tab === 'budget-forecast-eam'
  ) {
    return 'operations';
  }
  if (
    tab === 'fin-overview' ||
    tab === 'fin-schedules' ||
    tab === 'fin-tax' ||
    tab === 'fin-close' ||
    tab === 'fin-reconciliation' ||
    tab === 'fin-disposals' ||
    tab === 'fin-buyback' ||
    tab === 'fin-register' ||
    tab === 'fin-books' ||
    tab === 'financial-centre' ||
    tab === 'finance-dashboard' ||
    tab === 'closes'
  ) {
    return 'finance';
  }
  if (
    tab === 'admin-users' ||
    tab === 'master-data' ||
    tab === 'admin-security' ||
    tab === 'governance' ||
    tab === 'admin-backup' ||
    tab === 'admin-appearance' ||
    tab === 'admin-setup' ||
    tab === 'admin-sso' ||
    tab === 'admin-db-migration' ||
    tab === 'admin-secrets' ||
    tab === 'admin-automation'
  ) {
    return 'admin';
  }
  if (tab === 'my-verification' || tab === 'my-assets') {
    return 'portal';
  }
  return fallbackApp;
}
