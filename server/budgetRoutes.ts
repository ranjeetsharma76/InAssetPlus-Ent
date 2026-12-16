/**
 * Phase 2+: Mature Unified Budget & Forecast Engine (ITAM + EAM Consolidated with Finance Reconciliation)
 *
 * Enforces strict financial integrity rules:
 * 1. True OpEx Cash-Flow via Monthly / Quarterly / Annual billing schedules (never flat lump sums).
 * 2. Zero Double-Counting on Master AMCs: assets linked via assets.contract_id pull OpEx strictly from the Master Contract.
 * 3. Exclude LEASED / RENTED assets from Hardware/Equipment Refresh CapEx; capture strictly via LEASE contract OpEx
 *    and flag expiring leases as "Lease Return / Renewal".
 * 4. Separate SaaS (SAM seats) from Cloud Infrastructure (CLOUD_IAAS budget caps).
 * 5. Live reconciliation metrics against Fixed-Asset Finance book profiles (Gross Cost, Estimated NBV, Annualized Depreciation).
 * 6. Full CRUD for Custom Planned Forecast Line Items (CapEx projects & OpEx initiatives) rolled into Cash-Flow & Variances.
 */
import { Express, Request, Response } from 'express';
import { getActiveDb } from './database/providerRegistry.ts';
import {
  AuthenticatedUser,
  assertTenantAccess,
  resolveTenantCompanyId,
  handleRouteError,
} from './authHelpers.ts';
import { assertPermissionInScope } from './rbac/authorizationEngine.ts';
import { computeAnnualValue } from './platformRoutes.ts';
import {
  applyBudgetRevision,
  computeBudgetControlSummary,
  computeMultiYearCapexRollup,
  createCapexPlan,
  listBudgetCommitments,
  listBudgetRevisions,
  listCapexPlans,
  reviewCapexPlan,
  submitCapexPlan,
  toggleBudgetTargetLock,
} from './services/capexBudgetControlService.ts';
import { assertReferenceInCompany, assertVendorInScope } from './security/referenceIntegrity.ts';

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function parseFiscalYear(fyRaw: string | undefined): {
  fiscalYear: string;
  startYear: number;
  startDate: string;
  endDate: string;
  months: Array<{ ym: string; label: string; quarter: string }>;
} {
  const cleaned = String(fyRaw || '2026-27').replace(/^FY\s*/i, '').trim();
  const match = cleaned.match(/^(\d{4})-(\d{2})$/);
  const startYear = match ? Number(match[1]) : 2026;
  const endShort = String((startYear + 1) % 100).padStart(2, '0');
  const fiscalYear = `${startYear}-${endShort}`;
  const startDate = `${startYear}-04-01`;
  const endDate = `${startYear + 1}-03-31`;

  const months: Array<{ ym: string; label: string; quarter: string }> = [];
  for (let i = 0; i < 12; i++) {
    const mIdx = (3 + i) % 12; // Apr=3 .. Mar=2
    const y = i < 9 ? startYear : startYear + 1;
    const ym = `${y}-${String(mIdx + 1).padStart(2, '0')}`;
    const q = i < 3 ? 'Q1' : i < 6 ? 'Q2' : i < 9 ? 'Q3' : 'Q4';
    months.push({ ym, label: `${MONTH_SHORT[mIdx]} '${String(y).slice(-2)}`, quarter: q });
  }
  return { fiscalYear, startYear, startDate, endDate, months };
}

function addMonthsIso(dateStr: string, months: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + months);
  if (d.getUTCDate() !== day) d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
}

