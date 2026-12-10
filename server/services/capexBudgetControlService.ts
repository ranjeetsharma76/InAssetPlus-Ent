/**
 * AssetPlus Enterprise Edition — Wave 6G Budgeting, CAPEX Planning & Budget Control Service
 *
 * Provider-independent (SQLite + Microsoft SQL Server) service implementing:
 *  - Multi-Year CAPEX/OPEX Project Plans & Yearly Allocations (`capex_plans`, `capex_plan_allocations`)
 *    with Maker-Checker submission & approval governance.
 *  - Live Budget Commitments / Encumbrances (`budget_commitments`) tracking RESERVED (PR Approved),
 *    COMMITTED (PO Ordered), ACTUALIZED (GRN Capitalized), and RELEASED states.
 *  - Strict exact-BigInt Budget Availability Enforcement & Budget vs. Committed vs. Actual Variance Summary.
 *  - Governed Budget Revisions (`budget_revisions`): Supplements, Reductions, and exact Zero-Sum Virement Transfers
 *    with budget target freeze/lock guards.
 *  - Multi-Year 3–5 FY CAPEX/OPEX Horizon Rollup.
 */

import crypto from 'crypto';
import { HttpError } from '../authHelpers.ts';
import { IDatabaseProvider, ITransactionContext } from '../database/types.ts';
import { recordMasterAudit } from './enterpriseMasterDataService.ts';

export function toPaise(amount: number | string | null | undefined): bigint {
  if (amount === null || amount === undefined || amount === '') return 0n;
  const num = Number(String(amount).trim());
  if (!Number.isFinite(num)) return 0n;
  return BigInt(Math.round(num * 100));
}

export function paiseToNumber(paise: bigint): number {
  return Number(paise) / 100;
}

export function paiseToFixed(paise: bigint): string {
  const neg = paise < 0n;
  const abs = neg ? -paise : paise;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

export function normalizeFiscalYear(fyRaw: string | null | undefined): string {
  const cleaned = String(fyRaw || '2026-27').replace(/^FY\s*/i, '').trim();
  const match = cleaned.match(/^(\d{4})-(\d{2})$/);
  const startYear = match ? Number(match[1]) : 2026;
  const endShort = String((startYear + 1) % 100).padStart(2, '0');
  return `${startYear}-${endShort}`;
}

export function getFiscalYearSequence(startFy: string, horizonYears: number): string[] {
  const norm = normalizeFiscalYear(startFy);
  const startYear = Number(norm.slice(0, 4));
  const count = Math.min(5, Math.max(1, Math.floor(Number(horizonYears) || 3)));
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const y = startYear + i;
    out.push(`${y}-${String((y + 1) % 100).padStart(2, '0')}`);
  }
  return out;
}

