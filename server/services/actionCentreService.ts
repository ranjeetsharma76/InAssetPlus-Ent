/**
 * Wave 7E — Centralized Edition-Aware Action Centre Aggregator
 *
 * Aggregates open alerts, approvals (Maker-Checker year closes, disposals,
 * transfers, buybacks, procurement), operational work queues (EAM work orders,
 * ITAM incidents, SAM compliance), and compliance items (physical verification
 * campaigns, expiring contracts, pending external SSO identities) with strict
 * per-source RBAC + tenant/site scope filtering and 3-tier edition gating.
 */

import { AuthenticatedUser } from '../authHelpers.ts';
import { IDatabaseProvider } from '../database/types.ts';
import { paginateQuery } from '../database/dialectSql.ts';
import { ensureAlertsEvaluatedForDate } from './alertEngine.ts';
import { resolveAuthorizedScopeForPermission } from '../rbac/authorizationEngine.ts';
import {
  EditionId,
  EditionProfile,
  getServerEditionProfile,
} from '../../shared/editionProfile.ts';
import { InAssetAppId } from '../../src/types/inasset.ts';
import { normalizeAsOfDate } from '../../shared/lifecyclePolicy.ts';

export type ActionCentreCategory = 'ALERTS' | 'APPROVALS' | 'OPERATIONS' | 'COMPLIANCE';
export type ActionCentrePriority = 'CRITICAL' | 'HIGH' | 'NORMAL';

export interface ActionCentreItem {
  id: string;
  category: ActionCentreCategory;
  sourceType: string;
  module: string;
  appId: InAssetAppId;
  targetTab: string;
  priority: ActionCentrePriority;
  status: string;
  title: string;
  subtitle: string;
  companyId: number | null;
  companyCode: string | null;
  assetId: number | null;
  dueDate: string | null;
  slaBreached: boolean;
  actionLabel: string;
  createdAt: string;
}

export interface ActionCentreSummary {
  edition: EditionId;
  editionLabel: string;
  totalOpenItems: number;
  pendingApprovalsCount: number;
  criticalAlertsCount: number;
  slaBreachedCount: number;
  operationsQueueCount: number;
  complianceQueueCount: number;
  byCategory: Record<ActionCentreCategory, number>;
  byModule: Array<{
    appId: InAssetAppId;
    label: string;
    count: number;
    criticalCount: number;
  }>;
}

export interface ActionCentreResponse {
  asOfDate: string;
  edition: EditionProfile;
  summary: ActionCentreSummary;
  items: ActionCentreItem[];
}

interface ResolvedPermScope {
  isUnrestrictedGlobal: boolean;
  companyWideIds: number[];
  sitePairs: Array<{ companyId: number; siteId: number }>;
  allCompanyIds: number[];
  resolvedCompanyId: number | null;
}

function tryResolvePermScope(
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
    if (!scope.isUnrestrictedGlobal && scope.allCompanyIds.length === 0) {
      return null;
    }
    return scope;
  } catch {
    return null;
  }
}

function buildScopeWhereClause(
  scope: ResolvedPermScope,
  companyExpr: string,
  siteExpr?: string | null
): { sql: string; params: any[] } {
  const clauses: string[] = [];
  const params: any[] = [];

  if (scope.isUnrestrictedGlobal) {
    if (scope.resolvedCompanyId !== null) {
      clauses.push(`${companyExpr} = ?`);
      params.push(scope.resolvedCompanyId);
    }
  } else if (scope.resolvedCompanyId !== null) {
    if (scope.companyWideIds.includes(scope.resolvedCompanyId)) {
      clauses.push(`${companyExpr} = ?`);
      params.push(scope.resolvedCompanyId);
    } else if (siteExpr) {
      const siteIds = scope.sitePairs
        .filter((p) => p.companyId === scope.resolvedCompanyId)
        .map((p) => p.siteId);
      if (siteIds.length === 0) {
        return { sql: '1 = 0', params: [] };
      }
      clauses.push(
        `${companyExpr} = ? AND (${siteExpr} IS NULL OR ${siteExpr} IN (${siteIds.map(() => '?').join(',')}))`
      );
      params.push(scope.resolvedCompanyId, ...siteIds);
    } else {
      const hasSiteInCompany = scope.sitePairs.some((p) => p.companyId === scope.resolvedCompanyId);
      if (!hasSiteInCompany) return { sql: '1 = 0', params: [] };
      clauses.push(`${companyExpr} = ?`);
      params.push(scope.resolvedCompanyId);
    }
  } else {
    const parts: string[] = [];
    if (scope.companyWideIds.length > 0) {
      parts.push(`${companyExpr} IN (${scope.companyWideIds.map(() => '?').join(',')})`);
      params.push(...scope.companyWideIds);
    }
    if (scope.sitePairs.length > 0) {
      if (siteExpr) {
        for (const pair of scope.sitePairs) {
          parts.push(`(${companyExpr} = ? AND (${siteExpr} IS NULL OR ${siteExpr} = ?))`);
          params.push(pair.companyId, pair.siteId);
        }
      } else {
        const siteCompIds = Array.from(new Set(scope.sitePairs.map((p) => p.companyId)));
        parts.push(`${companyExpr} IN (${siteCompIds.map(() => '?').join(',')})`);
        params.push(...siteCompIds);
      }
    }
    if (parts.length === 0) {
      return { sql: '1 = 0', params: [] };
    }
    clauses.push(`(${parts.join(' OR ')})`);
  }

  return {
    sql: clauses.length > 0 ? clauses.join(' AND ') : '1 = 1',
    params,
  };
}