function addDaysIso(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function resolveContractDomain(contract: any): 'ITAM' | 'EAM' {
  if (contract.domain_scope === 'ITAM') return 'ITAM';
  if (contract.domain_scope === 'EAM') return 'EAM';
  if (['WAN_LINK', 'CLOUD_IAAS', 'SOFTWARE_EA'].includes(contract.contract_type)) return 'ITAM';
  return 'EAM';
}

function getRenewalActionMeta(contractType: string): {
  action_type: string;
  action_label: string;
  opex_bucket: 'wan_links_opex' | 'cloud_iaas_opex' | 'saas_sam_opex' | 'master_amc_opex' | 'equipment_lease_opex';
} {
  switch (contractType) {
    case 'LEASE':
      return {
        action_type: 'LEASE_RETURN_RENEWAL',
        action_label: 'Lease Return / Renewal',
        opex_bucket: 'equipment_lease_opex',
      };
    case 'WAN_LINK':
      return {
        action_type: 'WAN_RENEWAL',
        action_label: 'WAN / ISP Circuit Renewal',
        opex_bucket: 'wan_links_opex',
      };
    case 'CLOUD_IAAS':
      return {
        action_type: 'CLOUD_BUDGET_REVIEW',
        action_label: 'Cloud IaaS Cap Review',
        opex_bucket: 'cloud_iaas_opex',
      };
    case 'SOFTWARE_EA':
      return {
        action_type: 'SAAS_EA_RENEWAL',
        action_label: 'Software EA / SaaS Renewal',
        opex_bucket: 'saas_sam_opex',
      };
    case 'AMC':
    case 'SLA':
    case 'WARRANTY':
    default:
      return {
        action_type: 'AMC_RENEWAL',
        action_label: 'Master AMC / SLA Renewal',
        opex_bucket: 'master_amc_opex',
      };
  }
}

function computeCustomItemOccurrences(
  plannedMonth: string,
  billingCycle: string,
  fyMonths: Array<{ ym: string; label: string; quarter: string }>
): string[] {
  const validMonths = fyMonths.map((m) => m.ym);
  const startIdx = Math.max(0, validMonths.indexOf(plannedMonth));
  if (billingCycle === 'ONE_TIME' || billingCycle === 'ANNUAL') {
    return [validMonths[startIdx] || validMonths[0]];
  }
  const step = billingCycle === 'MONTHLY' ? 1 : billingCycle === 'QUARTERLY' ? 3 : 12;
  const out: string[] = [];
  for (let i = startIdx; i < validMonths.length; i += step) {
    out.push(validMonths[i]);
  }
  return out.length > 0 ? out : [validMonths[0]];
}

export function registerBudgetRoutes(app: Express) {
  // 1. GET /api/budget/forecast — Full CapEx & OpEx Forecast Engine
  app.get('/api/budget/forecast', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(
        user,
        req.query.company_id ? Number(req.query.company_id) : undefined,
        false
      );

      const fy = parseFiscalYear(req.query.fiscal_year ? String(req.query.fiscal_year) : '2026-27');
      const requestedDomain = String(req.query.domain || 'ALL').toUpperCase();
      const domainFilter: 'ALL' | 'ITAM' | 'EAM' =
        requestedDomain === 'ITAM' ? 'ITAM' : requestedDomain === 'EAM' ? 'EAM' : 'ALL';

      const itamRefreshYears = Math.min(10, Math.max(2, Number(req.query.itam_refresh_years ?? 4) || 4));
      const eamRefreshYears = Math.min(25, Math.max(4, Number(req.query.eam_refresh_years ?? 10) || 10));
      const escalationPct = Math.min(35, Math.max(0, Number(req.query.escalation_pct ?? 7)));
      const headcountGrowth = Math.min(500, Math.max(0, Math.round(Number(req.query.headcount_growth ?? 0) || 0)));
      const newHireKitCost = Math.min(500000, Math.max(25000, Number(req.query.new_hire_kit_cost ?? 115000) || 115000));
      const newHireSaasAnnual = 36900; // M365 E3 + EDR baseline per new hire

      const escalationFactor = 1 + escalationPct / 100;

      // Helper for optional company filter (supports Global Admin viewing All Companies)
      const byCompany = (alias: string) => (companyId !== null ? `AND ${alias}.company_id = ?` : '');
      const companyParams = companyId !== null ? [companyId] : [];

      type MonthBucket = {
        ym: string;
        label: string;
        quarter: string;
        hw_refresh_capex: number;
        new_hire_capex: number;
        custom_capex: number;
        wan_links_opex: number;
        cloud_iaas_opex: number;
        saas_sam_opex: number;
        master_amc_opex: number;
        equipment_lease_opex: number;
        eam_mro_opex: number;
        custom_opex: number;
        total_capex: number;
        total_opex: number;
        total_outflow: number;
      };

      const makeMonthMap = () => {
        const map = new Map<string, MonthBucket>();
        for (const m of fy.months) {
          map.set(m.ym, {
            ym: m.ym,
            label: m.label,
            quarter: m.quarter,
            hw_refresh_capex: 0,
            new_hire_capex: 0,
            custom_capex: 0,
            wan_links_opex: 0,
            cloud_iaas_opex: 0,
            saas_sam_opex: 0,
            master_amc_opex: 0,
            equipment_lease_opex: 0,
            eam_mro_opex: 0,
            custom_opex: 0,
            total_capex: 0,
            total_opex: 0,
            total_outflow: 0,
          });
        }
        return map;
      };

      const monthMapAll = makeMonthMap();
      const monthMapItam = makeMonthMap();
      const monthMapEam = makeMonthMap();

      const addFlow = (
        dom: 'ITAM' | 'EAM',
        ym: string,
        field: keyof Pick<
          MonthBucket,
          | 'hw_refresh_capex'
          | 'new_hire_capex'
          | 'custom_capex'
          | 'wan_links_opex'
          | 'cloud_iaas_opex'
          | 'saas_sam_opex'
          | 'master_amc_opex'
          | 'equipment_lease_opex'
          | 'eam_mro_opex'
          | 'custom_opex'
        >,
        amount: number
      ) => {
        const cleanAmt = Number(amount) || 0;
        if (cleanAmt <= 0) return;
        const targetYm = monthMapAll.has(ym) ? ym : fy.months[0].ym;
        const allB = monthMapAll.get(targetYm)!;
        const domB = (dom === 'ITAM' ? monthMapItam : monthMapEam).get(targetYm)!;
        allB[field] = round2(allB[field] + cleanAmt);
        domB[field] = round2(domB[field] + cleanAmt);
      };

      const deptForecast = new Map<string, { capex: number; opex: number }>();
      const addDeptFlow = (
        dom: 'ITAM' | 'EAM',
        deptId: number | null | undefined,
        type: 'capex' | 'opex',
        amount: number
      ) => {
        const cleanAmt = Number(amount) || 0;
        if (cleanAmt <= 0) return;
        const key = `${dom}:${deptId || 0}`;
        const cur = deptForecast.get(key) || { capex: 0, opex: 0 };
        cur[type] = round2(cur[type] + cleanAmt);
        deptForecast.set(key, cur);
      };

      // Fetch core datasets with verified schema columns (joining asset_financial_profiles & asset_classes)
      const contracts = await activeDb.queryAll<any>(
        `
          SELECT
            c.*,
            v.name AS vendor_name,
            s.name AS site_name,
            d.name AS department_name,
            (SELECT COUNT(*) FROM assets a WHERE a.contract_id = c.id AND a.status != 'DISPOSED') AS linked_asset_count
          FROM contracts c
          LEFT JOIN vendors v ON v.id = c.vendor_id
          LEFT JOIN sites s ON s.id = c.site_id
          LEFT JOIN departments d ON d.id = c.department_id
          WHERE c.status != 'TERMINATED' ${byCompany('c')}
          ORDER BY c.end_date ASC
        `,
        companyParams
      );

      const assets = await activeDb.queryAll<any>(
        `
          SELECT
            a.id, a.asset_number, a.asset_tag, a.name, a.status,
            a.asset_domain, a.asset_sub_type, a.ownership_type,
            a.acquisition_date, a.acquisition_cost,
            a.operational_useful_life_months, a.warranty_end_date,
            a.amc_cost, a.amc_end_date, a.contract_id,
            a.department_id, a.site_id,
            afp.residual_value,
            afp.useful_life_months,
            cls.default_useful_life_months,
            ac.name AS category_name,
            d.name AS department_name,
            s.name AS site_name,
            e.display_name AS assigned_employee_name,
            c.contract_type AS linked_contract_type,
            c.contract_number AS linked_contract_number,
            c.title AS linked_contract_title
          FROM assets a
          LEFT JOIN asset_categories ac ON ac.id = a.category_id
          LEFT JOIN asset_classes cls ON cls.id = a.asset_class_id
          LEFT JOIN (
            SELECT
              p.asset_id,
              p.residual_value,
              p.useful_life_months,
              ROW_NUMBER() OVER (PARTITION BY p.asset_id ORDER BY p.financial_book_id ASC, p.effective_from DESC, p.profile_revision DESC, p.id DESC) AS rn
            FROM asset_financial_profiles p
          ) afp ON afp.asset_id = a.id AND afp.rn = 1
          LEFT JOIN departments d ON d.id = a.department_id
          LEFT JOIN sites s ON s.id = a.site_id
          LEFT JOIN employees e ON e.id = a.assigned_employee_id
          LEFT JOIN contracts c ON c.id = a.contract_id
          WHERE a.status NOT IN ('DISPOSED', 'WRITTEN_OFF', 'RETIRED') ${byCompany('a')}
        `,
        companyParams
      );

      const licenses = await activeDb.queryAll<any>(
        `
          SELECT l.*, v.name AS vendor_name, c.contract_number, c.contract_type AS linked_contract_type
          FROM itam_software_licenses l
          LEFT JOIN vendors v ON v.id = l.vendor_id
          LEFT JOIN contracts c ON c.id = l.contract_id
          WHERE 1=1 ${byCompany('l')}
          ORDER BY l.renewal_date ASC
        `,
        companyParams
      );

      const reclaimRow = (await activeDb.queryOne<{ cnt: number; savings: number }>(
        `
          SELECT COUNT(*) AS cnt, ROUND(COALESCE(SUM(l.unit_cost), 0), 4) AS savings
          FROM itam_software_allocations a
          JOIN itam_software_licenses l ON l.id = a.license_id
          WHERE a.status = 'RECLAIM_CANDIDATE' ${byCompany('a')}
        `,
        companyParams
      )) || { cnt: 0, savings: 0 };

      const departments = await activeDb.queryAll<{ id: number; name: string; code: string }>(
        `SELECT id, name, code FROM departments WHERE 1=1 ${companyId !== null ? 'AND company_id = ?' : ''} ORDER BY name ASC`,
        companyParams
      );

      const budgetTargets = await activeDb.queryAll<any>(
        `
          SELECT bt.*, d.name AS department_name, s.name AS site_name
          FROM budget_targets bt
          LEFT JOIN departments d ON d.id = bt.department_id
          LEFT JOIN sites s ON s.id = bt.site_id
          WHERE bt.fiscal_year = ? ${byCompany('bt')}
          ORDER BY bt.asset_domain ASC, d.name ASC
        `,
        [fy.fiscalYear, ...companyParams]
      );

      const rawCustomItems = await activeDb.queryAll<any>(
        `
          SELECT
            bi.*,
            d.name AS department_name,
            s.name AS site_name,
            v.name AS vendor_name
          FROM budget_forecast_items bi
          LEFT JOIN departments d ON d.id = bi.department_id
          LEFT JOIN sites s ON s.id = bi.site_id
          LEFT JOIN vendors v ON v.id = bi.vendor_id
          WHERE bi.fiscal_year = ? ${byCompany('bi')}
          ORDER BY bi.planned_month ASC, bi.id DESC
        `,
        [fy.fiscalYear, ...companyParams]
      );

      // ------------------------------------------------------------------
      // A. TRUE RECURRING OpEx CASH-FLOW FROM CONTRACTS (Monthly/Quarterly/Annual)
      // ------------------------------------------------------------------
      const renewalCalendar: any[] = [];
      const coveredSoftwareEaContractIds = new Set<number>();

      for (const c of contracts) {
        const dom = resolveContractDomain(c);
        const meta = getRenewalActionMeta(c.contract_type);
        if (c.contract_type === 'SOFTWARE_EA') {
          coveredSoftwareEaContractIds.add(c.id);
        }

        const cycle = c.billing_cycle || 'ANNUAL';
        const baseRecurring = Number(c.recurring_cost) || Number(c.annual_value) || 0;
        const baseAnnual = Number(c.annual_value) || computeAnnualValue(baseRecurring, cycle);
        const stepMonths = cycle === 'MONTHLY' ? 1 : cycle === 'QUARTERLY' ? 3 : cycle === 'ANNUAL' ? 12 : 0;

        let fyForecastContractTotal = 0;
        let escalatedOccurrences = 0;

        if (stepMonths === 0) {
          if (c.start_date >= fy.startDate && c.start_date <= fy.endDate) {
            fyForecastContractTotal = baseRecurring;
            addFlow(dom, c.start_date.slice(0, 7), meta.opex_bucket, baseRecurring);
          }
        } else {
          let cursor = c.start_date;
          let guard = 0;
          while (cursor <= fy.endDate && guard < 180) {
            if (cursor >= fy.startDate) {
              let amt = baseRecurring;
              if (cursor > c.end_date) {
                const endYear = Number(c.end_date.slice(0, 4)) || fy.startYear;
                const curYear = Number(cursor.slice(0, 4)) || fy.startYear;
                const yearsBeyond = Math.max(1, curYear - endYear + (cursor.slice(5) > c.end_date.slice(5) ? 1 : 0));
                amt = round2(baseRecurring * Math.pow(escalationFactor, Math.min(3, yearsBeyond)));
                escalatedOccurrences += 1;
              }
              fyForecastContractTotal = round2(fyForecastContractTotal + amt);
              addFlow(dom, cursor.slice(0, 7), meta.opex_bucket, amt);
            }
            cursor = addMonthsIso(cursor, stepMonths);
            guard += 1;
          }
        }

        if (fyForecastContractTotal > 0) {
          addDeptFlow(dom, c.department_id, 'opex', fyForecastContractTotal);
        }

        if (domainFilter === 'ALL' || domainFilter === dom) {
          const noticeDays = Math.max(0, Number(c.notice_period_days ?? 30));
          const noticeDeadline = addDaysIso(c.end_date, -noticeDays);
          const projectedRenewalAnnual = round2(baseAnnual * escalationFactor);
          const isInSelectedFy = c.end_date >= fy.startDate && c.end_date <= fy.endDate;
          const isPreFyExpired = c.end_date < fy.startDate;

          renewalCalendar.push({
            id: `contract-${c.id}`,
            source_type: 'CONTRACT',
            contract_id: c.id,
            reference_number: c.contract_number,
            title: c.title,
            asset_domain: dom,
            contract_type: c.contract_type,
            action_type: meta.action_type,
            action_label: meta.action_label,
            vendor_name: c.provider_name || c.vendor_name || 'Vendor',
            site_name: c.site_name || c.location_number || 'Corporate',
            department_name: c.department_name || 'Shared / IT',
            billing_cycle: cycle,
            recurring_cost: baseRecurring,
            current_annual_cost: baseAnnual,
            forecast_fy_cost: fyForecastContractTotal,
            projected_renewal_annual: projectedRenewalAnnual,
            end_date: c.end_date,
            notice_period_days: noticeDays,
            notice_deadline_date: noticeDeadline,
            auto_renew: Boolean(c.auto_renew),
            linked_asset_count: Number(c.linked_asset_count) || 0,
            renewal_window: isInSelectedFy ? 'IN_SELECTED_FY' : isPreFyExpired ? 'RENEWAL_CARRYOVER' : 'FUTURE_FY',
            escalated_in_fy: escalatedOccurrences > 0,
            bandwidth: c.bandwidth || null,
            link_role: c.link_role || null,
            account_reference: c.account_reference || null,
          });
        }
      }

      // ------------------------------------------------------------------
      // B. STANDALONE SAM SOFTWARE LICENSES (Avoid double-counting SOFTWARE_EA contracts)
      // ------------------------------------------------------------------
      for (const lic of licenses) {
        if (lic.contract_id && coveredSoftwareEaContractIds.has(Number(lic.contract_id))) {
          continue;
        }
        const annualCost = round2((Number(lic.total_seats) || 0) * (Number(lic.unit_cost) || 0));
        if (annualCost <= 0) continue;

        const renewDate = lic.renewal_date || `${fy.startYear}-12-31`;
        const isPastOriginalRenewal = fy.startDate > renewDate;
        const projectedCost =
          isPastOriginalRenewal || renewDate <= fy.endDate
            ? round2(annualCost * escalationFactor)
            : annualCost;

        const renewMonthNum = Number(renewDate.slice(5, 7)) || 12;
        const targetYear = renewMonthNum >= 4 ? fy.startYear : fy.startYear + 1;
        const targetYm = `${targetYear}-${String(renewMonthNum).padStart(2, '0')}`;

        addFlow('ITAM', targetYm, 'saas_sam_opex', projectedCost);
        addDeptFlow('ITAM', departments[0]?.id || null, 'opex', projectedCost);

        if (domainFilter === 'ALL' || domainFilter === 'ITAM') {
          renewalCalendar.push({
            id: `sam-${lic.id}`,
            source_type: 'SAM_LICENSE',
            contract_id: lic.contract_id || null,
            reference_number: `SAM-${String(lic.id).padStart(3, '0')}`,
            title: `${lic.software_name} (${lic.total_seats} seats)`,
            asset_domain: 'ITAM',
            contract_type: 'SAM_SAAS',
            action_type: 'SAAS_RENEWAL',
            action_label: 'SAM Seat Pool Renewal',
            vendor_name: lic.publisher || lic.vendor_name || 'Software Publisher',
            site_name: 'Enterprise Wide',
            department_name: 'IT / Shared Apps',
            billing_cycle: 'ANNUAL',
            recurring_cost: annualCost,
            current_annual_cost: annualCost,
            forecast_fy_cost: projectedCost,
            projected_renewal_annual: round2(annualCost * escalationFactor),
            end_date: renewDate,
            notice_period_days: 30,
            notice_deadline_date: addDaysIso(renewDate, -30),
            auto_renew: true,
            linked_asset_count: Number(lic.allocated_seats) || 0,
            renewal_window:
              renewDate >= fy.startDate && renewDate <= fy.endDate
                ? 'IN_SELECTED_FY'
                : renewDate < fy.startDate
                ? 'RENEWAL_CARRYOVER'
                : 'FUTURE_FY',
            escalated_in_fy: true,
          });
        }
      }

      // ------------------------------------------------------------------
      // C. EAM MRO / PREVENTIVE MAINTENANCE SPARE PARTS OpEx BASELINE
      // ------------------------------------------------------------------
      const eamWoStats = (await activeDb.queryOne<{ total_wo_spend: number; wo_count: number }>(
        `
          SELECT
            ROUND(COALESCE(SUM(labor_cost + parts_cost), 0), 4) AS total_wo_spend,
            COUNT(*) AS wo_count
          FROM eam_work_orders
          WHERE 1=1 ${companyId !== null ? 'AND company_id = ?' : ''}
        `,
        companyParams
      )) || { total_wo_spend: 0, wo_count: 0 };

      const sparePartsReplenish = (await activeDb.queryOne<{ baseline_mro: number }>(
        `
          SELECT ROUND(COALESCE(SUM(reorder_point * unit_cost), 0), 4) AS baseline_mro
          FROM eam_spare_parts
          WHERE 1=1 ${companyId !== null ? 'AND company_id = ?' : ''}
        `,
        companyParams
      )) || { baseline_mro: 0 };

      const eamMroBaseAnnual = round2(
        Math.max(Number(eamWoStats.total_wo_spend) * 4, Number(sparePartsReplenish.baseline_mro) * 1.5, 420000) *
          (fy.startYear > 2026 ? escalationFactor : 1)
      );
      const quarterlyMro = round2(eamMroBaseAnnual / 4);
      const quarterMonths = [fy.months[0].ym, fy.months[3].ym, fy.months[6].ym, fy.months[9].ym];
      for (const qm of quarterMonths) {
        addFlow('EAM', qm, 'eam_mro_opex', quarterlyMro);
      }
      addDeptFlow('EAM', departments[1]?.id || departments[0]?.id || null, 'opex', eamMroBaseAnnual);

      // ------------------------------------------------------------------
      // D. HARDWARE / EQUIPMENT REFRESH CapEx + GOVERNANCE GUARDRAILS
      // ------------------------------------------------------------------
      const refreshPipeline: any[] = [];
      let excludedLeasedCount = 0;
      let excludedLeasedValue = 0;
      let masterAmcCoveredCount = 0;
      let masterAmcIgnoredLegacyCost = 0;
      let legacyUnlinkedAmcCount = 0;
      let legacyUnlinkedAmcTotal = 0;

      const financeRec = {
        ALL: { owned_count: 0, gross_cost: 0, est_nbv: 0, annual_depreciation: 0 },
        ITAM: { owned_count: 0, gross_cost: 0, est_nbv: 0, annual_depreciation: 0 },
        EAM: { owned_count: 0, gross_cost: 0, est_nbv: 0, annual_depreciation: 0 },
      };

      const fyStartMs = new Date(`${fy.startDate}T00:00:00Z`).getTime();

      for (const a of assets) {
        const dom: 'ITAM' | 'EAM' = a.asset_domain === 'EAM' ? 'EAM' : 'ITAM';
        const cost = Number(a.acquisition_cost) || 0;
        const ownership = String(a.ownership_type || 'OWNED').toUpperCase();
        const isLeasedOrRented =
          ownership === 'LEASED' ||
          ownership === 'RENTED' ||
          ownership === 'LEASED_RENTED' ||
          a.linked_contract_type === 'LEASE';

        // 1) Master AMC Anti-Double-Counting Check
        const hasMasterAmc = Boolean(
          a.contract_id && ['AMC', 'SLA', 'WARRANTY'].includes(String(a.linked_contract_type || ''))
        );
        const legacyAmcCost = Number(a.amc_cost) || 0;

        if (hasMasterAmc) {
          masterAmcCoveredCount += 1;
          if (legacyAmcCost > 0) {
            masterAmcIgnoredLegacyCost = round2(masterAmcIgnoredLegacyCost + legacyAmcCost);
          }
        } else if (legacyAmcCost > 0) {
          legacyUnlinkedAmcCount += 1;
          const escalatedLegacy = round2(legacyAmcCost * escalationFactor);
          legacyUnlinkedAmcTotal = round2(legacyUnlinkedAmcTotal + escalatedLegacy);
          const amcMonth = a.amc_end_date ? Number(a.amc_end_date.slice(5, 7)) : 4;
          const amcYear = amcMonth >= 4 ? fy.startYear : fy.startYear + 1;
          addFlow(dom, `${amcYear}-${String(amcMonth).padStart(2, '0')}`, 'master_amc_opex', escalatedLegacy);
          addDeptFlow(dom, a.department_id, 'opex', escalatedLegacy);
        }

        // 2) Rented / Leased Exclusion from CapEx Refresh Pipeline
        if (isLeasedOrRented) {
          if (domainFilter === 'ALL' || domainFilter === dom) {
            excludedLeasedCount += 1;
            excludedLeasedValue = round2(excludedLeasedValue + cost);
          }
          continue;
        }

        // 3) Finance Book Valuation & Annualized Depreciation Estimate (Owned Assets)
        const lifeMonths =
          Number(a.useful_life_months) ||
          Number(a.operational_useful_life_months) ||
          Number(a.default_useful_life_months) ||
          (dom === 'ITAM' ? 48 : 120);
        const residual =
          a.residual_value !== null && a.residual_value !== undefined
            ? Number(a.residual_value)
            : round2(cost * 0.05);
        const depreciable = Math.max(0, cost - residual);
        const annualDep = lifeMonths > 0 ? round2((depreciable / lifeMonths) * 12) : 0;

        const acqMs = a.acquisition_date ? new Date(`${a.acquisition_date}T00:00:00Z`).getTime() : fyStartMs;
        const elapsedMonths = Math.max(0, (fyStartMs - acqMs) / (1000 * 60 * 60 * 24 * 30.4375));
        const accDep = Math.min(depreciable, (depreciable / Math.max(1, lifeMonths)) * elapsedMonths);
        const estNbv = round2(Math.max(residual, cost - accDep));

        financeRec.ALL.owned_count += 1;
        financeRec.ALL.gross_cost = round2(financeRec.ALL.gross_cost + cost);
        financeRec.ALL.est_nbv = round2(financeRec.ALL.est_nbv + estNbv);
        financeRec.ALL.annual_depreciation = round2(financeRec.ALL.annual_depreciation + annualDep);

        financeRec[dom].owned_count += 1;
        financeRec[dom].gross_cost = round2(financeRec[dom].gross_cost + cost);
        financeRec[dom].est_nbv = round2(financeRec[dom].est_nbv + estNbv);
        financeRec[dom].annual_depreciation = round2(financeRec[dom].annual_depreciation + annualDep);

        // 4) Hardware / Equipment Refresh CapEx Pipeline Check
        if (dom === 'EAM' && String(a.asset_sub_type || '').toUpperCase() === 'FACILITY') {
          continue;
        }
        if (!a.acquisition_date || cost <= 0) continue;

        const thresholdYears = dom === 'ITAM' ? itamRefreshYears : eamRefreshYears;
        const refreshDueDate = addMonthsIso(a.acquisition_date, thresholdYears * 12);

        if (refreshDueDate <= fy.endDate) {
          const isBacklog = refreshDueDate < fy.startDate;
          const replacementCost = round2(cost * (1 + (escalationPct / 100) * 0.5));
          const targetYm = isBacklog ? fy.months[0].ym : refreshDueDate.slice(0, 7);
          const targetMonthObj = fy.months.find((m) => m.ym === targetYm) || fy.months[0];
          const ageYears = round2(Math.max(0, (fyStartMs - acqMs) / (1000 * 60 * 60 * 24 * 365.25)));

          addFlow(dom, targetMonthObj.ym, 'hw_refresh_capex', replacementCost);
          addDeptFlow(dom, a.department_id, 'capex', replacementCost);

          if (domainFilter === 'ALL' || domainFilter === dom) {
            refreshPipeline.push({
              asset_id: a.id,
              asset_number: a.asset_number,
              asset_tag: a.asset_tag,
              name: a.name,
              asset_domain: dom,
              category_name: a.category_name || (dom === 'ITAM' ? 'IT Hardware' : 'Plant Equipment'),
              department_name: a.department_name || 'Unassigned',
              site_name: a.site_name || 'Corporate',
              assigned_employee_name: a.assigned_employee_name || null,
              acquisition_date: a.acquisition_date,
              age_years: ageYears,
              refresh_policy_years: thresholdYears,
              refresh_due_date: refreshDueDate,
              target_quarter: targetMonthObj.quarter,
              target_month_label: targetMonthObj.label,
              priority: isBacklog ? 'OVERDUE_BACKLOG' : 'SCHEDULED_IN_FY',
              original_cost: cost,
              estimated_nbv: estNbv,
              replacement_cost: replacementCost,
              ownership_type: 'OWNED',
            });
          }
        }
      }

      // ------------------------------------------------------------------
      // E. CUSTOM PLANNED FORECAST LINE ITEMS (CapEx Projects & OpEx Initiatives)
      // ------------------------------------------------------------------
      const customItems: any[] = [];
      for (const item of rawCustomItems) {
        const dom: 'ITAM' | 'EAM' = item.asset_domain === 'EAM' ? 'EAM' : 'ITAM';
        const occMonths = computeCustomItemOccurrences(item.planned_month, item.billing_cycle, fy.months);
        const perOccurrence = round2(Number(item.amount) || (Number(item.unit_cost) || 0) * (Number(item.quantity) || 1));
        const fyImpactTotal = round2(perOccurrence * occMonths.length);
        const isDeferred = item.approval_status === 'DEFERRED';

        if (!isDeferred && fyImpactTotal > 0) {
          const flowField = item.expense_type === 'CAPEX' ? 'custom_capex' : 'custom_opex';
          for (const ym of occMonths) {
            addFlow(dom, ym, flowField, perOccurrence);
          }
          addDeptFlow(dom, item.department_id, item.expense_type === 'CAPEX' ? 'capex' : 'opex', fyImpactTotal);
        }

        if (domainFilter === 'ALL' || domainFilter === dom) {
          const monthObj = fy.months.find((m) => m.ym === item.planned_month) || fy.months[0];
          customItems.push({
            id: item.id,
            company_id: item.company_id,
            fiscal_year: item.fiscal_year,
            asset_domain: dom,
            expense_type: item.expense_type,
            category: item.category,
            title: item.title,
            description: item.description || null,
            department_id: item.department_id || null,
            department_name: item.department_name || 'Shared / Corporate',
            site_id: item.site_id || null,
            site_name: item.site_name || 'All Sites',
            vendor_id: item.vendor_id || null,
            vendor_name: item.vendor_name || null,
            billing_cycle: item.billing_cycle,
            planned_month: item.planned_month,
            planned_month_label: monthObj.label,
            planned_quarter: monthObj.quarter,
            unit_cost: Number(item.unit_cost) || 0,
            quantity: Number(item.quantity) || 1,
            amount: perOccurrence,
            occurrences_in_fy: occMonths.length,
            fy_total_impact: isDeferred ? 0 : fyImpactTotal,
            scheduled_fy_total: fyImpactTotal,
            priority: item.priority,
            approval_status: item.approval_status,
            notes: item.notes || null,
            created_at: item.created_at,
            updated_at: item.updated_at,
          });
        }
      }

      // ------------------------------------------------------------------
      // F. WHAT-IF NEW HIRE / HEADCOUNT GROWTH (ITAM & CONSOLIDATED)
      // ------------------------------------------------------------------
      if (headcountGrowth > 0) {
        const totalHireCapex = round2(headcountGrowth * newHireKitCost);
        const perQuarterCapex = round2(totalHireCapex / 4);
        const totalHireSaas = round2(headcountGrowth * newHireSaasAnnual);
        const perMonthSaas = round2(totalHireSaas / 12);

        for (const qm of quarterMonths) {
          addFlow('ITAM', qm, 'new_hire_capex', perQuarterCapex);
        }
        for (const m of fy.months) {
          addFlow('ITAM', m.ym, 'saas_sam_opex', perMonthSaas);
        }
        addDeptFlow('ITAM', departments[0]?.id || null, 'capex', totalHireCapex);
        addDeptFlow('ITAM', departments[0]?.id || null, 'opex', totalHireSaas);
      }

      // ------------------------------------------------------------------
      // G. FINALIZE MONTHLY SERIES & DOMAIN SUMMARIES
      // ------------------------------------------------------------------
      const finalizeSeries = (map: Map<string, MonthBucket>) => {
        const series: MonthBucket[] = [];
        const totals = {
          hw_refresh_capex: 0,
          new_hire_capex: 0,
          custom_capex: 0,
          wan_links_opex: 0,
          cloud_iaas_opex: 0,
          saas_sam_opex: 0,
          master_amc_opex: 0,
          equipment_lease_opex: 0,
          eam_mro_opex: 0,
          custom_opex: 0,
          capex_total: 0,
          opex_total: 0,
          grand_total: 0,
        };
        for (const m of fy.months) {
          const b = map.get(m.ym)!;
          b.total_capex = round2(b.hw_refresh_capex + b.new_hire_capex + b.custom_capex);
          b.total_opex = round2(
            b.wan_links_opex +
              b.cloud_iaas_opex +
              b.saas_sam_opex +
              b.master_amc_opex +
              b.equipment_lease_opex +
              b.eam_mro_opex +
              b.custom_opex
          );
          b.total_outflow = round2(b.total_capex + b.total_opex);
          series.push(b);

          totals.hw_refresh_capex = round2(totals.hw_refresh_capex + b.hw_refresh_capex);
          totals.new_hire_capex = round2(totals.new_hire_capex + b.new_hire_capex);
          totals.custom_capex = round2(totals.custom_capex + b.custom_capex);
          totals.wan_links_opex = round2(totals.wan_links_opex + b.wan_links_opex);
          totals.cloud_iaas_opex = round2(totals.cloud_iaas_opex + b.cloud_iaas_opex);
          totals.saas_sam_opex = round2(totals.saas_sam_opex + b.saas_sam_opex);
          totals.master_amc_opex = round2(totals.master_amc_opex + b.master_amc_opex);
          totals.equipment_lease_opex = round2(totals.equipment_lease_opex + b.equipment_lease_opex);
          totals.eam_mro_opex = round2(totals.eam_mro_opex + b.eam_mro_opex);
          totals.custom_opex = round2(totals.custom_opex + b.custom_opex);
          totals.capex_total = round2(totals.capex_total + b.total_capex);
          totals.opex_total = round2(totals.opex_total + b.total_opex);
          totals.grand_total = round2(totals.grand_total + b.total_outflow);
        }
        return { series, totals };
      };

      const resAll = finalizeSeries(monthMapAll);
      const resItam = finalizeSeries(monthMapItam);
      const resEam = finalizeSeries(monthMapEam);

      const activeRes = domainFilter === 'ITAM' ? resItam : domainFilter === 'EAM' ? resEam : resAll;
      const activeFin = financeRec[domainFilter];

      // ------------------------------------------------------------------
      // H. DEPARTMENT BUDGET VS. FORECAST VARIANCE
      // ------------------------------------------------------------------
      const targetMap = new Map<string, any>();
      for (const bt of budgetTargets) {
        if (domainFilter !== 'ALL' && bt.asset_domain !== domainFilter) continue;
        const key = `${bt.asset_domain}:${bt.department_id || 0}`;
        targetMap.set(key, bt);
      }

      const allDeptKeys = new Set<string>([...targetMap.keys()]);
      for (const k of deptForecast.keys()) {
        const [dom] = k.split(':');
        if (domainFilter === 'ALL' || domainFilter === dom) {
          allDeptKeys.add(k);
        }
      }

      const deptNameMap = new Map<number, string>(departments.map((d) => [d.id, d.name]));

      const departmentVariances = Array.from(allDeptKeys)
        .map((key) => {
          const [dom, deptIdStr] = key.split(':');
          const deptId = Number(deptIdStr) || null;
          const t = targetMap.get(key);
          const f = deptForecast.get(key) || { capex: 0, opex: 0 };
          const capexBudget = Number(t?.capex_budget) || 0;
          const opexBudget = Number(t?.opex_budget) || 0;
          const totalBudget = round2(capexBudget + opexBudget);
          const totalForecast = round2(f.capex + f.opex);
          const variance = round2(totalBudget - totalForecast);
          const utilizationPct =
            totalBudget > 0 ? round2((totalForecast / totalBudget) * 100) : totalForecast > 0 ? 100 : 0;

          return {
            id: key,
            target_id: t?.id || null,
            asset_domain: dom as 'ITAM' | 'EAM',
            department_id: deptId,
            department_name:
              t?.department_name || (deptId ? deptNameMap.get(deptId) : null) || 'Unassigned / Shared',
            site_id: t?.site_id || null,
            site_name: t?.site_name || 'All Sites',
            capex_budget: capexBudget,
            capex_forecast: f.capex,
            opex_budget: opexBudget,
            opex_forecast: f.opex,
            total_budget: totalBudget,
            total_forecast: totalForecast,
            variance,
            utilization_pct: utilizationPct,
            status:
              totalBudget === 0 && totalForecast > 0
                ? 'UNBUDGETED'
                : variance < 0
                ? 'OVER_BUDGET'
                : utilizationPct >= 88
                ? 'ON_TRACK'
                : 'UNDER_BUDGET',
            notes: t?.notes || null,
          };
        })
        .sort((a, b) => b.total_forecast - a.total_forecast);

      const approvedCapexBudget = round2(departmentVariances.reduce((s, r) => s + r.capex_budget, 0));
      const approvedOpexBudget = round2(departmentVariances.reduce((s, r) => s + r.opex_budget, 0));
      const approvedTotalBudget = round2(approvedCapexBudget + approvedOpexBudget);
      const budgetVariance = round2(approvedTotalBudget - activeRes.totals.grand_total);

      const categoryBreakdown = [
        { key: 'hw_refresh_capex', label: 'Hardware / Equipment Refresh', type: 'CAPEX', amount: activeRes.totals.hw_refresh_capex, color: '#4f46e5' },
        { key: 'new_hire_capex', label: 'New Hire Provisioning', type: 'CAPEX', amount: activeRes.totals.new_hire_capex, color: '#6366f1' },
        { key: 'custom_capex', label: 'Planned CapEx Projects', type: 'CAPEX', amount: activeRes.totals.custom_capex, color: '#10b981' },
        { key: 'cloud_iaas_opex', label: 'Cloud Infrastructure (IaaS/PaaS)', type: 'OPEX', amount: activeRes.totals.cloud_iaas_opex, color: '#0ea5e9' },
        { key: 'saas_sam_opex', label: 'Software & SaaS (SAM)', type: 'OPEX', amount: activeRes.totals.saas_sam_opex, color: '#3b82f6' },
        { key: 'wan_links_opex', label: 'ISP / WAN Connectivity', type: 'OPEX', amount: activeRes.totals.wan_links_opex, color: '#14b8a6' },
        { key: 'master_amc_opex', label: 'Master AMCs & SLAs', type: 'OPEX', amount: activeRes.totals.master_amc_opex, color: '#f59e0b' },
        { key: 'equipment_lease_opex', label: 'Leased / Rented Equipment', type: 'OPEX', amount: activeRes.totals.equipment_lease_opex, color: '#8b5cf6' },
        { key: 'eam_mro_opex', label: 'EAM MRO & Spare Parts', type: 'OPEX', amount: activeRes.totals.eam_mro_opex, color: '#ea580c' },
        { key: 'custom_opex', label: 'Planned OpEx Initiatives', type: 'OPEX', amount: activeRes.totals.custom_opex, color: '#ec4899' },
      ].filter((c) => c.amount > 0);

      refreshPipeline.sort((a, b) => {
        if (a.priority !== b.priority) return a.priority === 'OVERDUE_BACKLOG' ? -1 : 1;
        return b.replacement_cost - a.replacement_cost;
      });

      renewalCalendar.sort((a, b) => a.end_date.localeCompare(b.end_date));

      res.json({
        fiscal_year: fy.fiscalYear,
        fy_start_date: fy.startDate,
        fy_end_date: fy.endDate,
        domain: domainFilter,
        scenario: {
          itam_refresh_years: itamRefreshYears,
          eam_refresh_years: eamRefreshYears,
          escalation_pct: escalationPct,
          headcount_growth: headcountGrowth,
          new_hire_kit_cost: newHireKitCost,
        },
        summary: {
          total_forecast: activeRes.totals.grand_total,
          capex_total: activeRes.totals.capex_total,
          opex_total: activeRes.totals.opex_total,
          approved_budget_total: approvedTotalBudget,
          approved_capex_budget: approvedCapexBudget,
          approved_opex_budget: approvedOpexBudget,
          budget_variance: budgetVariance,
          savings_opportunity: domainFilter === 'EAM' ? 0 : round2(Number(reclaimRow?.savings) || 0),
          reclaim_candidate_seats: domainFilter === 'EAM' ? 0 : Number(reclaimRow?.cnt) || 0,
          refresh_assets_count: refreshPipeline.length,
          lease_return_contracts_count: renewalCalendar.filter((r) => r.action_type === 'LEASE_RETURN_RENEWAL').length,
          custom_items_count: customItems.length,
        },
        domain_rollup: {
          itam: {
            capex: resItam.totals.capex_total,
            opex: resItam.totals.opex_total,
            total: resItam.totals.grand_total,
          },
          eam: {
            capex: resEam.totals.capex_total,
            opex: resEam.totals.opex_total,
            total: resEam.totals.grand_total,
          },
        },
        guardrails: {
          excluded_leased_assets_count: excludedLeasedCount,
          excluded_leased_assets_value: excludedLeasedValue,
          master_amc_covered_assets_count: masterAmcCoveredCount,
          master_amc_ignored_legacy_cost: masterAmcIgnoredLegacyCost,
          legacy_unlinked_amc_count: legacyUnlinkedAmcCount,
          legacy_unlinked_amc_total: legacyUnlinkedAmcTotal,
        },
        finance_reconciliation: {
          owned_fleet_count: activeFin.owned_count,
          gross_acquisition_cost: activeFin.gross_cost,
          estimated_net_book_value: activeFin.est_nbv,
          annualized_depreciation: activeFin.annual_depreciation,
          capex_to_depreciation_ratio:
            activeFin.annual_depreciation > 0
              ? round2(activeRes.totals.capex_total / activeFin.annual_depreciation)
              : 0,
        },
        monthly_cashflow: activeRes.series,
        category_breakdown: categoryBreakdown,
        refresh_pipeline: refreshPipeline,
        renewal_calendar: renewalCalendar,
        department_variances: departmentVariances,
        custom_items: customItems,
      });
    } catch (err) {
      handleRouteError(res, err, 'Failed to compute budget forecast');
    }
  });

  // 2. GET /api/budget/targets — List saved department/site budget targets
  app.get('/api/budget/targets', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(
        user,
        req.query.company_id ? Number(req.query.company_id) : undefined,
        false
      );
      const fiscalYear = req.query.fiscal_year ? String(req.query.fiscal_year) : '2026-27';

      const rows = await activeDb.queryAll<any>(
        `
          SELECT bt.*, d.name AS department_name, s.name AS site_name
          FROM budget_targets bt
          LEFT JOIN departments d ON d.id = bt.department_id
          LEFT JOIN sites s ON s.id = bt.site_id
          WHERE bt.fiscal_year = ? ${companyId !== null ? 'AND bt.company_id = ?' : ''}
          ORDER BY bt.asset_domain ASC, d.name ASC
        `,
        companyId !== null ? [fiscalYear, companyId] : [fiscalYear]
      );
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to load budget targets');
    }
  });

  // 3. POST /api/budget/targets — Upsert a department/site CapEx & OpEx budget target
  app.post('/api/budget/targets', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      assertPermissionInScope(user, 'budget.targets.manage', { requiresCompanyWide: true });
      const companyId = resolveTenantCompanyId(
        user,
        req.body.company_id ? Number(req.body.company_id) : undefined,
        true
      )!;
      const fiscalYear = String(req.body.fiscal_year || '2026-27').replace(/^FY\s*/i, '').trim();
      const assetDomain = String(req.body.asset_domain || 'ITAM').toUpperCase();
      if (assetDomain !== 'ITAM' && assetDomain !== 'EAM') {
        return res.status(400).json({ error: 'asset_domain must be ITAM or EAM' });
      }
      const departmentId = req.body.department_id ? Number(req.body.department_id) : null;
      const siteId = req.body.site_id ? Number(req.body.site_id) : null;
      const costCenterId = req.body.cost_center_id ? Number(req.body.cost_center_id) : null;
      const capexBudget = Math.max(0, Number(req.body.capex_budget) || 0);
      const opexBudget = Math.max(0, Number(req.body.opex_budget) || 0);
      const notes = req.body.notes ? String(req.body.notes).trim() : null;
      const now = new Date().toISOString();

      const existing = departmentId !== null
        ? await activeDb.queryOne<{ id: number; is_locked?: number }>(
            `SELECT id, is_locked FROM budget_targets
             WHERE company_id = ? AND fiscal_year = ? AND asset_domain = ? AND department_id = ?`,
            [companyId, fiscalYear, assetDomain, departmentId]
          )
        : await activeDb.queryOne<{ id: number; is_locked?: number }>(
            `SELECT id, is_locked FROM budget_targets
             WHERE company_id = ? AND fiscal_year = ? AND asset_domain = ? AND department_id IS NULL`,
            [companyId, fiscalYear, assetDomain]
          );

      if (existing) {
        if (Number(existing.is_locked || 0) === 1) {
          return res.status(409).json({
            error: 'Budget target is locked/frozen. Unlock the target or submit a governed budget revision.',
          });
        }
        await activeDb.execute(
          `
          UPDATE budget_targets
          SET site_id = ?, cost_center_id = COALESCE(?, cost_center_id), capex_budget = ?, opex_budget = ?, notes = ?, updated_by_user_id = ?, updated_at = ?
          WHERE id = ?
          `,
          [siteId, costCenterId, capexBudget, opexBudget, notes, user.id, now, existing.id]
        );
        const updated = await activeDb.queryOne('SELECT * FROM budget_targets WHERE id = ?', [existing.id]);
        return res.json(updated);
      }

      const insertedId = await activeDb.executeInsert(
        `
          INSERT INTO budget_targets (
            company_id, fiscal_year, asset_domain, department_id, site_id, cost_center_id, is_locked,
            capex_budget, opex_budget, notes, updated_by_user_id, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
        `,
        [companyId, fiscalYear, assetDomain, departmentId, siteId, costCenterId, capexBudget, opexBudget, notes, user.id, now]
      );
      const created = await activeDb.queryOne('SELECT * FROM budget_targets WHERE id = ?', [insertedId]);
      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to save budget target');
    }
  });

  // 4. GET /api/budget/items — List custom planned forecast line items
  app.get('/api/budget/items', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(
        user,
        req.query.company_id ? Number(req.query.company_id) : undefined,
        false
      );
      const fiscalYear = req.query.fiscal_year ? String(req.query.fiscal_year).replace(/^FY\s*/i, '').trim() : '2026-27';

      const rows = await activeDb.queryAll<any>(
        `
          SELECT bi.*, d.name AS department_name, s.name AS site_name, v.name AS vendor_name
          FROM budget_forecast_items bi
          LEFT JOIN departments d ON d.id = bi.department_id
          LEFT JOIN sites s ON s.id = bi.site_id
          LEFT JOIN vendors v ON v.id = bi.vendor_id
          WHERE bi.fiscal_year = ? ${companyId !== null ? 'AND bi.company_id = ?' : ''}
          ORDER BY bi.planned_month ASC, bi.id DESC
        `,
        companyId !== null ? [fiscalYear, companyId] : [fiscalYear]
      );
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to load custom forecast items');
    }
  });

  // 5. POST /api/budget/items — Create custom planned forecast line item
  app.post('/api/budget/items', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      assertPermissionInScope(user, 'budget.items.create', { requiresCompanyWide: true });
      const companyId = resolveTenantCompanyId(
        user,
        req.body.company_id ? Number(req.body.company_id) : undefined,
        true
      )!;
      const fiscalYear = String(req.body.fiscal_year || '2026-27').replace(/^FY\s*/i, '').trim();
      const assetDomain = String(req.body.asset_domain || 'ITAM').toUpperCase();
      const expenseType = String(req.body.expense_type || 'CAPEX').toUpperCase();
      const billingCycle = String(req.body.billing_cycle || 'ONE_TIME').toUpperCase();
      const priority = String(req.body.priority || 'MEDIUM').toUpperCase();
      const approvalStatus = String(req.body.approval_status || 'PROPOSED').toUpperCase();
      const title = String(req.body.title || '').trim();
      const plannedMonth = String(req.body.planned_month || `${fiscalYear.slice(0, 4)}-04`).trim();

      if (!title) {
        return res.status(400).json({ error: 'Item title is required.' });
      }
      if (!['ITAM', 'EAM'].includes(assetDomain)) {
        return res.status(400).json({ error: 'asset_domain must be ITAM or EAM' });
      }
      if (!['CAPEX', 'OPEX'].includes(expenseType)) {
        return res.status(400).json({ error: 'expense_type must be CAPEX or OPEX' });
      }
      if (!['ONE_TIME', 'MONTHLY', 'QUARTERLY', 'ANNUAL'].includes(billingCycle)) {
        return res.status(400).json({ error: 'Invalid billing_cycle' });
      }
      if (!['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(priority)) {
        return res.status(400).json({ error: 'Invalid priority' });
      }
      if (!['DRAFT', 'PROPOSED', 'APPROVED', 'DEFERRED'].includes(approvalStatus)) {
        return res.status(400).json({ error: 'Invalid approval_status' });
      }

      const quantity = Math.max(1, Math.round(Number(req.body.quantity) || 1));
      const unitCost = Math.max(0, Number(req.body.unit_cost) || 0);
      const amount = round2(unitCost * quantity);
      const category = String(req.body.category || 'OTHER').trim().toUpperCase();
      const description = req.body.description ? String(req.body.description).trim() : null;
      const departmentId = req.body.department_id ? Number(req.body.department_id) : null;
      const siteId = req.body.site_id ? Number(req.body.site_id) : null;
      // A-05: linked records must belong to the same legal entity
      await assertReferenceInCompany(activeDb, 'departments', req.body.department_id, Number(companyId), 'department');
      await assertReferenceInCompany(activeDb, 'sites', req.body.site_id, Number(companyId), 'site');
      await assertVendorInScope(activeDb, req.body.vendor_id, Number(companyId));
      const vendorId = req.body.vendor_id ? Number(req.body.vendor_id) : null;
      const notes = req.body.notes ? String(req.body.notes).trim() : null;
      const now = new Date().toISOString();

      const insertedId = await activeDb.executeInsert(
        `
          INSERT INTO budget_forecast_items (
            company_id, fiscal_year, asset_domain, expense_type, category, title, description,
            department_id, site_id, vendor_id, billing_cycle, planned_month,
            unit_cost, quantity, amount, priority, approval_status, notes,
            created_by_user_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        [
          companyId, fiscalYear, assetDomain, expenseType, category, title, description,
          departmentId, siteId, vendorId, billingCycle, plannedMonth,
          unitCost, quantity, amount, priority, approvalStatus, notes,
          user.id, now, now,
        ]
      );

      const created = await activeDb.queryOne('SELECT * FROM budget_forecast_items WHERE id = ?', [insertedId]);
      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to create forecast item');
    }
  });

  // 6. PUT /api/budget/items/:id — Update custom planned forecast item
  app.put('/api/budget/items/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      assertPermissionInScope(user, 'budget.items.update', { requiresCompanyWide: true });
      const id = Number(req.params.id);
      const existing = await activeDb.queryOne<any>('SELECT * FROM budget_forecast_items WHERE id = ?', [id]);
      if (!existing) {
        return res.status(404).json({ error: 'Forecast item not found.' });
      }
      assertTenantAccess(user, existing.company_id, 'forecast item', { siteId: existing.site_id });

      const assetDomain = String(req.body.asset_domain || existing.asset_domain).toUpperCase();
      const expenseType = String(req.body.expense_type || existing.expense_type).toUpperCase();
      const billingCycle = String(req.body.billing_cycle || existing.billing_cycle).toUpperCase();
      const priority = String(req.body.priority || existing.priority).toUpperCase();
      const approvalStatus = String(req.body.approval_status || existing.approval_status).toUpperCase();
      const title = String(req.body.title ?? existing.title).trim();
      const plannedMonth = String(req.body.planned_month || existing.planned_month).trim();
      if (!title) {
        return res.status(400).json({ error: 'Item title is required.' });
      }

      const quantity = Math.max(1, Math.round(Number(req.body.quantity ?? existing.quantity) || 1));
      const unitCost = Math.max(0, Number(req.body.unit_cost ?? existing.unit_cost) || 0);
      const amount = round2(unitCost * quantity);
      const category = String(req.body.category || existing.category).trim().toUpperCase();
      const description = req.body.description !== undefined ? (String(req.body.description).trim() || null) : existing.description;
      // A-05: linked records must belong to the same legal entity
      if (req.body.department_id !== undefined) await assertReferenceInCompany(activeDb, 'departments', req.body.department_id, Number(existing.company_id), 'department');
      if (req.body.site_id !== undefined) await assertReferenceInCompany(activeDb, 'sites', req.body.site_id, Number(existing.company_id), 'site');
      if (req.body.vendor_id !== undefined) await assertVendorInScope(activeDb, req.body.vendor_id, Number(existing.company_id));
      const departmentId = req.body.department_id !== undefined ? (req.body.department_id ? Number(req.body.department_id) : null) : existing.department_id;
      const siteId = req.body.site_id !== undefined ? (req.body.site_id ? Number(req.body.site_id) : null) : existing.site_id;
      const vendorId = req.body.vendor_id !== undefined ? (req.body.vendor_id ? Number(req.body.vendor_id) : null) : existing.vendor_id;
      const notes = req.body.notes !== undefined ? (String(req.body.notes).trim() || null) : existing.notes;
      const now = new Date().toISOString();

      await activeDb.execute(
        `
        UPDATE budget_forecast_items
        SET asset_domain = ?, expense_type = ?, category = ?, title = ?, description = ?,
            department_id = ?, site_id = ?, vendor_id = ?, billing_cycle = ?, planned_month = ?,
            unit_cost = ?, quantity = ?, amount = ?, priority = ?, approval_status = ?,
            notes = ?, updated_at = ?
        WHERE id = ?
        `,
        [
          assetDomain, expenseType, category, title, description,
          departmentId, siteId, vendorId, billingCycle, plannedMonth,
          unitCost, quantity, amount, priority, approvalStatus,
          notes, now, id,
        ]
      );

      const updated = await activeDb.queryOne('SELECT * FROM budget_forecast_items WHERE id = ?', [id]);
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err, 'Failed to update forecast item');
    }
  });

  // 7. DELETE /api/budget/items/:id — Delete custom planned forecast item
  app.delete('/api/budget/items/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      assertPermissionInScope(user, 'budget.items.delete', { requiresCompanyWide: true });
      const id = Number(req.params.id);
      const existing = await activeDb.queryOne<any>('SELECT * FROM budget_forecast_items WHERE id = ?', [id]);
      if (!existing) {
        return res.status(404).json({ error: 'Forecast item not found.' });
      }
      assertTenantAccess(user, existing.company_id, 'forecast item', { siteId: existing.site_id });

      await activeDb.execute('DELETE FROM budget_forecast_items WHERE id = ?', [id]);
      res.json({ success: true, id });
    } catch (err) {
      handleRouteError(res, err, 'Failed to delete forecast item');
    }
  });

  // =========================================================================
  // WAVE 6G — MULTI-YEAR CAPEX PLANS, COMMITMENTS, REVISIONS & BUDGET CONTROL
  // =========================================================================
  app.get('/api/budget/capex-plans', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const rows = await listCapexPlans(activeDb, companyId, {
        assetDomain: req.query.asset_domain ? String(req.query.asset_domain).toUpperCase() : undefined,
        status: req.query.status ? String(req.query.status).toUpperCase() : undefined,
      });
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to load CAPEX plans');
    }
  });

  app.post('/api/budget/capex-plans', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      assertPermissionInScope(user, 'budget.items.create', { requiresCompanyWide: true });
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      // A-05: linked records must belong to the same legal entity
      await assertReferenceInCompany(activeDb, 'departments', req.body.department_id, Number(companyId), 'department');
      await assertReferenceInCompany(activeDb, 'cost_centers', req.body.cost_center_id, Number(companyId), 'cost centre');
      await assertReferenceInCompany(activeDb, 'sites', req.body.site_id, Number(companyId), 'site');
      const created = await createCapexPlan(activeDb, {
        companyId,
        title: String(req.body.title || ''),
        description: req.body.description ?? null,
        assetDomain: req.body.asset_domain || 'ITAM',
        departmentId: req.body.department_id ? Number(req.body.department_id) : null,
        costCenterId: req.body.cost_center_id ? Number(req.body.cost_center_id) : null,
        siteId: req.body.site_id ? Number(req.body.site_id) : null,
        startFiscalYear: String(req.body.start_fiscal_year || '2026-27'),
        horizonYears: req.body.horizon_years !== undefined ? Number(req.body.horizon_years) : 3,
        expectedRoiPct:
          req.body.expected_roi_pct !== undefined && req.body.expected_roi_pct !== ''
            ? Number(req.body.expected_roi_pct)
            : null,
        paybackMonths:
          req.body.payback_months !== undefined && req.body.payback_months !== ''
            ? Number(req.body.payback_months)
            : null,
        priority: req.body.priority || 'MEDIUM',
        allocations: Array.isArray(req.body.allocations) ? req.body.allocations : [],
        actorUserId: user.id,
      });
      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to create CAPEX plan');
    }
  });

  app.post('/api/budget/capex-plans/:id/submit', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      assertPermissionInScope(user, 'budget.items.update', { requiresCompanyWide: true });
      const planId = Number(req.params.id);
      const existing = await activeDb.queryOne<any>('SELECT company_id FROM capex_plans WHERE id = ?', [planId]);
      if (!existing) return res.status(404).json({ error: 'CAPEX plan not found.' });
      assertTenantAccess(user, existing.company_id, 'CAPEX plan', { siteId: existing.site_id });

      const result = await submitCapexPlan(activeDb, {
        companyId: Number(existing.company_id),
        planId,
        actorUserId: user.id,
      });
      res.json(result);
    } catch (err) {
      handleRouteError(res, err, 'Failed to submit CAPEX plan');
    }
  });

  app.post('/api/budget/capex-plans/:id/review', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      assertPermissionInScope(user, 'budget.targets.manage', { requiresCompanyWide: true });
      const planId = Number(req.params.id);
      const existing = await activeDb.queryOne<any>('SELECT company_id FROM capex_plans WHERE id = ?', [planId]);
      if (!existing) return res.status(404).json({ error: 'CAPEX plan not found.' });
      assertTenantAccess(user, existing.company_id, 'CAPEX plan', { siteId: existing.site_id });

      const result = await reviewCapexPlan(activeDb, {
        companyId: Number(existing.company_id),
        planId,
        decision: req.body.decision,
        notes: req.body.notes ?? null,
        actorUserId: user.id,
        overrideMakerChecker: Boolean(req.body.override_maker_checker),
        overrideReason: req.body.override_reason ?? null,
      });
      res.json(result);
    } catch (err) {
      handleRouteError(res, err, 'Failed to review CAPEX plan');
    }
  });

  app.get('/api/budget/control-summary', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const summary = await computeBudgetControlSummary(
        activeDb,
        companyId,
        req.query.fiscal_year ? String(req.query.fiscal_year) : undefined
      );
      res.json(summary);
    } catch (err) {
      handleRouteError(res, err, 'Failed to compute budget control summary');
    }
  });

  app.get('/api/budget/multi-year-rollup', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const rollup = await computeMultiYearCapexRollup(
        activeDb,
        companyId,
        req.query.start_fiscal_year ? String(req.query.start_fiscal_year) : undefined,
        req.query.horizon_years ? Number(req.query.horizon_years) : 3
      );
      res.json(rollup);
    } catch (err) {
      handleRouteError(res, err, 'Failed to compute multi-year CAPEX rollup');
    }
  });

  app.get('/api/budget/commitments', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const rows = await listBudgetCommitments(
        activeDb,
        companyId,
        req.query.fiscal_year ? String(req.query.fiscal_year) : undefined
      );
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to load budget commitments');
    }
  });

  app.get('/api/budget/revisions', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const rows = await listBudgetRevisions(
        activeDb,
        companyId,
        req.query.fiscal_year ? String(req.query.fiscal_year) : undefined
      );
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to load budget revisions');
    }
  });

  app.post('/api/budget/revisions', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      assertPermissionInScope(user, 'budget.targets.manage', { requiresCompanyWide: true });
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const result = await applyBudgetRevision(activeDb, {
        companyId,
        fiscalYear: String(req.body.fiscal_year || '2026-27'),
        revisionType: req.body.revision_type,
        sourceTargetId: req.body.source_target_id ? Number(req.body.source_target_id) : null,
        destinationTargetId: req.body.destination_target_id ? Number(req.body.destination_target_id) : null,
        expenseType: req.body.expense_type || 'CAPEX',
        amount: Number(req.body.amount),
        reason: String(req.body.reason || ''),
        actorUserId: user.id,
      });
      res.status(201).json(result);
    } catch (err) {
      handleRouteError(res, err, 'Failed to apply budget revision');
    }
  });

  app.post('/api/budget/targets/:id/lock', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      assertPermissionInScope(user, 'budget.targets.manage', { requiresCompanyWide: true });
      const targetId = Number(req.params.id);
      const existing = await activeDb.queryOne<any>('SELECT company_id FROM budget_targets WHERE id = ?', [targetId]);
      if (!existing) return res.status(404).json({ error: 'Budget target not found.' });
      assertTenantAccess(user, existing.company_id, 'budget target', { siteId: existing.site_id });

      const result = await toggleBudgetTargetLock(activeDb, {
        companyId: Number(existing.company_id),
        targetId,
        locked: Boolean(req.body.locked),
        actorUserId: user.id,
      });
      res.json(result);
    } catch (err) {
      handleRouteError(res, err, 'Failed to update budget target lock status');
    }
  });
}
