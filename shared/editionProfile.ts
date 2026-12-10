/**
 * AssetPlus 3-Tier Product Edition Profiles
 *
 * Single hardened codebase supporting three commercial editions:
 *  - STANDARD   : Small non-manufacturing orgs (100–1,000 employees)
 *  - MIDMARKET  : Mid-market orgs with small factories (up to 5,000 employees, e.g. Inteva)
 *  - ENTERPRISE : Large multi-company / multi-manufacturing organizations (default)
 */

export type EditionId = 'STANDARD' | 'MIDMARKET' | 'ENTERPRISE';
export type EditionAppId = 'itam' | 'eam' | 'operations' | 'finance' | 'admin' | 'portal';

export interface EditionFeatures {
  itam: boolean;
  eam: boolean;
  cwip: boolean;
  taxBlocks: boolean;
  multiBook: boolean;
  dbMigration: boolean;
  automation: boolean;
  enterpriseSso: boolean;
}

export interface EditionProfile {
  id: EditionId;
  name: string;
  tagline: string;
  enabledApps: readonly EditionAppId[];
  features: Readonly<EditionFeatures>;
}

export const EDITION_PROFILES: Record<EditionId, EditionProfile> = {
  STANDARD: {
    id: 'STANDARD',
    name: 'AssetPlus Standard',
    tagline: 'Core Fixed Asset Register, Custody, Verification, Disposals & Accounting',
    enabledApps: ['operations', 'finance', 'admin', 'portal'],
    features: {
      itam: false,
      eam: false,
      cwip: false,
      taxBlocks: true,
      multiBook: false,
      dbMigration: false,
      automation: false,
      enterpriseSso: false,
    },
  },
  MIDMARKET: {
    id: 'MIDMARKET',
    name: 'AssetPlus Growth & Plant',
    tagline: 'Unified Asset Operations, ITAM, EAM Plant Maintenance & Multi-Book Finance',
    enabledApps: ['itam', 'eam', 'operations', 'finance', 'admin', 'portal'],
    features: {
      itam: true,
      eam: true,
      cwip: true,
      taxBlocks: true,
      multiBook: true,
      dbMigration: false,
      automation: false,
      enterpriseSso: true,
    },
  },
  ENTERPRISE: {
    id: 'ENTERPRISE',
    name: 'AssetPlus Enterprise',
    tagline: 'Full Multi-Company ITAM, EAM, Finance, Database Migration & Automation Suite',
    enabledApps: ['itam', 'eam', 'operations', 'finance', 'admin', 'portal'],
    features: {
      itam: true,
      eam: true,
      cwip: true,
      taxBlocks: true,
      multiBook: true,
      dbMigration: true,
      automation: true,
      enterpriseSso: true,
    },
  },
};

export function normalizeEditionId(raw?: string | null): EditionId {
  const upper = String(raw || '').trim().toUpperCase();
  if (upper === 'STANDARD' || upper === 'SMB' || upper === 'STARTER') return 'STANDARD';
  if (upper === 'MIDMARKET' || upper === 'MID_MARKET' || upper === 'INTEVA' || upper === 'GROWTH') {
    return 'MIDMARKET';
  }
  return 'ENTERPRISE';
}

export function getEditionProfile(editionId?: string | EditionId | null): EditionProfile {
  return EDITION_PROFILES[normalizeEditionId(editionId)];
}

export function getServerEditionProfile(): EditionProfile {
  const raw =
    typeof process !== 'undefined' && process.env
      ? process.env.ASSETPLUS_EDITION || process.env.VITE_ASSETPLUS_EDITION
      : undefined;
  return getEditionProfile(raw);
}

export function filterAllowedAppsByEdition<T extends string>(
  apps: readonly T[],
  edition: EditionProfile = getServerEditionProfile()
): T[] {
  const allowedSet = new Set<string>(edition.enabledApps);
  return apps.filter((app) => allowedSet.has(app));
}

export function isTabAllowedInEdition(
  tabId: string,
  edition: EditionProfile = EDITION_PROFILES.ENTERPRISE
): boolean {
  const lower = String(tabId || '').trim().toLowerCase();
  if (!edition.features.itam && (lower === 'itam' || lower.startsWith('itam-'))) return false;
  if (!edition.features.eam && (lower === 'eam' || lower.startsWith('eam-'))) return false;
  if (!edition.features.dbMigration && lower === 'admin-db-migration') return false;
  if (!edition.features.automation && lower === 'admin-automation') return false;
  if (!edition.features.multiBook && lower === 'fin-books') return false;
  if (!edition.features.taxBlocks && lower === 'fin-tax') return false;
  return true;
}

export function isApiPathAllowedInEdition(
  apiSubPath: string,
  edition: EditionProfile = getServerEditionProfile()
): { allowed: boolean; feature?: keyof EditionFeatures; reason?: string } {
  const lower = String(apiSubPath || '').toLowerCase();

  if (!edition.features.eam && /^\/eam(\/|$)/.test(lower)) {
    return {
      allowed: false,
      feature: 'eam',
      reason: `EAM plant maintenance module is not enabled in ${edition.name}.`,
    };
  }
  if (!edition.features.itam && /^\/itam(\/|$)/.test(lower)) {
    return {
      allowed: false,
      feature: 'itam',
      reason: `ITAM hardware/software module is not enabled in ${edition.name}.`,
    };
  }
  if (!edition.features.dbMigration && /^\/admin\/db-migration(\/|$)/.test(lower)) {
    return {
      allowed: false,
      feature: 'dbMigration',
      reason: `Database Migration Centre is not enabled in ${edition.name}.`,
    };
  }
  if (!edition.features.automation && /^\/automation(\/|$)/.test(lower)) {
    return {
      allowed: false,
      feature: 'automation',
      reason: `Automation & outbound integrations are not enabled in ${edition.name}.`,
    };
  }
  if (!edition.features.cwip && /^\/financials\/enterprise\/cwip(\/|$)/.test(lower)) {
    return {
      allowed: false,
      feature: 'cwip',
      reason: `CWIP capitalization module is not enabled in ${edition.name}.`,
    };
  }
  if (
    !edition.features.enterpriseSso &&
    (/^\/auth\/(iis|oidc)(\/|$)/.test(lower) || /^\/admin\/auth\/(identities|pending-identities)(\/|$)/.test(lower))
  ) {
    return {
      allowed: false,
      feature: 'enterpriseSso',
      reason: `Enterprise SSO providers are not enabled in ${edition.name}.`,
    };
  }
  return { allowed: true };
}
