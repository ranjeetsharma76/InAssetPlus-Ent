/**
 * Wave 7F — Edition-Aware Module KPI Dashboard Aggregator
 *
 * Computes real-time SQL operational KPIs for every business module
 * (Operations, Procurement, Contracts, Verification, Budget, ITAM, EAM,
 * Finance, Administration) strictly filtered by user RBAC scope and edition.
 */

import { AuthenticatedUser } from '../authHelpers.ts';
import { IDatabaseProvider } from '../database/types.ts';
import { resolveAuthorizedScopeForPermission } from '../rbac/authorizationEngine.ts';
import {
  EditionProfile,
  getServerEditionProfile,
} from '../../shared/editionProfile.ts';
import { normalizeAsOfDate } from '../../shared/lifecyclePolicy.ts';
import { InAssetAppId } from '../../src/types/inasset.ts';

export interface ModuleDashboardSnapshot {
  asOfDate: string;
  edition: EditionProfile;
  operations: {
    totalActiveAssets: number;
    inUseAssets: number;
    inRepairAssets: number;
    pendingDisposalAssets: number;
    openAlertsCount: number;
  };
  procurement: {
    openRequisitions: number;
    submittedForApproval: number;
    orderedAwaitingReceipt: number;
    committedSpend: number;
  };
  contracts: {
    activeContracts: number;
    expiring30Days: number;
    masterAmcCount: number;
    annualCommitment: number;
  };
  verification: {
    activeCampaigns: number;
    totalScopedAssets: number;
    verifiedAssets: number;
    openDiscrepancies: number;
  };
  finance: {
    openYearCloses: number;
    submittedCloses: number;
    activeBooks: number;
    pendingDisposals: number;
  };
  itam: {
    enabled: boolean;
    endpointsTotal: number;
    softwareLicenses: number;
    nonCompliantLicenses: number;
    openIncidents: number;
  };
  eam: {
    enabled: boolean;
    equipmentAssets: number;
    openWorkOrders: number;
    overdueWorkOrders: number;
    lowStockSpares: number;
  };
  admin: {
    activeUsers: number;
    lockedUsers: number;
    companiesCount: number;
    sitesCount: number;
    vendorsCount: number;
  };
}

interface ResolvedPermScope {
  isUnrestrictedGlobal: boolean;
  companyWideIds: number[];
  sitePairs: Array<{ companyId: number; siteId: number }>;
  allCompanyIds: number[];
  resolvedCompanyId: number | null;
}

function tryScope(
  user: AuthenticatedUser,
  permission: string,
  requestedCompanyId?: any,
  requiresCompanyWide = false
): ResolvedPermScope | null {
  try {
    const scope = resolveAuthorizedScopeForPermission(user, permission, {
      requestedCompanyId,
      requiresCompanyWide,
    });
    if (!scope.isUnrestrictedGlobal && scope.allCompanyIds.length === 0) return null;
    return scope;
  } catch {
    return null;
  }
}

function scopeClause(
  scope: ResolvedPermScope,
  companyExpr: string,
  siteExpr?: string | null
): { sql: string; params: any[] } {
  const params: any[] = [];
  if (scope.isUnrestrictedGlobal) {
    if (scope.resolvedCompanyId !== null) {
      return { sql: `${companyExpr} = ?`, params: [scope.resolvedCompanyId] };
    }
    return { sql: '1 = 1', params: [] };
  }
  if (scope.resolvedCompanyId !== null) {
    if (scope.companyWideIds.includes(scope.resolvedCompanyId)) {
      return { sql: `${companyExpr} = ?`, params: [scope.resolvedCompanyId] };
    }
    if (siteExpr) {
      const sIds = scope.sitePairs
        .filter((p) => p.companyId === scope.resolvedCompanyId)
        .map((p) => p.siteId);
      if (sIds.length === 0) return { sql: '1 = 0', params: [] };
      return {
        sql: `${companyExpr} = ? AND (${siteExpr} IS NULL OR ${siteExpr} IN (${sIds.map(() => '?').join(',')}))`,
        params: [scope.resolvedCompanyId, ...sIds],
      };
    }
    const hasCompany = scope.sitePairs.some((p) => p.companyId === scope.resolvedCompanyId);
    return hasCompany ? { sql: `${companyExpr} = ?`, params: [scope.resolvedCompanyId] } : { sql: '1 = 0', params: [] };
  }

  const parts: string[] = [];
  if (scope.companyWideIds.length > 0) {
    parts.push(`${companyExpr} IN (${scope.companyWideIds.map(() => '?').join(',')})`);
    params.push(...scope.companyWideIds);
  }
  if (scope.sitePairs.length > 0) {
    if (siteExpr) {
      for (const p of scope.sitePairs) {
        parts.push(`(${companyExpr} = ? AND (${siteExpr} IS NULL OR ${siteExpr} = ?))`);
        params.push(p.companyId, p.siteId);
      }
    } else {
      const cIds = Array.from(new Set(scope.sitePairs.map((p) => p.companyId)));
      parts.push(`${companyExpr} IN (${cIds.map(() => '?').join(',')})`);
      params.push(...cIds);
    }
  }
  if (parts.length === 0) return { sql: '1 = 0', params: [] };
  return { sql: `(${parts.join(' OR ')})`, params };
}

