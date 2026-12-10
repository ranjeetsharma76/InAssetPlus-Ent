/**
 * Unified Alert Evaluation Engine, Master-vs-Asset AMC Deduplication,
 * Persistent Triage Sync, SLA Escalation & Background Scheduler
 */
import { getActiveDb } from '../database/providerRegistry.ts';
import { isBusinessApiReady } from '../database/startupBootstrap.ts';
import { DatabaseProviderUnavailableError, ITransactionContext } from '../database/types.ts';
import {
  isRestoreInProgress,
  registerRestoreSchedulerParticipant,
} from './backupRestoreService.ts';
import { isMigrationMaintenanceBarrierActive } from '../migration/enterpriseCutover.ts';
import { PRIMARY_BOOK_PROFILE_JOIN_SQL } from '../valuationService.ts';
import {
  ALERT_POLICY_THRESHOLDS,
  AlertSeverityLevel,
  evaluateAssetLifecycle,
  getSlaHoursForSeverity,
  normalizeAsOfDate,
} from '../../shared/lifecyclePolicy.ts';

export type AlertSourceType = 'ASSET' | 'CONTRACT' | 'ITAM_COMPLIANCE' | 'EAM_SAFETY';
export type AlertCategoryGroup = 'CONTRACT' | 'LIFECYCLE' | 'AMC_WARRANTY' | 'MAINTENANCE' | 'COMPLIANCE';
export type AlertWorkflowStatus = 'OPEN' | 'ACKNOWLEDGED' | 'IN_PROGRESS' | 'SNOOZED' | 'RESOLVED' | 'AUTO_RESOLVED';

export interface EvaluatedAlertCandidate {
  company_id: number;
  alert_key: string;
  source_type: AlertSourceType;
  asset_domain: 'ITAM' | 'EAM' | 'SHARED';
  asset_id: number | null;
  contract_id: number | null;
  alert_type: string;
  category_group: AlertCategoryGroup;
  severity: AlertSeverityLevel;
  title: string;
  description: string;
  metric_label: string;
  metric_value: string;
  due_date: string | null;
  days_remaining: number;
  action_type: string;
  action_label: string;
  metadata: Record<string, any>;
}

export interface EvaluationRunSummary {
  runId: number;
  triggerType: 'STARTUP' | 'SCHEDULED' | 'MANUAL';
  asOfDate: string;
  totalDetected: number;
  newAlerts: number;
  autoResolved: number;
  slaEscalated: number;
  deduplicatedAmcCount: number;
  durationMs: number;
  completedAt: string;
}

const DEFAULT_EVAL_INTERVAL_MS = Math.max(
  60_000,
  Number(process.env.ALERT_EVAL_INTERVAL_MS) || 15 * 60 * 1000
);

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let startupTimer: ReturnType<typeof setTimeout> | null = null;
let schedulerNextRunAt: string | null = null;
let lastRunCache: EvaluationRunSummary | null = null;
let evaluationInProgress = false;

