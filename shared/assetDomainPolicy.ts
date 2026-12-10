/**
 * Canonical ITAM vs EAM Domain Classification & Validation Policy
 * Shared across backend API enforcement and frontend forms/filters.
 */

export type AssetDomain = 'ITAM' | 'EAM';
export type DomainClassification = AssetDomain | 'SHARED';

const STRICT_ITAM_CATEGORY_CODES = new Set([
  'CAT-LAPTOP',
  'CAT-DESKTOP',
  'CAT-SERVER',
  'CAT-NET',
  'CAT-MOBILE',
  'CAT-SW',
  'CAT-PRINT',
  'CAT-PERIPH',
]);

const STRICT_EAM_CATEGORY_CODES = new Set([
  'CAT-CNC',
  'CAT-HVAC',
  'CAT-FORKLIFT',
  'CAT-POWER',
  'CAT-SAFETY',
  'CAT-BLDG',
  'CAT-FURN',
  'CAT-OFFICE',
  'CAT-VEHICLE',
]);

const SHARED_CATEGORY_CODES = new Set<string>(['CAT-GENERAL', 'CAT-CUSTOM']);

const ITAM_KEYWORDS = [
  'laptop',
  'desktop',
  'workstation',
  'hmi',
  'server',
  'rack',
  'network',
  'switch',
  'router',
  'firewall',
  'monitor',
  'display',
  'mobile',
  'tablet',
  'phone',
  'macbook',
  'computer',
  'it ',
  'it-',
  'hardware',
  'printer',
  'peripheral',
  'storage',
  'software',
  'erp',
  'cad/cae',
  'endpoint',
  'scanner',
  'wifi',
  'wireless',
];

const EAM_KEYWORDS = [
  'hvac',
  'machin',
  'plant',
  'assembly line',
  'press',
  'robotics',
  'robotic',
  'automation',
  'building',
  'facility',
  'generator',
  'genset',
  'dg set',
  'utility',
  'electrical',
  'transformer',
  'switchgear',
  'safety',
  'fire suppression',
  'ehs',
  'forklift',
  'crane',
  'hoist',
  'pump',
  'boiler',
  'elevator',
  'lift',
  'compressor',
  'chiller',
  'ups',
  'solar',
  'industrial',
  'cnc',
  'lathe',
  'motor',
  'turbine',
  'conveyor',
  'molding',
  'welding',
  'weighbridge',
  'tooling',
  'fixture',
  'water treatment',
  'vehicle',
  'fleet',
  'sedan',
  'truck',
  'furniture',
  'desk',
  'collaboration pod',
  'racking',
  'esd bench',
  'metrology',
  'oscilloscope',
  'turnstile',
  'biometric access',
  'calibration',
  'cmm',
  'measurement bench',
  'thermal shock',
  'endurance',
];

export function normalizeAssetDomain(value: unknown, fallback: AssetDomain = 'ITAM'): AssetDomain {
  const upper = String(value || '').trim().toUpperCase();
  if (upper === 'EAM') return 'EAM';
  if (upper === 'ITAM') return 'ITAM';
  return fallback;
}

export function classifyCategoryDomain(
  category?: { code?: string | null; name?: string | null } | null
): DomainClassification {
  if (!category) return 'SHARED';
  const code = String(category.code || '').trim().toUpperCase();
  if (STRICT_ITAM_CATEGORY_CODES.has(code)) return 'ITAM';
  if (STRICT_EAM_CATEGORY_CODES.has(code)) return 'EAM';
  if (SHARED_CATEGORY_CODES.has(code)) return 'SHARED';

  const text = `${code} ${String(category.name || '')}`.toLowerCase();
  if (EAM_KEYWORDS.some((kw) => text.includes(kw))) return 'EAM';
  if (ITAM_KEYWORDS.some((kw) => text.includes(kw))) return 'ITAM';
  return 'SHARED';
}

export function classifyAssetClassDomain(
  cls?: { code?: string | null; name?: string | null } | null
): DomainClassification {
  if (!cls) return 'SHARED';
  const code = String(cls.code || '').trim().toUpperCase();
  if (
    code.startsWith('CLS-IT-') ||
    code.startsWith('CLS-SW-') ||
    code.startsWith('CLS-PUN-LAP') ||
    code.startsWith('CLS-PUN-HMI')
  ) {
    return 'ITAM';
  }
  if (code.startsWith('CLS-EAM-') || code.startsWith('CLS-BLR-')) {
    return 'EAM';
  }
  if (code.startsWith('CLS-GEN-')) {
    if (
      code === 'CLS-GEN-TOOL-15Y' ||
      code === 'CLS-GEN-ESD-10Y' ||
      code === 'CLS-GEN-MET-10Y' ||
      code === 'CLS-GEN-VEH-8Y'
    ) {
      return 'EAM';
    }
    return 'SHARED';
  }

  const text = `${code} ${String(cls.name || '')}`.toLowerCase();
  if (EAM_KEYWORDS.some((kw) => text.includes(kw))) return 'EAM';
  if (ITAM_KEYWORDS.some((kw) => text.includes(kw))) return 'ITAM';
  return 'SHARED';
}