function addDaysIso(baseDate: string, days: number): string {
  const ms = new Date(`${baseDate}T00:00:00Z`).getTime();
  if (!Number.isFinite(ms)) return baseDate;
  return new Date(ms + days * 86400_000).toISOString().slice(0, 10);
}

const PRIORITY_RANK: Record<ActionCentrePriority, number> = {
  CRITICAL: 0,
  HIGH: 1,
  NORMAL: 2,
};

const APP_LABELS: Record<InAssetAppId, string> = {
  operations: 'Operations & Lifecycle',
  finance: 'Asset Finance',
  itam: 'ITAM (HAM & SAM)',
  eam: 'EAM & Maintenance',
  admin: 'Governance & Admin',
  portal: 'Self-Service Portal',
};

export async function getUnifiedActionCentre(params: {
  db: IDatabaseProvider;
  currentUser: AuthenticatedUser;
  requestedCompanyId?: any;
  asOfDate?: string;
  category?: string | null;
  priority?: string | null;
  search?: string | null;
  limit?: number;
}): Promise<ActionCentreResponse> {
  const { db, currentUser, requestedCompanyId } = params;
  const edition = getServerEditionProfile();
  const asOf = normalizeAsOfDate(params.asOfDate);
  const horizon30 = addDaysIso(asOf, 30);

  const items: ActionCentreItem[] = [];

  const allowApp = (appId: InAssetAppId) => edition.enabledApps.includes(appId);

  // 1. Operational Alerts (`alert_records`)
  const alertScope = tryResolvePermScope(currentUser, 'alerts.read', requestedCompanyId);
  if (alertScope && allowApp('operations')) {
    const evalCompId = alertScope.resolvedCompanyId ?? (alertScope.isUnrestrictedGlobal ? null : alertScope.allCompanyIds[0] ?? null);
    await ensureAlertsEvaluatedForDate(evalCompId, asOf).catch(() => null);

    const scopeWhere = buildScopeWhereClause(alertScope, 'ar.company_id', 'a.site_id');
    const domainFilterSql = !edition.features.eam
      ? "AND COALESCE(ar.asset_domain, 'GENERAL') <> 'EAM'"
      : '';
    const itamFilterSql = !edition.features.itam
      ? "AND COALESCE(ar.asset_domain, 'GENERAL') <> 'ITAM'"
      : '';

    const sql = `
      SELECT ar.id, ar.company_id, c.code as company_code, ar.asset_id, ar.asset_domain,
             ar.alert_type, ar.category_group, ar.severity, ar.title, ar.description,
             ar.due_date, ar.days_remaining, ar.workflow_status, ar.sla_breached,
             ar.action_label, ar.first_detected_at
      FROM alert_records ar
      JOIN companies c ON c.id = ar.company_id
      LEFT JOIN assets a ON a.id = ar.asset_id
      WHERE ${scopeWhere.sql}
        AND ar.is_active_condition = 1
        AND ar.workflow_status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS')
        ${domainFilterSql}
        ${itamFilterSql}
    `;
    const paged = paginateQuery(db.dialect, sql, {
      orderBy:
        "ar.sla_breached DESC, CASE ar.severity WHEN 'CRITICAL' THEN 0 WHEN 'WARNING' THEN 1 ELSE 2 END ASC, ar.id DESC",
      limit: 60,
      offset: 0,
      existingParams: scopeWhere.params,
    });
    const rows = await db.queryAll<any>(paged.sql, paged.params).catch(() => []);
    for (const r of rows) {
      const domainUpper = String(r.asset_domain || '').toUpperCase();
      const targetApp: InAssetAppId =
        domainUpper === 'EAM' && allowApp('eam')
          ? 'eam'
          : domainUpper === 'ITAM' && allowApp('itam')
          ? 'itam'
          : 'operations';
      const targetTab =
        targetApp === 'eam' ? 'eam-alerts' : targetApp === 'itam' ? 'itam-alerts' : 'alerts-reminders';
      items.push({
        id: `alert:${r.id}`,
        category: 'ALERTS',
        sourceType: String(r.alert_type || 'ALERT'),
        module: String(r.category_group || 'Operations'),
        appId: targetApp,
        targetTab,
        priority:
          Number(r.sla_breached) === 1 || r.severity === 'CRITICAL'
            ? 'CRITICAL'
            : r.severity === 'WARNING'
            ? 'HIGH'
            : 'NORMAL',
        status: String(r.workflow_status || 'OPEN'),
        title: String(r.title || 'Operational Alert'),
        subtitle: String(r.description || ''),
        companyId: Number(r.company_id) || null,
        companyCode: r.company_code ? String(r.company_code) : null,
        assetId: r.asset_id ? Number(r.asset_id) : null,
        dueDate: r.due_date ? String(r.due_date) : null,
        slaBreached: Number(r.sla_breached) === 1,
        actionLabel: String(r.action_label || 'Triage Alert'),
        createdAt: String(r.first_detected_at || asOf),
      });
    }
  }

  // 2. Financial Year Close Maker-Checker Approvals
  const fyScope =
    tryResolvePermScope(currentUser, 'financial.close.approve', requestedCompanyId, true) ||
    tryResolvePermScope(currentUser, 'financial.close.read', requestedCompanyId, true);
  if (fyScope && allowApp('finance')) {
    const scopeWhere = buildScopeWhereClause(fyScope, 'fyc.company_id');
    const sql = `
      SELECT fyc.id, fyc.company_id, c.code as company_code, fyc.fiscal_year, fyc.status,
             fyc.period_end, fyc.submitted_at, fyc.created_at, fb.book_name as book_name
      FROM financial_year_closes fyc
      JOIN companies c ON c.id = fyc.company_id
      LEFT JOIN financial_books fb ON fb.id = fyc.financial_book_id
      WHERE ${scopeWhere.sql}
        AND fyc.status IN ('SUBMITTED', 'DRAFT', 'REOPENED')
    `;
    const paged = paginateQuery(db.dialect, sql, {
      orderBy: 'fyc.id DESC',
      limit: 25,
      offset: 0,
      existingParams: scopeWhere.params,
    });
    const rows = await db.queryAll<any>(paged.sql, paged.params).catch(() => []);
    for (const r of rows) {
      const isSubmitted = String(r.status) === 'SUBMITTED';
      items.push({
        id: `fy-close:${r.id}`,
        category: 'APPROVALS',
        sourceType: 'FINANCIAL_YEAR_CLOSE',
        module: 'Finance Year Close',
        appId: 'finance',
        targetTab: 'fin-close',
        priority: isSubmitted ? 'HIGH' : 'NORMAL',
        status: String(r.status),
        title: `FY ${r.fiscal_year} Close — ${r.book_name || 'Statutory Book'}`,
        subtitle: isSubmitted
          ? 'Submitted for Checker sign-off & period lock'
          : `Status: ${r.status} · Period ends ${r.period_end}`,
        companyId: Number(r.company_id) || null,
        companyCode: r.company_code ? String(r.company_code) : null,
        assetId: null,
        dueDate: r.period_end ? String(r.period_end) : null,
        slaBreached: false,
        actionLabel: isSubmitted ? 'Review & Sign Off' : 'Open Year Close',
        createdAt: String(r.submitted_at || r.created_at || asOf),
      });
    }
  }

  // 3. Asset Transfer Requests
  const transferScope =
    tryResolvePermScope(currentUser, 'assets.transfer', requestedCompanyId) ||
    tryResolvePermScope(currentUser, 'assets.read', requestedCompanyId);
  if (transferScope && allowApp('operations')) {
    const scopeWhere = buildScopeWhereClause(transferScope, 'tr.from_company_id', 'tr.from_site_id');
    const sql = `
      SELECT tr.id, tr.transfer_number, tr.transfer_scope, tr.asset_id, tr.from_company_id,
             c.code as company_code, a.asset_tag, a.name as asset_name, tr.status,
             tr.effective_date, tr.created_at
      FROM asset_transfer_requests tr
      JOIN companies c ON c.id = tr.from_company_id
      LEFT JOIN assets a ON a.id = tr.asset_id
      WHERE ${scopeWhere.sql}
        AND tr.status IN ('PENDING_APPROVAL', 'SUBMITTED', 'APPROVED', 'DISPATCHED', 'IN_TRANSIT')
    `;
    const paged = paginateQuery(db.dialect, sql, {
      orderBy: 'tr.id DESC',
      limit: 25,
      offset: 0,
      existingParams: scopeWhere.params,
    });
    const rows = await db.queryAll<any>(paged.sql, paged.params).catch(() => []);
    for (const r of rows) {
      items.push({
        id: `transfer:${r.id}`,
        category: 'APPROVALS',
        sourceType: 'ASSET_TRANSFER',
        module: 'Asset Transfers',
        appId: 'operations',
        targetTab: 'lifecycle-operations',
        priority: r.status === 'PENDING_APPROVAL' ? 'HIGH' : 'NORMAL',
        status: String(r.status),
        title: `Transfer ${r.transfer_number}: ${r.asset_tag || r.asset_name || `Asset #${r.asset_id}`}`,
        subtitle: `${r.transfer_scope || 'SITE'} transfer awaiting ${r.status.toLowerCase().replace(/_/g, ' ')}`,
        companyId: Number(r.from_company_id) || null,
        companyCode: r.company_code ? String(r.company_code) : null,
        assetId: r.asset_id ? Number(r.asset_id) : null,
        dueDate: r.effective_date ? String(r.effective_date) : null,
        slaBreached: false,
        actionLabel: 'Process Transfer',
        createdAt: String(r.created_at || asOf),
      });
    }
  }

  // 4. Asset Retirement Requests & Employee Buybacks
  const disposalScope =
    tryResolvePermScope(currentUser, 'disposal.approve', requestedCompanyId, true) ||
    tryResolvePermScope(currentUser, 'disposal.read', requestedCompanyId, true);
  if (disposalScope && allowApp('operations')) {
    const scopeWhere = buildScopeWhereClause(disposalScope, 'rr.company_id');
    const sql = `
      SELECT rr.id, rr.request_number, rr.company_id, c.code as company_code, rr.asset_id,
             a.asset_tag, a.name as asset_name, rr.retirement_type, rr.proposed_disposal_date,
             rr.status, rr.created_at
      FROM asset_retirement_requests rr
      JOIN companies c ON c.id = rr.company_id
      LEFT JOIN assets a ON a.id = rr.asset_id
      WHERE ${scopeWhere.sql}
        AND rr.status IN ('PENDING_APPROVAL', 'SUBMITTED', 'APPROVED')
    `;
    const paged = paginateQuery(db.dialect, sql, {
      orderBy: 'rr.id DESC',
      limit: 25,
      offset: 0,
      existingParams: scopeWhere.params,
    });
    const rows = await db.queryAll<any>(paged.sql, paged.params).catch(() => []);
    for (const r of rows) {
      items.push({
        id: `retirement:${r.id}`,
        category: 'APPROVALS',
        sourceType: 'ASSET_RETIREMENT',
        module: 'Disposal & Retirement',
        appId: allowApp('finance') ? 'finance' : 'operations',
        targetTab: allowApp('finance') ? 'fin-disposals' : 'disposal-retirement',
        priority: r.status === 'PENDING_APPROVAL' ? 'HIGH' : 'NORMAL',
        status: String(r.status),
        title: `Retirement ${r.request_number}: ${r.asset_tag || r.asset_name || `Asset #${r.asset_id}`}`,
        subtitle: `${r.retirement_type || 'DISPOSAL'} scheduled ${r.proposed_disposal_date || 'pending date'}`,
        companyId: Number(r.company_id) || null,
        companyCode: r.company_code ? String(r.company_code) : null,
        assetId: r.asset_id ? Number(r.asset_id) : null,
        dueDate: r.proposed_disposal_date ? String(r.proposed_disposal_date) : null,
        slaBreached: false,
        actionLabel: 'Review Retirement',
        createdAt: String(r.created_at || asOf),
      });
    }
  }

  const buybackScope =
    tryResolvePermScope(currentUser, 'buyback.execute', requestedCompanyId, true) ||
    tryResolvePermScope(currentUser, 'buyback.read', requestedCompanyId, true);
  if (buybackScope && allowApp('operations')) {
    const scopeWhere = buildScopeWhereClause(buybackScope, 'bb.company_id');
    const sql = `
      SELECT bb.id, bb.application_number, bb.company_id, c.code as company_code, bb.asset_id,
             a.asset_tag, a.name as asset_name, bb.status, bb.offer_price, bb.created_at
      FROM employee_buyback_applications bb
      JOIN companies c ON c.id = bb.company_id
      LEFT JOIN assets a ON a.id = bb.asset_id
      WHERE ${scopeWhere.sql}
        AND bb.status NOT IN ('COMPLETED', 'SETTLED', 'REJECTED', 'CANCELLED')
    `;
    const paged = paginateQuery(db.dialect, sql, {
      orderBy: 'bb.id DESC',
      limit: 20,
      offset: 0,
      existingParams: scopeWhere.params,
    });
    const rows = await db.queryAll<any>(paged.sql, paged.params).catch(() => []);
    for (const r of rows) {
      items.push({
        id: `buyback:${r.id}`,
        category: 'APPROVALS',
        sourceType: 'EMPLOYEE_BUYBACK',
        module: 'Employee Buyback',
        appId: 'operations',
        targetTab: 'employee-buyback',
        priority: 'NORMAL',
        status: String(r.status),
        title: `Buyback ${r.application_number}: ${r.asset_tag || r.asset_name || `Asset #${r.asset_id}`}`,
        subtitle: `Offer valuation ₹${Math.round(Number(r.offer_price) || 0).toLocaleString('en-IN')} · ${r.status}`,
        companyId: Number(r.company_id) || null,
        companyCode: r.company_code ? String(r.company_code) : null,
        assetId: r.asset_id ? Number(r.asset_id) : null,
        dueDate: null,
        slaBreached: false,
        actionLabel: 'Process Buyback',
        createdAt: String(r.created_at || asOf),
      });
    }
  }

  // 5. Procurement Requests
  const procScope =
    tryResolvePermScope(currentUser, 'procurement.approve', requestedCompanyId, true) ||
    tryResolvePermScope(currentUser, 'procurement.read', requestedCompanyId, true);
  if (procScope && allowApp('operations')) {
    const scopeWhere = buildScopeWhereClause(procScope, 'pr.company_id');
    const domainFilterSql = !edition.features.eam
      ? "AND COALESCE(pr.asset_domain, 'GENERAL') <> 'EAM'"
      : '';
    const sql = `
      SELECT pr.id, pr.request_number, pr.company_id, c.code as company_code, pr.asset_domain,
             pr.title, pr.total_cost, pr.status, pr.needed_by_date, pr.created_at
      FROM procurement_requests pr
      JOIN companies c ON c.id = pr.company_id
      WHERE ${scopeWhere.sql}
        AND pr.status IN ('SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'ORDERED')
        ${domainFilterSql}
    `;
    const paged = paginateQuery(db.dialect, sql, {
      orderBy: 'pr.id DESC',
      limit: 25,
      offset: 0,
      existingParams: scopeWhere.params,
    });
    const rows = await db.queryAll<any>(paged.sql, paged.params).catch(() => []);
    for (const r of rows) {
      const overdue = Boolean(r.needed_by_date && String(r.needed_by_date) < asOf);
      items.push({
        id: `procurement:${r.id}`,
        category: 'APPROVALS',
        sourceType: 'PROCUREMENT_REQUEST',
        module: 'Procurement',
        appId: 'operations',
        targetTab: 'procurement',
        priority: overdue || r.status === 'SUBMITTED' ? 'HIGH' : 'NORMAL',
        status: String(r.status),
        title: `${r.request_number}: ${r.title}`,
        subtitle: `${r.asset_domain || 'GENERAL'} · Est. ₹${Math.round(Number(r.total_cost) || 0).toLocaleString('en-IN')}`,
        companyId: Number(r.company_id) || null,
        companyCode: r.company_code ? String(r.company_code) : null,
        assetId: null,
        dueDate: r.needed_by_date ? String(r.needed_by_date) : null,
        slaBreached: overdue,
        actionLabel: 'Review Requisition',
        createdAt: String(r.created_at || asOf),
      });
    }
  }

  // 6. EAM Work Orders (Only Midmarket & Enterprise)
  const eamScope = tryResolvePermScope(currentUser, 'eam.work_orders.read', requestedCompanyId);
  if (eamScope && edition.features.eam && allowApp('eam')) {
    const scopeWhere = buildScopeWhereClause(eamScope, 'wo.company_id', 'a.site_id');
    const sql = `
      SELECT wo.id, wo.wo_number, wo.company_id, c.code as company_code, wo.asset_id,
             a.asset_tag, a.name as asset_name, wo.wo_type, wo.priority, wo.status,
             wo.scheduled_date, wo.summary, wo.created_at
      FROM eam_work_orders wo
      JOIN companies c ON c.id = wo.company_id
      LEFT JOIN assets a ON a.id = wo.asset_id
      WHERE ${scopeWhere.sql}
        AND wo.status IN ('OPEN', 'PENDING_APPROVAL', 'DISPATCHED', 'IN_PROGRESS')
    `;
    const paged = paginateQuery(db.dialect, sql, {
      orderBy: 'wo.id DESC',
      limit: 30,
      offset: 0,
      existingParams: scopeWhere.params,
    });
    const rows = await db.queryAll<any>(paged.sql, paged.params).catch(() => []);
    for (const r of rows) {
      const overdue = Boolean(r.scheduled_date && String(r.scheduled_date) < asOf);
      const prioUpper = String(r.priority || '').toUpperCase();
      items.push({
        id: `work-order:${r.id}`,
        category: 'OPERATIONS',
        sourceType: 'EAM_WORK_ORDER',
        module: 'EAM Work Orders',
        appId: 'eam',
        targetTab: 'eam-maintenance',
        priority: overdue || prioUpper === 'EMERGENCY' || prioUpper === 'CRITICAL' ? 'CRITICAL' : prioUpper === 'HIGH' ? 'HIGH' : 'NORMAL',
        status: String(r.status),
        title: `${r.wo_number}: ${r.asset_tag || r.asset_name || 'Plant Equipment'}`,
        subtitle: `${r.wo_type || 'MAINTENANCE'} · ${r.summary || 'Scheduled maintenance task'}`,
        companyId: Number(r.company_id) || null,
        companyCode: r.company_code ? String(r.company_code) : null,
        assetId: r.asset_id ? Number(r.asset_id) : null,
        dueDate: r.scheduled_date ? String(r.scheduled_date) : null,
        slaBreached: overdue,
        actionLabel: 'Open Work Order',
        createdAt: String(r.created_at || asOf),
      });
    }
  }

  // 7. ITAM Incidents & SAM Compliance (Midmarket, Enterprise)
  const itamIncScope = tryResolvePermScope(currentUser, 'itam.incidents.read', requestedCompanyId);
  if (itamIncScope && edition.features.itam && allowApp('itam')) {
    const scopeWhere = buildScopeWhereClause(itamIncScope, 'inc.company_id', 'a.site_id');
    const sql = `
      SELECT inc.id, inc.ticket_number, inc.company_id, c.code as company_code, inc.asset_id,
             a.asset_tag, inc.priority, inc.status, inc.title, inc.sla_due_at, inc.sla_breached,
             inc.opened_at
      FROM itam_incidents inc
      JOIN companies c ON c.id = inc.company_id
      LEFT JOIN assets a ON a.id = inc.asset_id
      WHERE ${scopeWhere.sql}
        AND inc.status IN ('OPEN', 'IN_PROGRESS', 'ESCALATED')
    `;
    const paged = paginateQuery(db.dialect, sql, {
      orderBy: 'inc.id DESC',
      limit: 25,
      offset: 0,
      existingParams: scopeWhere.params,
    });
    const rows = await db.queryAll<any>(paged.sql, paged.params).catch(() => []);
    for (const r of rows) {
      const breached = Number(r.sla_breached) === 1;
      const prioUpper = String(r.priority || '').toUpperCase();
      items.push({
        id: `itam-incident:${r.id}`,
        category: 'OPERATIONS',
        sourceType: 'ITAM_INCIDENT',
        module: 'ITAM Incidents',
        appId: 'itam',
        targetTab: 'itam-operations',
        priority: breached || prioUpper === 'CRITICAL' ? 'CRITICAL' : prioUpper === 'HIGH' ? 'HIGH' : 'NORMAL',
        status: String(r.status),
        title: `${r.ticket_number}: ${r.title}`,
        subtitle: `Endpoint ${r.asset_tag || `#${r.asset_id || 'Unlinked'}`} · Priority ${prioUpper || 'NORMAL'}`,
        companyId: Number(r.company_id) || null,
        companyCode: r.company_code ? String(r.company_code) : null,
        assetId: r.asset_id ? Number(r.asset_id) : null,
        dueDate: r.sla_due_at ? String(r.sla_due_at).slice(0, 10) : null,
        slaBreached: breached,
        actionLabel: 'Resolve Incident',
        createdAt: String(r.opened_at || asOf),
      });
    }
  }

  const samScope = tryResolvePermScope(currentUser, 'itam.software.read', requestedCompanyId, true);
  if (samScope && edition.features.itam && allowApp('itam')) {
    const scopeWhere = buildScopeWhereClause(samScope, 'lic.company_id');
    const sql = `
      SELECT lic.id, lic.company_id, c.code as company_code, lic.software_name, lic.publisher,
             lic.total_seats, lic.allocated_seats, lic.compliance_status, lic.renewal_date, lic.created_at
      FROM itam_software_licenses lic
      JOIN companies c ON c.id = lic.company_id
      WHERE ${scopeWhere.sql}
        AND (lic.allocated_seats > lic.total_seats OR lic.compliance_status IN ('NON_COMPLIANT', 'OVER_ALLOCATED', 'EXPIRING_SOON'))
    `;
    const paged = paginateQuery(db.dialect, sql, {
      orderBy: 'lic.id DESC',
      limit: 20,
      offset: 0,
      existingParams: scopeWhere.params,
    });
    const rows = await db.queryAll<any>(paged.sql, paged.params).catch(() => []);
    for (const r of rows) {
      const overUsed = Number(r.allocated_seats) > Number(r.total_seats);
      items.push({
        id: `sam-compliance:${r.id}`,
        category: 'COMPLIANCE',
        sourceType: 'SAM_COMPLIANCE',
        module: 'SAM Licensing',
        appId: 'itam',
        targetTab: 'itam-software',
        priority: overUsed || r.compliance_status === 'NON_COMPLIANT' ? 'CRITICAL' : 'HIGH',
        status: String(r.compliance_status || (overUsed ? 'OVER_ALLOCATED' : 'REVIEW')),
        title: `${r.software_name}${r.publisher ? ` (${r.publisher})` : ''}`,
        subtitle: `${r.allocated_seats} / ${r.total_seats} seats allocated`,
        companyId: Number(r.company_id) || null,
        companyCode: r.company_code ? String(r.company_code) : null,
        assetId: null,
        dueDate: r.renewal_date ? String(r.renewal_date) : null,
        slaBreached: overUsed,
        actionLabel: 'Reconcile Seats',
        createdAt: String(r.created_at || asOf),
      });
    }
  }

  // 8. Physical Verification Campaigns
  const verScope = tryResolvePermScope(currentUser, 'verification.campaigns.read', requestedCompanyId);
  if (verScope && allowApp('operations')) {
    const scopeWhere = buildScopeWhereClause(verScope, 'vc.company_id', 'vc.site_id');
    const sql = `
      SELECT vc.id, vc.campaign_number, vc.title, vc.company_id, c.code as company_code,
             vc.status, vc.due_date, vc.total_assets, vc.verified_count, vc.discrepancies_count, vc.created_at
      FROM verification_campaigns vc
      JOIN companies c ON c.id = vc.company_id
      WHERE ${scopeWhere.sql}
        AND vc.status IN ('ACTIVE', 'IN_PROGRESS', 'PAUSED')
    `;
    const paged = paginateQuery(db.dialect, sql, {
      orderBy: 'vc.id DESC',
      limit: 20,
      offset: 0,
      existingParams: scopeWhere.params,
    });
    const rows = await db.queryAll<any>(paged.sql, paged.params).catch(() => []);
    for (const r of rows) {
      const overdue = Boolean(r.due_date && String(r.due_date) < asOf);
      const disc = Number(r.discrepancies_count) || 0;
      items.push({
        id: `verification:${r.id}`,
        category: 'COMPLIANCE',
        sourceType: 'VERIFICATION_CAMPAIGN',
        module: 'Physical Verification',
        appId: 'operations',
        targetTab: 'physical-verification',
        priority: overdue || disc > 0 ? 'HIGH' : 'NORMAL',
        status: String(r.status),
        title: `${r.campaign_number}: ${r.title}`,
        subtitle: `${r.verified_count || 0}/${r.total_assets || 0} verified · ${disc} discrepancies`,
        companyId: Number(r.company_id) || null,
        companyCode: r.company_code ? String(r.company_code) : null,
        assetId: null,
        dueDate: r.due_date ? String(r.due_date) : null,
        slaBreached: overdue,
        actionLabel: 'Open Audit Campaign',
        createdAt: String(r.created_at || asOf),
      });
    }
  }

  // 9. Expiring Contracts & AMCs (within 30 days)
  const contractScope = tryResolvePermScope(currentUser, 'contracts.read', requestedCompanyId, true);
  if (contractScope && allowApp('operations')) {
    const scopeWhere = buildScopeWhereClause(contractScope, 'con.company_id', 'con.site_id');
    const sql = `
      SELECT con.id, con.contract_number, con.title, con.contract_type, con.company_id, c.code as company_code,
             con.end_date, con.annual_value, con.created_at
      FROM contracts con
      JOIN companies c ON c.id = con.company_id
      WHERE ${scopeWhere.sql}
        AND con.status = 'ACTIVE'
        AND con.end_date IS NOT NULL
        AND con.end_date <= ?
    `;
    const paged = paginateQuery(db.dialect, sql, {
      orderBy: 'con.end_date ASC',
      limit: 20,
      offset: 0,
      existingParams: [...scopeWhere.params, horizon30],
    });
    const rows = await db.queryAll<any>(paged.sql, paged.params).catch(() => []);
    for (const r of rows) {
      const expired = String(r.end_date) < asOf;
      items.push({
        id: `contract:${r.id}`,
        category: 'COMPLIANCE',
        sourceType: 'CONTRACT_EXPIRY',
        module: 'Contracts & AMCs',
        appId: 'operations',
        targetTab: 'contracts',
        priority: expired ? 'CRITICAL' : 'HIGH',
        status: expired ? 'EXPIRED' : 'EXPIRING_SOON',
        title: `${r.contract_number}: ${r.title}`,
        subtitle: `${r.contract_type || 'CONTRACT'} · Ends ${r.end_date}`,
        companyId: Number(r.company_id) || null,
        companyCode: r.company_code ? String(r.company_code) : null,
        assetId: null,
        dueDate: r.end_date ? String(r.end_date) : null,
        slaBreached: expired,
        actionLabel: 'Review Renewal',
        createdAt: String(r.created_at || asOf),
      });
    }
  }

  // 10. Pending External SSO Identities (Global Admin Only)
  if (currentUser.authz?.isGlobalAdmin && allowApp('admin')) {
    const sql = `
      SELECT id, provider_id, external_username, external_email, display_name, status, first_seen_at
      FROM pending_external_identities
      WHERE status = 'PENDING'
    `;
    const paged = paginateQuery(db.dialect, sql, {
      orderBy: 'id DESC',
      limit: 15,
      offset: 0,
      existingParams: [],
    });
    const rows = await db.queryAll<any>(paged.sql, paged.params).catch(() => []);
    for (const r of rows) {
      items.push({
        id: `pending-sso:${r.id}`,
        category: 'APPROVALS',
        sourceType: 'EXTERNAL_IDENTITY_REVIEW',
        module: 'Identity & Access',
        appId: 'admin',
        targetTab: 'admin-users',
        priority: 'HIGH',
        status: 'PENDING_REVIEW',
        title: `Pending SSO Identity: ${r.display_name || r.external_username || r.external_email}`,
        subtitle: `${r.external_email || r.external_username || ''} · Awaiting RBAC role mapping`,
        companyId: null,
        companyCode: 'GLOBAL',
        assetId: null,
        dueDate: null,
        slaBreached: false,
        actionLabel: 'Map User Role',
        createdAt: String(r.first_seen_at || asOf),
      });
    }
  }

  // Sort globally by urgency: slaBreached -> priority -> earliest dueDate -> newest createdAt
  items.sort((a, b) => {
    if (a.slaBreached !== b.slaBreached) return a.slaBreached ? -1 : 1;
    const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
    if (pDiff !== 0) return pDiff;
    if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) {
      return a.dueDate.localeCompare(b.dueDate);
    }
    if (a.dueDate && !b.dueDate) return -1;
    if (!a.dueDate && b.dueDate) return 1;
    return String(b.createdAt).localeCompare(String(a.createdAt));
  });

  const byCategory: Record<ActionCentreCategory, number> = {
    ALERTS: 0,
    APPROVALS: 0,
    OPERATIONS: 0,
    COMPLIANCE: 0,
  };
  const moduleMap = new Map<InAssetAppId, { count: number; criticalCount: number }>();
  let slaBreachedCount = 0;
  let criticalAlertsCount = 0;

  for (const item of items) {
    byCategory[item.category] += 1;
    if (item.slaBreached) slaBreachedCount += 1;
    if (item.priority === 'CRITICAL') criticalAlertsCount += 1;
    const cur = moduleMap.get(item.appId) || { count: 0, criticalCount: 0 };
    cur.count += 1;
    if (item.priority === 'CRITICAL') cur.criticalCount += 1;
    moduleMap.set(item.appId, cur);
  }

  const categoryFilter = params.category ? String(params.category).toUpperCase() : 'ALL';
  const priorityFilter = params.priority ? String(params.priority).toUpperCase() : 'ALL';
  const searchLower = params.search ? String(params.search).trim().toLowerCase() : '';
  const maxItems = Math.min(250, Math.max(10, Number(params.limit) || 120));

  const filtered = items
    .filter((item) => {
      if (categoryFilter !== 'ALL' && item.category !== categoryFilter) return false;
      if (priorityFilter !== 'ALL' && item.priority !== priorityFilter) return false;
      if (searchLower) {
        const hay = `${item.title} ${item.subtitle} ${item.module} ${item.companyCode || ''} ${item.status}`.toLowerCase();
        if (!hay.includes(searchLower)) return false;
      }
      return true;
    })
    .slice(0, maxItems);

  return {
    asOfDate: asOf,
    edition,
    summary: {
      edition: edition.id,
      editionLabel: edition.name,
      totalOpenItems: items.length,
      pendingApprovalsCount: byCategory.APPROVALS,
      criticalAlertsCount,
      slaBreachedCount,
      operationsQueueCount: byCategory.OPERATIONS,
      complianceQueueCount: byCategory.COMPLIANCE,
      byCategory,
      byModule: Array.from(moduleMap.entries()).map(([appId, stat]) => ({
        appId,
        label: APP_LABELS[appId] || appId,
        count: stat.count,
        criticalCount: stat.criticalCount,
      })),
    },
    items: filtered,
  };
}