function addDaysIso(dateStr: string, deltaDays: number): string {
  const d = new Date(`${dateStr.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function addHoursIso(isoNow: string, hours: number): string {
  const d = new Date(isoNow);
  d.setTime(d.getTime() + hours * 60 * 60 * 1000);
  return d.toISOString();
}

function parseDayMs(dateStr: string): number {
  return new Date(`${dateStr.slice(0, 10)}T00:00:00Z`).getTime();
}

async function getDefaultEscalationTarget(
  companyId: number,
  executor: ITransactionContext = getActiveDb()
): Promise<number | null> {
  // Prefer an active AssetManager or Administrator scoped to the company, falling back to any Global Admin
  const row = await executor.queryOne<{ id: number }>(
    `
      SELECT id FROM users
      WHERE is_active = 1
        AND role_code IN ('Administrator', 'AssetManager')
        AND (company_id = ? OR role_code = 'Administrator')
      ORDER BY
        CASE WHEN company_id = ? AND role_code = 'AssetManager' THEN 0
             WHEN company_id = ? AND role_code = 'Administrator' THEN 1
             ELSE 2 END,
        id ASC
      LIMIT 1
    `,
    [companyId, companyId, companyId]
  );
  return row ? Number(row.id) : null;
}

export async function appendAlertAuditLog(
  alertId: number,
  companyId: number,
  actorUserId: number | null,
  actorName: string,
  eventType: string,
  details: string,
  executor: ITransactionContext = getActiveDb()
) {
  await executor.execute(
    `
    INSERT INTO alert_audit_logs (alert_id, company_id, actor_user_id, actor_name, event_type, details, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
    [alertId, companyId, actorUserId, actorName, eventType, details, new Date().toISOString()]
  );
}

/**
 * Evaluates all contracts and assets in scope, deduplicates per-asset AMC signals
 * whenever an asset is governed by a Master AMC contract, syncs persistent `alert_records`,
 * auto-resolves cleared conditions, and sweeps SLA breaches & escalations.
 */
export async function evaluateAndSyncAlerts(options: {
  companyId?: number | null;
  asOfDate?: string | null;
  triggerType: 'STARTUP' | 'SCHEDULED' | 'MANUAL';
  triggeredByUserId?: number | null;
}): Promise<EvaluationRunSummary> {
  const activeDb = getActiveDb();
  const startedAt = Date.now();
  const safeAsOf = normalizeAsOfDate(options.asOfDate);
  const asOfMs = parseDayMs(safeAsOf);
  const nowIso = new Date().toISOString();
  const companyId = options.companyId ? Number(options.companyId) : null;

  const candidates: EvaluatedAlertCandidate[] = [];
  const masterAmcContractsById = new Map<number, any>();
  const suppressedCountByContractId = new Map<number, number>();
  let deduplicatedAmcCount = 0;

  // =========================================================================
  // 1. MASTER CONTRACTS (AMC, WAN_LINK, CLOUD_IAAS, LEASE, SOFTWARE_EA, SLA)
  // =========================================================================
  let contractRows: any[] = [];
  try {
    contractRows = await activeDb.queryAll<any>(
      `
        SELECT c.*,
               comp.code as company_code, comp.name as company_name, comp.base_currency_code,
               v.name as vendor_name, s.name as site_name, s.code as site_code,
               (SELECT COUNT(*) FROM assets a WHERE a.contract_id = c.id AND a.status != 'DISPOSED') as linked_assets_count
        FROM contracts c
        JOIN companies comp ON comp.id = c.company_id
        LEFT JOIN vendors v ON v.id = c.vendor_id
        LEFT JOIN sites s ON s.id = c.site_id
        WHERE c.status != 'TERMINATED'
        ${companyId ? 'AND c.company_id = ?' : ''}
      `,
      companyId ? [companyId] : []
    );
  } catch (err) {
    if (err instanceof DatabaseProviderUnavailableError) throw err;
    contractRows = [];
  }

  for (const c of contractRows) {
    if (c.contract_type === 'AMC') {
      masterAmcContractsById.set(Number(c.id), c);
    }
  }

  // =========================================================================
  // 2. ASSET-LEVEL LIFECYCLE, AMC (DEDUPLICATED), WARRANTY, PM & COMPLIANCE
  // =========================================================================
  const assetRows = await activeDb.queryAll<any>(
    `
      SELECT a.*,
             c.name as company_name, c.code as company_code, c.base_currency_code,
             cat.name as category_name, cat.code as category_code,
             cls.name as class_name, cls.default_useful_life_months as class_useful_life,
             s.name as site_name, s.code as site_code,
             d.name as department_name,
             e.id as custodian_id, e.display_name as custodian_name, e.job_title as custodian_job_title,
             v.name as vendor_name,
             amc_v.name as amc_vendor_name,
             ct.contract_number as linked_contract_number,
             ct.title as linked_contract_title,
             ct.contract_type as linked_contract_type,
             ct.status as linked_contract_status,
             p.useful_life_months as profile_useful_life,
             p.capitalization_date as profile_capitalization_date,
             hp.compliance_status as itam_compliance_status,
             hp.os_name as itam_os_name,
             hp.mdm_enrolled as itam_mdm_enrolled,
             ep.safety_compliance_status as eam_safety_status,
             ep.next_pm_due_date as eam_next_pm_due_date
      FROM assets a
      JOIN companies c ON c.id = a.company_id
      JOIN asset_categories cat ON cat.id = a.category_id
      LEFT JOIN asset_classes cls ON cls.id = a.asset_class_id
      JOIN sites s ON s.id = a.site_id
      LEFT JOIN departments d ON d.id = a.department_id
      LEFT JOIN employees e ON e.id = a.assigned_employee_id
      LEFT JOIN vendors v ON v.id = a.acquisition_vendor_id
      LEFT JOIN vendors amc_v ON amc_v.id = a.amc_vendor_id
      LEFT JOIN contracts ct ON ct.id = a.contract_id
      ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
      LEFT JOIN itam_hardware_profiles hp ON hp.asset_id = a.id
      LEFT JOIN eam_asset_profiles ep ON ep.asset_id = a.id
      WHERE a.status != 'DISPOSED'
      ${companyId ? 'AND a.company_id = ?' : ''}
    `,
    companyId ? [companyId] : []
  );

  for (const asset of assetRows) {
    const assetDomain: 'ITAM' | 'EAM' = asset.asset_domain === 'EAM' ? 'EAM' : 'ITAM';
    const linkedContractId = asset.contract_id ? Number(asset.contract_id) : null;
    const coveredByMasterAmc = Boolean(
      linkedContractId &&
        masterAmcContractsById.has(linkedContractId) &&
        asset.linked_contract_status !== 'TERMINATED'
    );

    const baseAssetMeta = {
      company_code: asset.company_code,
      company_name: asset.company_name,
      currency_code: asset.base_currency_code || 'INR',
      asset_number: asset.asset_number,
      asset_tag: asset.asset_tag || asset.asset_number,
      asset_name: asset.name,
      asset_status: asset.status,
      ownership_type: asset.ownership_type || 'OWNED',
      category_id: asset.category_id,
      category_name: asset.category_name,
      site_id: asset.site_id,
      site_name: asset.site_name,
      department_name: asset.department_name,
      custodian_id: asset.custodian_id,
      custodian_name: asset.custodian_name,
      custodian_job_title: asset.custodian_job_title,
      linked_contract_id: linkedContractId,
      linked_contract_number: asset.linked_contract_number || null,
      linked_contract_type: asset.linked_contract_type || null,
    };

    // 2A. END-OF-LIFE (EOL) via canonical shared policy (automatically excludes LEASED/RENTED)
    const lifecycle = evaluateAssetLifecycle(
      {
        acquisition_date: asset.acquisition_date,
        capitalization_date: asset.profile_capitalization_date,
        created_at: asset.created_at,
        operational_useful_life_months: asset.operational_useful_life_months,
        class_useful_life: asset.class_useful_life,
        profile_useful_life: asset.profile_useful_life,
        ownership_type: asset.ownership_type,
      },
      safeAsOf
    );

    if (lifecycle.lifecycleStatus === 'EOL_OVERDUE') {
      candidates.push({
        company_id: Number(asset.company_id),
        alert_key: `ASSET:${asset.id}:EOL_OVERDUE`,
        source_type: 'ASSET',
        asset_domain: assetDomain,
        asset_id: Number(asset.id),
        contract_id: null,
        alert_type: 'EOL_OVERDUE',
        category_group: 'LIFECYCLE',
        severity: 'CRITICAL',
        title: `${asset.name} — End-of-Life (EOL) Exceeded`,
        description: `Asset has surpassed its ${lifecycle.lifeSourceLabel} (${Math.abs(lifecycle.daysToEol)} days overdue). Decommissioning, write-off, or refresh action required.`,
        metric_label: 'Useful Life Elapsed',
        metric_value: `${lifecycle.elapsedPercent}% (${Math.abs(lifecycle.daysToEol)}d overdue)`,
        due_date: lifecycle.eolDate,
        days_remaining: lifecycle.daysToEol,
        action_type: 'DECOMMISSION',
        action_label: 'Decommission / Scrap',
        metadata: {
          ...baseAssetMeta,
          acquisition_date: lifecycle.acquisitionDate,
          useful_life_months: lifecycle.usefulLifeMonths,
          useful_life_source: lifecycle.usefulLifeSource,
          elapsed_life_months: lifecycle.elapsedMonths,
          elapsed_life_percent: lifecycle.elapsedPercent,
          eol_date: lifecycle.eolDate,
        },
      });
    } else if (lifecycle.lifecycleStatus === 'EOL_IMMINENT') {
      candidates.push({
        company_id: Number(asset.company_id),
        alert_key: `ASSET:${asset.id}:EOL_IMMINENT`,
        source_type: 'ASSET',
        asset_domain: assetDomain,
        asset_id: Number(asset.id),
        contract_id: null,
        alert_type: 'EOL_IMMINENT',
        category_group: 'LIFECYCLE',
        severity: 'WARNING',
        title: `${asset.name} — End-of-Life Imminent (${lifecycle.daysToEol}d left)`,
        description: `Asset reaches planned end-of-life on ${lifecycle.eolDate} based on its ${lifecycle.lifeSourceLabel} (${lifecycle.elapsedPercent}% elapsed). Initiate refresh planning.`,
        metric_label: 'Days to EOL',
        metric_value: `${lifecycle.daysToEol}d left (${lifecycle.elapsedPercent}% used)`,
        due_date: lifecycle.eolDate,
        days_remaining: lifecycle.daysToEol,
        action_type: 'DECOMMISSION',
        action_label: 'Plan Refresh / Decommission',
        metadata: {
          ...baseAssetMeta,
          acquisition_date: lifecycle.acquisitionDate,
          useful_life_months: lifecycle.usefulLifeMonths,
          useful_life_source: lifecycle.usefulLifeSource,
          elapsed_life_months: lifecycle.elapsedMonths,
          elapsed_life_percent: lifecycle.elapsedPercent,
          eol_date: lifecycle.eolDate,
        },
      });
    } else if (lifecycle.lifecycleStatus === 'EOL_UPCOMING') {
      candidates.push({
        company_id: Number(asset.company_id),
        alert_key: `ASSET:${asset.id}:EOL_UPCOMING`,
        source_type: 'ASSET',
        asset_domain: assetDomain,
        asset_id: Number(asset.id),
        contract_id: null,
        alert_type: 'EOL_UPCOMING',
        category_group: 'LIFECYCLE',
        severity: 'UPCOMING',
        title: `${asset.name} — Upcoming Lifecycle Review (${lifecycle.daysToEol}d)`,
        description: `Lifecycle horizon (${lifecycle.lifeSourceLabel}) is within 120 days (${lifecycle.eolDate}). Schedule equipment condition assessment.`,
        metric_label: 'Days to EOL',
        metric_value: `${lifecycle.daysToEol} Days Left`,
        due_date: lifecycle.eolDate,
        days_remaining: lifecycle.daysToEol,
        action_type: 'INSPECT',
        action_label: 'Schedule Assessment',
        metadata: {
          ...baseAssetMeta,
          acquisition_date: lifecycle.acquisitionDate,
          useful_life_months: lifecycle.usefulLifeMonths,
          useful_life_source: lifecycle.usefulLifeSource,
          elapsed_life_months: lifecycle.elapsedMonths,
          elapsed_life_percent: lifecycle.elapsedPercent,
          eol_date: lifecycle.eolDate,
        },
      });
    }

    // 2B. PER-ASSET AMC (DEDUPLICATED AGAINST MASTER AMC CONTRACTS)
    if (asset.amc_end_date) {
      const amcTime = parseDayMs(asset.amc_end_date);
      if (Number.isFinite(amcTime)) {
        const amcDays = Math.ceil((amcTime - asOfMs) / (1000 * 60 * 60 * 24));
        if (amcDays <= ALERT_POLICY_THRESHOLDS.AMC_UPCOMING_DAYS) {
          if (coveredByMasterAmc && linkedContractId) {
            // Suppress duplicate per-asset AMC alert — Master AMC contract owns the renewal alert!
            deduplicatedAmcCount += 1;
            suppressedCountByContractId.set(
              linkedContractId,
              (suppressedCountByContractId.get(linkedContractId) || 0) + 1
            );
          } else {
            const vendorText = asset.amc_vendor_name || 'Designated AMC Vendor';
            if (amcDays <= 0) {
              candidates.push({
                company_id: Number(asset.company_id),
                alert_key: `ASSET:${asset.id}:AMC_EXPIRED`,
                source_type: 'ASSET',
                asset_domain: assetDomain,
                asset_id: Number(asset.id),
                contract_id: null,
                alert_type: 'AMC_EXPIRED',
                category_group: 'AMC_WARRANTY',
                severity: 'CRITICAL',
                title: `${asset.name} — Standalone AMC Lapsed`,
                description: `Individual AMC with ${vendorText} expired ${Math.abs(amcDays)} days ago (${asset.amc_end_date}). Equipment has no active SLA coverage.`,
                metric_label: 'Lapsed By',
                metric_value: `${Math.abs(amcDays)} Days Overdue`,
                due_date: asset.amc_end_date,
                days_remaining: amcDays,
                action_type: 'RENEW_AMC',
                action_label: 'Renew AMC',
                metadata: {
                  ...baseAssetMeta,
                  amc_vendor_name: vendorText,
                  amc_end_date: asset.amc_end_date,
                  coverage_scope: 'PER_ASSET',
                },
              });
            } else if (amcDays <= ALERT_POLICY_THRESHOLDS.AMC_RENEWAL_DUE_DAYS) {
              candidates.push({
                company_id: Number(asset.company_id),
                alert_key: `ASSET:${asset.id}:AMC_RENEWAL_DUE`,
                source_type: 'ASSET',
                asset_domain: assetDomain,
                asset_id: Number(asset.id),
                contract_id: null,
                alert_type: 'AMC_RENEWAL_DUE',
                category_group: 'AMC_WARRANTY',
                severity: 'WARNING',
                title: `${asset.name} — Standalone AMC Renewal Due (${amcDays}d)`,
                description: `Service agreement with ${vendorText} ends on ${asset.amc_end_date}. Renewal quote and SLA authorization required.`,
                metric_label: 'AMC Expiry',
                metric_value: `${amcDays} Days Left`,
                due_date: asset.amc_end_date,
                days_remaining: amcDays,
                action_type: 'RENEW_AMC',
                action_label: 'Process Renewal',
                metadata: {
                  ...baseAssetMeta,
                  amc_vendor_name: vendorText,
                  amc_end_date: asset.amc_end_date,
                  coverage_scope: 'PER_ASSET',
                },
              });
            } else {
              candidates.push({
                company_id: Number(asset.company_id),
                alert_key: `ASSET:${asset.id}:AMC_UPCOMING`,
                source_type: 'ASSET',
                asset_domain: assetDomain,
                asset_id: Number(asset.id),
                contract_id: null,
                alert_type: 'AMC_UPCOMING',
                category_group: 'AMC_WARRANTY',
                severity: 'UPCOMING',
                title: `${asset.name} — Upcoming AMC Expiry (${amcDays}d)`,
                description: `Standalone AMC with ${vendorText} expires within 60 days on ${asset.amc_end_date}.`,
                metric_label: 'AMC Expiry',
                metric_value: `${amcDays} Days Left`,
                due_date: asset.amc_end_date,
                days_remaining: amcDays,
                action_type: 'RENEW_AMC',
                action_label: 'Review AMC',
                metadata: {
                  ...baseAssetMeta,
                  amc_vendor_name: vendorText,
                  amc_end_date: asset.amc_end_date,
                  coverage_scope: 'PER_ASSET',
                },
              });
            }
          }
        }
      }
    }

    // 2C. OEM WARRANTY EXPIRATION (respects Master AMC coverage so no false "no AMC" alerts!)
    if (asset.warranty_end_date) {
      const warrTime = parseDayMs(asset.warranty_end_date);
      if (Number.isFinite(warrTime)) {
        const warrDays = Math.ceil((warrTime - asOfMs) / (1000 * 60 * 60 * 24));
        const hasAnyAmc = Boolean(asset.amc_end_date || coveredByMasterAmc);
        if (warrDays <= 0 && warrDays >= -ALERT_POLICY_THRESHOLDS.WARRANTY_LAPSED_LOOKBACK_DAYS && !hasAnyAmc) {
          candidates.push({
            company_id: Number(asset.company_id),
            alert_key: `ASSET:${asset.id}:WARRANTY_LAPSED`,
            source_type: 'ASSET',
            asset_domain: assetDomain,
            asset_id: Number(asset.id),
            contract_id: null,
            alert_type: 'WARRANTY_LAPSED',
            category_group: 'AMC_WARRANTY',
            severity: 'WARNING',
            title: `${asset.name} — OEM Warranty Lapsed Without AMC`,
            description: `Manufacturer warranty expired ${Math.abs(warrDays)} days ago (${asset.warranty_end_date}) with no per-asset or Master AMC coverage.`,
            metric_label: 'Warranty Lapsed',
            metric_value: `${Math.abs(warrDays)} Days Ago`,
            due_date: asset.warranty_end_date,
            days_remaining: warrDays,
            action_type: 'RENEW_AMC',
            action_label: 'Enroll in AMC',
            metadata: {
              ...baseAssetMeta,
              warranty_end_date: asset.warranty_end_date,
            },
          });
        } else if (warrDays > 0 && warrDays <= ALERT_POLICY_THRESHOLDS.WARRANTY_EXPIRING_DAYS) {
          candidates.push({
            company_id: Number(asset.company_id),
            alert_key: `ASSET:${asset.id}:WARRANTY_EXPIRING`,
            source_type: 'ASSET',
            asset_domain: assetDomain,
            asset_id: Number(asset.id),
            contract_id: null,
            alert_type: 'WARRANTY_EXPIRING',
            category_group: 'AMC_WARRANTY',
            severity: 'WARNING',
            title: `${asset.name} — OEM Warranty Expiring (${warrDays}d)`,
            description: `Manufacturer warranty ends on ${asset.warranty_end_date}. Run diagnostics or prepare AMC transition.`,
            metric_label: 'Warranty Expiry',
            metric_value: `${warrDays} Days Left`,
            due_date: asset.warranty_end_date,
            days_remaining: warrDays,
            action_type: 'INSPECT',
            action_label: 'Run Diagnostics',
            metadata: {
              ...baseAssetMeta,
              warranty_end_date: asset.warranty_end_date,
            },
          });
        }
      }
    }

    // 2D. PREVENTIVE MAINTENANCE & EAM SAFETY COMPLIANCE
    if (asset.eam_safety_status === 'OVERDUE') {
      candidates.push({
        company_id: Number(asset.company_id),
        alert_key: `ASSET:${asset.id}:EAM_SAFETY_OVERDUE`,
        source_type: 'EAM_SAFETY',
        asset_domain: 'EAM',
        asset_id: Number(asset.id),
        contract_id: null,
        alert_type: 'EAM_SAFETY_OVERDUE',
        category_group: 'COMPLIANCE',
        severity: 'CRITICAL',
        title: `${asset.name} — Safety Certification Overdue`,
        description: `EAM safety compliance inspection is overdue for ${asset.name}. Lockout/tagout review or certification renewal required.`,
        metric_label: 'Safety Status',
        metric_value: 'OVERDUE',
        due_date: safeAsOf,
        days_remaining: 0,
        action_type: 'SERVICE',
        action_label: 'Log Safety Audit',
        metadata: {
          ...baseAssetMeta,
          safety_compliance_status: asset.eam_safety_status,
        },
      });
    }

    const isMachineryOrTool =
      asset.category_code === 'MACHINERY' ||
      asset.category_code === 'TOOLS' ||
      asset.category_code === 'VEHICLE' ||
      Boolean(asset.eam_next_pm_due_date) ||
      Boolean(asset.name && /CNC|Machin|Robot|Lathe|Compressor|Forklift|Gauge|Calibr/i.test(asset.name));

    if (isMachineryOrTool && asset.status === 'IN_USE') {
      let daysUntilNextPM: number | null = null;
      let pmDueDate: string | null = null;

      if (asset.eam_next_pm_due_date) {
        const pmMs = parseDayMs(asset.eam_next_pm_due_date);
        if (Number.isFinite(pmMs)) {
          daysUntilNextPM = Math.ceil((pmMs - asOfMs) / (1000 * 60 * 60 * 24));
          pmDueDate = asset.eam_next_pm_due_date;
        }
      } else {
        const acqMs = parseDayMs(lifecycle.acquisitionDate);
        const totalElapsedDays = Math.max(0, Math.floor((asOfMs - acqMs) / (1000 * 60 * 60 * 24)));
        const daysIntoCycle = totalElapsedDays % ALERT_POLICY_THRESHOLDS.PM_STANDARD_INTERVAL_DAYS;
        daysUntilNextPM = ALERT_POLICY_THRESHOLDS.PM_STANDARD_INTERVAL_DAYS - daysIntoCycle;
        pmDueDate = addDaysIso(safeAsOf, daysUntilNextPM);
      }

      if (daysUntilNextPM !== null && daysUntilNextPM <= ALERT_POLICY_THRESHOLDS.PM_DUE_WINDOW_DAYS) {
        candidates.push({
          company_id: Number(asset.company_id),
          alert_key: `ASSET:${asset.id}:PREVENTIVE_MAINTENANCE_DUE`,
          source_type: 'ASSET',
          asset_domain: assetDomain,
          asset_id: Number(asset.id),
          contract_id: null,
          alert_type: 'PREVENTIVE_MAINTENANCE_DUE',
          category_group: 'MAINTENANCE',
          severity: daysUntilNextPM <= ALERT_POLICY_THRESHOLDS.PM_CRITICAL_WINDOW_DAYS ? 'CRITICAL' : 'WARNING',
          title:
            daysUntilNextPM <= 0
              ? `${asset.name} — Preventive Maintenance Overdue (${Math.abs(daysUntilNextPM)}d)`
              : `${asset.name} — Preventive Maintenance Due (${daysUntilNextPM}d)`,
          description: `Scheduled servicing, calibration, and mechanical inspection due for ${asset.name}${pmDueDate ? ` (${pmDueDate})` : ''}.`,
          metric_label: daysUntilNextPM <= 0 ? 'PM Overdue' : 'PM Due In',
          metric_value: daysUntilNextPM <= 0 ? `${Math.abs(daysUntilNextPM)} Days Overdue` : `${daysUntilNextPM} Days`,
          due_date: pmDueDate,
          days_remaining: daysUntilNextPM,
          action_type: 'SERVICE',
          action_label: 'Log Service / PM',
          metadata: {
            ...baseAssetMeta,
            next_pm_due_date: pmDueDate,
          },
        });
      }
    }

    // 2E. ITAM ENDPOINT COMPLIANCE / MDM DRIFT (unified with ITAM Overview!)
    if (
      assetDomain === 'ITAM' &&
      (asset.itam_compliance_status === 'DRIFT' || asset.itam_compliance_status === 'NON_COMPLIANT')
    ) {
      const isNonCompliant = asset.itam_compliance_status === 'NON_COMPLIANT';
      candidates.push({
        company_id: Number(asset.company_id),
        alert_key: `ASSET:${asset.id}:ITAM_COMPLIANCE_DRIFT`,
        source_type: 'ITAM_COMPLIANCE',
        asset_domain: 'ITAM',
        asset_id: Number(asset.id),
        contract_id: null,
        alert_type: 'ITAM_COMPLIANCE_DRIFT',
        category_group: 'COMPLIANCE',
        severity: isNonCompliant ? 'CRITICAL' : 'WARNING',
        title: `${asset.name} — Endpoint ${isNonCompliant ? 'Non-Compliant' : 'Configuration Drift'}`,
        description: `IT endpoint ${asset.asset_number} (${asset.hostname || asset.site_name}) reported ${asset.itam_compliance_status.replace('_', ' ')} under ${asset.itam_os_name || 'managed OS'}.`,
        metric_label: 'MDM / Policy',
        metric_value: asset.itam_compliance_status.replace('_', ' '),
        due_date: safeAsOf,
        days_remaining: 0,
        action_type: 'INSPECT',
        action_label: 'Inspect Endpoint',
        metadata: {
          ...baseAssetMeta,
          hostname: asset.hostname || null,
          os_name: asset.itam_os_name || null,
          mdm_enrolled: asset.itam_mdm_enrolled,
          compliance_status: asset.itam_compliance_status,
        },
      });
    }
  }

  // =========================================================================
  // 3. EMIT MASTER CONTRACT ALERTS (with deduplicated asset counts attached!)
  // =========================================================================
  for (const c of contractRows) {
    const endMs = parseDayMs(c.end_date);
    if (!Number.isFinite(endMs)) continue;
    const daysToExpiry = Math.ceil((endMs - asOfMs) / (1000 * 60 * 60 * 24));
    const noticeDays = Math.max(0, Number(c.notice_period_days ?? 30));
    const noticeDeadlineDate = addDaysIso(c.end_date, -noticeDays);
    const noticeMs = parseDayMs(noticeDeadlineDate);
    const daysToNotice = Number.isFinite(noticeMs)
      ? Math.ceil((noticeMs - asOfMs) / (1000 * 60 * 60 * 24))
      : daysToExpiry;

    if (
      daysToExpiry > ALERT_POLICY_THRESHOLDS.CONTRACT_EXPIRING_DAYS &&
      daysToNotice > ALERT_POLICY_THRESHOLDS.CONTRACT_NOTICE_WINDOW_DAYS
    ) {
      continue;
    }

    const isLease = c.contract_type === 'LEASE';
    const isMasterAmc = c.contract_type === 'AMC';
    const suppressedAssets = suppressedCountByContractId.get(Number(c.id)) || 0;
    const linkedAssetsCount = Number(c.linked_assets_count) || 0;
    const domainScope: 'ITAM' | 'EAM' | 'SHARED' =
      c.domain_scope === 'ITAM' || c.domain_scope === 'EAM' ? c.domain_scope : 'SHARED';

    let severity: AlertSeverityLevel = 'UPCOMING';
    let alertType = 'CONTRACT_EXPIRING';
    let actionLabel = 'Plan Renewal';
    let description = `Expires in ${daysToExpiry} day(s) on ${c.end_date} (notice due ${noticeDeadlineDate}).`;

    if (isLease) {
      alertType = 'LEASE_RETURN_RENEWAL';
      actionLabel = 'Lease Return / Renewal';
      if (daysToExpiry < 0) {
        severity = 'CRITICAL';
        description = `Lease expired ${Math.abs(daysToExpiry)} day(s) ago — return or extend rented equipment immediately.`;
      } else if (daysToNotice <= ALERT_POLICY_THRESHOLDS.CONTRACT_NOTICE_URGENT_DAYS) {
        severity = 'CRITICAL';
        description =
          daysToNotice < 0
            ? `Return notice window passed (${noticeDeadlineDate}) — decide Lease Return / Renewal (${daysToExpiry}d left).`
            : `Return notice deadline in ${daysToNotice}d (${noticeDeadlineDate}) — prepare Lease Return / Renewal.`;
      } else {
        severity = 'WARNING';
        description = `Lease ends ${c.end_date} (${daysToExpiry}d) — ${noticeDays}d return notice required.`;
      }
    } else if (daysToExpiry < 0) {
      severity = 'CRITICAL';
      alertType = 'CONTRACT_EXPIRED';
      actionLabel = 'Renew Overdue Contract';
      description = `Master contract expired ${Math.abs(daysToExpiry)} day(s) ago on ${c.end_date}.`;
    } else if (daysToNotice <= ALERT_POLICY_THRESHOLDS.CONTRACT_NOTICE_URGENT_DAYS) {
      severity = daysToNotice <= ALERT_POLICY_THRESHOLDS.CONTRACT_NOTICE_CRITICAL_DAYS ? 'CRITICAL' : 'WARNING';
      alertType = 'CONTRACT_NOTICE_DUE';
      actionLabel = c.auto_renew ? 'Cancel or Confirm Auto-Renew' : 'Initiate Renewal';
      description =
        daysToNotice < 0
          ? `Notice deadline passed on ${noticeDeadlineDate} (${daysToExpiry}d until expiry).`
          : `${noticeDays}-day notice deadline in ${daysToNotice}d (${noticeDeadlineDate}).`;
    } else {
      severity = daysToExpiry <= 30 ? 'WARNING' : 'UPCOMING';
      alertType = 'CONTRACT_EXPIRING';
      actionLabel = 'Plan Renewal';
    }

    if (isMasterAmc && linkedAssetsCount > 0) {
      description += ` Covers ${linkedAssetsCount} linked asset(s)${
        suppressedAssets > 0 ? ` (${suppressedAssets} individual asset AMC alerts consolidated here)` : ''
      }.`;
    }

    candidates.push({
      company_id: Number(c.company_id),
      alert_key: `CONTRACT:${c.id}:${isLease ? 'LEASE_RETURN_RENEWAL' : 'CONTRACT_RENEWAL'}`,
      source_type: 'CONTRACT',
      asset_domain: domainScope,
      asset_id: null,
      contract_id: Number(c.id),
      alert_type: alertType,
      category_group: 'CONTRACT',
      severity,
      title: `${c.contract_number} — ${c.title}`,
      description,
      metric_label: isLease ? 'Lease Notice / End' : daysToNotice <= 15 ? 'Notice Deadline' : 'Contract Expiry',
      metric_value:
        daysToExpiry < 0
          ? `${Math.abs(daysToExpiry)}d Overdue`
          : daysToNotice <= 15
          ? daysToNotice < 0
            ? `Notice Passed (${daysToExpiry}d left)`
            : `${daysToNotice}d to Notice`
          : `${daysToExpiry}d Left`,
      due_date: c.end_date,
      days_remaining: Math.min(daysToExpiry, daysToNotice),
      action_type: 'MANAGE_CONTRACT',
      action_label: actionLabel,
      metadata: {
        company_code: c.company_code,
        company_name: c.company_name,
        currency_code: c.currency_code || c.base_currency_code || 'INR',
        contract_id: Number(c.id),
        contract_number: c.contract_number,
        contract_title: c.title,
        contract_type: c.contract_type,
        provider_name: c.provider_name || c.vendor_name || 'Vendor',
        vendor_name: c.vendor_name || null,
        site_name: c.site_name || null,
        location_number: c.location_number || null,
        bandwidth: c.bandwidth || null,
        link_role: c.link_role || null,
        billing_cycle: c.billing_cycle || 'ANNUAL',
        annual_value: Number(c.annual_value) || 0,
        end_date: c.end_date,
        notice_period_days: noticeDays,
        notice_deadline_date: noticeDeadlineDate,
        days_to_expiry: daysToExpiry,
        days_to_notice_deadline: daysToNotice,
        auto_renew: Boolean(c.auto_renew),
        linked_assets_count: linkedAssetsCount,
        suppressed_asset_amc_count: suppressedAssets,
      },
    });
  }

  // =========================================================================
  // 4. LOAD LEGACY SNOOZES FOR SEAMLESS MIGRATION
  // =========================================================================
  const legacySnoozeMap = new Map<string, { snoozed_until: string; snoozed_by_user_id: number | null }>();
  try {
    const legacyRows = await activeDb.queryAll<any>(
      'SELECT asset_id, alert_type, snoozed_until, snoozed_by_user_id FROM asset_alert_snoozes WHERE snoozed_until >= ?',
      [safeAsOf]
    );
    for (const s of legacyRows) {
      legacySnoozeMap.set(`ASSET:${s.asset_id}:${s.alert_type}`, {
        snoozed_until: s.snoozed_until,
        snoozed_by_user_id: s.snoozed_by_user_id ? Number(s.snoozed_by_user_id) : null,
      });
    }
  } catch (err) {
    if (err instanceof DatabaseProviderUnavailableError) throw err;
    // Table may not exist in minimal setups
  }

  // =========================================================================
  // 5. TRANSACTIONAL UPSERT, AUTO-RESOLVE & SLA ESCALATION SWEEP
  // =========================================================================
  const insertAlertSql = `
    INSERT INTO alert_records (
      company_id, alert_key, source_type, asset_domain, asset_id, contract_id,
      alert_type, category_group, severity, title, description,
      metric_label, metric_value, due_date, days_remaining, action_type, action_label, metadata_json,
      workflow_status, snoozed_until, sla_hours, sla_due_at, sla_breached, escalation_level,
      first_detected_at, last_evaluated_at, as_of_date, is_active_condition, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, 1, ?, ?)
  `;

  const updateAlertSql = `
    UPDATE alert_records
    SET source_type = ?,
        asset_domain = ?,
        asset_id = ?,
        contract_id = ?,
        alert_type = ?,
        category_group = ?,
        severity = ?,
        title = ?,
        description = ?,
        metric_label = ?,
        metric_value = ?,
        due_date = ?,
        days_remaining = ?,
        action_type = ?,
        action_label = ?,
        metadata_json = ?,
        workflow_status = ?,
        snoozed_until = ?,
        sla_hours = ?,
        sla_due_at = ?,
        last_evaluated_at = ?,
        as_of_date = ?,
        is_active_condition = 1,
        updated_at = ?
    WHERE id = ?
  `;

  const autoResolveSql = `
    UPDATE alert_records
    SET workflow_status = 'AUTO_RESOLVED',
        is_active_condition = 0,
        resolved_at = ?,
        resolution_note = COALESCE(resolution_note, 'Condition cleared automatically on scheduled evaluation'),
        last_evaluated_at = ?,
        updated_at = ?
    WHERE id = ?
  `;

  const escalateSql = `
    UPDATE alert_records
    SET sla_breached = 1,
        escalation_level = ?,
        escalated_at = COALESCE(escalated_at, ?),
        escalated_to_user_id = COALESCE(escalated_to_user_id, ?),
        assigned_to_user_id = COALESCE(assigned_to_user_id, ?),
        updated_at = ?
    WHERE id = ?
  `;

  const activeKeySet = new Set<string>(candidates.map((c) => c.alert_key));

  const summary = await activeDb.withTransaction(async (tx) => {
    let newAlerts = 0;
    let autoResolved = 0;
    let slaEscalated = 0;

    const existingRows = await tx.queryAll<any>(
      `SELECT * FROM alert_records ${companyId ? 'WHERE company_id = ?' : ''}`,
      companyId ? [companyId] : []
    );
    const existingByKey = new Map<string, any>();
    for (const row of existingRows) {
      existingByKey.set(row.alert_key, row);
    }

    // 5A. Upsert detected candidates
    for (const c of candidates) {
      const existing = existingByKey.get(c.alert_key);
      const slaHours = getSlaHoursForSeverity(c.severity);
      const metaStr = JSON.stringify(c.metadata);

      if (!existing) {
        const legacySnooze = legacySnoozeMap.get(c.alert_key);
        const initialStatus: AlertWorkflowStatus = legacySnooze ? 'SNOOZED' : 'OPEN';
        const slaDueAt = addHoursIso(nowIso, slaHours);
        const insertedId = await tx.executeInsert(insertAlertSql, [
          c.company_id,
          c.alert_key,
          c.source_type,
          c.asset_domain,
          c.asset_id,
          c.contract_id,
          c.alert_type,
          c.category_group,
          c.severity,
          c.title,
          c.description,
          c.metric_label,
          c.metric_value,
          c.due_date,
          c.days_remaining,
          c.action_type,
          c.action_label,
          metaStr,
          initialStatus,
          legacySnooze ? legacySnooze.snoozed_until : null,
          slaHours,
          slaDueAt,
          nowIso,
          nowIso,
          safeAsOf,
          nowIso,
          nowIso,
        ]);
        if (insertedId !== null) {
          await appendAlertAuditLog(
            Number(insertedId),
            c.company_id,
            options.triggeredByUserId ?? null,
            'Alert Policy Engine',
            'DETECTED',
            `Detected ${c.severity} ${c.alert_type} (${c.metric_value}). SLA due ${slaDueAt.slice(0, 16).replace('T', ' ')} UTC.`,
            tx
          );
        }
        newAlerts += 1;
      } else {
        let nextStatus: AlertWorkflowStatus = existing.workflow_status;
        let nextSnoozedUntil: string | null = existing.snoozed_until || null;
        let nextSlaDueAt: string = existing.sla_due_at || addHoursIso(nowIso, slaHours);

        // Wake expired snoozes automatically
        if (nextStatus === 'SNOOZED' && nextSnoozedUntil && nextSnoozedUntil < safeAsOf) {
          nextStatus = 'OPEN';
          nextSnoozedUntil = null;
          nextSlaDueAt = addHoursIso(nowIso, slaHours);
          await appendAlertAuditLog(
            Number(existing.id),
            c.company_id,
            null,
            'Alert Policy Engine',
            'UNSNOOZED',
            'Snooze window elapsed; alert returned to active OPEN queue.',
            tx
          );
        }

        // Reopen if previously AUTO_RESOLVED and condition returned
        if (nextStatus === 'AUTO_RESOLVED') {
          nextStatus = 'OPEN';
          nextSlaDueAt = addHoursIso(nowIso, slaHours);
          await appendAlertAuditLog(
            Number(existing.id),
            c.company_id,
            options.triggeredByUserId ?? null,
            'Alert Policy Engine',
            'REOPENED',
            `Condition recurred during ${options.triggerType.toLowerCase()} evaluation (${c.metric_value}).`,
            tx
          );
        }

        // Tighten SLA if severity escalated from WARNING/UPCOMING -> CRITICAL
        if (c.severity === 'CRITICAL' && existing.severity !== 'CRITICAL' && nextStatus === 'OPEN') {
          const tightenedDue = addHoursIso(nowIso, slaHours);
          if (tightenedDue < nextSlaDueAt) nextSlaDueAt = tightenedDue;
        }

        await tx.execute(updateAlertSql, [
          c.source_type,
          c.asset_domain,
          c.asset_id,
          c.contract_id,
          c.alert_type,
          c.category_group,
          c.severity,
          c.title,
          c.description,
          c.metric_label,
          c.metric_value,
          c.due_date,
          c.days_remaining,
          c.action_type,
          c.action_label,
          metaStr,
          nextStatus,
          nextSnoozedUntil,
          slaHours,
          nextSlaDueAt,
          nowIso,
          safeAsOf,
          nowIso,
          Number(existing.id),
        ]);
      }
    }

    // 5B. Auto-resolve alerts whose condition no longer holds
    for (const existing of existingRows) {
      if (!activeKeySet.has(existing.alert_key) && Number(existing.is_active_condition) === 1) {
        if (
          existing.workflow_status === 'OPEN' ||
          existing.workflow_status === 'ACKNOWLEDGED' ||
          existing.workflow_status === 'IN_PROGRESS' ||
          existing.workflow_status === 'SNOOZED'
        ) {
          await tx.execute(autoResolveSql, [nowIso, nowIso, nowIso, Number(existing.id)]);
          await appendAlertAuditLog(
            Number(existing.id),
            Number(existing.company_id),
            options.triggeredByUserId ?? null,
            'Alert Policy Engine',
            'AUTO_RESOLVED',
            'Underlying condition resolved or deduplicated under a Master Contract.',
            tx
          );
          autoResolved += 1;
        } else {
          await tx.execute(
            'UPDATE alert_records SET is_active_condition = 0, last_evaluated_at = ?, updated_at = ? WHERE id = ?',
            [nowIso, nowIso, Number(existing.id)]
          );
        }
      }
    }

    // 5C. SLA Breach & Auto-Escalation Sweep
    const overdueOpenRows = await tx.queryAll<any>(
      `
        SELECT id, company_id, severity, workflow_status, sla_due_at, sla_breached, escalation_level, assigned_to_user_id
        FROM alert_records
        WHERE is_active_condition = 1
          AND workflow_status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS')
          AND sla_due_at < ?
          ${companyId ? 'AND company_id = ?' : ''}
      `,
      companyId ? [nowIso, companyId] : [nowIso]
    );

    for (const row of overdueOpenRows) {
      const currentLevel = Number(row.escalation_level) || 0;
      const shouldEscalate = Number(row.sla_breached) === 0 || (row.severity === 'CRITICAL' && currentLevel < 1);
      if (shouldEscalate) {
        const nextLevel = Math.max(1, currentLevel);
        const escalationTarget = await getDefaultEscalationTarget(Number(row.company_id), tx);
        await tx.execute(escalateSql, [nextLevel, nowIso, escalationTarget, escalationTarget, nowIso, Number(row.id)]);
        await appendAlertAuditLog(
          Number(row.id),
          Number(row.company_id),
          null,
          'SLA Escalation Engine',
          'SLA_BREACHED',
          `SLA deadline (${String(row.sla_due_at).slice(0, 16).replace('T', ' ')} UTC) breached. Escalated to Level ${nextLevel}.`,
          tx
        );
        slaEscalated += 1;
      }
    }

    const durationMs = Date.now() - startedAt;
    const runId = await tx.executeInsert(
      `
        INSERT INTO alert_evaluation_runs (
          company_id, trigger_type, triggered_by_user_id, as_of_date,
          total_detected, new_alerts, auto_resolved, sla_escalated, deduplicated_amc_count,
          duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        companyId,
        options.triggerType,
        options.triggeredByUserId ?? null,
        safeAsOf,
        candidates.length,
        newAlerts,
        autoResolved,
        slaEscalated,
        deduplicatedAmcCount,
        durationMs,
        nowIso,
      ]
    );

    return {
      runId: Number(runId ?? 0),
      triggerType: options.triggerType,
      asOfDate: safeAsOf,
      totalDetected: candidates.length,
      newAlerts,
      autoResolved,
      slaEscalated,
      deduplicatedAmcCount,
      durationMs,
      completedAt: nowIso,
    };
  });

  lastRunCache = summary;
  return summary;
}

/**
 * Ensures alerts have been evaluated at least once for the requested `as_of_date`
 * or when the persistent store is empty (fast path avoids re-evaluating on every page turn).
 */
export async function ensureAlertsEvaluatedForDate(companyId: number | null, asOfDate: string) {
  const activeDb = getActiveDb();
  const safeAsOf = normalizeAsOfDate(asOfDate);
  const existingCountRow = await activeDb.queryOne<{ c: number; last_as_of: string | null; last_eval: string | null }>(
    `SELECT COUNT(*) as c, MAX(as_of_date) as last_as_of, MAX(last_evaluated_at) as last_eval
     FROM alert_records ${companyId ? 'WHERE company_id = ?' : ''}`,
    companyId ? [companyId] : []
  );

  const staleMs = 5 * 60 * 1000; // Re-sync if >5 minutes old or different as_of_date
  const lastEvalMs = existingCountRow?.last_eval ? new Date(existingCountRow.last_eval).getTime() : 0;
  const needsEval =
    !existingCountRow ||
    Number(existingCountRow.c) === 0 ||
    existingCountRow.last_as_of !== safeAsOf ||
    Date.now() - lastEvalMs > staleMs;

  if (needsEval && !evaluationInProgress) {
    evaluationInProgress = true;
    try {
      await evaluateAndSyncAlerts({
        companyId,
        asOfDate: safeAsOf,
        triggerType: 'SCHEDULED',
      });
    } finally {
      evaluationInProgress = false;
    }
  }
}

export function startAlertScheduler() {
  if (schedulerTimer) return;

  const scheduleNextTimestamp = () => {
    schedulerNextRunAt = new Date(Date.now() + DEFAULT_EVAL_INTERVAL_MS).toISOString();
  };

  // Run an initial non-blocking startup evaluation 3 seconds after boot
  startupTimer = setTimeout(() => {
    void (async () => {
      if (
        evaluationInProgress ||
        !isBusinessApiReady() ||
        isRestoreInProgress() ||
        isMigrationMaintenanceBarrierActive().active
      ) {
        return;
      }
      evaluationInProgress = true;
      try {
        const result = await evaluateAndSyncAlerts({
          companyId: null,
          asOfDate: normalizeAsOfDate(),
          triggerType: 'STARTUP',
        });
        console.log(
          `[AlertScheduler] Startup evaluation complete: ${result.totalDetected} active alerts (${result.deduplicatedAmcCount} AMC deduplicated, ${result.slaEscalated} SLA escalated) in ${result.durationMs}ms`
        );
      } catch (err) {
        if (!(err instanceof DatabaseProviderUnavailableError)) {
          console.error('[AlertScheduler] Startup evaluation error:', err);
        }
      } finally {
        evaluationInProgress = false;
        scheduleNextTimestamp();
      }
    })();
  }, 3000);
  startupTimer.unref?.();

  scheduleNextTimestamp();
  schedulerTimer = setInterval(() => {
    void (async () => {
      if (
        evaluationInProgress ||
        !isBusinessApiReady() ||
        isRestoreInProgress() ||
        isMigrationMaintenanceBarrierActive().active
      ) {
        return;
      }
      evaluationInProgress = true;
      try {
        await evaluateAndSyncAlerts({
          companyId: null,
          asOfDate: normalizeAsOfDate(),
          triggerType: 'SCHEDULED',
        });
      } catch (err) {
        if (!(err instanceof DatabaseProviderUnavailableError)) {
          console.error('[AlertScheduler] Scheduled evaluation error:', err);
        }
      } finally {
        evaluationInProgress = false;
        scheduleNextTimestamp();
      }
    })();
  }, DEFAULT_EVAL_INTERVAL_MS);
  schedulerTimer.unref?.();
}

export function stopAlertScheduler() {
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
  schedulerNextRunAt = null;
}

export function isAlertSchedulerRunning(): boolean {
  return Boolean(schedulerTimer);
}

registerRestoreSchedulerParticipant({
  name: 'alertEngine',
  isRunning: () => Boolean(schedulerTimer),
  isTickInFlight: () => evaluationInProgress,
  stop: stopAlertScheduler,
  start: startAlertScheduler,
});

export async function getAlertSchedulerStatus(companyId?: number | null) {
  const activeDb = getActiveDb();
  let latestRun: any = null;
  let recentRuns: any[] = [];
  try {
    recentRuns = await activeDb.queryAll<any>(
      `
        SELECT r.*, u.display_name as triggered_by_name
        FROM alert_evaluation_runs r
        LEFT JOIN users u ON u.id = r.triggered_by_user_id
        ${companyId ? 'WHERE r.company_id IS NULL OR r.company_id = ?' : ''}
        ORDER BY r.id DESC
        LIMIT 8
      `,
      companyId ? [companyId] : []
    );
    latestRun = recentRuns[0] || null;
  } catch (err) {
    if (err instanceof DatabaseProviderUnavailableError) throw err;
    recentRuns = [];
  }

  return {
    enabled: Boolean(schedulerTimer),
    intervalMinutes: Math.round(DEFAULT_EVAL_INTERVAL_MS / 60_000),
    nextRunAt: schedulerNextRunAt,
    lastRun: latestRun || lastRunCache,
    recentRuns,
  };
}