export function isCategoryAllowedInDomain(
  category: { code?: string | null; name?: string | null } | null | undefined,
  domain?: string | null
): boolean {
  const upper = String(domain || '').trim().toUpperCase();
  if (upper !== 'ITAM' && upper !== 'EAM') return true;
  const cls = classifyCategoryDomain(category);
  return cls === 'SHARED' || cls === upper;
}

export function isAssetClassAllowedInDomain(
  cls: { code?: string | null; name?: string | null } | null | undefined,
  domain?: string | null
): boolean {
  const upper = String(domain || '').trim().toUpperCase();
  if (upper !== 'ITAM' && upper !== 'EAM') return true;
  const dom = classifyAssetClassDomain(cls);
  return dom === 'SHARED' || dom === upper;
}

export function resolveCatalogItemDomain(item: {
  asset_domain?: string | null;
  category_code?: string | null;
  category_name?: string | null;
  asset_class_code?: string | null;
  asset_class_name?: string | null;
  name?: string | null;
  catalog_code?: string | null;
}): AssetDomain {
  const explicit = String(item.asset_domain || '').trim().toUpperCase();
  if (explicit === 'ITAM' || explicit === 'EAM') return explicit;

  const catDomain = classifyCategoryDomain({
    code: item.category_code,
    name: item.category_name,
  });
  if (catDomain === 'ITAM' || catDomain === 'EAM') return catDomain;

  const clsDomain = classifyAssetClassDomain({
    code: item.asset_class_code,
    name: item.asset_class_name,
  });
  if (clsDomain === 'ITAM' || clsDomain === 'EAM') return clsDomain;

  const text = `${item.name || ''} ${item.catalog_code || ''}`.toLowerCase();
  if (EAM_KEYWORDS.some((kw) => text.includes(kw))) return 'EAM';
  if (ITAM_KEYWORDS.some((kw) => text.includes(kw))) return 'ITAM';
  return 'ITAM';
}

const END_USER_COMPUTE_CATEGORY_CODES = new Set([
  'CAT-LAPTOP',
  'CAT-DESKTOP',
  'CAT-MOBILE',
  'LAPTOP',
  'LAPTOPS',
  'DESKTOP',
  'DESKTOPS',
  'WORKSTATION',
  'WORKSTATIONS',
  'MOBILE',
  'TABLET',
]);

export function isEndUserComputeCategory(code?: string | null, name?: string | null): boolean {
  const normCode = String(code || '').trim().toUpperCase();
  if (normCode && END_USER_COMPUTE_CATEGORY_CODES.has(normCode)) return true;
  const hay = `${normCode} ${String(name || '')}`.toLowerCase();
  if (/(server|network|switch|router|firewall|furniture|racking|lab|av suite|vehicle|desk|plotter|printer|turnstile|oscilloscope|metrology)/.test(hay)) {
    return false;
  }
  return /(laptop|notebook|macbook|desktop|workstation|tablet|scanner|phone|mobile)/.test(hay);
}

export interface EndUserDeviceRatioInput {
  assets: Array<{
    id: number;
    company_id?: number;
    status?: string | null;
    asset_domain?: string | null;
    category_id?: number | null;
    category_code?: string | null;
    category_name?: string | null;
    assigned_employee_id?: number | null;
  }>;
  employees: Array<{
    id: number;
    company_id?: number;
    employment_status?: string | null;
  }>;
  categories?: Array<{
    id: number;
    code?: string | null;
    name?: string | null;
  }>;
  companyId?: number | null;
}

export function computeEndUserDeviceSummary({
  assets,
  employees,
  categories = [],
  companyId = null,
}: EndUserDeviceRatioInput): {
  activeEmployeeCount: number;
  endUserCount: number;
  assignedCount: number;
  devicesPerUser: number;
  ratioText: string;
} {
  const catMap = new Map<number, { code?: string | null; name?: string | null }>();
  for (const c of categories) {
    catMap.set(Number(c.id), c);
  }

  const activeEmployees = employees.filter(
    (emp) =>
      String(emp.employment_status || '').toUpperCase() === 'ACTIVE' &&
      (!companyId || Number(emp.company_id) === Number(companyId))
  );

  const endUserAssets = assets.filter((a) => {
    if (String(a.status || '').toUpperCase() === 'DISPOSED') return false;
    if (String(a.asset_domain || 'ITAM').toUpperCase() !== 'ITAM') return false;
    if (companyId && Number(a.company_id) !== Number(companyId)) return false;
    const cat = a.category_id ? catMap.get(Number(a.category_id)) : undefined;
    return isEndUserComputeCategory(a.category_code ?? cat?.code, a.category_name ?? cat?.name);
  });

  const activeEmployeeCount = activeEmployees.length;
  const endUserCount = endUserAssets.length;
  const assignedCount = endUserAssets.filter((a) => Boolean(a.assigned_employee_id)).length;
  const devicesPerUser = activeEmployeeCount > 0 ? endUserCount / activeEmployeeCount : 0;

  return {
    activeEmployeeCount,
    endUserCount,
    assignedCount,
    devicesPerUser,
    ratioText: activeEmployeeCount > 0 ? `1 : ${devicesPerUser.toFixed(2)}` : '—',
  };
}
