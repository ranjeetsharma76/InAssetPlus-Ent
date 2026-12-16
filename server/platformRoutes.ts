/**
 * Shared Platform Routes: Unified Executive Rollup, Stockrooms, Contracts & Procurement Requests
 */
import { Express, Request, Response } from 'express';
import { getActiveDb } from './database/providerRegistry.ts';
import { ITransactionContext } from './database/types.ts';
import { buildUpsertSql, utcTodayIso } from './database/dialectSql.ts';
import {
  AuthenticatedUser,
  HttpError,
  resolveTenantCompanyId,
  assertTenantAccess,
  handleRouteError,
} from './authHelpers.ts';
import {
  assertMakerCheckerSeparation,
  assertPermissionInScope,
  recordRbacAuditEvent,
} from './rbac/authorizationEngine.ts';
import { appendAuditLog } from './services/auditLedgerService.ts';
import {
  capitalizeProcurementReceipt,
  createWarrantyClaim,
  getWarrantyAndContractGovernanceSummary,
  listContractSlaLogs,
  listProcurementReceipts,
  listWarrantyClaims,
  logContractSlaEvaluation,
  overrideReceiptVariance,
  recordProcurementReceipt,
  updateWarrantyClaim,
} from './services/procurementContractVerificationService.ts';
import {
  deriveFiscalYearFromDate,
  normalizeFiscalYear,
  syncProcurementBudgetCommitmentTx,
  toPaise,
} from './services/capexBudgetControlService.ts';
import { assertReferenceInCompany, assertVendorInScope } from './security/referenceIntegrity.ts';
import { queryListPage, readListPage } from './utils/listPaging.ts';

async function nextSeqCode(
  dbCtx: ITransactionContext,
  companyId: number,
  seqName: string,
  prefix: string,
  defaultSeed = 0,
  padWidth = 4
): Promise<{ code: string; value: number }> {
  const now = new Date().toISOString();
  const row = await dbCtx.queryOne<{ last_value: number }>(
    'SELECT last_value FROM asset_number_sequences WHERE company_id = ? AND sequence_name = ?',
    [companyId, seqName]
  );
  const nextVal = (Number(row?.last_value) || defaultSeed) + 1;
  const upsert = buildUpsertSql(dbCtx.dialect, {
    table: 'asset_number_sequences',
    columns: ['company_id', 'sequence_name', 'last_value', 'updated_at'],
    conflictColumns: ['company_id', 'sequence_name'],
  });
  await dbCtx.execute(
    upsert.sql,
    upsert.buildParams({
      company_id: companyId,
      sequence_name: seqName,
      last_value: nextVal,
      updated_at: now,
    })
  );
  return {
    code: `${prefix}-${String(nextVal).padStart(padWidth, '0')}`,
    value: nextVal,
  };
}

const VALID_CONTRACT_TYPES = new Set([
  'AMC',
  'WAN_LINK',
  'CLOUD_IAAS',
  'LEASE',
  'SOFTWARE_EA',
  'WARRANTY',
  'SLA',
]);
const VALID_BILLING_CYCLES = new Set(['MONTHLY', 'QUARTERLY', 'ANNUAL', 'ONE_TIME']);

export function computeAnnualValue(recurringCost: number, billingCycle: string): number {
  const cost = Math.max(0, Number(recurringCost) || 0);
  switch (billingCycle) {
    case 'MONTHLY':
      return Math.round(cost * 12 * 100) / 100;
    case 'QUARTERLY':
      return Math.round(cost * 4 * 100) / 100;
    case 'ANNUAL':
    case 'ONE_TIME':
    default:
      return Math.round(cost * 100) / 100;
  }
}

function addDaysIso(dateStr: string, deltaDays: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function addMonthsIso(dateStr: string, months: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + months);
  if (d.getUTCDate() !== day) {
    d.setUTCDate(0);
  }
  return d.toISOString().slice(0, 10);
}

