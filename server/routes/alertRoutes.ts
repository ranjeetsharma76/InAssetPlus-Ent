import { Express, Request, Response } from 'express';
import { getActiveDb } from '../database/providerRegistry.ts';
import { buildUpsertSql, paginateQuery } from '../database/dialectSql.ts';
import { ITransactionContext } from '../database/types.ts';
import {
  AuthenticatedUser,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../authHelpers.ts';
import {
  escapeCsv,
  sendExcelWorkbook,
  sendCsvFile,
} from '../utils/exportHelpers.ts';
import {
  AlertCategoryGroup,
  AlertWorkflowStatus,
  appendAlertAuditLog,
  ensureAlertsEvaluatedForDate,
  evaluateAndSyncAlerts,
  getAlertSchedulerStatus,
} from '../services/alertEngine.ts';
import { normalizeAsOfDate } from '../../shared/lifecyclePolicy.ts';
import { getUnifiedActionCentre } from '../services/actionCentreService.ts';
import { getModuleDashboardSnapshot } from '../services/moduleDashboardService.ts';
import {
  assertPermissionInScope,
  resolveUserAuthorizationContext,
} from '../rbac/authorizationEngine.ts';

const VALID_WORKFLOW_STATUSES = new Set<AlertWorkflowStatus>([
  'OPEN',
  'ACKNOWLEDGED',
  'IN_PROGRESS',
  'SNOOZED',
  'RESOLVED',
  'AUTO_RESOLVED',
]);

const VALID_CATEGORY_GROUPS = new Set<AlertCategoryGroup>([
  'CONTRACT',
  'LIFECYCLE',
  'AMC_WARRANTY',
  'MAINTENANCE',
  'COMPLIANCE',
]);

const VALID_SEVERITIES = new Set(['CRITICAL', 'WARNING', 'UPCOMING']);

function assertCanTriageAlerts(user: AuthenticatedUser) {
  assertPermissionInScope(user, 'alerts.triage', { allowSiteScopedWithinCompany: true });
}

async function resolveAlertSiteId(
  executor: ITransactionContext,
  assetId: number | null | undefined
): Promise<number | null> {
  if (!assetId) return null;
  const assetRow = await executor.queryOne<{ site_id: number | null }>(
    'SELECT site_id FROM assets WHERE id = ?',
    [Number(assetId)]
  );
  return assetRow?.site_id !== null && assetRow?.site_id !== undefined ? Number(assetRow.site_id) : null;
}

async function validateAssigneeInCompany(
  targetUserId: number,
  companyId: number,
  executor: ITransactionContext = getActiveDb()
) {
  const target = await executor.queryOne<{
    id: number;
    display_name: string;
    company_id: number | null;
    role_code: string;
    is_active: number;
  }>('SELECT id, display_name, company_id, role_code, is_active FROM users WHERE id = ?', [targetUserId]);
  if (!target || !target.is_active) {
    throw Object.assign(new Error('Target assignee user not found or inactive'), { status: 400 });
  }
  const targetAuthz = await resolveUserAuthorizationContext(target.id);
  if (!targetAuthz.isGlobalAdmin && !targetAuthz.authorizedCompanyIds.has(Number(companyId))) {
    throw Object.assign(new Error('Target user does not belong to this operating entity'), { status: 403 });
  }
  return target;
}

function hydrateAlertRow(row: any) {
  let metadata: Record<string, any> = {};
  if (row.metadata_json) {
    try {
      metadata = JSON.parse(row.metadata_json);
    } catch {
      metadata = {};
    }
  }
  const nowMs = Date.now();
  const slaDueMs = row.sla_due_at ? new Date(row.sla_due_at).getTime() : null;
  const slaHoursRemaining =
    slaDueMs !== null && Number.isFinite(slaDueMs)
      ? Math.round(((slaDueMs - nowMs) / (1000 * 60 * 60)) * 10) / 10
      : null;

  return {
    id: Number(row.id),
    company_id: Number(row.company_id),
    company_code: row.company_code || metadata.company_code || '',
    company_name: row.company_name || metadata.company_name || '',
    currency_code: row.base_currency_code || metadata.currency_code || 'INR',
    alert_key: row.alert_key,
    source_type: row.source_type,
    asset_domain: row.asset_domain,
    asset_id: row.asset_id ? Number(row.asset_id) : null,
    contract_id: row.contract_id ? Number(row.contract_id) : null,
    alert_type: row.alert_type,
    category_group: row.category_group,
    severity: row.severity,
    title: row.title,
    description: row.description,
    metric_label: row.metric_label,
    metric_value: row.metric_value,
    due_date: row.due_date,
    days_remaining: Number(row.days_remaining) || 0,
    action_type: row.action_type,
    action_label: row.action_label,
    workflow_status: row.workflow_status as AlertWorkflowStatus,
    assigned_to_user_id: row.assigned_to_user_id ? Number(row.assigned_to_user_id) : null,
    assigned_to_name: row.assigned_to_name || null,
    acknowledged_by_user_id: row.acknowledged_by_user_id ? Number(row.acknowledged_by_user_id) : null,
    acknowledged_by_name: row.acknowledged_by_name || null,
    acknowledged_at: row.acknowledged_at || null,
    snoozed_until: row.snoozed_until || null,
    resolved_by_user_id: row.resolved_by_user_id ? Number(row.resolved_by_user_id) : null,
    resolved_by_name: row.resolved_by_name || null,
    resolved_at: row.resolved_at || null,
    resolution_note: row.resolution_note || null,
    sla_hours: Number(row.sla_hours) || 72,
    sla_due_at: row.sla_due_at,
    sla_hours_remaining: slaHoursRemaining,
    sla_breached: Boolean(row.sla_breached),
    escalation_level: Number(row.escalation_level) || 0,
    escalated_at: row.escalated_at || null,
    escalated_to_user_id: row.escalated_to_user_id ? Number(row.escalated_to_user_id) : null,
    escalated_to_name: row.escalated_to_name || null,
    first_detected_at: row.first_detected_at,
    last_evaluated_at: row.last_evaluated_at,
    as_of_date: row.as_of_date,
    is_active_condition: Boolean(row.is_active_condition),
    audit_notes_count: Number(row.audit_notes_count) || 0,
    metadata,
  };
}

interface UnifiedAlertQueryFilters {
  companyId: number | null;
  domain: 'ITAM' | 'EAM' | null;
  categoryGroup: string | null;
  severity: string | null;
  workflowStatus: string | null;
  assignedTo: string | null;
  currentUserId: number;
  slaState: string | null;
  search: string | null;
  tab: string | null;
}

function buildUnifiedAlertWhere(filters: UnifiedAlertQueryFilters): { whereSql: string; params: any[] } {
  const clauses: string[] = [];
  const params: any[] = [];

  if (filters.companyId) {
    clauses.push('ar.company_id = ?');
    params.push(filters.companyId);
  }

  if (filters.domain === 'ITAM' || filters.domain === 'EAM') {
    clauses.push("(ar.asset_domain = ? OR ar.asset_domain = 'SHARED')");
    params.push(filters.domain);
  }

  // Tab-level preset scoping
  if (filters.tab === 'SNOOZED') {
    clauses.push("ar.workflow_status = 'SNOOZED'");
  } else if (filters.tab === 'RESOLVED') {
    clauses.push("ar.workflow_status IN ('RESOLVED', 'AUTO_RESOLVED')");
  } else {
    // Active operational tabs exclude snoozed & resolved unless explicitly requested via workflowStatus
    if (!filters.workflowStatus || filters.workflowStatus === 'ACTIVE_ALL') {
      clauses.push("ar.workflow_status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS')");
    }
    if (filters.tab && VALID_CATEGORY_GROUPS.has(filters.tab as AlertCategoryGroup)) {
      clauses.push('ar.category_group = ?');
      params.push(filters.tab);
    }
  }

  if (filters.categoryGroup && VALID_CATEGORY_GROUPS.has(filters.categoryGroup as AlertCategoryGroup)) {
    clauses.push('ar.category_group = ?');
    params.push(filters.categoryGroup);
  }

  if (filters.severity && VALID_SEVERITIES.has(filters.severity)) {
    clauses.push('ar.severity = ?');
    params.push(filters.severity);
  }

  if (
    filters.workflowStatus &&
    filters.workflowStatus !== 'ALL' &&
    filters.workflowStatus !== 'ACTIVE_ALL' &&
    VALID_WORKFLOW_STATUSES.has(filters.workflowStatus as AlertWorkflowStatus)
  ) {
    clauses.push('ar.workflow_status = ?');
    params.push(filters.workflowStatus);
  }

  if (filters.assignedTo && filters.assignedTo !== 'ALL') {
    if (filters.assignedTo === 'UNASSIGNED') {
      clauses.push('ar.assigned_to_user_id IS NULL');
    } else if (filters.assignedTo === 'ME') {
      clauses.push('ar.assigned_to_user_id = ?');
      params.push(filters.currentUserId);
    } else {
      const parsedId = Number(filters.assignedTo);
      if (Number.isFinite(parsedId) && parsedId > 0) {
        clauses.push('ar.assigned_to_user_id = ?');
        params.push(parsedId);
      }
    }
  }

  if (filters.slaState === 'BREACHED') {
    clauses.push('ar.sla_breached = 1');
  } else if (filters.slaState === 'ESCALATED') {
    clauses.push('ar.escalation_level > 0');
  } else if (filters.slaState === 'ON_TRACK') {
    clauses.push('ar.sla_breached = 0');
  }

  if (filters.search && filters.search.trim()) {
    const q = `%${filters.search.trim().toLowerCase()}%`;
    clauses.push(
      `(LOWER(ar.title) LIKE ? OR LOWER(ar.description) LIKE ? OR LOWER(ar.alert_type) LIKE ? OR LOWER(COALESCE(ar.metadata_json, '')) LIKE ?)`
    );
    params.push(q, q, q, q);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return { whereSql, params };
}

async function queryUnifiedSummary(companyId: number | null, domain: 'ITAM' | 'EAM' | null) {
  const activeDb = getActiveDb();
  const baseClauses: string[] = [];
  const params: any[] = [];
  if (companyId) {
    baseClauses.push('company_id = ?');
    params.push(companyId);
  }
  if (domain === 'ITAM' || domain === 'EAM') {
    baseClauses.push("(asset_domain = ? OR asset_domain = 'SHARED')");
    params.push(domain);
  }
  const whereSql = baseClauses.length ? `WHERE ${baseClauses.join(' AND ')}` : '';

  const rows = await activeDb.queryAll<any>(
    `
      SELECT workflow_status, severity, category_group, assigned_to_user_id, sla_breached, escalation_level, metadata_json
      FROM alert_records
      ${whereSql}
    `,
    params
  );

  let activeTotal = 0;
  let criticalCount = 0;
  let warningCount = 0;
  let upcomingCount = 0;
  let unassignedCount = 0;
  let acknowledgedCount = 0;
  let inProgressCount = 0;
  let snoozedCount = 0;
  let resolvedCount = 0;
  let slaBreachedCount = 0;
  let escalatedCount = 0;
  let contractAnnualValueAtRisk = 0;
  let deduplicatedAmcCount = 0;

  const byCategory: Record<AlertCategoryGroup, number> = {
    CONTRACT: 0,
    LIFECYCLE: 0,
    AMC_WARRANTY: 0,
    MAINTENANCE: 0,
    COMPLIANCE: 0,
  };

  for (const r of rows) {
    let meta: any = {};
    if (r.metadata_json) {
      try {
        meta = JSON.parse(r.metadata_json);
      } catch {
        meta = {};
      }
    }

    if (r.workflow_status === 'SNOOZED') {
      snoozedCount++;
      continue;
    }
    if (r.workflow_status === 'RESOLVED' || r.workflow_status === 'AUTO_RESOLVED') {
      resolvedCount++;
      continue;
    }

    // Active statuses: OPEN, ACKNOWLEDGED, IN_PROGRESS
    activeTotal++;
    if (r.severity === 'CRITICAL') criticalCount++;
    else if (r.severity === 'WARNING') warningCount++;
    else upcomingCount++;

    if (!r.assigned_to_user_id) unassignedCount++;
    if (r.workflow_status === 'ACKNOWLEDGED') acknowledgedCount++;
    if (r.workflow_status === 'IN_PROGRESS') inProgressCount++;
    if (r.sla_breached) slaBreachedCount++;
    if (Number(r.escalation_level) > 0) escalatedCount++;

    const cat = r.category_group as AlertCategoryGroup;
    if (byCategory[cat] !== undefined) byCategory[cat]++;

    if (cat === 'CONTRACT') {
      contractAnnualValueAtRisk += Number(meta.annual_value) || 0;
      deduplicatedAmcCount += Number(meta.suppressed_asset_amc_count) || 0;
    }
  }

  return {
    activeTotal,
    criticalCount,
    warningCount,
    upcomingCount,
    unassignedCount,
    acknowledgedCount,
    inProgressCount,
    snoozedCount,
    resolvedCount,
    slaBreachedCount,
    escalatedCount,
    contractAnnualValueAtRisk,
    deduplicatedAmcCount,
    byCategory,
  };
}

export function registerAlertRoutes(app: Express) {
  // =========================================================================
  // 1. UNIFIED PERSISTENT ALERTS CONSOLE FEED (SERVER-PAGINATED & FILTERED)
  // =========================================================================
  app.get('/api/alerts/unified', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
      const asOf = normalizeAsOfDate(typeof req.query.as_of_date === 'string' ? req.query.as_of_date : undefined);
      const rawDomain = typeof req.query.domain === 'string' ? req.query.domain.toUpperCase() : '';
      const domain: 'ITAM' | 'EAM' | null = rawDomain === 'ITAM' || rawDomain === 'EAM' ? rawDomain : null;

      await ensureAlertsEvaluatedForDate(scopedCompanyId, asOf);

      const page = Math.max(1, Number(req.query.page) || 1);
      const pageSize = Math.min(100, Math.max(5, Number(req.query.page_size) || 20));
      const offset = (page - 1) * pageSize;

      const { whereSql, params } = buildUnifiedAlertWhere({
        companyId: scopedCompanyId,
        domain,
        tab: typeof req.query.tab === 'string' ? req.query.tab.toUpperCase() : null,
        categoryGroup: typeof req.query.category_group === 'string' ? req.query.category_group.toUpperCase() : null,
        severity: typeof req.query.severity === 'string' ? req.query.severity.toUpperCase() : null,
        workflowStatus: typeof req.query.workflow_status === 'string' ? req.query.workflow_status.toUpperCase() : null,
        assignedTo: typeof req.query.assigned_to === 'string' ? req.query.assigned_to : null,
        currentUserId: currentUser.id,
        slaState: typeof req.query.sla_state === 'string' ? req.query.sla_state.toUpperCase() : null,
        search: typeof req.query.search === 'string' ? req.query.search : null,
      });

      const countRow = await activeDb.queryOne<{ c: number }>(
        `SELECT COUNT(*) as c FROM alert_records ar ${whereSql}`,
        params
      );
      const totalFiltered = Number(countRow?.c ?? 0);

      const baseSelect = `
          SELECT ar.*,
                 comp.code as company_code, comp.name as company_name, comp.base_currency_code,
                 u_assign.display_name as assigned_to_name,
                 u_ack.display_name as acknowledged_by_name,
                 u_res.display_name as resolved_by_name,
                 u_esc.display_name as escalated_to_name,
                 (SELECT COUNT(*) FROM alert_audit_logs al WHERE al.alert_id = ar.id AND al.event_type = 'NOTE_ADDED') as audit_notes_count
          FROM alert_records ar
          JOIN companies comp ON comp.id = ar.company_id
          LEFT JOIN users u_assign ON u_assign.id = ar.assigned_to_user_id
          LEFT JOIN users u_ack ON u_ack.id = ar.acknowledged_by_user_id
          LEFT JOIN users u_res ON u_res.id = ar.resolved_by_user_id
          LEFT JOIN users u_esc ON u_esc.id = ar.escalated_to_user_id
          ${whereSql}
      `;
      const paged = paginateQuery(activeDb.dialect, baseSelect, {
        orderBy: `ar.sla_breached DESC, ar.escalation_level DESC, CASE ar.severity WHEN 'CRITICAL' THEN 0 WHEN 'WARNING' THEN 1 ELSE 2 END ASC, ar.days_remaining ASC, ar.id DESC`,
        limit: pageSize,
        offset,
        existingParams: params,
      });
      const rows = await activeDb.queryAll<any>(paged.sql, paged.params);

      const assignableUsers = await activeDb.queryAll<any>(
        `
          SELECT id, display_name, role_code, company_id
          FROM users
          WHERE is_active = 1
            AND role_code IN ('Administrator', 'AssetManager', 'Finance')
            ${scopedCompanyId ? "AND (company_id = ? OR role_code = 'Administrator')" : ''}
          ORDER BY display_name ASC
        `,
        scopedCompanyId ? [scopedCompanyId] : []
      );

      const summary = await queryUnifiedSummary(scopedCompanyId, domain);
      const scheduler = await getAlertSchedulerStatus(scopedCompanyId);

      res.json({
        asOfDate: asOf,
        summary,
        scheduler,
        assignableUsers,
        pagination: {
          page,
          pageSize,
          totalItems: totalFiltered,
          totalPages: Math.max(1, Math.ceil(totalFiltered / pageSize)),
        },
        alerts: rows.map(hydrateAlertRow),
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load unified alerts');
    }
  });

  // =========================================================================
  // 2. LIGHTWEIGHT BADGE & OVERVIEW SUMMARY (Header, Sidebar, Hub, ITAM/EAM)
  // =========================================================================
  app.get('/api/alerts/badge-summary', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
      const asOf = normalizeAsOfDate(typeof req.query.as_of_date === 'string' ? req.query.as_of_date : undefined);
      const rawDomain = typeof req.query.domain === 'string' ? req.query.domain.toUpperCase() : '';
      const domain: 'ITAM' | 'EAM' | null = rawDomain === 'ITAM' || rawDomain === 'EAM' ? rawDomain : null;

      await ensureAlertsEvaluatedForDate(scopedCompanyId, asOf);
      const summary = await queryUnifiedSummary(scopedCompanyId, domain);

      res.json({
        asOfDate: asOf,
        ...summary,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch alert badge summary');
    }
  });

  // =========================================================================
  // 2B. WAVE 7E UNIFIED ACTION CENTRE (APPROVALS, ALERTS, OPS & COMPLIANCE)
  // =========================================================================
  app.get('/api/alerts/action-centre', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const requestedCompanyId = req.query.company_id;
      const result = await getUnifiedActionCentre({
        db: getActiveDb(),
        currentUser,
        requestedCompanyId,
        asOfDate: typeof req.query.as_of_date === 'string' ? req.query.as_of_date : undefined,
        category: typeof req.query.category === 'string' ? req.query.category : null,
        priority: typeof req.query.priority === 'string' ? req.query.priority : null,
        search: typeof req.query.search === 'string' ? req.query.search : null,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      });
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load unified Action Centre');
    }
  });

  // =========================================================================
  // 2C. WAVE 7F MODULE KPI DASHBOARDS SNAPSHOT (EDITION + RBAC SCOPED)
  // =========================================================================
  app.get('/api/alerts/module-dashboards', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const result = await getModuleDashboardSnapshot({
        db: getActiveDb(),
        currentUser,
        requestedCompanyId: req.query.company_id,
        asOfDate: typeof req.query.as_of_date === 'string' ? req.query.as_of_date : undefined,
      });
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load module KPI dashboard metrics');
    }
  });

  // =========================================================================
  // 3. MANUAL EVALUATION TRIGGER & SCHEDULER STATUS
  // =========================================================================
  app.get('/api/alerts/scheduler-status', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
      res.json(await getAlertSchedulerStatus(scopedCompanyId));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch scheduler status');
    }
  });

  app.post('/api/alerts/evaluate', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      assertCanTriageAlerts(currentUser);
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.body?.company_id ?? req.query.company_id, false);
      const asOf = normalizeAsOfDate(req.body?.as_of_date || (typeof req.query.as_of_date === 'string' ? req.query.as_of_date : undefined));

      const result = await evaluateAndSyncAlerts({
        companyId: scopedCompanyId,
        asOfDate: asOf,
        triggerType: 'MANUAL',
        triggeredByUserId: currentUser.id,
      });

      res.json({
        success: true,
        run: result,
        scheduler: await getAlertSchedulerStatus(scopedCompanyId),
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to execute alert evaluation');
    }
  });

  // =========================================================================
  // 4. ALERT AUDIT DETAILS & NOTES
  // =========================================================================
  app.get('/api/alerts/:id/audit', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const alertId = Number(req.params.id);
      if (!Number.isFinite(alertId) || alertId <= 0) {
        return res.status(400).json({ error: 'Invalid alert ID' });
      }
      const row = await activeDb.queryOne<any>(
        `
          SELECT ar.*,
                 comp.code as company_code, comp.name as company_name, comp.base_currency_code,
                 u_assign.display_name as assigned_to_name,
                 u_ack.display_name as acknowledged_by_name,
                 u_res.display_name as resolved_by_name,
                 u_esc.display_name as escalated_to_name,
                 (SELECT COUNT(*) FROM alert_audit_logs al WHERE al.alert_id = ar.id AND al.event_type = 'NOTE_ADDED') as audit_notes_count
          FROM alert_records ar
          JOIN companies comp ON comp.id = ar.company_id
          LEFT JOIN users u_assign ON u_assign.id = ar.assigned_to_user_id
          LEFT JOIN users u_ack ON u_ack.id = ar.acknowledged_by_user_id
          LEFT JOIN users u_res ON u_res.id = ar.resolved_by_user_id
          LEFT JOIN users u_esc ON u_esc.id = ar.escalated_to_user_id
          WHERE ar.id = ?
        `,
        [alertId]
      );

      if (!row) return res.status(404).json({ error: 'Alert not found' });
      assertTenantAccess(currentUser, Number(row.company_id), 'alert');
      const alertSiteId = await resolveAlertSiteId(activeDb, row.asset_id);
      assertPermissionInScope(currentUser, 'alerts.read', {
        companyId: Number(row.company_id),
        siteId: alertSiteId,
        allowSiteScopedWithinCompany: alertSiteId === null,
      });

      const auditLogs = await activeDb.queryAll<any>(
        `
          SELECT * FROM alert_audit_logs
          WHERE alert_id = ?
          ORDER BY created_at DESC, id DESC
        `,
        [alertId]
      );

      res.json({
        alert: hydrateAlertRow(row),
        auditLogs,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch alert audit history');
    }
  });

  app.post('/api/alerts/:id/notes', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      assertCanTriageAlerts(currentUser);
      const alertId = Number(req.params.id);
      const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
      if (!Number.isFinite(alertId) || alertId <= 0) {
        return res.status(400).json({ error: 'Invalid alert ID' });
      }
      if (!note || note.length > 2000) {
        return res.status(400).json({ error: 'Note must be between 1 and 2000 characters' });
      }

      const existing = await activeDb.queryOne<{ id: number; company_id: number; asset_id: number | null }>(
        'SELECT id, company_id, asset_id FROM alert_records WHERE id = ?',
        [alertId]
      );
      if (!existing) return res.status(404).json({ error: 'Alert not found' });
      assertTenantAccess(currentUser, existing.company_id, 'alert');
      const alertSiteId = await resolveAlertSiteId(activeDb, existing.asset_id);
      assertPermissionInScope(currentUser, 'alerts.triage', {
        companyId: Number(existing.company_id),
        siteId: alertSiteId,
        allowSiteScopedWithinCompany: alertSiteId === null,
      });

      await activeDb.withTransaction(async (tx) => {
        await appendAlertAuditLog(
          existing.id,
          existing.company_id,
          currentUser.id,
          currentUser.display_name || currentUser.username,
          'NOTE_ADDED',
          note,
          tx
        );
        await tx.execute('UPDATE alert_records SET updated_at = ? WHERE id = ?', [new Date().toISOString(), existing.id]);
      });

      res.status(201).json({ success: true });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to add alert note');
    }
  });

  // =========================================================================
  // 5. PERSISTENT TRIAGE MUTATION (Assign, Acknowledge, Status, Snooze, Escalate, Resolve)
  // =========================================================================
  app.patch('/api/alerts/:id/triage', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      assertCanTriageAlerts(currentUser);
      const alertId = Number(req.params.id);
      if (!Number.isFinite(alertId) || alertId <= 0) {
        return res.status(400).json({ error: 'Invalid alert ID' });
      }

      const existing = await activeDb.queryOne<any>('SELECT * FROM alert_records WHERE id = ?', [alertId]);
      if (!existing) return res.status(404).json({ error: 'Alert not found' });
      assertTenantAccess(currentUser, Number(existing.company_id), 'alert');
      const alertSiteId = await resolveAlertSiteId(activeDb, existing.asset_id);
      assertPermissionInScope(currentUser, 'alerts.triage', {
        companyId: Number(existing.company_id),
        siteId: alertSiteId,
        allowSiteScopedWithinCompany: alertSiteId === null,
      });

      const nowIso = new Date().toISOString();
      const actorName = currentUser.display_name || currentUser.username;

      let nextStatus: AlertWorkflowStatus = existing.workflow_status;
      let nextAssignedTo: number | null = existing.assigned_to_user_id ? Number(existing.assigned_to_user_id) : null;
      let nextAckBy: number | null = existing.acknowledged_by_user_id ? Number(existing.acknowledged_by_user_id) : null;
      let nextAckAt: string | null = existing.acknowledged_at || null;
      let nextSnoozedUntil: string | null = existing.snoozed_until || null;
      let nextResolvedBy: number | null = existing.resolved_by_user_id ? Number(existing.resolved_by_user_id) : null;
      let nextResolvedAt: string | null = existing.resolved_at || null;
      let nextResolutionNote: string | null = existing.resolution_note || null;
      let nextEscalationLevel: number = Number(existing.escalation_level) || 0;
      let nextEscalatedAt: string | null = existing.escalated_at || null;
      let nextEscalatedTo: number | null = existing.escalated_to_user_id ? Number(existing.escalated_to_user_id) : null;
      let nextSlaBreached: number = Number(existing.sla_breached) || 0;

      const auditEvents: Array<{ eventType: string; details: string }> = [];

      // Assignment update
      if (req.body.assigned_to_user_id !== undefined) {
        if (req.body.assigned_to_user_id === null || req.body.assigned_to_user_id === '') {
          if (nextAssignedTo !== null) {
            nextAssignedTo = null;
            auditEvents.push({ eventType: 'ASSIGNED', details: 'Unassigned alert owner.' });
          }
        } else {
          const targetId = Number(req.body.assigned_to_user_id);
          if (!Number.isFinite(targetId) || targetId <= 0) {
            return res.status(400).json({ error: 'Invalid assigned_to_user_id' });
          }
          const targetUser = await validateAssigneeInCompany(targetId, Number(existing.company_id), activeDb);
          if (nextAssignedTo !== targetUser.id) {
            nextAssignedTo = targetUser.id;
            auditEvents.push({
              eventType: 'ASSIGNED',
              details: `Assigned owner to ${targetUser.display_name}.`,
            });
          }
        }
      }

      // Status transition
      if (req.body.workflow_status !== undefined) {
        const requestedStatus = String(req.body.workflow_status).toUpperCase() as AlertWorkflowStatus;
        if (!VALID_WORKFLOW_STATUSES.has(requestedStatus) || requestedStatus === 'AUTO_RESOLVED') {
          return res.status(400).json({ error: `Invalid workflow_status: ${requestedStatus}` });
        }
        if (requestedStatus !== nextStatus) {
          const prevStatus = nextStatus;
          nextStatus = requestedStatus;

          if (requestedStatus === 'ACKNOWLEDGED' || requestedStatus === 'IN_PROGRESS') {
            if (!nextAckAt) {
              nextAckBy = currentUser.id;
              nextAckAt = nowIso;
            }
            if (!nextAssignedTo) nextAssignedTo = currentUser.id;
            nextSnoozedUntil = null;
            auditEvents.push({
              eventType: requestedStatus === 'ACKNOWLEDGED' ? 'ACKNOWLEDGED' : 'STATUS_CHANGED',
              details: `Status changed from ${prevStatus} to ${requestedStatus}.`,
            });
          } else if (requestedStatus === 'SNOOZED') {
            const days = Math.min(365, Math.max(1, Number(req.body.snooze_days) || 30));
            const targetDate = req.body.snoozed_until
              ? normalizeAsOfDate(req.body.snoozed_until)
              : new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
            nextSnoozedUntil = targetDate;
            auditEvents.push({
              eventType: 'SNOOZED',
              details: `Snoozed alert until ${targetDate}.`,
            });
          } else if (requestedStatus === 'RESOLVED') {
            nextResolvedBy = currentUser.id;
            nextResolvedAt = nowIso;
            nextSnoozedUntil = null;
            nextSlaBreached = 0;
            const note = typeof req.body.resolution_note === 'string' ? req.body.resolution_note.trim() : '';
            if (note) nextResolutionNote = note.slice(0, 2000);
            auditEvents.push({
              eventType: 'RESOLVED',
              details: note ? `Marked RESOLVED: ${note.slice(0, 400)}` : 'Marked RESOLVED manually.',
            });
          } else if (requestedStatus === 'OPEN') {
            nextSnoozedUntil = null;
            nextResolvedAt = null;
            nextResolvedBy = null;
            auditEvents.push({
              eventType: prevStatus === 'SNOOZED' ? 'UNSNOOZED' : 'REOPENED',
              details: `Returned alert from ${prevStatus} to OPEN.`,
            });
          }
        }
      }

      // Explicit snooze_days without status change
      if (req.body.snooze_days !== undefined && req.body.workflow_status === undefined) {
        const days = Math.min(365, Math.max(1, Number(req.body.snooze_days) || 30));
        const targetDate = new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
        nextStatus = 'SNOOZED';
        nextSnoozedUntil = targetDate;
        auditEvents.push({ eventType: 'SNOOZED', details: `Snoozed alert for ${days} days until ${targetDate}.` });
      }

      // Explicit escalation action
      if (req.body.escalate === true) {
        nextEscalationLevel = Math.min(3, nextEscalationLevel + 1);
        nextEscalatedAt = nowIso;
        if (req.body.escalated_to_user_id) {
          const escUser = await validateAssigneeInCompany(Number(req.body.escalated_to_user_id), Number(existing.company_id), activeDb);
          nextEscalatedTo = escUser.id;
          auditEvents.push({
            eventType: 'ESCALATED',
            details: `Escalated to Level ${nextEscalationLevel} (${escUser.display_name}).`,
          });
        } else {
          auditEvents.push({
            eventType: 'ESCALATED',
            details: `Manually escalated alert to Level ${nextEscalationLevel}.`,
          });
        }
      }

      // Resolution / triage note appended if provided standalone
      if (
        typeof req.body.note === 'string' &&
        req.body.note.trim() &&
        req.body.workflow_status !== 'RESOLVED'
      ) {
        auditEvents.push({ eventType: 'NOTE_ADDED', details: req.body.note.trim().slice(0, 2000) });
      }

      const snoozeUpsert = buildUpsertSql(activeDb.dialect, {
        table: 'asset_alert_snoozes',
        columns: ['company_id', 'asset_id', 'alert_type', 'snoozed_until', 'snoozed_by_user_id', 'created_at'],
        conflictColumns: ['asset_id', 'alert_type'],
        updateColumns: ['company_id', 'snoozed_until', 'snoozed_by_user_id', 'created_at'],
      });

      await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          `
          UPDATE alert_records
          SET workflow_status = ?,
              assigned_to_user_id = ?,
              acknowledged_by_user_id = ?,
              acknowledged_at = ?,
              snoozed_until = ?,
              resolved_by_user_id = ?,
              resolved_at = ?,
              resolution_note = ?,
              sla_breached = ?,
              escalation_level = ?,
              escalated_at = ?,
              escalated_to_user_id = ?,
              updated_at = ?
          WHERE id = ?
          `,
          [
            nextStatus,
            nextAssignedTo,
            nextAckBy,
            nextAckAt,
            nextSnoozedUntil,
            nextResolvedBy,
            nextResolvedAt,
            nextResolutionNote,
            nextSlaBreached,
            nextEscalationLevel,
            nextEscalatedAt,
            nextEscalatedTo,
            nowIso,
            alertId,
          ]
        );

        // Keep legacy asset_alert_snoozes in sync for asset alerts
        if (existing.asset_id && existing.source_type === 'ASSET') {
          if (nextStatus === 'SNOOZED' && nextSnoozedUntil) {
            await tx.execute(
              snoozeUpsert.sql,
              snoozeUpsert.buildParams({
                company_id: existing.company_id,
                asset_id: existing.asset_id,
                alert_type: existing.alert_type,
                snoozed_until: nextSnoozedUntil,
                snoozed_by_user_id: currentUser.id,
                created_at: nowIso,
              })
            );
          } else {
            await tx.execute('DELETE FROM asset_alert_snoozes WHERE asset_id = ? AND alert_type = ?', [
              existing.asset_id,
              existing.alert_type,
            ]);
          }
        }

        for (const ev of auditEvents) {
          await appendAlertAuditLog(
            alertId,
            Number(existing.company_id),
            currentUser.id,
            actorName,
            ev.eventType,
            ev.details,
            tx
          );
        }
      });

      const updated = await activeDb.queryOne<any>(
        `
          SELECT ar.*,
                 comp.code as company_code, comp.name as company_name, comp.base_currency_code,
                 u_assign.display_name as assigned_to_name,
                 u_ack.display_name as acknowledged_by_name,
                 u_res.display_name as resolved_by_name,
                 u_esc.display_name as escalated_to_name,
                 (SELECT COUNT(*) FROM alert_audit_logs al WHERE al.alert_id = ar.id AND al.event_type = 'NOTE_ADDED') as audit_notes_count
          FROM alert_records ar
          JOIN companies comp ON comp.id = ar.company_id
          LEFT JOIN users u_assign ON u_assign.id = ar.assigned_to_user_id
          LEFT JOIN users u_ack ON u_ack.id = ar.acknowledged_by_user_id
          LEFT JOIN users u_res ON u_res.id = ar.resolved_by_user_id
          LEFT JOIN users u_esc ON u_esc.id = ar.escalated_to_user_id
          WHERE ar.id = ?
        `,
        [alertId]
      );

      res.json({ success: true, alert: hydrateAlertRow(updated) });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update alert triage state');
    }
  });

  // =========================================================================
  // 6. BULK TRIAGE ACTION (Acknowledge, Assign, Snooze, Resolve)
  // =========================================================================
  app.post('/api/alerts/bulk-triage', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      assertCanTriageAlerts(currentUser);

      const rawIds: number[] = Array.isArray(req.body?.alert_ids)
        ? req.body.alert_ids.map((n: any) => Number(n)).filter((n: number) => Number.isFinite(n) && n > 0)
        : [];
      const action = typeof req.body?.action === 'string' ? req.body.action.toUpperCase() : '';
      if (rawIds.length === 0 || rawIds.length > 200) {
        return res.status(400).json({ error: 'Provide between 1 and 200 alert_ids' });
      }
      if (!['ACKNOWLEDGE', 'ASSIGN', 'SNOOZE', 'RESOLVE', 'REOPEN'].includes(action)) {
        return res.status(400).json({ error: `Unsupported bulk action: ${action}` });
      }

      const nowIso = new Date().toISOString();
      const actorName = currentUser.display_name || currentUser.username;
      const snoozeDays = Math.min(365, Math.max(1, Number(req.body?.snooze_days) || 30));
      const snoozeUntil = new Date(Date.now() + snoozeDays * 86_400_000).toISOString().slice(0, 10);
      const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 1000) : '';

      const updatedCount = await activeDb.withTransaction(async (tx) => {
        let count = 0;
        for (const alertId of rawIds) {
          const row = await tx.queryOne<any>('SELECT * FROM alert_records WHERE id = ?', [alertId]);
          if (!row) continue;
          assertTenantAccess(currentUser, Number(row.company_id), 'alert');
          const alertSiteId = await resolveAlertSiteId(tx, row.asset_id);
          assertPermissionInScope(currentUser, 'alerts.triage', {
            companyId: Number(row.company_id),
            siteId: alertSiteId,
            allowSiteScopedWithinCompany: alertSiteId === null,
          });

          if (action === 'ACKNOWLEDGE') {
            await tx.execute(
              `
              UPDATE alert_records
              SET workflow_status = CASE WHEN workflow_status = 'OPEN' THEN 'ACKNOWLEDGED' ELSE workflow_status END,
                  acknowledged_by_user_id = COALESCE(acknowledged_by_user_id, ?),
                  acknowledged_at = COALESCE(acknowledged_at, ?),
                  assigned_to_user_id = COALESCE(assigned_to_user_id, ?),
                  updated_at = ?
              WHERE id = ?
              `,
              [currentUser.id, nowIso, currentUser.id, nowIso, alertId]
            );
            await appendAlertAuditLog(alertId, Number(row.company_id), currentUser.id, actorName, 'ACKNOWLEDGED', 'Bulk acknowledged alert.', tx);
          } else if (action === 'ASSIGN') {
            const targetId = Number(req.body?.assigned_to_user_id);
            if (!Number.isFinite(targetId) || targetId <= 0) {
              throw Object.assign(new Error('assigned_to_user_id is required for ASSIGN action'), { status: 400 });
            }
            const targetUser = await validateAssigneeInCompany(targetId, Number(row.company_id), tx);
            await tx.execute('UPDATE alert_records SET assigned_to_user_id = ?, updated_at = ? WHERE id = ?', [
              targetUser.id,
              nowIso,
              alertId,
            ]);
            await appendAlertAuditLog(
              alertId,
              Number(row.company_id),
              currentUser.id,
              actorName,
              'ASSIGNED',
              `Bulk assigned owner to ${targetUser.display_name}.`,
              tx
            );
          } else if (action === 'SNOOZE') {
            await tx.execute(
              `
              UPDATE alert_records
              SET workflow_status = 'SNOOZED', snoozed_until = ?, updated_at = ?
              WHERE id = ?
              `,
              [snoozeUntil, nowIso, alertId]
            );
            await appendAlertAuditLog(
              alertId,
              Number(row.company_id),
              currentUser.id,
              actorName,
              'SNOOZED',
              `Bulk snoozed for ${snoozeDays} days until ${snoozeUntil}.`,
              tx
            );
          } else if (action === 'RESOLVE') {
            await tx.execute(
              `
              UPDATE alert_records
              SET workflow_status = 'RESOLVED', resolved_by_user_id = ?, resolved_at = ?,
                  resolution_note = COALESCE(?, resolution_note), sla_breached = 0, snoozed_until = NULL, updated_at = ?
              WHERE id = ?
              `,
              [currentUser.id, nowIso, note || 'Bulk resolved', nowIso, alertId]
            );
            await appendAlertAuditLog(
              alertId,
              Number(row.company_id),
              currentUser.id,
              actorName,
              'RESOLVED',
              note ? `Bulk resolved: ${note}` : 'Bulk resolved.',
              tx
            );
          } else if (action === 'REOPEN') {
            await tx.execute(
              `
              UPDATE alert_records
              SET workflow_status = 'OPEN', snoozed_until = NULL, resolved_at = NULL, resolved_by_user_id = NULL, updated_at = ?
              WHERE id = ?
              `,
              [nowIso, alertId]
            );
            await appendAlertAuditLog(alertId, Number(row.company_id), currentUser.id, actorName, 'REOPENED', 'Bulk reopened to OPEN queue.', tx);
          }
          count++;
        }
        return count;
      });

      res.json({ success: true, updatedCount });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to perform bulk triage');
    }
  });

  // =========================================================================
  // 7. WYSIWYG UNIFIED ALERTS EXPORTS (CSV & EXCEL)
  // =========================================================================
  async function getUnifiedAlertsExportRows(req: Request) {
    const activeDb = getActiveDb();
    const currentUser: AuthenticatedUser = (req as any).user;
    const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
    const asOf = normalizeAsOfDate(typeof req.query.as_of_date === 'string' ? req.query.as_of_date : undefined);
    const rawDomain = typeof req.query.domain === 'string' ? req.query.domain.toUpperCase() : '';
    const domain: 'ITAM' | 'EAM' | null = rawDomain === 'ITAM' || rawDomain === 'EAM' ? rawDomain : null;

    await ensureAlertsEvaluatedForDate(scopedCompanyId, asOf);

    const { whereSql, params } = buildUnifiedAlertWhere({
      companyId: scopedCompanyId,
      domain,
      tab: typeof req.query.tab === 'string' ? req.query.tab.toUpperCase() : null,
      categoryGroup: typeof req.query.category_group === 'string' ? req.query.category_group.toUpperCase() : null,
      severity: typeof req.query.severity === 'string' ? req.query.severity.toUpperCase() : null,
      workflowStatus: typeof req.query.workflow_status === 'string' ? req.query.workflow_status.toUpperCase() : null,
      assignedTo: typeof req.query.assigned_to === 'string' ? req.query.assigned_to : null,
      currentUserId: currentUser.id,
      slaState: typeof req.query.sla_state === 'string' ? req.query.sla_state.toUpperCase() : null,
      search: typeof req.query.search === 'string' ? req.query.search : null,
    });

    const rows = await activeDb.queryAll<any>(
      `
        SELECT ar.*,
               comp.code as company_code, comp.name as company_name, comp.base_currency_code,
               u_assign.display_name as assigned_to_name,
               u_ack.display_name as acknowledged_by_name,
               u_res.display_name as resolved_by_name,
               u_esc.display_name as escalated_to_name,
               0 as audit_notes_count
        FROM alert_records ar
        JOIN companies comp ON comp.id = ar.company_id
        LEFT JOIN users u_assign ON u_assign.id = ar.assigned_to_user_id
        LEFT JOIN users u_ack ON u_ack.id = ar.acknowledged_by_user_id
        LEFT JOIN users u_res ON u_res.id = ar.resolved_by_user_id
        LEFT JOIN users u_esc ON u_esc.id = ar.escalated_to_user_id
        ${whereSql}
        ORDER BY
          ar.sla_breached DESC,
          ar.escalation_level DESC,
          CASE ar.severity WHEN 'CRITICAL' THEN 0 WHEN 'WARNING' THEN 1 ELSE 2 END ASC,
          ar.days_remaining ASC
      `,
      params
    );

    return rows.map((raw) => {
      const a = hydrateAlertRow(raw);
      return {
        'Alert ID': a.id,
        'Entity': a.company_code,
        'Domain': a.asset_domain,
        'Source': a.source_type,
        'Category': a.category_group,
        'Severity': a.severity,
        'Workflow Status': a.workflow_status,
        'Alert Type': a.alert_type,
        'Reference ID': a.metadata.contract_number || a.metadata.asset_number || '',
        'Title': a.title,
        'Site': a.metadata.site_name || '',
        'Owner / Assignee': a.assigned_to_name || 'Unassigned',
        'SLA Due (UTC)': a.sla_due_at ? a.sla_due_at.slice(0, 16).replace('T', ' ') : '',
        'SLA Breached': a.sla_breached ? 'YES' : 'NO',
        'Escalation Level': a.escalation_level,
        'Due Date': a.due_date || '',
        'Days Remaining': a.days_remaining,
        'Metric': `${a.metric_label || ''}: ${a.metric_value || ''}`,
        'Recommended Action': a.action_label || '',
        'Snoozed Until': a.snoozed_until || '',
        'Resolution Note': a.resolution_note || '',
        'Description': a.description,
      };
    });
  }

  app.get(['/api/alerts/unified/export.xlsx', '/api/alerts/export.xlsx', '/api/alerts/export'], async (req: Request, res: Response) => {
    try {
      const rows = await getUnifiedAlertsExportRows(req);
      await sendExcelWorkbook(res, 'InAsset_Unified_Alerts.xlsx', 'Unified Alerts', rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export unified alerts Excel');
    }
  });

  app.get(['/api/alerts/unified/export.csv', '/api/alerts/export.csv'], async (req: Request, res: Response) => {
    try {
      const rows = await getUnifiedAlertsExportRows(req);
      if (rows.length === 0) {
        return sendCsvFile(
          res,
          'InAsset_Unified_Alerts.csv',
          'Alert ID,Entity,Domain,Category,Severity,Workflow Status,Alert Type,Reference ID,Title,Owner / Assignee,SLA Breached,Due Date,Days Remaining\n'
        );
      }
      const headers = Object.keys(rows[0]);
      let csv = headers.map(escapeCsv).join(',') + '\n';
      for (const r of rows) {
        csv += headers.map((h) => escapeCsv((r as any)[h])).join(',') + '\n';
      }
      sendCsvFile(res, 'InAsset_Unified_Alerts.csv', csv);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export unified alerts CSV');
    }
  });

  // =========================================================================
  // 8. BACKWARD-COMPATIBLE LEGACY ENDPOINTS (synced to persistent alert_records)
  // =========================================================================
  app.get('/api/alerts/maintenance-lifecycle', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
      const asOf = normalizeAsOfDate(typeof req.query.as_of_date === 'string' ? req.query.as_of_date : undefined);
      const includeSnoozed = req.query.include_snoozed === 'true';
      const domainRaw = typeof req.query.asset_domain === 'string' ? req.query.asset_domain.toUpperCase() : '';
      const assetDomain = domainRaw === 'ITAM' || domainRaw === 'EAM' ? domainRaw : null;

      await ensureAlertsEvaluatedForDate(scopedCompanyId, asOf);

      const queryParams: any[] = [];
      if (scopedCompanyId) queryParams.push(scopedCompanyId);
      if (assetDomain) queryParams.push(assetDomain);

      const rows = await activeDb.queryAll<any>(
        `
          SELECT ar.*,
                 comp.code as company_code, comp.name as company_name, comp.base_currency_code,
                 COALESCE(ast.asset_domain, 'ITAM') as asset_domain,
                 u_assign.display_name as assigned_to_name,
                 u_ack.display_name as acknowledged_by_name,
                 u_res.display_name as resolved_by_name,
                 u_esc.display_name as escalated_to_name,
                 0 as audit_notes_count
          FROM alert_records ar
          JOIN companies comp ON comp.id = ar.company_id
          LEFT JOIN assets ast ON ast.id = ar.asset_id
          LEFT JOIN users u_assign ON u_assign.id = ar.assigned_to_user_id
          LEFT JOIN users u_ack ON u_ack.id = ar.acknowledged_by_user_id
          LEFT JOIN users u_res ON u_res.id = ar.resolved_by_user_id
          LEFT JOIN users u_esc ON u_esc.id = ar.escalated_to_user_id
          WHERE ar.source_type != 'CONTRACT'
            AND ar.workflow_status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'SNOOZED')
            ${scopedCompanyId ? 'AND ar.company_id = ?' : ''}
            ${assetDomain ? "AND COALESCE(ast.asset_domain, 'ITAM') = ?" : ''}
          ORDER BY
            CASE ar.severity WHEN 'CRITICAL' THEN 0 WHEN 'WARNING' THEN 1 ELSE 2 END ASC,
            ar.days_remaining ASC
        `,
        queryParams
      );

      const mapped = rows.map((raw) => {
        const a = hydrateAlertRow(raw);
        return {
          id: String(a.id),
          alert_record_id: a.id,
          asset_id: a.asset_id,
          asset_number: a.metadata.asset_number || '',
          asset_tag: a.metadata.asset_tag || '',
          name: a.metadata.asset_name || a.title,
          category_name: a.metadata.category_name || '',
          category_id: a.metadata.category_id || 0,
          site_name: a.metadata.site_name || '',
          site_id: a.metadata.site_id || 0,
          department_name: a.metadata.department_name || '',
          custodian_name: a.metadata.custodian_name || '',
          custodian_job_title: a.metadata.custodian_job_title || '',
          custodian_id: a.metadata.custodian_id || null,
          alert_type: a.alert_type,
          severity: a.severity,
          title: a.title,
          description: a.description,
          status: a.metadata.asset_status || 'IN_USE',
          acquisition_date: a.metadata.acquisition_date,
          useful_life_months: a.metadata.useful_life_months,
          useful_life_source: a.metadata.useful_life_source,
          elapsed_life_months: a.metadata.elapsed_life_months,
          elapsed_life_percent: a.metadata.elapsed_life_percent,
          eol_date: a.metadata.eol_date,
          amc_vendor_name: a.metadata.amc_vendor_name,
          amc_end_date: a.metadata.amc_end_date,
          warranty_end_date: a.metadata.warranty_end_date,
          days_remaining: a.days_remaining,
          metric_label: a.metric_label,
          metric_value: a.metric_value,
          action_type: a.action_type,
          action_label: a.action_label,
          is_snoozed: a.workflow_status === 'SNOOZED',
          snoozed_until: a.snoozed_until,
          workflow_status: a.workflow_status,
          assigned_to_name: a.assigned_to_name,
          sla_breached: a.sla_breached,
        };
      });

      const summary = {
        totalAlerts: mapped.length,
        criticalCount: mapped.filter((a) => a.severity === 'CRITICAL' && !a.is_snoozed).length,
        warningCount: mapped.filter((a) => a.severity === 'WARNING' && !a.is_snoozed).length,
        upcomingCount: mapped.filter((a) => a.severity === 'UPCOMING' && !a.is_snoozed).length,
        eolCount: mapped.filter((a) => a.alert_type.startsWith('EOL_') && !a.is_snoozed).length,
        maintenanceCount: mapped.filter((a) => !a.alert_type.startsWith('EOL_') && !a.is_snoozed).length,
        snoozedCount: mapped.filter((a) => a.is_snoozed).length,
      };

      const filtered = includeSnoozed ? mapped : mapped.filter((a) => !a.is_snoozed);
      res.json({ summary, alerts: filtered });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch alerts');
    }
  });

  app.post('/api/alerts/snooze', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      assertCanTriageAlerts(currentUser);
      const { asset_id, alert_type, days = 30 } = req.body;
      if (!asset_id || !alert_type) {
        return res.status(400).json({ error: 'asset_id and alert_type are required' });
      }
      const asset = await activeDb.queryOne<{ company_id: number }>('SELECT company_id FROM assets WHERE id = ?', [Number(asset_id)]);
      if (!asset) return res.status(404).json({ error: 'Asset not found' });
      assertTenantAccess(currentUser, asset.company_id, 'asset');

      const safeDays = Math.min(365, Math.max(1, Number(days) || 30));
      const snoozedUntilStr = new Date(Date.now() + safeDays * 86_400_000).toISOString().slice(0, 10);
      const now = new Date().toISOString();

      const snoozeUpsert = buildUpsertSql(activeDb.dialect, {
        table: 'asset_alert_snoozes',
        columns: ['company_id', 'asset_id', 'alert_type', 'snoozed_until', 'snoozed_by_user_id', 'created_at'],
        conflictColumns: ['asset_id', 'alert_type'],
        updateColumns: ['company_id', 'snoozed_until', 'snoozed_by_user_id', 'created_at'],
      });

      await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          snoozeUpsert.sql,
          snoozeUpsert.buildParams({
            company_id: asset.company_id,
            asset_id: Number(asset_id),
            alert_type,
            snoozed_until: snoozedUntilStr,
            snoozed_by_user_id: currentUser.id,
            created_at: now,
          })
        );

        const alertRow = await tx.queryOne<{ id: number }>(
          'SELECT id FROM alert_records WHERE alert_key = ?',
          [`ASSET:${Number(asset_id)}:${alert_type}`]
        );
        if (alertRow) {
          await tx.execute(
            "UPDATE alert_records SET workflow_status = 'SNOOZED', snoozed_until = ?, updated_at = ? WHERE id = ?",
            [snoozedUntilStr, now, alertRow.id]
          );
          await appendAlertAuditLog(
            alertRow.id,
            asset.company_id,
            currentUser.id,
            currentUser.display_name || currentUser.username,
            'SNOOZED',
            `Snoozed for ${safeDays} days until ${snoozedUntilStr}.`,
            tx
          );
        }
      });

      res.json({ success: true, snoozed_until: snoozedUntilStr });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to snooze alert');
    }
  });

  app.post('/api/alerts/unsnooze', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      assertCanTriageAlerts(currentUser);
      const { asset_id, alert_type } = req.body;
      if (!asset_id || !alert_type) {
        return res.status(400).json({ error: 'asset_id and alert_type are required' });
      }
      const asset = await activeDb.queryOne<{ company_id: number }>('SELECT company_id FROM assets WHERE id = ?', [Number(asset_id)]);
      if (!asset) return res.status(404).json({ error: 'Asset not found' });
      assertTenantAccess(currentUser, asset.company_id, 'asset');

      await activeDb.withTransaction(async (tx) => {
        await tx.execute('DELETE FROM asset_alert_snoozes WHERE asset_id = ? AND alert_type = ?', [Number(asset_id), alert_type]);
        const alertRow = await tx.queryOne<{ id: number }>(
          'SELECT id FROM alert_records WHERE alert_key = ?',
          [`ASSET:${Number(asset_id)}:${alert_type}`]
        );
        if (alertRow) {
          await tx.execute(
            "UPDATE alert_records SET workflow_status = 'OPEN', snoozed_until = NULL, updated_at = ? WHERE id = ?",
            [new Date().toISOString(), alertRow.id]
          );
          await appendAlertAuditLog(
            alertRow.id,
            asset.company_id,
            currentUser.id,
            currentUser.display_name || currentUser.username,
            'UNSNOOZED',
            'Alert restored to active OPEN queue.',
            tx
          );
        }
      });

      res.json({ success: true });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to unsnooze alert');
    }
  });
}