function addDaysIso(baseDate: string, days: number): string {
  const ms = new Date(`${baseDate}T00:00:00Z`).getTime();
  if (!Number.isFinite(ms)) return baseDate;
  return new Date(ms + days * 86400_000).toISOString().slice(0, 10);
}

export async function getModuleDashboardSnapshot(params: {
  db: IDatabaseProvider;
  currentUser: AuthenticatedUser;
  requestedCompanyId?: any;
  asOfDate?: string;
}): Promise<ModuleDashboardSnapshot> {
  const { db, currentUser, requestedCompanyId } = params;
  const edition = getServerEditionProfile();
  const asOf = normalizeAsOfDate(params.asOfDate);
  const horizon30 = addDaysIso(asOf, 30);
  const allowApp = (appId: InAssetAppId) => edition.enabledApps.includes(appId);

  const snapshot: ModuleDashboardSnapshot = {
    asOfDate: asOf,
    edition,
    operations: {
      totalActiveAssets: 0,
      inUseAssets: 0,
      inRepairAssets: 0,
      pendingDisposalAssets: 0,
      openAlertsCount: 0,
    },
    procurement: {
      openRequisitions: 0,
      submittedForApproval: 0,
      orderedAwaitingReceipt: 0,
      committedSpend: 0,
    },
    contracts: {
      activeContracts: 0,
      expiring30Days: 0,
      masterAmcCount: 0,
      annualCommitment: 0,
    },
    verification: {
      activeCampaigns: 0,
      totalScopedAssets: 0,
      verifiedAssets: 0,
      openDiscrepancies: 0,
    },
    finance: {
      openYearCloses: 0,
      submittedCloses: 0,
      activeBooks: 0,
      pendingDisposals: 0,
    },
    itam: {
      enabled: edition.features.itam && allowApp('itam'),
      endpointsTotal: 0,
      softwareLicenses: 0,
      nonCompliantLicenses: 0,
      openIncidents: 0,
    },
    eam: {
      enabled: edition.features.eam && allowApp('eam'),
      equipmentAssets: 0,
      openWorkOrders: 0,
      overdueWorkOrders: 0,
      lowStockSpares: 0,
    },
    admin: {
      activeUsers: 0,
      lockedUsers: 0,
      companiesCount: 0,
      sitesCount: 0,
      vendorsCount: 0,
    },
  };

  // 1. Operations Asset KPIs
  const assetScope = tryScope(currentUser, 'assets.read', requestedCompanyId);
  if (assetScope) {
    const w = scopeClause(assetScope, 'a.company_id', 'a.site_id');
    const row = await db
      .queryOne<any>(
        `SELECT
           SUM(CASE WHEN a.status <> 'DISPOSED' THEN 1 ELSE 0 END) as active_cnt,
           SUM(CASE WHEN a.status = 'IN_USE' THEN 1 ELSE 0 END) as in_use_cnt,
           SUM(CASE WHEN a.status = 'IN_REPAIR' THEN 1 ELSE 0 END) as in_repair_cnt,
           SUM(CASE WHEN a.status = 'PENDING_DISPOSAL' THEN 1 ELSE 0 END) as pending_disp_cnt
         FROM assets a
         WHERE ${w.sql}`,
        w.params
      )
      .catch(() => null);
    if (row) {
      snapshot.operations.totalActiveAssets = Number(row.active_cnt) || 0;
      snapshot.operations.inUseAssets = Number(row.in_use_cnt) || 0;
      snapshot.operations.inRepairAssets = Number(row.in_repair_cnt) || 0;
      snapshot.operations.pendingDisposalAssets = Number(row.pending_disp_cnt) || 0;
      snapshot.finance.pendingDisposals = snapshot.operations.pendingDisposalAssets;
    }
  }

  const alertScope = tryScope(currentUser, 'alerts.read', requestedCompanyId);
  if (alertScope) {
    const w = scopeClause(alertScope, 'ar.company_id', 'a.site_id');
    const eamFilter = !edition.features.eam ? "AND COALESCE(ar.asset_domain, 'GENERAL') <> 'EAM'" : '';
    const row = await db
      .queryOne<{ cnt: number }>(
        `SELECT COUNT(*) as cnt
         FROM alert_records ar
         LEFT JOIN assets a ON a.id = ar.asset_id
         WHERE ${w.sql}
           AND ar.is_active_condition = 1
           AND ar.workflow_status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS')
           ${eamFilter}`,
        w.params
      )
      .catch(() => null);
    snapshot.operations.openAlertsCount = Number(row?.cnt) || 0;
  }

  // 2. Procurement KPIs
  const procScope = tryScope(currentUser, 'procurement.read', requestedCompanyId, true);
  if (procScope) {
    const w = scopeClause(procScope, 'pr.company_id');
    const eamFilter = !edition.features.eam ? "AND COALESCE(pr.asset_domain, 'GENERAL') <> 'EAM'" : '';
    const row = await db
      .queryOne<any>(
        `SELECT
           SUM(CASE WHEN pr.status IN ('DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'ORDERED') THEN 1 ELSE 0 END) as open_cnt,
           SUM(CASE WHEN pr.status = 'SUBMITTED' THEN 1 ELSE 0 END) as submitted_cnt,
           SUM(CASE WHEN pr.status IN ('APPROVED', 'ORDERED') THEN 1 ELSE 0 END) as ordered_cnt,
           COALESCE(SUM(CASE WHEN pr.status IN ('APPROVED', 'ORDERED', 'RECEIVED') THEN pr.total_cost ELSE 0 END), 0) as spend_sum
         FROM procurement_requests pr
         WHERE ${w.sql} ${eamFilter}`,
        w.params
      )
      .catch(() => null);
    if (row) {
      snapshot.procurement.openRequisitions = Number(row.open_cnt) || 0;
      snapshot.procurement.submittedForApproval = Number(row.submitted_cnt) || 0;
      snapshot.procurement.orderedAwaitingReceipt = Number(row.ordered_cnt) || 0;
      snapshot.procurement.committedSpend = Math.round(Number(row.spend_sum) || 0);
    }
  }

  // 3. Contracts KPIs
  const contractScope = tryScope(currentUser, 'contracts.read', requestedCompanyId, true);
  if (contractScope) {
    const w = scopeClause(contractScope, 'con.company_id', 'con.site_id');
    const row = await db
      .queryOne<any>(
        `SELECT
           SUM(CASE WHEN con.status = 'ACTIVE' THEN 1 ELSE 0 END) as active_cnt,
           SUM(CASE WHEN con.status = 'ACTIVE' AND con.end_date IS NOT NULL AND con.end_date <= ? THEN 1 ELSE 0 END) as exp_cnt,
           SUM(CASE WHEN con.status = 'ACTIVE' AND con.contract_type = 'AMC' THEN 1 ELSE 0 END) as amc_cnt,
           ROUND(COALESCE(SUM(CASE WHEN con.status = 'ACTIVE' THEN con.annual_value ELSE 0 END), 0), 4) as annual_sum
         FROM contracts con
         WHERE ${w.sql}`,
        [horizon30, ...w.params]
      )
      .catch(() => null);
    if (row) {
      snapshot.contracts.activeContracts = Number(row.active_cnt) || 0;
      snapshot.contracts.expiring30Days = Number(row.exp_cnt) || 0;
      snapshot.contracts.masterAmcCount = Number(row.amc_cnt) || 0;
      snapshot.contracts.annualCommitment = Math.round(Number(row.annual_sum) || 0);
    }
  }

  // 4. Physical Verification KPIs
  const verScope = tryScope(currentUser, 'verification.campaigns.read', requestedCompanyId);
  if (verScope) {
    const w = scopeClause(verScope, 'vc.company_id', 'vc.site_id');
    const row = await db
      .queryOne<any>(
        `SELECT
           SUM(CASE WHEN vc.status IN ('ACTIVE', 'IN_PROGRESS', 'PAUSED') THEN 1 ELSE 0 END) as active_cnt,
           COALESCE(SUM(CASE WHEN vc.status IN ('ACTIVE', 'IN_PROGRESS') THEN vc.total_assets ELSE 0 END), 0) as total_scoped,
           COALESCE(SUM(CASE WHEN vc.status IN ('ACTIVE', 'IN_PROGRESS') THEN vc.verified_count ELSE 0 END), 0) as verified_sum,
           COALESCE(SUM(CASE WHEN vc.status IN ('ACTIVE', 'IN_PROGRESS') THEN vc.discrepancies_count ELSE 0 END), 0) as disc_sum
         FROM verification_campaigns vc
         WHERE ${w.sql}`,
        w.params
      )
      .catch(() => null);
    if (row) {
      snapshot.verification.activeCampaigns = Number(row.active_cnt) || 0;
      snapshot.verification.totalScopedAssets = Number(row.total_scoped) || 0;
      snapshot.verification.verifiedAssets = Number(row.verified_sum) || 0;
      snapshot.verification.openDiscrepancies = Number(row.disc_sum) || 0;
    }
  }

  // 5. Finance KPIs
  const finScope = tryScope(currentUser, 'financial.close.read', requestedCompanyId, true);
  if (finScope && allowApp('finance')) {
    const w = scopeClause(finScope, 'fyc.company_id');
    const closeRow = await db
      .queryOne<any>(
        `SELECT
           SUM(CASE WHEN fyc.status IN ('DRAFT', 'SUBMITTED', 'REOPENED') THEN 1 ELSE 0 END) as open_cnt,
           SUM(CASE WHEN fyc.status = 'SUBMITTED' THEN 1 ELSE 0 END) as sub_cnt
         FROM financial_year_closes fyc
         WHERE ${w.sql}`,
        w.params
      )
      .catch(() => null);
    const booksWhere = scopeClause(finScope, 'fb.company_id');
    const bookRow = await db
      .queryOne<{ cnt: number }>(
        `SELECT COUNT(*) as cnt FROM financial_books fb WHERE ${booksWhere.sql} AND fb.is_active = 1`,
        booksWhere.params
      )
      .catch(() => null);
    snapshot.finance.openYearCloses = Number(closeRow?.open_cnt) || 0;
    snapshot.finance.submittedCloses = Number(closeRow?.sub_cnt) || 0;
    snapshot.finance.activeBooks = Number(bookRow?.cnt) || 0;
  }

  // 6. ITAM KPIs (Edition gated)
  if (snapshot.itam.enabled) {
    const hwScope = tryScope(currentUser, 'itam.hardware.read', requestedCompanyId);
    if (hwScope) {
      const w = scopeClause(hwScope, 'a.company_id', 'a.site_id');
      const r = await db
        .queryOne<{ cnt: number }>(
          `SELECT COUNT(*) as cnt FROM assets a WHERE ${w.sql} AND COALESCE(a.asset_domain, 'ITAM') = 'ITAM' AND a.status <> 'DISPOSED'`,
          w.params
        )
        .catch(() => null);
      snapshot.itam.endpointsTotal = Number(r?.cnt) || 0;
    }
    const swScope = tryScope(currentUser, 'itam.software.read', requestedCompanyId, true);
    if (swScope) {
      const w = scopeClause(swScope, 'lic.company_id');
      const r = await db
        .queryOne<any>(
          `SELECT COUNT(*) as total_lic,
                  SUM(CASE WHEN lic.allocated_seats > lic.total_seats OR lic.compliance_status IN ('NON_COMPLIANT', 'OVER_ALLOCATED') THEN 1 ELSE 0 END) as non_comp
           FROM itam_software_licenses lic
           WHERE ${w.sql}`,
          w.params
        )
        .catch(() => null);
      snapshot.itam.softwareLicenses = Number(r?.total_lic) || 0;
      snapshot.itam.nonCompliantLicenses = Number(r?.non_comp) || 0;
    }
    const incScope = tryScope(currentUser, 'itam.incidents.read', requestedCompanyId);
    if (incScope) {
      const w = scopeClause(incScope, 'inc.company_id', 'a.site_id');
      const r = await db
        .queryOne<{ cnt: number }>(
          `SELECT COUNT(*) as cnt FROM itam_incidents inc LEFT JOIN assets a ON a.id = inc.asset_id WHERE ${w.sql} AND inc.status IN ('OPEN', 'IN_PROGRESS', 'ESCALATED')`,
          w.params
        )
        .catch(() => null);
      snapshot.itam.openIncidents = Number(r?.cnt) || 0;
    }
  }

  // 7. EAM KPIs (Edition gated)
  if (snapshot.eam.enabled) {
    const eamAssetScope = tryScope(currentUser, 'eam.assets.read', requestedCompanyId);
    if (eamAssetScope) {
      const w = scopeClause(eamAssetScope, 'a.company_id', 'a.site_id');
      const r = await db
        .queryOne<{ cnt: number }>(
          `SELECT COUNT(*) as cnt FROM assets a WHERE ${w.sql} AND a.asset_domain = 'EAM' AND a.status <> 'DISPOSED'`,
          w.params
        )
        .catch(() => null);
      snapshot.eam.equipmentAssets = Number(r?.cnt) || 0;
    }
    const woScope = tryScope(currentUser, 'eam.work_orders.read', requestedCompanyId);
    if (woScope) {
      const w = scopeClause(woScope, 'wo.company_id', 'a.site_id');
      const r = await db
        .queryOne<any>(
          `SELECT
             SUM(CASE WHEN wo.status IN ('OPEN', 'PENDING_APPROVAL', 'DISPATCHED', 'IN_PROGRESS') THEN 1 ELSE 0 END) as open_cnt,
             SUM(CASE WHEN wo.status IN ('OPEN', 'PENDING_APPROVAL', 'DISPATCHED', 'IN_PROGRESS') AND wo.scheduled_date IS NOT NULL AND wo.scheduled_date < ? THEN 1 ELSE 0 END) as overdue_cnt
           FROM eam_work_orders wo
           LEFT JOIN assets a ON a.id = wo.asset_id
           WHERE ${w.sql}`,
          [asOf, ...w.params]
        )
        .catch(() => null);
      snapshot.eam.openWorkOrders = Number(r?.open_cnt) || 0;
      snapshot.eam.overdueWorkOrders = Number(r?.overdue_cnt) || 0;
    }
    const spareScope = tryScope(currentUser, 'eam.spare_parts.read', requestedCompanyId);
    if (spareScope) {
      const w = scopeClause(spareScope, 'sp.company_id');
      const r = await db
        .queryOne<{ cnt: number }>(
          `SELECT COUNT(*) as cnt FROM eam_spare_parts sp WHERE ${w.sql} AND sp.quantity_on_hand <= sp.reorder_point`,
          w.params
        )
        .catch(() => null);
      snapshot.eam.lowStockSpares = Number(r?.cnt) || 0;
    }
  }

  // 8. Admin / Master Data KPIs
  const usersScope = tryScope(currentUser, 'users.read', requestedCompanyId);
  if (usersScope) {
    const w = scopeClause(usersScope, 'u.company_id');
    const r = await db
      .queryOne<any>(
        `SELECT
           SUM(CASE WHEN u.is_active = 1 THEN 1 ELSE 0 END) as active_cnt,
           SUM(CASE WHEN u.locked_until IS NOT NULL AND u.locked_until > ? THEN 1 ELSE 0 END) as locked_cnt
         FROM users u
         WHERE ${w.sql}`,
        [new Date().toISOString(), ...w.params]
      )
      .catch(() => null);
    snapshot.admin.activeUsers = Number(r?.active_cnt) || 0;
    snapshot.admin.lockedUsers = Number(r?.locked_cnt) || 0;
  }

  const masterScope = tryScope(currentUser, 'assets.read', requestedCompanyId);
  if (masterScope) {
    const compW = scopeClause(masterScope, 'c.id');
    const cRow = await db
      .queryOne<{ cnt: number }>(`SELECT COUNT(*) as cnt FROM companies c WHERE ${compW.sql} AND c.is_active = 1`, compW.params)
      .catch(() => null);
    const siteW = scopeClause(masterScope, 's.company_id', 's.id');
    const sRow = await db
      .queryOne<{ cnt: number }>(`SELECT COUNT(*) as cnt FROM sites s WHERE ${siteW.sql} AND s.is_active = 1`, siteW.params)
      .catch(() => null);
    const venW = scopeClause(masterScope, 'v.company_id');
    const vRow = await db
      .queryOne<{ cnt: number }>(`SELECT COUNT(*) as cnt FROM vendors v WHERE ${venW.sql} AND v.is_active = 1`, venW.params)
      .catch(() => null);
    snapshot.admin.companiesCount = Number(cRow?.cnt) || 0;
    snapshot.admin.sitesCount = Number(sRow?.cnt) || 0;
    snapshot.admin.vendorsCount = Number(vRow?.cnt) || 0;
  }

  return snapshot;
}