function enrichContractRow(row: any) {
  const nowDayMs = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`).getTime();
  const endMs = new Date(`${row.end_date}T00:00:00Z`).getTime();
  const daysToExpiry = Number.isNaN(endMs)
    ? 0
    : Math.ceil((endMs - nowDayMs) / (1000 * 60 * 60 * 24));
  const noticeDays = Math.max(0, Number(row.notice_period_days ?? 30));
  const noticeDeadlineDate = addDaysIso(row.end_date, -noticeDays);
  const noticeMs = new Date(`${noticeDeadlineDate}T00:00:00Z`).getTime();
  const daysToNoticeDeadline = Number.isNaN(noticeMs)
    ? 0
    : Math.ceil((noticeMs - nowDayMs) / (1000 * 60 * 60 * 24));

  let computedStatus = row.status;
  if (row.status !== 'TERMINATED') {
    if (daysToExpiry < 0) computedStatus = 'EXPIRED';
    else if (daysToExpiry <= 60 || daysToNoticeDeadline <= 15) computedStatus = 'EXPIRING_SOON';
    else computedStatus = 'ACTIVE';
  }

  return {
    ...row,
    billing_cycle: row.billing_cycle || 'ANNUAL',
    recurring_cost: Number(row.recurring_cost) || Number(row.annual_value) || 0,
    annual_value:
      Number(row.annual_value) ||
      computeAnnualValue(
        Number(row.recurring_cost) || 0,
        row.billing_cycle || 'ANNUAL'
      ),
    notice_period_days: noticeDays,
    status: computedStatus,
    days_to_expiry: daysToExpiry,
    notice_deadline_date: noticeDeadlineDate,
    days_to_notice_deadline: daysToNoticeDeadline,
  };
}

export function generateContractSchedule(contract: any) {
  const cycle = contract.billing_cycle || 'ANNUAL';
  const amount = Number(contract.recurring_cost) || Number(contract.annual_value) || 0;
  const startDate = contract.start_date;
  const endDate = contract.end_date;
  if (!startDate || !endDate) return [];

  const todayYm = new Date().toISOString().slice(0, 7);
  const todayIso = new Date().toISOString().slice(0, 10);
  const stepMonths =
    cycle === 'MONTHLY' ? 1 : cycle === 'QUARTERLY' ? 3 : cycle === 'ANNUAL' ? 12 : 0;

  const lines: Array<{
    installment_no: number;
    due_date: string;
    fiscal_month: string;
    billing_cycle: string;
    amount: number;
    status: 'PAID' | 'DUE_THIS_MONTH' | 'UPCOMING';
  }> = [];

  if (stepMonths === 0) {
    const ym = startDate.slice(0, 7);
    lines.push({
      installment_no: 1,
      due_date: startDate,
      fiscal_month: ym,
      billing_cycle: cycle,
      amount,
      status: ym === todayYm ? 'DUE_THIS_MONTH' : startDate < todayIso ? 'PAID' : 'UPCOMING',
    });
    return lines;
  }

  let idx = 0;
  let cursor = startDate;
  while (cursor <= endDate && idx < 48) {
    const ym = cursor.slice(0, 7);
    lines.push({
      installment_no: idx + 1,
      due_date: cursor,
      fiscal_month: ym,
      billing_cycle: cycle,
      amount,
      status: ym === todayYm ? 'DUE_THIS_MONTH' : cursor < todayIso ? 'PAID' : 'UPCOMING',
    });
    idx++;
    cursor = addMonthsIso(startDate, idx * stepMonths);
  }
  return lines;
}

export function registerPlatformRoutes(app: Express) {
  // 1. Unified Executive Dashboard Rollup (ITAM + EAM + Shared Platform)
  app.get('/api/platform/executive-rollup', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const whereCompany = companyId ? 'WHERE company_id = ?' : '';
      const params = companyId ? [companyId] : [];
      const todayExpr = utcTodayIso(activeDb.dialect);

      const [
        assetSummaryRows,
        hwStats,
        swStats,
        reclaimableStats,
        openIncidentsRow,
        pendingWorkflowsRow,
        eamStats,
        openWorkOrdersRow,
        lowStockPartsRow,
        activeRmaRecallsRow,
        expiringContractsRow,
        openProcurementRow,
      ] = await Promise.all([
        activeDb.queryAll<{
          asset_domain: string | null;
          status: string;
          cnt: number;
          total_cost: number;
        }>(
          `
            SELECT
              CASE WHEN asset_domain = 'EAM' THEN 'EAM' ELSE 'ITAM' END AS asset_domain,
              status,
              COUNT(*) AS cnt,
              COALESCE(SUM(CAST(acquisition_cost AS DECIMAL(18, 4))), 0) AS total_cost
            FROM assets ${whereCompany}
            GROUP BY CASE WHEN asset_domain = 'EAM' THEN 'EAM' ELSE 'ITAM' END, status
          `,
          params
        ),
        activeDb.queryOne<any>(
          `
            SELECT
              COUNT(*) as total,
              SUM(CASE WHEN hp.compliance_status = 'COMPLIANT' THEN 1 ELSE 0 END) as compliant,
              SUM(CASE WHEN hp.compliance_status != 'COMPLIANT' THEN 1 ELSE 0 END) as non_compliant
            FROM itam_hardware_profiles hp
            JOIN assets a ON a.id = hp.asset_id
            WHERE a.status != 'DISPOSED' ${companyId ? 'AND a.company_id = ?' : ''}
          `,
          params
        ),
        activeDb.queryOne<any>(
          `
            SELECT
              COUNT(*) as pools,
              COALESCE(SUM(total_seats), 0) as total_seats,
              COALESCE(SUM(allocated_seats), 0) as allocated_seats,
              ROUND(COALESCE(SUM(total_seats * unit_cost), 0), 4) as annual_spend,
              SUM(CASE WHEN compliance_status = 'COMPLIANT' THEN 1 ELSE 0 END) as compliant_pools,
              SUM(CASE WHEN compliance_status = 'OVER_ALLOCATED' THEN 1 ELSE 0 END) as over_allocated_pools
            FROM itam_software_licenses
            ${whereCompany}
          `,
          params
        ),
        activeDb.queryOne<any>(
          `
            SELECT COUNT(*) as count, ROUND(COALESCE(SUM(l.unit_cost), 0), 4) as savings
            FROM itam_software_allocations sa
            JOIN itam_software_licenses l ON l.id = sa.license_id
            WHERE sa.status = 'RECLAIM_CANDIDATE' ${companyId ? 'AND sa.company_id = ?' : ''}
          `,
          params
        ),
        activeDb.queryOne<{ c: number }>(
          `SELECT COUNT(*) as c FROM itam_incidents WHERE status IN ('OPEN','IN_PROGRESS') ${companyId ? 'AND company_id = ?' : ''}`,
          params
        ),
        activeDb.queryOne<{ c: number }>(
          `SELECT COUNT(*) as c FROM itam_lifecycle_workflows WHERE status IN ('PENDING','IN_PROGRESS') ${companyId ? 'AND company_id = ?' : ''}`,
          params
        ),
        activeDb.queryOne<any>(
          `
            SELECT
              COUNT(*) as total,
              SUM(CASE WHEN ep.safety_compliance_status = 'CERTIFIED' THEN 1 ELSE 0 END) as certified,
              SUM(CASE WHEN ep.safety_compliance_status = 'OVERDUE' THEN 1 ELSE 0 END) as safety_overdue,
              SUM(CASE WHEN ep.next_pm_due_date IS NOT NULL AND ep.next_pm_due_date <= ${todayExpr} THEN 1 ELSE 0 END) as pm_overdue
            FROM eam_asset_profiles ep
            JOIN assets a ON a.id = ep.asset_id
            WHERE a.status != 'DISPOSED' ${companyId ? 'AND a.company_id = ?' : ''}
          `,
          params
        ),
        activeDb.queryOne<{ c: number }>(
          `SELECT COUNT(*) as c FROM eam_work_orders WHERE status IN ('OPEN','DISPATCHED','IN_PROGRESS','ON_HOLD') ${companyId ? 'AND company_id = ?' : ''}`,
          params
        ),
        activeDb.queryOne<{ c: number }>(
          `SELECT COUNT(*) as c FROM eam_spare_parts WHERE quantity_on_hand <= reorder_point ${companyId ? 'AND company_id = ?' : ''}`,
          params
        ),
        activeDb.queryOne<{ c: number }>(
          `SELECT COUNT(*) as c FROM eam_rma_recalls WHERE status != 'CLOSED' ${companyId ? 'AND company_id = ?' : ''}`,
          params
        ),
        activeDb.queryOne<{ c: number }>(
          `SELECT COUNT(*) as c FROM contracts WHERE status IN ('EXPIRING_SOON','EXPIRED') ${companyId ? 'AND company_id = ?' : ''}`,
          params
        ),
        activeDb.queryOne<{ c: number }>(
          `SELECT COUNT(*) as c FROM procurement_requests WHERE status IN ('SUBMITTED','APPROVED','ORDERED') ${companyId ? 'AND company_id = ?' : ''}`,
          params
        ),
      ]);

      let itamCount = 0;
      let itamValue = 0;
      let eamCount = 0;
      let eamValue = 0;
      const lifecycleCounts: Record<string, number> = {
        IN_STOCK: 0,
        IN_USE: 0,
        IN_REPAIR: 0,
        PENDING_DISPOSAL: 0,
        DISPOSED: 0,
      };

      for (const row of assetSummaryRows) {
        const domain = row.asset_domain === 'EAM' ? 'EAM' : 'ITAM';
        const cnt = Number(row.cnt) || 0;
        const cost = Number(row.total_cost) || 0;
        if (lifecycleCounts[row.status] !== undefined) {
          lifecycleCounts[row.status] += cnt;
        }
        if (row.status !== 'DISPOSED') {
          if (domain === 'EAM') {
            eamCount += cnt;
            eamValue += cost;
          } else {
            itamCount += cnt;
            itamValue += cost;
          }
        }
      }

      const openIncidents = Number(openIncidentsRow?.c) || 0;
      const pendingWorkflows = Number(pendingWorkflowsRow?.c) || 0;
      const openWorkOrders = Number(openWorkOrdersRow?.c) || 0;
      const lowStockParts = Number(lowStockPartsRow?.c) || 0;
      const activeRmaRecalls = Number(activeRmaRecallsRow?.c) || 0;
      const expiringContracts = Number(expiringContractsRow?.c) || 0;
      const openProcurement = Number(openProcurementRow?.c) || 0;

      const totalComplianceChecked =
        (Number(hwStats?.total) || 0) +
        (Number(swStats?.pools) || 0) +
        (Number(eamStats?.total) || 0);
      const totalCompliant =
        (Number(hwStats?.compliant) || 0) +
        (Number(swStats?.compliant_pools) || 0) +
        (Number(eamStats?.certified) || 0);
      const overallCompliancePct =
        totalComplianceChecked > 0
          ? Math.round((totalCompliant / totalComplianceChecked) * 100)
          : 100;

      res.json({
        totals: {
          totalActiveAssets: itamCount + eamCount,
          totalAssetValue: itamValue + eamValue + (Number(swStats?.annual_spend) || 0),
          itamCount,
          itamValue,
          eamCount,
          eamValue,
          softwareAnnualSpend: Number(swStats?.annual_spend) || 0,
          overallCompliancePct,
        },
        lifecycleCounts,
        itam: {
          hardwareTotal: Number(hwStats?.total) || 0,
          hardwareCompliant: Number(hwStats?.compliant) || 0,
          hardwareNonCompliant: Number(hwStats?.non_compliant) || 0,
          softwarePools: Number(swStats?.pools) || 0,
          totalSeats: Number(swStats?.total_seats) || 0,
          allocatedSeats: Number(swStats?.allocated_seats) || 0,
          overAllocatedPools: Number(swStats?.over_allocated_pools) || 0,
          reclaimCandidates: Number(reclaimableStats?.count) || 0,
          reclaimableSavings: Number(reclaimableStats?.savings) || 0,
          openIncidents,
          pendingWorkflows,
        },
        eam: {
          totalAssets: Number(eamStats?.total) || 0,
          safetyCertified: Number(eamStats?.certified) || 0,
          safetyOverdue: Number(eamStats?.safety_overdue) || 0,
          pmOverdue: Number(eamStats?.pm_overdue) || 0,
          openWorkOrders,
          lowStockParts,
          activeRmaRecalls,
        },
        shared: {
          expiringContracts,
          openProcurement,
        },
      });
    } catch (err) {
      handleRouteError(res, err, 'Failed to build unified executive rollup');
    }
  });

  // 2. Shared Stockrooms CRUD
  app.get('/api/platform/stockrooms', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const rows = await activeDb.queryAll(
        `
          SELECT sr.*, s.name as site_name, s.code as site_code, e.display_name as manager_name,
                 (SELECT COUNT(*) FROM assets a WHERE a.stockroom_id = sr.id AND a.status = 'IN_STOCK') as asset_count,
                 (SELECT COALESCE(SUM(sp.quantity_on_hand), 0) FROM eam_spare_parts sp WHERE sp.stockroom_id = sr.id) as spare_part_units
          FROM stockrooms sr
          LEFT JOIN sites s ON s.id = sr.site_id
          LEFT JOIN employees e ON e.id = sr.manager_employee_id
          ${companyId ? 'WHERE sr.company_id = ?' : ''}
          ORDER BY sr.code ASC
        `,
        companyId ? [companyId] : []
      );
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch stockrooms');
    }
  });

  app.post('/api/platform/stockrooms', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const {
        site_id,
        code,
        name,
        stockroom_type = 'IT_STOCKROOM',
        manager_employee_id = null,
        capacity = 100,
      } = req.body;
      if (!site_id || !code || !name) {
        return res.status(400).json({ error: 'site_id, code, and name are required' });
      }
      const now = new Date().toISOString();
      const newId = await activeDb.executeInsert(
        `
          INSERT INTO stockrooms (company_id, site_id, code, name, stockroom_type, manager_employee_id, capacity, is_active, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        `,
        [
          companyId,
          Number(site_id),
          String(code).trim().toUpperCase(),
          String(name).trim(),
          stockroom_type,
          manager_employee_id || null,
          Number(capacity) || 100,
          now,
          now,
        ]
      );
      const created = await activeDb.queryOne('SELECT * FROM stockrooms WHERE id = ?', [newId]);
      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to create stockroom');
    }
  });

  app.put('/api/platform/stockrooms/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const id = Number(req.params.id);
      const existing = await activeDb.queryOne<any>('SELECT * FROM stockrooms WHERE id = ?', [id]);
      if (!existing) {
        return res.status(404).json({ error: 'Storeroom not found' });
      }
      assertTenantAccess(user, existing.company_id, 'storeroom', { siteId: existing.site_id });

      const {
        site_id = existing.site_id,
        code = existing.code,
        name = existing.name,
        stockroom_type = existing.stockroom_type,
        manager_employee_id = existing.manager_employee_id,
        capacity = existing.capacity,
        is_active = existing.is_active,
      } = req.body;

      const validTypes = new Set(['IT_STOCKROOM', 'EAM_PARTS_STORE', 'CENTRAL_DEPOT']);
      if (!validTypes.has(String(stockroom_type))) {
        return res.status(400).json({ error: 'Invalid storeroom type' });
      }
      if (!site_id || !String(code).trim() || !String(name).trim()) {
        return res.status(400).json({ error: 'site_id, code, and name are required' });
      }

      const now = new Date().toISOString();
      await activeDb.execute(
        `
          UPDATE stockrooms
          SET site_id = ?, code = ?, name = ?, stockroom_type = ?, manager_employee_id = ?,
              capacity = ?, is_active = ?, updated_at = ?
          WHERE id = ?
        `,
        [
          Number(site_id),
          String(code).trim().toUpperCase(),
          String(name).trim(),
          String(stockroom_type),
          manager_employee_id ? Number(manager_employee_id) : null,
          Math.max(1, Number(capacity) || 100),
          is_active ? 1 : 0,
          now,
          id,
        ]
      );

      const updated = await activeDb.queryOne(
        `
          SELECT sr.*, s.name as site_name, s.code as site_code, e.display_name as manager_name,
                 (SELECT COUNT(*) FROM assets a WHERE a.stockroom_id = sr.id AND a.status = 'IN_STOCK') as asset_count,
                 (SELECT COALESCE(SUM(sp.quantity_on_hand), 0) FROM eam_spare_parts sp WHERE sp.stockroom_id = sr.id) as spare_part_units
          FROM stockrooms sr
          LEFT JOIN sites s ON s.id = sr.site_id
          LEFT JOIN employees e ON e.id = sr.manager_employee_id
          WHERE sr.id = ?
        `,
        [id]
      );
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err, 'Failed to update stockroom');
    }
  });

  // 3. Shared Vendor Contracts CRUD, Alerts, Asset Linking, Recurring Schedule & Renewals
  app.get('/api/platform/contracts/alerts', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const domain = req.query.domain ? String(req.query.domain).toUpperCase() : null;
      const clauses: string[] = ["c.status != 'TERMINATED'"];
      const params: any[] = [];
      if (companyId) {
        clauses.push('c.company_id = ?');
        params.push(companyId);
      }
      if (domain && (domain === 'ITAM' || domain === 'EAM')) {
        clauses.push("(c.domain_scope = ? OR c.domain_scope = 'SHARED')");
        params.push(domain);
      }
      const whereSql = `WHERE ${clauses.join(' AND ')}`;
      const rows = await activeDb.queryAll<any>(
        `
          SELECT c.*, v.name as vendor_name, s.name as site_name, s.code as site_code,
                 (SELECT COUNT(*) FROM assets a WHERE a.contract_id = c.id) as linked_assets_count
          FROM contracts c
          LEFT JOIN vendors v ON v.id = c.vendor_id
          LEFT JOIN sites s ON s.id = c.site_id
          ${whereSql}
          ORDER BY c.end_date ASC
        `,
        params
      );

      const alerts = rows
        .map((r) => enrichContractRow(r))
        .filter((c) => c.days_to_expiry <= 60 || c.days_to_notice_deadline <= 30)
        .map((c) => {
          const isLease = c.contract_type === 'LEASE';
          let severity: 'CRITICAL' | 'WARNING' | 'INFO' = 'INFO';
          let alertCategory:
            | 'LEASE_RETURN_RENEWAL'
            | 'EXPIRED'
            | 'NOTICE_DEADLINE'
            | 'EXPIRING_SOON' = 'EXPIRING_SOON';
          let actionLabel = 'Review & Renew';
          let summary = `Expires in ${c.days_to_expiry} day(s) on ${c.end_date}`;

          if (isLease) {
            alertCategory = 'LEASE_RETURN_RENEWAL';
            actionLabel = 'Lease Return / Renewal';
            if (c.days_to_expiry < 0) {
              severity = 'CRITICAL';
              summary = `Lease expired ${Math.abs(c.days_to_expiry)} day(s) ago — return or extend rented equipment immediately`;
            } else if (c.days_to_notice_deadline <= 15) {
              severity = 'CRITICAL';
              summary =
                c.days_to_notice_deadline < 0
                  ? `Return notice window passed (${c.notice_deadline_date}) — decide Lease Return / Renewal (${c.days_to_expiry}d left)`
                  : `Return notice deadline in ${c.days_to_notice_deadline}d (${c.notice_deadline_date}) — prepare Lease Return / Renewal`;
            } else {
              severity = 'WARNING';
              summary = `Lease ends ${c.end_date} (${c.days_to_expiry}d) — ${c.notice_period_days}d return notice required`;
            }
          } else if (c.days_to_expiry < 0) {
            severity = 'CRITICAL';
            alertCategory = 'EXPIRED';
            actionLabel = 'Renew Overdue Contract';
            summary = `Expired ${Math.abs(c.days_to_expiry)} day(s) ago on ${c.end_date}`;
          } else if (c.days_to_notice_deadline <= 15) {
            severity = c.days_to_notice_deadline <= 5 ? 'CRITICAL' : 'WARNING';
            alertCategory = 'NOTICE_DEADLINE';
            actionLabel = c.auto_renew ? 'Cancel or Confirm Auto-Renew' : 'Initiate Renewal';
            summary =
              c.days_to_notice_deadline < 0
                ? `Notice deadline passed on ${c.notice_deadline_date} (${c.days_to_expiry}d until expiry)`
                : `${c.notice_period_days}-day notice deadline in ${c.days_to_notice_deadline}d (${c.notice_deadline_date})`;
          } else {
            severity = c.days_to_expiry <= 30 ? 'WARNING' : 'INFO';
            alertCategory = 'EXPIRING_SOON';
            actionLabel = 'Plan Renewal';
            summary = `Expiring in ${c.days_to_expiry} day(s) (${c.end_date}) — notice due ${c.notice_deadline_date}`;
          }

          return {
            id: c.id,
            contract_number: c.contract_number,
            title: c.title,
            contract_type: c.contract_type,
            domain_scope: c.domain_scope,
            provider_name: c.provider_name,
            vendor_name: c.vendor_name,
            site_name: c.site_name,
            location_number: c.location_number,
            bandwidth: c.bandwidth,
            link_role: c.link_role,
            account_reference: c.account_reference,
            billing_cycle: c.billing_cycle,
            recurring_cost: c.recurring_cost,
            annual_value: c.annual_value,
            end_date: c.end_date,
            notice_period_days: c.notice_period_days,
            notice_deadline_date: c.notice_deadline_date,
            days_to_expiry: c.days_to_expiry,
            days_to_notice_deadline: c.days_to_notice_deadline,
            auto_renew: c.auto_renew,
            linked_assets_count: Number(c.linked_assets_count) || 0,
            severity,
            alert_category: alertCategory,
            action_label: actionLabel,
            summary,
          };
        })
        .sort((a, b) => {
          const rank = { CRITICAL: 0, WARNING: 1, INFO: 2 };
          if (rank[a.severity] !== rank[b.severity]) return rank[a.severity] - rank[b.severity];
          return a.days_to_notice_deadline - b.days_to_notice_deadline;
        });

      res.json(alerts);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch contract alerts');
    }
  });

  app.get('/api/platform/contracts', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const domain = req.query.domain ? String(req.query.domain).toUpperCase() : null;
      const contractType = req.query.contract_type
        ? String(req.query.contract_type).toUpperCase()
        : null;
      const clauses: string[] = [];
      const params: any[] = [];
      if (companyId) {
        clauses.push('c.company_id = ?');
        params.push(companyId);
      }
      if (domain && (domain === 'ITAM' || domain === 'EAM')) {
        clauses.push("(c.domain_scope = ? OR c.domain_scope = 'SHARED')");
        params.push(domain);
      }
      if (contractType && VALID_CONTRACT_TYPES.has(contractType)) {
        clauses.push('c.contract_type = ?');
        params.push(contractType);
      }
      const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = await queryListPage<any>(activeDb, res, readListPage(req.query), {
        selectSql: `
          SELECT c.*, v.name as vendor_name, s.name as site_name, s.code as site_code,
                 d.name as department_name,
                 (SELECT COUNT(*) FROM assets a WHERE a.contract_id = c.id) as linked_assets_count
          FROM contracts c
          LEFT JOIN vendors v ON v.id = c.vendor_id
          LEFT JOIN sites s ON s.id = c.site_id
          LEFT JOIN departments d ON d.id = c.department_id
          ${whereSql}
        `,
        params,
        orderBy: 'c.end_date ASC, c.id ASC',
      });
      res.json(rows.map((r) => enrichContractRow(r)));
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch contracts');
    }
  });

  app.post('/api/platform/contracts', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const {
        contract_number,
        title,
        contract_type = 'AMC',
        domain_scope = 'SHARED',
        vendor_id = null,
        start_date,
        end_date,
        billing_cycle = 'ANNUAL',
        recurring_cost,
        annual_value,
        notice_period_days = 30,
        auto_renew = false,
        site_id = null,
        location_number = null,
        department_id = null,
        provider_name = null,
        bandwidth = null,
        account_reference = null,
        link_role = null,
        notes = null,
      } = req.body;

      if (!title || !start_date || !end_date) {
        return res.status(400).json({ error: 'title, start_date, and end_date are required' });
      }
      if (!VALID_CONTRACT_TYPES.has(contract_type)) {
        return res.status(400).json({ error: `Invalid contract_type: ${contract_type}` });
      }
      const safeCycle = VALID_BILLING_CYCLES.has(billing_cycle) ? billing_cycle : 'ANNUAL';
      const recCost =
        recurring_cost !== undefined && recurring_cost !== null && recurring_cost !== ''
          ? Math.max(0, Number(recurring_cost) || 0)
          : Math.max(0, Number(annual_value) || 0);
      const computedAnnual =
        recurring_cost !== undefined && recurring_cost !== null && recurring_cost !== ''
          ? computeAnnualValue(recCost, safeCycle)
          : Math.max(0, Number(annual_value) || 0);

      const safeLinkRole =
        contract_type === 'WAN_LINK' && (link_role === 'PRIMARY' || link_role === 'BACKUP')
          ? link_role
          : null;

      const now = new Date().toISOString();
      const prefix =
        contract_type === 'WAN_LINK'
          ? 'CNT-WAN'
          : contract_type === 'CLOUD_IAAS'
          ? 'CNT-CLD'
          : contract_type === 'LEASE'
          ? 'CNT-LSE'
          : 'CNT-2026';

      const endMs = new Date(`${end_date}T00:00:00Z`).getTime();
      const daysLeft = Math.ceil((endMs - Date.now()) / (1000 * 60 * 60 * 24));
      const status = daysLeft < 0 ? 'EXPIRED' : daysLeft <= 60 ? 'EXPIRING_SOON' : 'ACTIVE';

      // A-05: linked records must belong to the same legal entity
      await assertReferenceInCompany(activeDb, 'sites', site_id, Number(companyId), 'site');
      await assertReferenceInCompany(activeDb, 'departments', department_id, Number(companyId), 'department');
      await assertVendorInScope(activeDb, req.body.vendor_id, Number(companyId));
      const created = await activeDb.withTransaction(async (tx) => {
        const num = contract_number
          ? String(contract_number).trim()
          : (await nextSeqCode(tx, companyId, 'CONTRACT', prefix)).code;

        const newId = await tx.executeInsert(
          `
            INSERT INTO contracts (
              company_id, contract_number, title, contract_type, domain_scope, vendor_id,
              start_date, end_date, billing_cycle, recurring_cost, annual_value, notice_period_days,
              currency_code, auto_renew, status, site_id, location_number, department_id,
              provider_name, bandwidth, account_reference, link_role, notes, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          [
            companyId,
            num,
            String(title).trim(),
            contract_type,
            domain_scope,
            vendor_id ? Number(vendor_id) : null,
            start_date,
            end_date,
            safeCycle,
            recCost,
            computedAnnual,
            Math.max(0, Number(notice_period_days) || 30),
            auto_renew ? 1 : 0,
            status,
            site_id ? Number(site_id) : null,
            location_number ? String(location_number).trim() : null,
            department_id ? Number(department_id) : null,
            provider_name ? String(provider_name).trim() : null,
            contract_type === 'WAN_LINK' && bandwidth ? String(bandwidth).trim() : null,
            account_reference ? String(account_reference).trim() : null,
            safeLinkRole,
            notes ? String(notes).trim() : null,
            now,
            now,
          ]
        );

        return tx.queryOne(
          `
            SELECT c.*, v.name as vendor_name, s.name as site_name, s.code as site_code, d.name as department_name,
                   0 as linked_assets_count
            FROM contracts c
            LEFT JOIN vendors v ON v.id = c.vendor_id
            LEFT JOIN sites s ON s.id = c.site_id
            LEFT JOIN departments d ON d.id = c.department_id
            WHERE c.id = ?
          `,
          [newId]
        );
      });

      res.status(201).json(enrichContractRow(created));
    } catch (err) {
      handleRouteError(res, err, 'Failed to create contract');
    }
  });

  app.put('/api/platform/contracts/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const id = Number(req.params.id);
      const existing = await activeDb.queryOne<any>('SELECT * FROM contracts WHERE id = ?', [id]);
      if (!existing) return res.status(404).json({ error: 'Contract not found' });
      assertTenantAccess(user, existing.company_id, 'contract', { siteId: existing.site_id });

      const contractType = req.body.contract_type ?? existing.contract_type;
      if (!VALID_CONTRACT_TYPES.has(contractType)) {
        return res.status(400).json({ error: `Invalid contract_type: ${contractType}` });
      }
      const safeCycle = VALID_BILLING_CYCLES.has(req.body.billing_cycle ?? existing.billing_cycle)
        ? req.body.billing_cycle ?? existing.billing_cycle
        : 'ANNUAL';

      // A-05: linked records must belong to the same legal entity
      if (req.body.site_id !== undefined) await assertReferenceInCompany(activeDb, 'sites', req.body.site_id, Number(existing.company_id), 'site');
      if (req.body.department_id !== undefined) await assertReferenceInCompany(activeDb, 'departments', req.body.department_id, Number(existing.company_id), 'department');
      if (req.body.vendor_id !== undefined) await assertVendorInScope(activeDb, req.body.vendor_id, Number(existing.company_id));
      const recCost =
        req.body.recurring_cost !== undefined
          ? Math.max(0, Number(req.body.recurring_cost) || 0)
          : Number(existing.recurring_cost) || Number(existing.annual_value) || 0;
      const computedAnnual = computeAnnualValue(recCost, safeCycle);

      const startDate = req.body.start_date ?? existing.start_date;
      const endDate = req.body.end_date ?? existing.end_date;
      const daysUntilEnd = Math.ceil(
        (new Date(`${endDate}T00:00:00Z`).getTime() - Date.now()) / (1000 * 60 * 60 * 24)
      );
      const status =
        req.body.status === 'TERMINATED'
          ? 'TERMINATED'
          : daysUntilEnd < 0
          ? 'EXPIRED'
          : daysUntilEnd <= 60
          ? 'EXPIRING_SOON'
          : 'ACTIVE';

      const safeLinkRole =
        contractType === 'WAN_LINK'
          ? req.body.link_role === 'PRIMARY' || req.body.link_role === 'BACKUP'
            ? req.body.link_role
            : existing.link_role
          : null;

      const now = new Date().toISOString();
      const updated = await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          `
            UPDATE contracts
            SET title = ?,
                contract_type = ?,
                domain_scope = ?,
                vendor_id = ?,
                start_date = ?,
                end_date = ?,
                billing_cycle = ?,
                recurring_cost = ?,
                annual_value = ?,
                notice_period_days = ?,
                auto_renew = ?,
                status = ?,
                site_id = ?,
                location_number = ?,
                department_id = ?,
                provider_name = ?,
                bandwidth = ?,
                account_reference = ?,
                link_role = ?,
                notes = ?,
                updated_at = ?
            WHERE id = ?
          `,
          [
            req.body.title !== undefined ? String(req.body.title).trim() : existing.title,
            contractType,
            req.body.domain_scope ?? existing.domain_scope,
            req.body.vendor_id !== undefined
              ? req.body.vendor_id
                ? Number(req.body.vendor_id)
                : null
              : existing.vendor_id,
            startDate,
            endDate,
            safeCycle,
            recCost,
            computedAnnual,
            req.body.notice_period_days !== undefined
              ? Math.max(0, Number(req.body.notice_period_days) || 0)
              : existing.notice_period_days,
            req.body.auto_renew !== undefined ? (req.body.auto_renew ? 1 : 0) : existing.auto_renew,
            status,
            req.body.site_id !== undefined
              ? req.body.site_id
                ? Number(req.body.site_id)
                : null
              : existing.site_id,
            req.body.location_number !== undefined
              ? req.body.location_number
                ? String(req.body.location_number).trim()
                : null
              : existing.location_number,
            req.body.department_id !== undefined
              ? req.body.department_id
                ? Number(req.body.department_id)
                : null
              : existing.department_id,
            req.body.provider_name !== undefined
              ? req.body.provider_name
                ? String(req.body.provider_name).trim()
                : null
              : existing.provider_name,
            contractType === 'WAN_LINK'
              ? req.body.bandwidth !== undefined
                ? req.body.bandwidth
                  ? String(req.body.bandwidth).trim()
                  : null
                : existing.bandwidth
              : null,
            req.body.account_reference !== undefined
              ? req.body.account_reference
                ? String(req.body.account_reference).trim()
                : null
              : existing.account_reference,
            safeLinkRole,
            req.body.notes !== undefined
              ? req.body.notes
                ? String(req.body.notes).trim()
                : null
              : existing.notes,
            now,
            id,
          ]
        );

        // Keep linked AMC asset dates synchronized if this is a Master AMC
        if (contractType === 'AMC') {
          await tx.execute(
            `
              UPDATE assets
              SET amc_vendor_id = COALESCE(?, amc_vendor_id),
                  amc_start_date = ?,
                  amc_end_date = ?,
                  updated_at = ?
              WHERE contract_id = ?
            `,
            [
              req.body.vendor_id ? Number(req.body.vendor_id) : existing.vendor_id,
              startDate,
              endDate,
              now,
              id,
            ]
          );
        }

        return tx.queryOne(
          `
            SELECT c.*, v.name as vendor_name, s.name as site_name, s.code as site_code, d.name as department_name,
                   (SELECT COUNT(*) FROM assets a WHERE a.contract_id = c.id) as linked_assets_count
            FROM contracts c
            LEFT JOIN vendors v ON v.id = c.vendor_id
            LEFT JOIN sites s ON s.id = c.site_id
            LEFT JOIN departments d ON d.id = c.department_id
            WHERE c.id = ?
          `,
          [id]
        );
      });

      res.json(enrichContractRow(updated));
    } catch (err) {
      handleRouteError(res, err, 'Failed to update contract');
    }
  });

  app.get('/api/platform/contracts/:id/details', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const id = Number(req.params.id);
      const row = await activeDb.queryOne<any>(
        `
          SELECT c.*, v.name as vendor_name, s.name as site_name, s.code as site_code,
                 d.name as department_name,
                 (SELECT COUNT(*) FROM assets a WHERE a.contract_id = c.id) as linked_assets_count
          FROM contracts c
          LEFT JOIN vendors v ON v.id = c.vendor_id
          LEFT JOIN sites s ON s.id = c.site_id
          LEFT JOIN departments d ON d.id = c.department_id
          WHERE c.id = ?
        `,
        [id]
      );
      if (!row) return res.status(404).json({ error: 'Contract not found' });
      assertTenantAccess(user, row.company_id, 'contract');

      const contract = enrichContractRow(row);
      const linkedAssets = await activeDb.queryAll(
        `
          SELECT a.id, a.asset_number, a.asset_tag, a.name, a.asset_domain, a.status,
                 a.ownership_type, a.serial_number, a.amc_end_date,
                 s.name as site_name, c.name as category_name
          FROM assets a
          LEFT JOIN sites s ON s.id = a.site_id
          LEFT JOIN asset_categories c ON c.id = a.category_id
          WHERE a.contract_id = ?
          ORDER BY a.asset_number ASC
        `,
        [id]
      );

      const renewals = await activeDb.queryAll(
        `
          SELECT r.*, u.display_name as renewed_by_name
          FROM contract_renewals r
          LEFT JOIN users u ON u.id = r.renewed_by_user_id
          WHERE r.contract_id = ?
          ORDER BY r.renewed_at DESC
        `,
        [id]
      );

      const schedule = generateContractSchedule(contract);

      res.json({
        contract,
        linked_assets: linkedAssets,
        renewals,
        schedule,
      });
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch contract details');
    }
  });

  app.post('/api/platform/contracts/:id/assets', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const id = Number(req.params.id);
      const contract = await activeDb.queryOne<any>('SELECT * FROM contracts WHERE id = ?', [id]);
      if (!contract) return res.status(404).json({ error: 'Contract not found' });
      assertTenantAccess(user, contract.company_id, 'contract', { siteId: contract.site_id });

      const attachIds: number[] = Array.isArray(req.body.attach_asset_ids)
        ? req.body.attach_asset_ids
            .map((n: any) => Number(n))
            .filter((n: number) => Number.isFinite(n) && n > 0)
        : [];
      const detachIds: number[] = Array.isArray(req.body.detach_asset_ids)
        ? req.body.detach_asset_ids
            .map((n: any) => Number(n))
            .filter((n: number) => Number.isFinite(n) && n > 0)
        : [];

      const now = new Date().toISOString();
      await activeDb.withTransaction(async (tx) => {
        const contractDomainScope = String(contract.domain_scope || 'ALL').toUpperCase();
        for (const assetId of attachIds) {
          const a = await tx.queryOne<any>(
            'SELECT id, company_id, ownership_type, asset_domain FROM assets WHERE id = ?',
            [assetId]
          );
          if (!a || Number(a.company_id) !== Number(contract.company_id)) continue;
          const assetDomain = String(a.asset_domain || 'ITAM').toUpperCase();
          if ((contractDomainScope === 'ITAM' || contractDomainScope === 'EAM') && assetDomain !== contractDomainScope) {
            throw new HttpError(400, `Cannot attach ${assetDomain} asset #${a.id} to a ${contractDomainScope}-scoped contract.`);
          }

          if (contract.contract_type === 'AMC') {
            await tx.execute(
              `
                UPDATE assets
                SET contract_id = ?,
                    amc_vendor_id = COALESCE(?, amc_vendor_id),
                    amc_start_date = ?,
                    amc_end_date = ?,
                    updated_at = ?,
                    updated_by_user_id = ?
                WHERE id = ?
              `,
              [
                id,
                contract.vendor_id || null,
                contract.start_date,
                contract.end_date,
                now,
                user.id,
                assetId,
              ]
            );
          } else if (contract.contract_type === 'LEASE') {
            await tx.execute(
              `
                UPDATE assets
                SET contract_id = ?,
                    ownership_type = CASE WHEN ownership_type = 'OWNED' THEN 'LEASED' ELSE ownership_type END,
                    updated_at = ?,
                    updated_by_user_id = ?
                WHERE id = ?
              `,
              [id, now, user.id, assetId]
            );
          } else {
            await tx.execute(
              `
                UPDATE assets
                SET contract_id = ?, updated_at = ?, updated_by_user_id = ?
                WHERE id = ?
              `,
              [id, now, user.id, assetId]
            );
          }
        }

        for (const assetId of detachIds) {
          await tx.execute(
            `
              UPDATE assets
              SET contract_id = NULL, updated_at = ?, updated_by_user_id = ?
              WHERE id = ? AND contract_id = ? AND company_id = ?
            `,
            [now, user.id, assetId, id, contract.company_id]
          );
        }

        if (attachIds.length || detachIds.length) {
          await appendAuditLog(tx, {
            companyId: Number(contract.company_id),
            siteId: contract.site_id ? Number(contract.site_id) : null,
            targetType: 'CONTRACT',
            targetId: id,
            eventType: 'CONTRACT_ASSETS_UPDATED',
            actorUserId: user.id,
            occurredAt: now,
            reason: `${contract.contract_number}: attached ${attachIds.length}, detached ${detachIds.length} asset(s)`,
          });
        }
      });

      const linkedAssets = await activeDb.queryAll(
        `
          SELECT a.id, a.asset_number, a.asset_tag, a.name, a.asset_domain, a.status,
                 a.ownership_type, a.serial_number, a.amc_end_date,
                 s.name as site_name, c.name as category_name
          FROM assets a
          LEFT JOIN sites s ON s.id = a.site_id
          LEFT JOIN asset_categories c ON c.id = a.category_id
          WHERE a.contract_id = ?
          ORDER BY a.asset_number ASC
        `,
        [id]
      );
      res.json({ success: true, linked_assets: linkedAssets });
    } catch (err) {
      handleRouteError(res, err, 'Failed to update contract asset links');
    }
  });

  app.post('/api/platform/contracts/:id/renew', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const id = Number(req.params.id);
      const contract = await activeDb.queryOne<any>('SELECT * FROM contracts WHERE id = ?', [id]);
      if (!contract) return res.status(404).json({ error: 'Contract not found' });
      assertTenantAccess(user, contract.company_id, 'contract', { siteId: contract.site_id });

      const {
        new_start_date,
        new_end_date,
        new_recurring_cost,
        billing_cycle,
        po_number = null,
        notes = null,
      } = req.body;
      if (!new_start_date || !new_end_date) {
        return res.status(400).json({ error: 'new_start_date and new_end_date are required' });
      }
      const nextCycle = VALID_BILLING_CYCLES.has(billing_cycle ?? contract.billing_cycle)
        ? billing_cycle ?? contract.billing_cycle
        : 'ANNUAL';
      const prevRecurring = Number(contract.recurring_cost) || Number(contract.annual_value) || 0;
      const prevAnnual =
        Number(contract.annual_value) ||
        computeAnnualValue(prevRecurring, contract.billing_cycle || 'ANNUAL');
      const nextRecurring =
        new_recurring_cost !== undefined && new_recurring_cost !== ''
          ? Math.max(0, Number(new_recurring_cost) || 0)
          : prevRecurring;
      const nextAnnual = computeAnnualValue(nextRecurring, nextCycle);
      const escalationPct =
        prevAnnual > 0 ? Math.round(((nextAnnual - prevAnnual) / prevAnnual) * 10000) / 100 : 0;

      const now = new Date().toISOString();
      const endMs = new Date(`${new_end_date}T00:00:00Z`).getTime();
      const daysLeft = Math.ceil((endMs - Date.now()) / (1000 * 60 * 60 * 24));
      const nextStatus = daysLeft < 0 ? 'EXPIRED' : daysLeft <= 60 ? 'EXPIRING_SOON' : 'ACTIVE';

      const updated = await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          `
            INSERT INTO contract_renewals (
              company_id, contract_id, previous_start_date, previous_end_date,
              new_start_date, new_end_date, previous_recurring_cost, new_recurring_cost,
              previous_annual_value, new_annual_value, escalation_pct, po_number, notes,
              renewed_by_user_id, renewed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          [
            contract.company_id,
            id,
            contract.start_date,
            contract.end_date,
            new_start_date,
            new_end_date,
            prevRecurring,
            nextRecurring,
            prevAnnual,
            nextAnnual,
            escalationPct,
            po_number ? String(po_number).trim() : null,
            notes ? String(notes).trim() : null,
            user.id,
            now,
          ]
        );

        await tx.execute(
          `
            UPDATE contracts
            SET start_date = ?, end_date = ?, billing_cycle = ?, recurring_cost = ?,
                annual_value = ?, status = ?, updated_at = ?
            WHERE id = ?
          `,
          [new_start_date, new_end_date, nextCycle, nextRecurring, nextAnnual, nextStatus, now, id]
        );

        if (contract.contract_type === 'AMC') {
          await tx.execute(
            `
              UPDATE assets
              SET amc_start_date = ?, amc_end_date = ?, updated_at = ?, updated_by_user_id = ?
              WHERE contract_id = ?
            `,
            [new_start_date, new_end_date, now, user.id, id]
          );
        }

        await appendAuditLog(tx, {
          companyId: Number(contract.company_id),
          siteId: contract.site_id ? Number(contract.site_id) : null,
          targetType: 'CONTRACT',
          targetId: id,
          eventType: 'CONTRACT_RENEWED',
          actorUserId: user.id,
          occurredAt: now,
          reason: `${contract.contract_number} renewed through ${new_end_date} (${escalationPct >= 0 ? '+' : ''}${escalationPct}% YoY)`,
        });

        return tx.queryOne(
          `
            SELECT c.*, v.name as vendor_name, s.name as site_name, s.code as site_code, d.name as department_name,
                   (SELECT COUNT(*) FROM assets a WHERE a.contract_id = c.id) as linked_assets_count
            FROM contracts c
            LEFT JOIN vendors v ON v.id = c.vendor_id
            LEFT JOIN sites s ON s.id = c.site_id
            LEFT JOIN departments d ON d.id = c.department_id
            WHERE c.id = ?
          `,
          [id]
        );
      });

      res.json({
        success: true,
        contract: enrichContractRow(updated),
        escalation_pct: escalationPct,
      });
    } catch (err) {
      handleRouteError(res, err, 'Failed to renew contract');
    }
  });

  // 4. Shared Procurement Requests + Receive-to-Stockroom Base Asset Minting
  app.get('/api/platform/procurement', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const domain = req.query.domain ? String(req.query.domain).toUpperCase() : null;
      const clauses: string[] = [];
      const params: any[] = [];
      if (companyId) {
        clauses.push('pr.company_id = ?');
        params.push(companyId);
      }
      if (domain && (domain === 'ITAM' || domain === 'EAM')) {
        clauses.push('pr.asset_domain = ?');
        params.push(domain);
      }
      const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = await activeDb.queryAll(
        `
          SELECT pr.*, v.name as vendor_name, sr.name as stockroom_name, c.name as category_name,
                 u.display_name as requested_by_name, d.name as department_name,
                 cp.plan_code as capex_plan_code
          FROM procurement_requests pr
          LEFT JOIN vendors v ON v.id = pr.vendor_id
          LEFT JOIN stockrooms sr ON sr.id = pr.target_stockroom_id
          LEFT JOIN asset_categories c ON c.id = pr.category_id
          LEFT JOIN users u ON u.id = pr.requested_by_user_id
          LEFT JOIN departments d ON d.id = pr.department_id
          LEFT JOIN capex_plans cp ON cp.id = pr.capex_plan_id
          ${whereSql}
          ORDER BY pr.created_at DESC
        `,
        params
      );
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch procurement requests');
    }
  });

  app.post('/api/platform/procurement', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const {
        asset_domain = 'ITAM',
        item_type = 'HARDWARE',
        title,
        category_id = null,
        vendor_id = null,
        target_stockroom_id = null,
        department_id = null,
        cost_center_id = null,
        capex_plan_id = null,
        fiscal_year = null,
        strict_budget_check = false,
        quantity = 1,
        estimated_unit_cost = 0,
        justification = '',
        needed_by_date = null,
      } = req.body;
      if (!title) return res.status(400).json({ error: 'title is required' });
      const now = new Date().toISOString();
      const qty = Math.max(1, Number(quantity) || 1);
      const unitCost = Math.max(0, Number(estimated_unit_cost) || 0);
      const resolvedFy = fiscal_year
        ? normalizeFiscalYear(String(fiscal_year))
        : deriveFiscalYearFromDate(needed_by_date || now.slice(0, 10));

      const created = await activeDb.withTransaction(async (tx) => {
        if (department_id) {
          const d = await tx.queryOne<{ company_id: number }>('SELECT company_id FROM departments WHERE id = ?', [Number(department_id)]);
          if (!d || Number(d.company_id) !== companyId) {
            throw Object.assign(new Error('Selected department does not belong to this company.'), { status: 400 });
          }
        }
        if (cost_center_id) {
          const cc = await tx.queryOne<{ company_id: number }>('SELECT company_id FROM cost_centers WHERE id = ?', [Number(cost_center_id)]);
          if (!cc || Number(cc.company_id) !== companyId) {
            throw Object.assign(new Error('Selected cost centre does not belong to this company.'), { status: 400 });
          }
        }
        if (capex_plan_id) {
          const cp = await tx.queryOne<{ company_id: number }>('SELECT company_id FROM capex_plans WHERE id = ?', [Number(capex_plan_id)]);
          if (!cp || Number(cp.company_id) !== companyId) {
            throw Object.assign(new Error('Selected CAPEX plan does not belong to this company.'), { status: 400 });
          }
        }

        const reqNum = (await nextSeqCode(tx, companyId, 'PROCUREMENT', 'PR-2026')).code;
        const newId = await tx.executeInsert(
          `
            INSERT INTO procurement_requests (
              company_id, request_number, asset_domain, item_type, title, category_id, vendor_id, target_stockroom_id,
              department_id, cost_center_id, capex_plan_id, fiscal_year, strict_budget_check,
              requested_by_user_id, quantity, estimated_unit_cost, total_cost, justification, status, needed_by_date,
              received_quantity, capitalized_quantity, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTED', ?, 0, 0, ?, ?)
          `,
          [
            companyId,
            reqNum,
            asset_domain,
            item_type,
            String(title).trim(),
            category_id || null,
            vendor_id || null,
            target_stockroom_id || null,
            department_id ? Number(department_id) : null,
            cost_center_id ? Number(cost_center_id) : null,
            capex_plan_id ? Number(capex_plan_id) : null,
            resolvedFy,
            strict_budget_check ? 1 : 0,
            user.id,
            qty,
            unitCost,
            qty * unitCost,
            justification,
            needed_by_date,
            now,
            now,
          ]
        );
        return tx.queryOne('SELECT * FROM procurement_requests WHERE id = ?', [newId]);
      });

      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to create procurement request');
    }
  });

  app.post('/api/platform/procurement/:id/transition', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const id = Number(req.params.id);
      const { next_status, po_number, po_date, strict_budget_check } = req.body;
      const pr = await activeDb.queryOne<any>('SELECT * FROM procurement_requests WHERE id = ?', [
        id,
      ]);
      if (!pr) return res.status(404).json({ error: 'Procurement request not found' });
      assertTenantAccess(user, pr.company_id, 'procurement request', { siteId: pr.site_id });

      const allowed = ['SUBMITTED', 'APPROVED', 'ORDERED', 'RECEIVED', 'REJECTED'];
      if (!allowed.includes(next_status)) {
        return res.status(400).json({ error: 'Invalid status transition' });
      }

      // Enforce sequential procurement lifecycle transitions
      const validNextByCurrent: Record<string, string[]> = {
        DRAFT: ['SUBMITTED', 'REJECTED'],
        SUBMITTED: ['APPROVED', 'REJECTED'],
        APPROVED: ['ORDERED', 'REJECTED'],
        ORDERED: ['RECEIVED'],
        RECEIVED: [],
        REJECTED: [],
      };
      const permittedTargets = validNextByCurrent[String(pr.status || '')] || [];
      if (!permittedTargets.includes(next_status)) {
        return res.status(409).json({
          error: `Invalid procurement transition from ${pr.status} to ${next_status}.`,
        });
      }

      // Wave 2D: Separate permissions per workflow transition + Maker-Checker separation
      const requiredPerm =
        next_status === 'APPROVED'
          ? 'procurement.approve'
          : next_status === 'REJECTED'
          ? 'procurement.reject'
          : next_status === 'ORDERED' || next_status === 'RECEIVED'
          ? 'procurement.execute'
          : 'procurement.review';

      const decision = assertPermissionInScope(user, requiredPerm, {
        companyId: pr.company_id,
      });

      if (next_status === 'APPROVED' || next_status === 'REJECTED') {
        await assertMakerCheckerSeparation({
          db: activeDb,
          actor: user,
          makerUserId: pr.requested_by_user_id,
          workflowName: 'Procurement Request',
          targetType: 'PROCUREMENT_REQUEST',
          targetId: id,
          companyId: pr.company_id,
          permissionCode: requiredPerm,
          allowExplicitOverride: true,
          overrideMakerChecker: Boolean(req.body?.override_maker_checker),
          overrideReason: req.body?.override_reason,
        });
      }

      if (decision.matchedScope === 'DELEGATION') {
        await recordRbacAuditEvent(activeDb, {
          eventType: 'DELEGATED_APPROVAL_EXECUTED',
          actorUserId: user.id,
          companyId: pr.company_id,
          permissionCode: requiredPerm,
          decision: 'ALLOW',
          reason: `Transitioned Procurement Request #${id} to ${next_status} using workflow delegation #${decision.delegationId}`,
          metadata: { procurementId: id, next_status, delegationId: decision.delegationId },
        });
      }

      const now = new Date().toISOString();

      const result = await activeDb.withTransaction(async (tx) => {
        const mintedAssets: number[] = [];
        const resolvedPoNumber =
          po_number ||
          pr.po_number ||
          (next_status === 'ORDERED'
            ? (await nextSeqCode(tx, pr.company_id, 'PURCHASE_ORDER', `PO-${now.slice(0, 4)}`)).code
            : null);
        const resolvedPoDate =
          next_status === 'ORDERED'
            ? String(po_date || now.slice(0, 10)).slice(0, 10)
            : pr.po_date || null;

        // Wave 6G: Synchronize budget encumbrance before finalizing transition
        const expenseType: 'CAPEX' | 'OPEX' =
          pr.item_type === 'HARDWARE' || pr.item_type === 'EAM_ASSET' ? 'CAPEX' : 'OPEX';
        const prFy = pr.fiscal_year || deriveFiscalYearFromDate(pr.needed_by_date || now.slice(0, 10));
        const enforceStrict =
          strict_budget_check !== undefined
            ? Boolean(strict_budget_check)
            : Boolean(pr.strict_budget_check);
        const commitmentStage =
          next_status === 'APPROVED'
            ? 'RESERVED'
            : next_status === 'ORDERED'
            ? 'COMMITTED'
            : next_status === 'REJECTED'
            ? 'RELEASED'
            : next_status === 'RECEIVED'
            ? 'ACTUALIZED'
            : null;

        if (commitmentStage) {
          await syncProcurementBudgetCommitmentTx(tx, {
            companyId: pr.company_id,
            procurementRequestId: id,
            requestNumber: pr.request_number,
            fiscalYear: prFy,
            assetDomain: pr.asset_domain === 'EAM' ? 'EAM' : 'ITAM',
            expenseType,
            departmentId: pr.department_id || null,
            costCenterId: pr.cost_center_id || null,
            capexPlanId: pr.capex_plan_id || null,
            targetStage: commitmentStage,
            amountPaise: toPaise(pr.total_cost || (Number(pr.quantity) || 1) * (Number(pr.estimated_unit_cost) || 0)),
            strictBudgetCheck: enforceStrict,
            actorUserId: user.id,
            notes: `Auto-synced on PR transition to ${next_status}`,
          });
        }

        await tx.execute(
          `
            UPDATE procurement_requests
            SET status = ?,
                po_number = COALESCE(?, po_number),
                po_date = COALESCE(?, po_date),
                approved_by_user_id = CASE WHEN ? = 'APPROVED' THEN ? ELSE approved_by_user_id END,
                received_at = CASE WHEN ? = 'RECEIVED' THEN ? ELSE received_at END,
                received_quantity = CASE WHEN ? = 'RECEIVED' THEN quantity ELSE received_quantity END,
                updated_at = ?
            WHERE id = ?
          `,
          [
            next_status,
            resolvedPoNumber,
            resolvedPoDate,
            next_status,
            user.id,
            next_status,
            now,
            next_status,
            now,
            id,
          ]
        );

        // When RECEIVED directly into stockroom without prior GRN capitalization, mint Base Asset record(s)
        if (
          next_status === 'RECEIVED' &&
          pr.status !== 'RECEIVED' &&
          Number(pr.capitalized_quantity || 0) === 0 &&
          (pr.item_type === 'HARDWARE' || pr.item_type === 'EAM_ASSET')
        ) {
          const stockroom = pr.target_stockroom_id
            ? await tx.queryOne<{ site_id: number }>(
                'SELECT site_id FROM stockrooms WHERE id = ?',
                [pr.target_stockroom_id]
              )
            : undefined;
          const fallbackSite = await tx.queryOne<{ id: number }>(
            'SELECT id FROM sites WHERE company_id = ? ORDER BY id ASC LIMIT 1',
            [pr.company_id]
          );
          const siteId = stockroom?.site_id || fallbackSite?.id || 1;
          const fallbackCat = await tx.queryOne<{ id: number }>(
            'SELECT id FROM asset_categories ORDER BY id ASC LIMIT 1'
          );
          const catId = pr.category_id || fallbackCat?.id || 1;
          const mintCount = Math.min(Number(pr.quantity) || 1, 10);

          for (let i = 0; i < mintCount; i++) {
            const prefix = pr.asset_domain === 'EAM' ? 'EAM-INBAN' : 'INA-INBAN';
            const seq = await nextSeqCode(tx, pr.company_id, 'ASSET', prefix, 25, 6);
            const assetNumber = seq.code;
            const assetTag = `TAG-${String(seq.value).padStart(4, '0')}`;
            const subType = pr.asset_domain === 'EAM' ? 'EQUIPMENT' : 'HARDWARE';

            const newAssetId = Number(
              await tx.executeInsert(
                `
                  INSERT INTO assets (
                    company_id, asset_number, asset_tag, name, description, category_id, serial_number,
                    site_id, department_id, acquisition_vendor_id, purchase_order_number, acquisition_date, acquisition_cost,
                    currency_code, capitalization_type, ownership_type, status, condition_code,
                    asset_domain, asset_sub_type, stockroom_id, created_at, created_by_user_id, updated_at, updated_by_user_id
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 'CAPITALIZED', 'OWNED', 'IN_STOCK', 'EXCELLENT', ?, ?, ?, ?, ?, ?, ?)
                `,
                [
                  pr.company_id,
                  assetNumber,
                  assetTag,
                  mintCount > 1 ? `${pr.title} #${i + 1}` : pr.title,
                  `Received from ${pr.request_number}`,
                  catId,
                  `SN-${pr.request_number}-${i + 1}`,
                  siteId,
                  pr.department_id || null,
                  pr.vendor_id || null,
                  resolvedPoNumber || pr.request_number,
                  now.split('T')[0],
                  String(pr.estimated_unit_cost || 0),
                  pr.asset_domain,
                  subType,
                  pr.target_stockroom_id || null,
                  now,
                  user.id,
                  now,
                  user.id,
                ]
              )
            );
            mintedAssets.push(newAssetId);

            if (pr.asset_domain === 'EAM') {
              await tx.execute(
                `
                  INSERT INTO eam_asset_profiles (asset_id, eam_class, criticality, meter_type, current_meter_reading, meter_unit, pm_frequency_days, safety_compliance_status, updated_at)
                  VALUES (?, 'EQUIPMENT', 'MEDIUM', 'HOURS', 0, 'hrs', 90, 'CERTIFIED', ?)
                `,
                [newAssetId, now]
              );
            } else {
              await tx.execute(
                `
                  INSERT INTO itam_hardware_profiles (asset_id, os_name, compliance_status, mdm_enrolled, last_discovery_at, updated_at)
                  VALUES (?, 'Pending Provisioning', 'COMPLIANT', 1, ?, ?)
                `,
                [newAssetId, now, now]
              );
            }
          }
        }

        await appendAuditLog(tx, {
          companyId: Number(pr.company_id),
          siteId: pr.site_id ? Number(pr.site_id) : null,
          targetType: 'PROCUREMENT_REQUEST',
          targetId: id,
          eventType: `PROCUREMENT_${next_status}`,
          actorUserId: user.id,
          occurredAt: now,
          reason: `${pr.request_number} transitioned to ${next_status}`,
        });

        const updated = await tx.queryOne('SELECT * FROM procurement_requests WHERE id = ?', [id]);
        return { request: updated, minted_asset_ids: mintedAssets };
      });

      res.json(result);
    } catch (err) {
      handleRouteError(res, err, 'Failed to transition procurement request');
    }
  });

  // =========================================================================
  // WAVE 6F — PROCUREMENT GRN RECEIPTS, 3-WAY MATCH & CONTROLLED CAPITALIZATION
  // =========================================================================
  app.get('/api/platform/procurement/receipts', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const prId = req.query.procurement_request_id ? Number(req.query.procurement_request_id) : undefined;
      const domainRaw = typeof req.query.asset_domain === 'string' ? req.query.asset_domain.toUpperCase() : '';
      const assetDomain = domainRaw === 'ITAM' || domainRaw === 'EAM' ? domainRaw : undefined;
      const rows = await listProcurementReceipts(activeDb, companyId, prId, assetDomain);
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to load procurement receipts');
    }
  });

  app.post('/api/platform/procurement/:id/receipts', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const prId = Number(req.params.id);
      const pr = await activeDb.queryOne<any>('SELECT company_id FROM procurement_requests WHERE id = ?', [prId]);
      if (!pr) return res.status(404).json({ error: 'Procurement request not found' });
      assertTenantAccess(user, pr.company_id, 'procurement request', { siteId: pr.site_id });
      assertPermissionInScope(user, 'procurement.execute', { companyId: pr.company_id });

      const result = await recordProcurementReceipt(activeDb, {
        companyId: Number(pr.company_id),
        procurementRequestId: prId,
        receivedDate: req.body.received_date,
        receivedQuantity: Number(req.body.received_quantity),
        acceptedQuantity:
          req.body.accepted_quantity !== undefined
            ? Number(req.body.accepted_quantity)
            : Number(req.body.received_quantity),
        rejectedQuantity:
          req.body.rejected_quantity !== undefined ? Number(req.body.rejected_quantity) : undefined,
        unitCost: req.body.unit_cost !== undefined ? Number(req.body.unit_cost) : undefined,
        invoiceNumber: req.body.invoice_number ?? null,
        invoiceDate: req.body.invoice_date ?? null,
        invoiceAmount:
          req.body.invoice_amount !== undefined && req.body.invoice_amount !== ''
            ? Number(req.body.invoice_amount)
            : null,
        inspectionNotes: req.body.inspection_notes ?? null,
        actorUserId: user.id,
      });
      res.status(201).json(result);
    } catch (err) {
      handleRouteError(res, err, 'Failed to record procurement GRN receipt');
    }
  });

  app.post('/api/platform/procurement/receipts/:receiptId/override-variance', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const receiptId = Number(req.params.receiptId);
      const existing = await activeDb.queryOne<any>('SELECT company_id FROM procurement_receipts WHERE id = ?', [receiptId]);
      if (!existing) return res.status(404).json({ error: 'GRN receipt not found' });
      assertTenantAccess(user, existing.company_id, 'procurement receipt', { siteId: existing.site_id });
      assertPermissionInScope(user, 'procurement.approve', { companyId: existing.company_id });

      const result = await overrideReceiptVariance(activeDb, {
        companyId: Number(existing.company_id),
        receiptId,
        reason: String(req.body.reason || ''),
        actorUserId: user.id,
        overrideMakerChecker: Boolean(req.body.override_maker_checker),
      });
      res.json(result);
    } catch (err) {
      handleRouteError(res, err, 'Failed to override 3-way match variance');
    }
  });

  app.post('/api/platform/procurement/receipts/:receiptId/capitalize', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const receiptId = Number(req.params.receiptId);
      const existing = await activeDb.queryOne<any>('SELECT company_id FROM procurement_receipts WHERE id = ?', [receiptId]);
      if (!existing) return res.status(404).json({ error: 'GRN receipt not found' });
      assertTenantAccess(user, existing.company_id, 'procurement receipt', { siteId: existing.site_id });
      assertPermissionInScope(user, 'procurement.execute', { companyId: existing.company_id });

      const result = await capitalizeProcurementReceipt(activeDb, {
        companyId: Number(existing.company_id),
        receiptId,
        capitalizationDate: req.body.capitalization_date,
        serialNumbers: Array.isArray(req.body.serial_numbers) ? req.body.serial_numbers : undefined,
        warrantyMonths: req.body.warranty_months !== undefined ? Number(req.body.warranty_months) : undefined,
        depreciationMethod: req.body.depreciation_method,
        usefulLifeMonths: req.body.useful_life_months !== undefined ? Number(req.body.useful_life_months) : undefined,
        actorUserId: user.id,
      });
      res.status(201).json(result);
    } catch (err) {
      handleRouteError(res, err, 'Failed to capitalize procurement receipt');
    }
  });

  // =========================================================================
  // WAVE 6F — WARRANTY CLAIMS & CONTRACT SLA GOVERNANCE
  // =========================================================================
  app.get('/api/platform/warranties/summary', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const summary = await getWarrantyAndContractGovernanceSummary(activeDb, companyId);
      res.json(summary);
    } catch (err) {
      handleRouteError(res, err, 'Failed to load warranty & SLA governance summary');
    }
  });

  app.get('/api/platform/warranties/claims', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const domainRaw = typeof req.query.asset_domain === 'string' ? req.query.asset_domain.toUpperCase() : '';
      const assetDomain = domainRaw === 'ITAM' || domainRaw === 'EAM' ? domainRaw : undefined;
      const claims = await listWarrantyClaims(activeDb, companyId, assetDomain);
      res.json(claims);
    } catch (err) {
      handleRouteError(res, err, 'Failed to load warranty claims');
    }
  });

  app.post('/api/platform/warranties/claims', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      // A-05: linked records must belong to the same legal entity
      await assertReferenceInCompany(activeDb, 'contracts', req.body.contract_id, Number(companyId), 'contract');
      await assertVendorInScope(activeDb, req.body.vendor_id, Number(companyId));
      const created = await createWarrantyClaim(activeDb, {
        companyId,
        assetId: Number(req.body.asset_id),
        contractId: req.body.contract_id ? Number(req.body.contract_id) : null,
        vendorId: req.body.vendor_id ? Number(req.body.vendor_id) : null,
        coverageType: req.body.coverage_type,
        claimDate: req.body.claim_date,
        issueSummary: String(req.body.issue_summary || ''),
        failureCategory: req.body.failure_category ?? null,
        claimedAmount: req.body.claimed_amount !== undefined ? Number(req.body.claimed_amount) : 0,
        vendorTicketRef: req.body.vendor_ticket_ref ?? null,
        allowOutOfWindowOverride: Boolean(req.body.allow_out_of_window_override),
        actorUserId: user.id,
      });
      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to register warranty claim');
    }
  });

  app.put('/api/platform/warranties/claims/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const claimId = Number(req.params.id);
      const existing = await activeDb.queryOne<any>('SELECT company_id FROM asset_warranty_claims WHERE id = ?', [claimId]);
      if (!existing) return res.status(404).json({ error: 'Warranty claim not found' });
      assertTenantAccess(user, existing.company_id, 'warranty claim', { siteId: existing.site_id });

      const updated = await updateWarrantyClaim(activeDb, {
        companyId: Number(existing.company_id),
        claimId,
        nextStatus: String(req.body.next_status || req.body.status || ''),
        recoveredAmount:
          req.body.recovered_amount !== undefined ? Number(req.body.recovered_amount) : undefined,
        vendorTicketRef: req.body.vendor_ticket_ref,
        resolutionNotes: req.body.resolution_notes,
        actorUserId: user.id,
      });
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err, 'Failed to update warranty claim');
    }
  });

  app.get('/api/platform/contracts/sla-logs', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const contractId = req.query.contract_id ? Number(req.query.contract_id) : undefined;
      const rows = await listContractSlaLogs(activeDb, companyId, contractId);
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to load contract SLA logs');
    }
  });

  app.post('/api/platform/contracts/:id/sla-logs', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const contractId = Number(req.params.id);
      const contract = await activeDb.queryOne<any>('SELECT company_id FROM contracts WHERE id = ?', [contractId]);
      if (!contract) return res.status(404).json({ error: 'Contract not found' });
      assertTenantAccess(user, contract.company_id, 'contract', { siteId: contract.site_id });

      const created = await logContractSlaEvaluation(activeDb, {
        companyId: Number(contract.company_id),
        contractId,
        evaluationPeriod: String(req.body.evaluation_period || ''),
        slaMetric: String(req.body.sla_metric || ''),
        targetValue: String(req.body.target_value || ''),
        actualValue: String(req.body.actual_value || ''),
        status: req.body.status,
        penaltyCreditAmount:
          req.body.penalty_credit_amount !== undefined ? Number(req.body.penalty_credit_amount) : 0,
        notes: req.body.notes ?? null,
        actorUserId: user.id,
      });
      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to log contract SLA evaluation');
    }
  });
}