export function deriveFiscalYearFromDate(isoDate: string | null | undefined): string {
  const clean = String(isoDate || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const m = clean.match(/^(\d{4})-(\d{2})-\d{2}$/);
  if (!m) return '2026-27';
  const y = Number(m[1]);
  const month = Number(m[2]);
  const fyStart = month >= 4 ? y : y - 1;
  return `${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`;
}

async function assertDeptAndSiteBelongToCompany(
  tx: ITransactionContext,
  companyId: number,
  departmentId?: number | null,
  siteId?: number | null,
  costCenterId?: number | null
) {
  if (departmentId) {
    const dept = await tx.queryOne<{ company_id: number }>(
      `SELECT company_id FROM departments WHERE id = ?`,
      [departmentId]
    );
    if (!dept || Number(dept.company_id) !== companyId) {
      throw new HttpError(400, 'Selected department does not belong to this company.');
    }
  }
  if (siteId) {
    const site = await tx.queryOne<{ company_id: number }>(
      `SELECT company_id FROM sites WHERE id = ?`,
      [siteId]
    );
    if (!site || Number(site.company_id) !== companyId) {
      throw new HttpError(400, 'Selected site does not belong to this company.');
    }
  }
  if (costCenterId) {
    const cc = await tx.queryOne<{ company_id: number }>(
      `SELECT company_id FROM cost_centers WHERE id = ?`,
      [costCenterId]
    );
    if (!cc || Number(cc.company_id) !== companyId) {
      throw new HttpError(400, 'Selected cost centre does not belong to this company.');
    }
  }
}

export interface CapexPlanAllocationInput {
  fiscal_year: string;
  planned_capex: number;
  planned_opex?: number;
  notes?: string | null;
}

export async function createCapexPlan(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    title: string;
    description?: string | null;
    assetDomain: 'ITAM' | 'EAM';
    departmentId?: number | null;
    costCenterId?: number | null;
    siteId?: number | null;
    startFiscalYear: string;
    horizonYears?: number;
    expectedRoiPct?: number | null;
    paybackMonths?: number | null;
    priority?: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
    allocations: CapexPlanAllocationInput[];
    actorUserId: number;
  }
) {
  const { companyId, actorUserId } = params;
  const title = String(params.title || '').trim();
  if (!title) throw new HttpError(400, 'CAPEX plan title is required.');

  const assetDomain = String(params.assetDomain || 'ITAM').toUpperCase();
  if (assetDomain !== 'ITAM' && assetDomain !== 'EAM') {
    throw new HttpError(400, 'asset_domain must be ITAM or EAM.');
  }
  const priority = String(params.priority || 'MEDIUM').toUpperCase();
  if (!['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(priority)) {
    throw new HttpError(400, 'Invalid priority value.');
  }

  const startFy = normalizeFiscalYear(params.startFiscalYear);
  const horizonYears = Math.min(5, Math.max(1, Math.floor(Number(params.horizonYears || 3))));
  const validFys = new Set(getFiscalYearSequence(startFy, horizonYears));

  if (!Array.isArray(params.allocations) || params.allocations.length === 0) {
    throw new HttpError(400, 'At least one fiscal-year allocation row is required.');
  }

  let totalCapexPaise = 0n;
  let totalOpexPaise = 0n;
  const seenFy = new Set<string>();
  const cleanAllocs = params.allocations.map((row) => {
    const fy = normalizeFiscalYear(row.fiscal_year);
    if (!validFys.has(fy)) {
      throw new HttpError(
        400,
        `Allocation fiscal year ${fy} falls outside plan horizon (${Array.from(validFys).join(', ')}).`
      );
    }
    if (seenFy.has(fy)) {
      throw new HttpError(400, `Duplicate allocation row for fiscal year ${fy}.`);
    }
    seenFy.add(fy);
    const capP = toPaise(row.planned_capex);
    const opP = toPaise(row.planned_opex ?? 0);
    if (capP < 0n || opP < 0n) {
      throw new HttpError(400, 'Planned CAPEX and OPEX values cannot be negative.');
    }
    totalCapexPaise += capP;
    totalOpexPaise += opP;
    return {
      fiscal_year: fy,
      planned_capex: paiseToNumber(capP),
      planned_opex: paiseToNumber(opP),
      notes: row.notes ? String(row.notes).trim() : null,
    };
  });

  if (totalCapexPaise + totalOpexPaise <= 0n) {
    throw new HttpError(400, 'Total planned CAPEX + OPEX must be greater than zero.');
  }

  const now = new Date().toISOString();
  const planCode = `CAPEX-${startFy.slice(0, 4)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  return db.withTransaction(async (tx) => {
    await assertDeptAndSiteBelongToCompany(
      tx,
      companyId,
      params.departmentId || null,
      params.siteId || null,
      params.costCenterId || null
    );

    const planId = Number(
      await tx.executeInsert(
        `INSERT INTO capex_plans (
          company_id, plan_code, title, description, asset_domain,
          department_id, cost_center_id, site_id, start_fiscal_year, horizon_years,
          total_planned_capex, total_planned_opex, expected_roi_pct, payback_months,
          priority, status, requested_by_user_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?)`,
        [
          companyId,
          planCode,
          title,
          params.description ? String(params.description).trim() : null,
          assetDomain,
          params.departmentId ? Number(params.departmentId) : null,
          params.costCenterId ? Number(params.costCenterId) : null,
          params.siteId ? Number(params.siteId) : null,
          startFy,
          horizonYears,
          paiseToNumber(totalCapexPaise),
          paiseToNumber(totalOpexPaise),
          params.expectedRoiPct !== undefined && params.expectedRoiPct !== null
            ? Number(params.expectedRoiPct)
            : null,
          params.paybackMonths !== undefined && params.paybackMonths !== null
            ? Math.max(0, Math.round(Number(params.paybackMonths)))
            : null,
          priority,
          actorUserId,
          now,
          now,
        ]
      )
    );

    for (const alloc of cleanAllocs) {
      await tx.execute(
        `INSERT INTO capex_plan_allocations
         (capex_plan_id, fiscal_year, planned_capex, planned_opex, notes)
         VALUES (?, ?, ?, ?, ?)`,
        [planId, alloc.fiscal_year, alloc.planned_capex, alloc.planned_opex, alloc.notes]
      );
    }

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'CAPEX_PLAN',
      targetId: planId,
      eventType: 'CAPEX_PLAN_CREATED',
      actorUserId,
      reason: `Created multi-year CAPEX plan ${planCode}: ${title} (${startFy}, ${horizonYears}y)`,
      after: {
        plan_code: planCode,
        total_planned_capex_exact: paiseToFixed(totalCapexPaise),
        total_planned_opex_exact: paiseToFixed(totalOpexPaise),
      },
    });

    const created = await tx.queryOne<any>(`SELECT * FROM capex_plans WHERE id = ?`, [planId]);
    const allocations = await tx.queryAll<any>(
      `SELECT * FROM capex_plan_allocations WHERE capex_plan_id = ? ORDER BY fiscal_year ASC`,
      [planId]
    );
    return {
      ...created,
      total_planned_capex_exact: paiseToFixed(totalCapexPaise),
      total_planned_opex_exact: paiseToFixed(totalOpexPaise),
      allocations,
    };
  });
}

export async function submitCapexPlan(
  db: IDatabaseProvider,
  params: { companyId: number; planId: number; actorUserId: number }
) {
  const { companyId, planId, actorUserId } = params;
  return db.withTransaction(async (tx) => {
    const plan = await tx.queryOne<any>(
      `SELECT * FROM capex_plans WHERE id = ? AND company_id = ?`,
      [planId, companyId]
    );
    if (!plan) throw new HttpError(404, 'CAPEX plan not found.');
    if (plan.status !== 'DRAFT' && plan.status !== 'REJECTED') {
      throw new HttpError(409, `Only DRAFT or REJECTED CAPEX plans can be submitted (current: ${plan.status}).`);
    }
    const now = new Date().toISOString();
    await tx.execute(
      `UPDATE capex_plans SET status = 'SUBMITTED', updated_at = ? WHERE id = ?`,
      [now, planId]
    );
    await recordMasterAudit(tx, {
      companyId,
      targetType: 'CAPEX_PLAN',
      targetId: planId,
      eventType: 'CAPEX_PLAN_SUBMITTED',
      actorUserId,
      reason: `Submitted CAPEX plan ${plan.plan_code} for approval`,
    });
    return tx.queryOne<any>(`SELECT * FROM capex_plans WHERE id = ?`, [planId]);
  });
}

export async function reviewCapexPlan(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    planId: number;
    decision: 'APPROVED' | 'REJECTED' | 'ACTIVE' | 'CLOSED';
    notes?: string | null;
    actorUserId: number;
    overrideMakerChecker?: boolean;
    overrideReason?: string | null;
  }
) {
  const { companyId, planId, actorUserId } = params;
  const decision = String(params.decision || '').toUpperCase();
  if (!['APPROVED', 'REJECTED', 'ACTIVE', 'CLOSED'].includes(decision)) {
    throw new HttpError(400, 'decision must be APPROVED, REJECTED, ACTIVE, or CLOSED.');
  }

  return db.withTransaction(async (tx) => {
    const plan = await tx.queryOne<any>(
      `SELECT * FROM capex_plans WHERE id = ? AND company_id = ?`,
      [planId, companyId]
    );
    if (!plan) throw new HttpError(404, 'CAPEX plan not found.');

    const validPrev: Record<string, string[]> = {
      APPROVED: ['SUBMITTED'],
      REJECTED: ['SUBMITTED'],
      ACTIVE: ['APPROVED'],
      CLOSED: ['APPROVED', 'ACTIVE'],
    };
    if (!validPrev[decision].includes(String(plan.status))) {
      throw new HttpError(
        409,
        `Invalid CAPEX plan transition: cannot move from ${plan.status} to ${decision}.`
      );
    }

    if (
      (decision === 'APPROVED' || decision === 'REJECTED') &&
      Number(plan.requested_by_user_id) === Number(actorUserId)
    ) {
      const hasOverride =
        Boolean(params.overrideMakerChecker) && String(params.overrideReason || '').trim().length >= 5;
      if (!hasOverride) {
        throw new HttpError(
          403,
          'Maker-Checker separation violated: the requester cannot approve or reject their own CAPEX plan.'
        );
      }
    }

    const now = new Date().toISOString();
    await tx.execute(
      `UPDATE capex_plans
       SET status = ?,
           approved_by_user_id = CASE WHEN ? IN ('APPROVED','REJECTED') THEN ? ELSE approved_by_user_id END,
           approved_at = CASE WHEN ? IN ('APPROVED','REJECTED') THEN ? ELSE approved_at END,
           approval_notes = COALESCE(?, approval_notes),
           updated_at = ?
       WHERE id = ?`,
      [
        decision,
        decision,
        actorUserId,
        decision,
        now,
        params.notes ? String(params.notes).trim() : null,
        now,
        planId,
      ]
    );

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'CAPEX_PLAN',
      targetId: planId,
      eventType: `CAPEX_PLAN_${decision}`,
      actorUserId,
      reason: `${plan.plan_code} transitioned ${plan.status} -> ${decision}${params.notes ? `: ${params.notes}` : ''}`,
      after: { status: decision },
    });

    return tx.queryOne<any>(`SELECT * FROM capex_plans WHERE id = ?`, [planId]);
  });
}

export async function listCapexPlans(
  db: IDatabaseProvider,
  companyId: number,
  filters?: { assetDomain?: string; status?: string }
) {
  const clauses = ['cp.company_id = ?'];
  const params: any[] = [companyId];
  if (filters?.assetDomain && (filters.assetDomain === 'ITAM' || filters.assetDomain === 'EAM')) {
    clauses.push('cp.asset_domain = ?');
    params.push(filters.assetDomain);
  }
  if (filters?.status) {
    clauses.push('cp.status = ?');
    params.push(filters.status);
  }

  const plans = await db.queryAll<any>(
    `SELECT cp.*,
            d.name AS department_name,
            s.name AS site_name,
            cc.code AS cost_center_code,
            cc.name AS cost_center_name,
            u1.display_name AS requested_by_name,
            u2.display_name AS approved_by_name
     FROM capex_plans cp
     LEFT JOIN departments d ON d.id = cp.department_id
     LEFT JOIN sites s ON s.id = cp.site_id
     LEFT JOIN cost_centers cc ON cc.id = cp.cost_center_id
     LEFT JOIN users u1 ON u1.id = cp.requested_by_user_id
     LEFT JOIN users u2 ON u2.id = cp.approved_by_user_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY cp.created_at DESC`,
    params
  );

  if (plans.length === 0) return [];

  const allAllocs = await db.queryAll<any>(
    `SELECT cpa.*
     FROM capex_plan_allocations cpa
     JOIN capex_plans cp ON cp.id = cpa.capex_plan_id
     WHERE cp.company_id = ?
     ORDER BY cpa.fiscal_year ASC`,
    [companyId]
  );

  const commitRows = await db.queryAll<any>(
    `SELECT capex_plan_id, commitment_stage, amount
     FROM budget_commitments
     WHERE company_id = ? AND capex_plan_id IS NOT NULL`,
    [companyId]
  );

  const allocMap = new Map<number, any[]>();
  for (const a of allAllocs) {
    const list = allocMap.get(Number(a.capex_plan_id)) || [];
    list.push(a);
    allocMap.set(Number(a.capex_plan_id), list);
  }

  const commitMap = new Map<number, { committed: bigint; actualized: bigint }>();
  for (const c of commitRows) {
    const pid = Number(c.capex_plan_id);
    const cur = commitMap.get(pid) || { committed: 0n, actualized: 0n };
    const amt = toPaise(c.amount);
    if (c.commitment_stage === 'RESERVED' || c.commitment_stage === 'COMMITTED') {
      cur.committed += amt;
    } else if (c.commitment_stage === 'ACTUALIZED') {
      cur.actualized += amt;
    }
    commitMap.set(pid, cur);
  }

  return plans.map((p) => {
    const cStats = commitMap.get(Number(p.id)) || { committed: 0n, actualized: 0n };
    const plannedTotal = toPaise(p.total_planned_capex) + toPaise(p.total_planned_opex);
    const remaining = plannedTotal - cStats.committed - cStats.actualized;
    return {
      ...p,
      allocations: allocMap.get(Number(p.id)) || [],
      committed_amount: paiseToNumber(cStats.committed),
      actualized_amount: paiseToNumber(cStats.actualized),
      remaining_amount: paiseToNumber(remaining),
      remaining_amount_exact: paiseToFixed(remaining),
    };
  });
}

export async function checkBudgetAvailabilityTx(
  tx: ITransactionContext,
  params: {
    companyId: number;
    fiscalYear: string;
    assetDomain: 'ITAM' | 'EAM';
    expenseType: 'CAPEX' | 'OPEX';
    departmentId?: number | null;
    requestedAmountPaise: bigint;
    excludeProcurementRequestId?: number | null;
  }
) {
  const fy = normalizeFiscalYear(params.fiscalYear);
  const targets = await tx.queryAll<any>(
    `SELECT * FROM budget_targets
     WHERE company_id = ? AND fiscal_year = ? AND asset_domain = ?
       ${params.departmentId ? 'AND department_id = ?' : ''}`,
    params.departmentId
      ? [params.companyId, fy, params.assetDomain, params.departmentId]
      : [params.companyId, fy, params.assetDomain]
  );

  let approvedPaise = 0n;
  for (const t of targets) {
    approvedPaise += toPaise(params.expenseType === 'CAPEX' ? t.capex_budget : t.opex_budget);
  }

  const commitClauses = [
    'company_id = ?',
    'fiscal_year = ?',
    'asset_domain = ?',
    'expense_type = ?',
    "commitment_stage IN ('RESERVED','COMMITTED','ACTUALIZED')",
  ];
  const commitParams: any[] = [params.companyId, fy, params.assetDomain, params.expenseType];
  if (params.departmentId) {
    commitClauses.push('department_id = ?');
    commitParams.push(params.departmentId);
  }
  if (params.excludeProcurementRequestId) {
    commitClauses.push('COALESCE(procurement_request_id, 0) != ?');
    commitParams.push(params.excludeProcurementRequestId);
  }

  const commitments = await tx.queryAll<{ commitment_stage: string; amount: number }>(
    `SELECT commitment_stage, amount FROM budget_commitments WHERE ${commitClauses.join(' AND ')}`,
    commitParams
  );

  let encumberedPaise = 0n;
  for (const c of commitments) {
    encumberedPaise += toPaise(c.amount);
  }

  const availablePaise = approvedPaise - encumberedPaise;
  const sufficient = availablePaise >= params.requestedAmountPaise;
  return {
    fiscal_year: fy,
    approved_paise: approvedPaise,
    encumbered_paise: encumberedPaise,
    available_paise: availablePaise,
    requested_paise: params.requestedAmountPaise,
    sufficient,
  };
}

export async function syncProcurementBudgetCommitmentTx(
  tx: ITransactionContext,
  params: {
    companyId: number;
    procurementRequestId: number;
    requestNumber: string;
    fiscalYear: string;
    assetDomain: 'ITAM' | 'EAM';
    expenseType: 'CAPEX' | 'OPEX';
    departmentId?: number | null;
    costCenterId?: number | null;
    capexPlanId?: number | null;
    targetStage: 'RESERVED' | 'COMMITTED' | 'ACTUALIZED' | 'RELEASED';
    amountPaise: bigint;
    receiptId?: number | null;
    strictBudgetCheck?: boolean;
    actorUserId: number;
    notes?: string | null;
  }
) {
  const fy = normalizeFiscalYear(params.fiscalYear);
  const now = new Date().toISOString();

  if (
    params.strictBudgetCheck &&
    (params.targetStage === 'RESERVED' || params.targetStage === 'COMMITTED')
  ) {
    const check = await checkBudgetAvailabilityTx(tx, {
      companyId: params.companyId,
      fiscalYear: fy,
      assetDomain: params.assetDomain,
      expenseType: params.expenseType,
      departmentId: params.departmentId || null,
      requestedAmountPaise: params.amountPaise,
      excludeProcurementRequestId: params.procurementRequestId,
    });
    if (!check.sufficient) {
      throw new HttpError(
        409,
        `Budget ceiling exceeded for FY ${fy} (${params.assetDomain} ${params.expenseType}): available ${paiseToFixed(
          check.available_paise
        )}, requested ${paiseToFixed(params.amountPaise)}.`
      );
    }
  }

  if (params.targetStage === 'ACTUALIZED' && params.receiptId) {
    // Reduce or release the open encumbrance on this PR and record the exact actualized receipt entry
    const openRow = await tx.queryOne<any>(
      `SELECT * FROM budget_commitments
       WHERE company_id = ? AND procurement_request_id = ? AND receipt_id IS NULL
         AND commitment_stage IN ('RESERVED','COMMITTED')
       ORDER BY id DESC LIMIT 1`,
      [params.companyId, params.procurementRequestId]
    );
    if (openRow) {
      const openPaise = toPaise(openRow.amount);
      const remainingPaise = openPaise - params.amountPaise;
      if (remainingPaise <= 0n) {
        await tx.execute(
          `UPDATE budget_commitments SET commitment_stage = 'RELEASED', updated_at = ? WHERE id = ?`,
          [now, openRow.id]
        );
      } else {
        await tx.execute(
          `UPDATE budget_commitments SET amount = ?, updated_at = ? WHERE id = ?`,
          [paiseToNumber(remainingPaise), now, openRow.id]
        );
      }
    }

    await tx.execute(
      `INSERT INTO budget_commitments (
        company_id, fiscal_year, asset_domain, expense_type, department_id, cost_center_id,
        capex_plan_id, procurement_request_id, receipt_id, commitment_stage, amount,
        reference_number, notes, actor_user_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTUALIZED', ?, ?, ?, ?, ?, ?)`,
      [
        params.companyId,
        fy,
        params.assetDomain,
        params.expenseType,
        params.departmentId || null,
        params.costCenterId || null,
        params.capexPlanId || null,
        params.procurementRequestId,
        params.receiptId,
        paiseToNumber(params.amountPaise),
        params.requestNumber,
        params.notes || 'Capitalized from GRN receipt',
        params.actorUserId,
        now,
        now,
      ]
    );
    return;
  }

  const existing = await tx.queryOne<any>(
    `SELECT * FROM budget_commitments
     WHERE company_id = ? AND procurement_request_id = ? AND receipt_id IS NULL
     ORDER BY id DESC LIMIT 1`,
    [params.companyId, params.procurementRequestId]
  );

  if (existing) {
    await tx.execute(
      `UPDATE budget_commitments
       SET commitment_stage = ?, amount = ?, notes = COALESCE(?, notes), actor_user_id = ?, updated_at = ?
       WHERE id = ?`,
      [
        params.targetStage,
        paiseToNumber(params.amountPaise),
        params.notes || null,
        params.actorUserId,
        now,
        existing.id,
      ]
    );
  } else {
    await tx.execute(
      `INSERT INTO budget_commitments (
        company_id, fiscal_year, asset_domain, expense_type, department_id, cost_center_id,
        capex_plan_id, procurement_request_id, receipt_id, commitment_stage, amount,
        reference_number, notes, actor_user_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      [
        params.companyId,
        fy,
        params.assetDomain,
        params.expenseType,
        params.departmentId || null,
        params.costCenterId || null,
        params.capexPlanId || null,
        params.procurementRequestId,
        params.targetStage,
        paiseToNumber(params.amountPaise),
        params.requestNumber,
        params.notes || null,
        params.actorUserId,
        now,
        now,
      ]
    );
  }
}

export async function applyBudgetRevision(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    fiscalYear: string;
    revisionType: 'SUPPLEMENT' | 'REDUCTION' | 'VIREMENT_TRANSFER';
    sourceTargetId?: number | null;
    destinationTargetId?: number | null;
    expenseType: 'CAPEX' | 'OPEX';
    amount: number;
    reason: string;
    actorUserId: number;
  }
) {
  const { companyId, actorUserId } = params;
  const fy = normalizeFiscalYear(params.fiscalYear);
  const revType = String(params.revisionType || '').toUpperCase();
  if (!['SUPPLEMENT', 'REDUCTION', 'VIREMENT_TRANSFER'].includes(revType)) {
    throw new HttpError(400, 'revision_type must be SUPPLEMENT, REDUCTION, or VIREMENT_TRANSFER.');
  }
  const expenseType = String(params.expenseType || '').toUpperCase();
  if (expenseType !== 'CAPEX' && expenseType !== 'OPEX') {
    throw new HttpError(400, 'expense_type must be CAPEX or OPEX.');
  }
  const amtPaise = toPaise(params.amount);
  if (amtPaise <= 0n) {
    throw new HttpError(400, 'Revision amount must be greater than zero.');
  }
  const reason = String(params.reason || '').trim();
  if (reason.length < 5) {
    throw new HttpError(400, 'A revision reason of at least 5 characters is required.');
  }

  const col = expenseType === 'CAPEX' ? 'capex_budget' : 'opex_budget';
  const now = new Date().toISOString();
  const revNum = `BREV-${fy.slice(0, 4)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  return db.withTransaction(async (tx) => {
    let sourceTarget: any = null;
    let destTarget: any = null;

    if (revType === 'REDUCTION' || revType === 'VIREMENT_TRANSFER') {
      if (!params.sourceTargetId) {
        throw new HttpError(400, 'source_target_id is required for REDUCTION or VIREMENT_TRANSFER.');
      }
      sourceTarget = await tx.queryOne<any>(
        `SELECT * FROM budget_targets WHERE id = ? AND company_id = ?`,
        [Number(params.sourceTargetId), companyId]
      );
      if (!sourceTarget) throw new HttpError(404, 'Source budget target not found in this company.');
      if (normalizeFiscalYear(sourceTarget.fiscal_year) !== fy) {
        throw new HttpError(400, 'Source budget target belongs to a different fiscal year.');
      }
      if (Number(sourceTarget.is_locked) === 1) {
        throw new HttpError(409, 'Source budget target is locked and cannot be reduced.');
      }
    }

    if (revType === 'SUPPLEMENT' || revType === 'VIREMENT_TRANSFER') {
      if (!params.destinationTargetId) {
        throw new HttpError(
          400,
          'destination_target_id is required for SUPPLEMENT or VIREMENT_TRANSFER.'
        );
      }
      destTarget = await tx.queryOne<any>(
        `SELECT * FROM budget_targets WHERE id = ? AND company_id = ?`,
        [Number(params.destinationTargetId), companyId]
      );
      if (!destTarget) throw new HttpError(404, 'Destination budget target not found in this company.');
      if (normalizeFiscalYear(destTarget.fiscal_year) !== fy) {
        throw new HttpError(400, 'Destination budget target belongs to a different fiscal year.');
      }
      if (Number(destTarget.is_locked) === 1) {
        throw new HttpError(409, 'Destination budget target is locked and cannot be modified.');
      }
    }

    if (
      revType === 'VIREMENT_TRANSFER' &&
      Number(sourceTarget.id) === Number(destTarget.id)
    ) {
      throw new HttpError(400, 'Virement transfer cannot use the same source and destination budget target.');
    }

    let netCompanyDeltaPaise = 0n;

    if (sourceTarget) {
      const currentPaise = toPaise(sourceTarget[col]);
      if (currentPaise < amtPaise) {
        throw new HttpError(
          409,
          `Insufficient source budget: available ${paiseToFixed(currentPaise)}, requested transfer/reduction ${paiseToFixed(amtPaise)}.`
        );
      }

      // Check existing encumbrances on source department so reduction does not breach committed spend
      const availCheck = await checkBudgetAvailabilityTx(tx, {
        companyId,
        fiscalYear: fy,
        assetDomain: sourceTarget.asset_domain,
        expenseType,
        departmentId: sourceTarget.department_id || null,
        requestedAmountPaise: amtPaise,
      });
      if (!availCheck.sufficient) {
        throw new HttpError(
          409,
          `Cannot reduce source budget below active commitments/actuals (uncommitted headroom: ${paiseToFixed(
            availCheck.available_paise
          )}).`
        );
      }

      const nextSourcePaise = currentPaise - amtPaise;
      const srcUpd = await tx.execute(
        `UPDATE budget_targets SET ${col} = ?, updated_by_user_id = ?, updated_at = ?
         WHERE id = ? AND company_id = ? AND is_locked = 0 AND ${col} = ?`,
        [paiseToNumber(nextSourcePaise), actorUserId, now, sourceTarget.id, companyId, sourceTarget[col]]
      );
      if (Number(srcUpd.rowsAffected) !== 1) {
        throw new HttpError(409, 'Source budget target was concurrently locked or modified.');
      }
      netCompanyDeltaPaise -= amtPaise;
    }

    if (destTarget) {
      const currentDestPaise = toPaise(destTarget[col]);
      const nextDestPaise = currentDestPaise + amtPaise;
      const dstUpd = await tx.execute(
        `UPDATE budget_targets SET ${col} = ?, updated_by_user_id = ?, updated_at = ?
         WHERE id = ? AND company_id = ? AND is_locked = 0 AND ${col} = ?`,
        [paiseToNumber(nextDestPaise), actorUserId, now, destTarget.id, companyId, destTarget[col]]
      );
      if (Number(dstUpd.rowsAffected) !== 1) {
        throw new HttpError(409, 'Destination budget target was concurrently locked or modified.');
      }
      netCompanyDeltaPaise += amtPaise;
    }

    if (revType === 'VIREMENT_TRANSFER' && netCompanyDeltaPaise !== 0n) {
      throw new HttpError(500, 'Virement transfer failed zero-sum conservation invariant.');
    }

    const revId = Number(
      await tx.executeInsert(
        `INSERT INTO budget_revisions (
          company_id, fiscal_year, revision_number, revision_type,
          source_target_id, destination_target_id, expense_type, amount,
          reason, status, requested_by_user_id, approved_by_user_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'APPLIED', ?, ?, ?)`,
        [
          companyId,
          fy,
          revNum,
          revType,
          sourceTarget ? sourceTarget.id : null,
          destTarget ? destTarget.id : null,
          expenseType,
          paiseToNumber(amtPaise),
          reason,
          actorUserId,
          actorUserId,
          now,
        ]
      )
    );

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'BUDGET_REVISION',
      targetId: revId,
      eventType: `BUDGET_${revType}`,
      actorUserId,
      reason: `${revNum}: ${revType} ${expenseType} ${paiseToFixed(amtPaise)} (${reason})`,
      after: {
        revision_number: revNum,
        amount_exact: paiseToFixed(amtPaise),
        net_company_delta_exact: paiseToFixed(netCompanyDeltaPaise),
      },
    });

    const created = await tx.queryOne<any>(`SELECT * FROM budget_revisions WHERE id = ?`, [revId]);
    return {
      ...created,
      amount_exact: paiseToFixed(amtPaise),
      net_company_delta_exact: paiseToFixed(netCompanyDeltaPaise),
    };
  });
}

export async function toggleBudgetTargetLock(
  db: IDatabaseProvider,
  params: { companyId: number; targetId: number; locked: boolean; actorUserId: number }
) {
  return db.withTransaction(async (tx) => {
    const existing = await tx.queryOne<any>(
      `SELECT * FROM budget_targets WHERE id = ? AND company_id = ?`,
      [params.targetId, params.companyId]
    );
    if (!existing) throw new HttpError(404, 'Budget target not found in this company.');
    const targetLockVal = params.locked ? 1 : 0;
    const expectedCurrentLock = params.locked ? 0 : 1;
    const now = new Date().toISOString();
    const lockUpd = await tx.execute(
      `UPDATE budget_targets SET is_locked = ?, updated_by_user_id = ?, updated_at = ?
       WHERE id = ? AND company_id = ? AND is_locked = ?`,
      [targetLockVal, params.actorUserId, now, params.targetId, params.companyId, expectedCurrentLock]
    );
    if (Number(lockUpd.rowsAffected) !== 1) {
      throw new HttpError(
        409,
        `Budget target #${params.targetId} is already ${params.locked ? 'locked' : 'unlocked'} or was modified concurrently.`
      );
    }
    await recordMasterAudit(tx, {
      companyId: params.companyId,
      targetType: 'BUDGET_TARGET',
      targetId: params.targetId,
      eventType: params.locked ? 'BUDGET_TARGET_LOCKED' : 'BUDGET_TARGET_UNLOCKED',
      actorUserId: params.actorUserId,
      reason: `Budget target #${params.targetId} ${params.locked ? 'locked' : 'unlocked'}`,
    });
    return tx.queryOne<any>(`SELECT * FROM budget_targets WHERE id = ?`, [params.targetId]);
  });
}

export async function computeBudgetControlSummary(
  db: IDatabaseProvider,
  companyId: number,
  fiscalYearRaw?: string
) {
  const fy = normalizeFiscalYear(fiscalYearRaw);
  const targets = await db.queryAll<any>(
    `SELECT bt.*, d.name AS department_name, s.name AS site_name, cc.code AS cost_center_code
     FROM budget_targets bt
     LEFT JOIN departments d ON d.id = bt.department_id
     LEFT JOIN sites s ON s.id = bt.site_id
     LEFT JOIN cost_centers cc ON cc.id = bt.cost_center_id
     WHERE bt.company_id = ? AND bt.fiscal_year = ?
     ORDER BY bt.asset_domain ASC, d.name ASC`,
    [companyId, fy]
  );

  const commitments = await db.queryAll<any>(
    `SELECT bc.*, d.name AS department_name
     FROM budget_commitments bc
     LEFT JOIN departments d ON d.id = bc.department_id
     WHERE bc.company_id = ? AND bc.fiscal_year = ? AND bc.commitment_stage != 'RELEASED'`,
    [companyId, fy]
  );

  type Bucket = {
    key: string;
    target_id: number | null;
    asset_domain: 'ITAM' | 'EAM';
    department_id: number | null;
    department_name: string;
    cost_center_code: string | null;
    is_locked: boolean;
    approved_capex: bigint;
    approved_opex: bigint;
    reserved: bigint;
    committed: bigint;
    actualized: bigint;
  };

  const buckets = new Map<string, Bucket>();
  const ensureBucket = (
    domain: 'ITAM' | 'EAM',
    deptId: number | null,
    deptName: string,
    target?: any
  ): Bucket => {
    const key = `${domain}:${deptId || 0}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        key,
        target_id: target?.id ? Number(target.id) : null,
        asset_domain: domain,
        department_id: deptId,
        department_name: deptName || 'Shared / Unassigned',
        cost_center_code: target?.cost_center_code || null,
        is_locked: Number(target?.is_locked || 0) === 1,
        approved_capex: 0n,
        approved_opex: 0n,
        reserved: 0n,
        committed: 0n,
        actualized: 0n,
      };
      buckets.set(key, b);
    }
    return b;
  };

  for (const t of targets) {
    const b = ensureBucket(
      t.asset_domain === 'EAM' ? 'EAM' : 'ITAM',
      t.department_id ? Number(t.department_id) : null,
      t.department_name || 'Shared / Corporate',
      t
    );
    b.approved_capex += toPaise(t.capex_budget);
    b.approved_opex += toPaise(t.opex_budget);
    b.is_locked = Number(t.is_locked || 0) === 1;
    if (!b.target_id) b.target_id = Number(t.id);
  }

  for (const c of commitments) {
    const b = ensureBucket(
      c.asset_domain === 'EAM' ? 'EAM' : 'ITAM',
      c.department_id ? Number(c.department_id) : null,
      c.department_name || 'Shared / Corporate'
    );
    const amt = toPaise(c.amount);
    if (c.commitment_stage === 'RESERVED') b.reserved += amt;
    else if (c.commitment_stage === 'COMMITTED') b.committed += amt;
    else if (c.commitment_stage === 'ACTUALIZED') b.actualized += amt;
  }

  let totApproved = 0n;
  let totReserved = 0n;
  let totCommitted = 0n;
  let totActualized = 0n;

  const lines = Array.from(buckets.values()).map((b) => {
    const approved = b.approved_capex + b.approved_opex;
    const consumed = b.reserved + b.committed + b.actualized;
    const available = approved - consumed;
    const utilPct =
      approved > 0n
        ? Math.round((Number(consumed) / Number(approved)) * 10000) / 100
        : consumed > 0n
        ? 100
        : 0;

    totApproved += approved;
    totReserved += b.reserved;
    totCommitted += b.committed;
    totActualized += b.actualized;

    return {
      key: b.key,
      target_id: b.target_id,
      asset_domain: b.asset_domain,
      department_id: b.department_id,
      department_name: b.department_name,
      cost_center_code: b.cost_center_code,
      is_locked: b.is_locked,
      approved_capex: paiseToNumber(b.approved_capex),
      approved_opex: paiseToNumber(b.approved_opex),
      approved_total: paiseToNumber(approved),
      approved_total_exact: paiseToFixed(approved),
      reserved_encumbrance: paiseToNumber(b.reserved),
      committed_encumbrance: paiseToNumber(b.committed),
      actual_spend: paiseToNumber(b.actualized),
      actual_spend_exact: paiseToFixed(b.actualized),
      available_balance: paiseToNumber(available),
      available_balance_exact: paiseToFixed(available),
      utilization_pct: utilPct,
      is_over_budget: available < 0n,
    };
  });

  const totAvailable = totApproved - totReserved - totCommitted - totActualized;
  return {
    fiscal_year: fy,
    totals: {
      approved_budget: paiseToNumber(totApproved),
      approved_budget_exact: paiseToFixed(totApproved),
      reserved_encumbrance: paiseToNumber(totReserved),
      committed_encumbrance: paiseToNumber(totCommitted),
      actual_spend: paiseToNumber(totActualized),
      actual_spend_exact: paiseToFixed(totActualized),
      available_balance: paiseToNumber(totAvailable),
      available_balance_exact: paiseToFixed(totAvailable),
      over_budget_departments: lines.filter((l) => l.is_over_budget).length,
    },
    lines,
  };
}

export async function computeMultiYearCapexRollup(
  db: IDatabaseProvider,
  companyId: number,
  startFiscalYear?: string,
  horizonYears = 3
) {
  const fySeq = getFiscalYearSequence(normalizeFiscalYear(startFiscalYear), horizonYears);

  const allocRows = await db.queryAll<any>(
    `SELECT cpa.fiscal_year,
            cp.status,
            cp.asset_domain,
            COALESCE(cpa.revised_capex, cpa.planned_capex) AS eff_capex,
            COALESCE(cpa.revised_opex, cpa.planned_opex) AS eff_opex
     FROM capex_plan_allocations cpa
     JOIN capex_plans cp ON cp.id = cpa.capex_plan_id
     WHERE cp.company_id = ? AND cp.status != 'REJECTED'`,
    [companyId]
  );

  const targetRows = await db.queryAll<any>(
    `SELECT fiscal_year, capex_budget, opex_budget
     FROM budget_targets
     WHERE company_id = ?`,
    [companyId]
  );

  const commitRows = await db.queryAll<any>(
    `SELECT fiscal_year, commitment_stage, amount
     FROM budget_commitments
     WHERE company_id = ? AND commitment_stage != 'RELEASED'`,
    [companyId]
  );

  const years = fySeq.map((fy) => {
    let approvedPlanCapex = 0n;
    let approvedPlanOpex = 0n;
    let pipelinePlanCapex = 0n;
    let targetCapex = 0n;
    let targetOpex = 0n;
    let committed = 0n;
    let actualized = 0n;

    for (const a of allocRows) {
      if (normalizeFiscalYear(a.fiscal_year) !== fy) continue;
      const cap = toPaise(a.eff_capex);
      const op = toPaise(a.eff_opex);
      if (a.status === 'APPROVED' || a.status === 'ACTIVE' || a.status === 'CLOSED') {
        approvedPlanCapex += cap;
        approvedPlanOpex += op;
      } else {
        pipelinePlanCapex += cap;
      }
    }

    for (const t of targetRows) {
      if (normalizeFiscalYear(t.fiscal_year) !== fy) continue;
      targetCapex += toPaise(t.capex_budget);
      targetOpex += toPaise(t.opex_budget);
    }

    for (const c of commitRows) {
      if (normalizeFiscalYear(c.fiscal_year) !== fy) continue;
      const amt = toPaise(c.amount);
      if (c.commitment_stage === 'ACTUALIZED') actualized += amt;
      else committed += amt;
    }

    return {
      fiscal_year: fy,
      approved_plan_capex: paiseToNumber(approvedPlanCapex),
      approved_plan_capex_exact: paiseToFixed(approvedPlanCapex),
      approved_plan_opex: paiseToNumber(approvedPlanOpex),
      pipeline_plan_capex: paiseToNumber(pipelinePlanCapex),
      budget_target_capex: paiseToNumber(targetCapex),
      budget_target_opex: paiseToNumber(targetOpex),
      committed_encumbrance: paiseToNumber(committed),
      actual_spend: paiseToNumber(actualized),
      funding_gap_capex: paiseToNumber(approvedPlanCapex - targetCapex),
    };
  });

  return {
    start_fiscal_year: fySeq[0],
    horizon_years: fySeq.length,
    years,
  };
}

export async function listBudgetRevisions(
  db: IDatabaseProvider,
  companyId: number,
  fiscalYear?: string
) {
  const clauses = ['br.company_id = ?'];
  const params: any[] = [companyId];
  if (fiscalYear) {
    clauses.push('br.fiscal_year = ?');
    params.push(normalizeFiscalYear(fiscalYear));
  }
  return db.queryAll<any>(
    `SELECT br.*, u.display_name AS approved_by_name
     FROM budget_revisions br
     LEFT JOIN users u ON u.id = br.approved_by_user_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY br.created_at DESC`,
    params
  );
}

export async function listBudgetCommitments(
  db: IDatabaseProvider,
  companyId: number,
  fiscalYear?: string
) {
  const clauses = ['bc.company_id = ?'];
  const params: any[] = [companyId];
  if (fiscalYear) {
    clauses.push('bc.fiscal_year = ?');
    params.push(normalizeFiscalYear(fiscalYear));
  }
  return db.queryAll<any>(
    `SELECT bc.*, d.name AS department_name, cp.plan_code, pr.request_number
     FROM budget_commitments bc
     LEFT JOIN departments d ON d.id = bc.department_id
     LEFT JOIN capex_plans cp ON cp.id = bc.capex_plan_id
     LEFT JOIN procurement_requests pr ON pr.id = bc.procurement_request_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY bc.updated_at DESC`,
    params
  );
}
