/**
 * Report Governance Service (Phase 3)
 * Clearly separates reporting deliverables into distinct domain modes:
 *   1. Formal Sign-Off Certificates (Employee Asset Clearance & Statutory Physical Verification)
 *   2. Consolidated Audit Evidence Packs (Multi-sheet .xlsx + tamper-evident SHA-256 JSON manifest)
 *   3. Persistent Scheduled Report Definitions, On-Demand Execution, Direct Downloads & Background Scheduler
 */

import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import { getActiveDb } from '../database/providerRegistry.ts';
import { isBusinessApiReady } from '../database/startupBootstrap.ts';
import { DatabaseProviderUnavailableError } from '../database/types.ts';
import { roundToMinor } from '../depreciationEngine.ts';
import {
  PRIMARY_BOOK_PROFILE_JOIN_SQL,
  loadValuationContextForAssetsAsync,
  resolveAssetValuationAsOf,
} from '../valuationService.ts';
import { appendAutoSizedExcelSheet, escapeCsv } from '../utils/exportHelpers.ts';
import {
  isRestoreInProgress,
  registerRestoreSchedulerParticipant,
} from './backupRestoreService.ts';
import {
  evaluatePermission,
  recordRbacAuditEvent,
  resolveUserAuthorizationContext,
} from '../rbac/authorizationEngine.ts';
import { isMigrationMaintenanceBarrierActive } from '../migration/enterpriseCutover.ts';

export type ReportDomainScope = 'ALL' | 'ITAM' | 'EAM';
export type ScheduledReportCategory =
  | 'RAW_EXTRACT'
  | 'EXECUTIVE_REPORT'
  | 'SIGN_OFF_PACK'
  | 'AUDIT_EVIDENCE_PACK';
export type ScheduledOutputFormat = 'CSV' | 'XLSX' | 'JSON_MANIFEST';
export type ScheduleFrequency = 'DAILY' | 'WEEKLY' | 'MONTHLY';

export const ALLOWED_REPORT_KEYS = [
  'asset_register',
  'po_summary',
  'age_cohorts',
  'location_rollup',
  'verification_compliance',
  'unified_alerts',
  'audit_evidence_pack',
] as const;

export type ScheduledReportKey = (typeof ALLOWED_REPORT_KEYS)[number];

export interface ReportCatalogMeta {
  key: ScheduledReportKey;
  label: string;
  defaultCategory: ScheduledReportCategory;
  supportedFormats: ScheduledOutputFormat[];
  description: string;
}

export const SCHEDULED_REPORT_CATALOG: ReportCatalogMeta[] = [
  {
    key: 'asset_register',
    label: 'Fixed Asset Register (FAR)',
    defaultCategory: 'RAW_EXTRACT',
    supportedFormats: ['XLSX', 'CSV'],
    description: 'Complete active asset register with live capitalization cost, accumulated depreciation, and NBV.',
  },
  {
    key: 'po_summary',
    label: 'PO-Wise Spend & Capitalization Summary',
    defaultCategory: 'EXECUTIVE_REPORT',
    supportedFormats: ['XLSX', 'CSV'],
    description: 'Grouped Purchase Order spend rollup with vendor attribution and asset counts.',
  },
  {
    key: 'age_cohorts',
    label: 'Age & Vintage Refresh Cohorts',
    defaultCategory: 'EXECUTIVE_REPORT',
    supportedFormats: ['XLSX', 'CSV'],
    description: 'Fleet distribution across <1 Yr, 1–3 Yr, 3–5 Yr, and >5 Yr replacement bands.',
  },
  {
    key: 'location_rollup',
    label: 'Facility & Location Asset Rollup',
    defaultCategory: 'EXECUTIVE_REPORT',
    supportedFormats: ['XLSX', 'CSV'],
    description: 'Site-level asset counts and capitalized values across campuses and plants.',
  },
  {
    key: 'verification_compliance',
    label: 'Physical Verification Compliance Rollup',
    defaultCategory: 'SIGN_OFF_PACK',
    supportedFormats: ['XLSX', 'CSV'],
    description: 'Statutory verification coverage, overdue inspections, and open discrepancies by site.',
  },
  {
    key: 'unified_alerts',
    label: 'Unified Alerts & SLA Governance Register',
    defaultCategory: 'EXECUTIVE_REPORT',
    supportedFormats: ['XLSX', 'CSV'],
    description: 'Active contract, warranty, AMC, lifecycle, and compliance alerts with SLA breach status.',
  },
  {
    key: 'audit_evidence_pack',
    label: 'Consolidated Audit Evidence Pack (7-Schedule Workbook)',
    defaultCategory: 'AUDIT_EVIDENCE_PACK',
    supportedFormats: ['XLSX', 'JSON_MANIFEST'],
    description: 'Full multi-sheet statutory audit workbook with per-schedule SHA-256 integrity manifest.',
  },
];

function sha256Hex(payload: unknown): string {
  const str = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function normalizeDate(input?: string | null): string {
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}/.test(input.trim())) {
    return input.trim().slice(0, 10);
  }
  return new Date().toISOString().split('T')[0];
}

function normalizeDomain(input?: string | null): ReportDomainScope {
  if (input === 'ITAM' || input === 'EAM') return input;
  return 'ALL';
}

async function getCompanyProfile(companyId: number | null) {
  const activeDb = getActiveDb();
  if (companyId !== null) {
    const row = await activeDb.queryOne<any>(
      'SELECT id, code, name, legal_name, base_currency_code FROM companies WHERE id = ?',
      [companyId]
    );
    if (row) return row;
  }
  const fallback = await activeDb.queryOne<any>(
    'SELECT id, code, name, legal_name, base_currency_code FROM companies WHERE is_active = 1 ORDER BY id ASC LIMIT 1'
  );
  return (
    fallback || {
      id: 0,
      code: 'CORP',
      name: 'Enterprise Group',
      legal_name: 'Consolidated Legal Entities',
      base_currency_code: 'INR',
    }
  );
}

// ============================================================================
// 1. SIGN-OFF CERTIFICATES (EMPLOYEE CLEARANCE & STATUTORY VERIFICATION)
// ============================================================================

export async function buildEmployeeClearanceCertificate(
  employeeId: number,
  asOfInput?: string | null,
  domainInput?: string | null
) {
  const activeDb = getActiveDb();
  const asOf = normalizeDate(asOfInput);
  const domain = normalizeDomain(domainInput);

  const employee = await activeDb.queryOne<any>(
    `
      SELECT e.*,
             c.code as company_code, c.name as company_name, c.legal_name as company_legal_name, c.base_currency_code,
             d.name as department_name,
             s.name as site_name, s.code as site_code, s.city as site_city
      FROM employees e
      JOIN companies c ON c.id = e.company_id
      LEFT JOIN departments d ON d.id = e.department_id
      LEFT JOIN sites s ON s.id = e.site_id
      WHERE e.id = ?
    `,
    [employeeId]
  );

  if (!employee) return null;

  let assetSql = `
    SELECT a.*,
           cat.name as category_name,
           s.name as site_name,
           p.book_method, p.book_wdv_rate, p.depreciable_cost, p.residual_value, p.useful_life_months,
           p.capitalization_date, p.in_service_date, p.capitalization_basis,
           p.depreciation_start_convention, p.depreciation_rounding
    FROM assets a
    JOIN asset_categories cat ON cat.id = a.category_id
    JOIN sites s ON s.id = a.site_id
    ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
    WHERE a.assigned_employee_id = ? AND a.status != 'DISPOSED'
  `;
  const params: any[] = [employeeId];
  if (domain === 'ITAM' || domain === 'EAM') {
    assetSql += ' AND a.asset_domain = ?';
    params.push(domain);
  }
  assetSql += ' ORDER BY a.asset_number ASC';

  const rawAssets = await activeDb.queryAll<any>(assetSql, params);
  const valuationCtx = await loadValuationContextForAssetsAsync(rawAssets.map((a) => Number(a.id)), activeDb);

  let totalAcquisitionCost = 0;
  let totalNetBookValue = 0;

  const items = rawAssets.map((asset) => {
    const assetProfiles =
      valuationCtx.profilesByAssetId.get(Number(asset.id)) ??
      (asset.capitalization_date && asset.useful_life_months ? [asset] : []);
    const valuation = resolveAssetValuationAsOf(asset, asOf, {
      profiles: assetProfiles,
      disposal: valuationCtx.disposalsByAssetId.get(Number(asset.id)) ?? null,
      adjustments: valuationCtx.adjustmentsByAssetId.get(Number(asset.id)) ?? [],
    });
    const acqCost = roundToMinor(Number(asset.acquisition_cost) || 0);
    const nbv = roundToMinor(Number(valuation.netBookValue) || 0);
    totalAcquisitionCost += acqCost;
    totalNetBookValue += nbv;

    return {
      id: asset.id,
      asset_number: asset.asset_number,
      asset_tag: asset.asset_tag || asset.asset_number,
      name: asset.name,
      category_name: asset.category_name,
      asset_domain: asset.asset_domain || 'ITAM',
      manufacturer: asset.manufacturer || '',
      model: asset.model || '',
      serial_number: asset.serial_number || 'N/A',
      site_name: asset.site_name,
      condition_code: asset.condition_code || 'GOOD',
      status: asset.status,
      acquisition_date: asset.acquisition_date || '',
      acquisition_cost: acqCost,
      net_book_value: nbv,
      currency_code: asset.currency_code || employee.base_currency_code || 'INR',
    };
  });

  const certificateRef = `CLR-${employee.employee_number}-${asOf.replace(/-/g, '')}${domain !== 'ALL' ? `-${domain}` : ''}`;
  const clearanceStatus = items.length === 0 ? 'CLEARED_NO_DUES' : 'PENDING_RETURN_OR_SETTLEMENT';

  const digestPayload = {
    certificateRef,
    companyId: employee.company_id,
    employeeId: employee.id,
    employeeNumber: employee.employee_number,
    asOfDate: asOf,
    domain,
    itemCount: items.length,
    totalAcquisitionCost: roundToMinor(totalAcquisitionCost),
    totalNetBookValue: roundToMinor(totalNetBookValue),
    assetNumbers: items.map((i) => i.asset_number),
  };

  return {
    documentType: 'EMPLOYEE_ASSET_CLEARANCE_CERTIFICATE',
    certificateRef,
    generatedAt: new Date().toISOString(),
    asOfDate: asOf,
    domain,
    clearanceStatus,
    sha256Digest: sha256Hex(digestPayload),
    company: {
      id: employee.company_id,
      code: employee.company_code,
      name: employee.company_name,
      legal_name: employee.company_legal_name || employee.company_name,
      currency_code: employee.base_currency_code || 'INR',
    },
    employee: {
      id: employee.id,
      employee_number: employee.employee_number,
      display_name: employee.display_name,
      email: employee.email || '',
      job_title: employee.job_title || 'Designated Custodian',
      department_name: employee.department_name || 'General Operations',
      site_name: employee.site_name || 'Primary Campus',
      employment_status: employee.employment_status,
      joined_on: employee.joined_on || '',
      left_on: employee.left_on || '',
    },
    summary: {
      totalAssetsCount: items.length,
      totalAcquisitionCost: roundToMinor(totalAcquisitionCost),
      totalNetBookValue: roundToMinor(totalNetBookValue),
    },
    assets: items,
    signatories: [
      { role: 'Custodian / Employee', label: employee.display_name, caption: 'Acknowledgement of Custody / Handover' },
      { role: 'IT / Asset Administration', label: 'Asset Custodian Officer', caption: 'Physical Inspection & Tag Verification' },
      { role: 'Finance / HR Clearance', label: 'Authorized Approver', caption: 'No-Dues / Book Value Sign-Off' },
    ],
  };
}

export async function buildStatutoryVerificationCertificate(
  scopedCompanyId: number | null,
  asOfInput?: string | null,
  domainInput?: string | null
) {
  const activeDb = getActiveDb();
  const asOf = normalizeDate(asOfInput);
  const domain = normalizeDomain(domainInput);
  const company = await getCompanyProfile(scopedCompanyId);

  const whereClauses: string[] = ["a.status != 'DISPOSED'"];
  const params: any[] = [];
  if (scopedCompanyId !== null) {
    whereClauses.push('a.company_id = ?');
    params.push(scopedCompanyId);
  }
  if (domain === 'ITAM' || domain === 'EAM') {
    whereClauses.push('a.asset_domain = ?');
    params.push(domain);
  }

  const assets = await activeDb.queryAll<any>(
    `
      SELECT a.id, a.asset_number, a.company_id, a.site_id, a.acquisition_cost, a.status,
             s.name as site_name, s.code as site_code, s.city as site_city,
             p.book_method, p.book_wdv_rate, p.depreciable_cost, p.residual_value, p.useful_life_months,
             p.capitalization_date, p.in_service_date, p.capitalization_basis,
             p.depreciation_start_convention, p.depreciation_rounding,
             (
               SELECT MAX(pv.verified_at)
               FROM physical_verifications pv
               WHERE pv.asset_id = a.id AND pv.verification_type != 'EMPLOYEE_SELF_DECLARATION'
             ) as last_verified_at,
             (
               SELECT COUNT(*)
               FROM verification_discrepancies vd
               WHERE vd.asset_id = a.id AND vd.status IN ('OPEN', 'INVESTIGATING')
             ) as open_discrepancies_count
      FROM assets a
      JOIN sites s ON s.id = a.site_id
      ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
      WHERE ${whereClauses.join(' AND ')}
    `,
    params
  );

  const valuationCtx = await loadValuationContextForAssetsAsync(assets.map((a) => Number(a.id)), activeDb);
  const asOfTime = new Date(`${asOf}T23:59:59Z`).getTime();

  let verifiedCount = 0;
  let overdueCount = 0;
  let neverVerifiedCount = 0;
  let discrepancyAssetsCount = 0;
  let totalGrossBlock = 0;
  let totalNbv = 0;
  let verifiedNbv = 0;

  const siteMap = new Map<
    number,
    {
      site_id: number;
      site_code: string;
      site_name: string;
      city: string;
      totalAssets: number;
      verifiedAssets: number;
      overdueAssets: number;
      neverVerifiedAssets: number;
      openDiscrepancies: number;
      grossBlock: number;
      netBookValue: number;
    }
  >();

  for (const asset of assets) {
    const assetProfiles =
      valuationCtx.profilesByAssetId.get(Number(asset.id)) ??
      (asset.capitalization_date && asset.useful_life_months ? [asset] : []);
    const valuation = resolveAssetValuationAsOf(asset, asOf, {
      profiles: assetProfiles,
      disposal: valuationCtx.disposalsByAssetId.get(Number(asset.id)) ?? null,
      adjustments: valuationCtx.adjustmentsByAssetId.get(Number(asset.id)) ?? [],
    });

    const cost = roundToMinor(Number(asset.acquisition_cost) || 0);
    const nbv = roundToMinor(Number(valuation.netBookValue) || 0);
    totalGrossBlock += cost;
    totalNbv += nbv;

    if (!siteMap.has(asset.site_id)) {
      siteMap.set(asset.site_id, {
        site_id: asset.site_id,
        site_code: asset.site_code,
        site_name: asset.site_name,
        city: asset.site_city || '',
        totalAssets: 0,
        verifiedAssets: 0,
        overdueAssets: 0,
        neverVerifiedAssets: 0,
        openDiscrepancies: 0,
        grossBlock: 0,
        netBookValue: 0,
      });
    }
    const siteEntry = siteMap.get(asset.site_id)!;
    siteEntry.totalAssets++;
    siteEntry.grossBlock += cost;
    siteEntry.netBookValue += nbv;

    const hasOpenDisc = Number(asset.open_discrepancies_count || 0) > 0;
    if (hasOpenDisc) {
      discrepancyAssetsCount++;
      siteEntry.openDiscrepancies += Number(asset.open_discrepancies_count || 0);
    }

    if (asset.last_verified_at) {
      const daysSince = Math.floor((asOfTime - new Date(asset.last_verified_at).getTime()) / (1000 * 60 * 60 * 24));
      if (daysSince <= 365) {
        verifiedCount++;
        verifiedNbv += nbv;
        siteEntry.verifiedAssets++;
      } else {
        overdueCount++;
        siteEntry.overdueAssets++;
      }
    } else {
      neverVerifiedCount++;
      siteEntry.neverVerifiedAssets++;
    }
  }

  const totalAssets = assets.length;
  const compliancePct = totalAssets > 0 ? Number(((verifiedCount / totalAssets) * 100).toFixed(1)) : 0;
  const verifiedNbvPct = totalNbv > 0 ? Number(((verifiedNbv / totalNbv) * 100).toFixed(1)) : 0;

  const sites = Array.from(siteMap.values())
    .map((s) => ({
      ...s,
      grossBlock: roundToMinor(s.grossBlock),
      netBookValue: roundToMinor(s.netBookValue),
      compliancePct: s.totalAssets > 0 ? Number(((s.verifiedAssets / s.totalAssets) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => a.site_name.localeCompare(b.site_name));

  const compCode = scopedCompanyId !== null ? company.code : 'ALL';
  const certificateRef = `VER-${compCode}-${asOf.replace(/-/g, '')}${domain !== 'ALL' ? `-${domain}` : ''}`;

  const digestPayload = {
    certificateRef,
    companyId: scopedCompanyId,
    asOfDate: asOf,
    domain,
    totalAssets,
    verifiedCount,
    overdueCount,
    neverVerifiedCount,
    discrepancyAssetsCount,
    totalGrossBlock: roundToMinor(totalGrossBlock),
    totalNbv: roundToMinor(totalNbv),
  };

  return {
    documentType: 'STATUTORY_PHYSICAL_VERIFICATION_CERTIFICATE',
    certificateRef,
    generatedAt: new Date().toISOString(),
    asOfDate: asOf,
    domain,
    sha256Digest: sha256Hex(digestPayload),
    company: {
      id: scopedCompanyId ?? 0,
      code: scopedCompanyId !== null ? company.code : 'CONSOLIDATED',
      name: scopedCompanyId !== null ? company.name : 'All Authorized Legal Entities',
      legal_name: scopedCompanyId !== null ? company.legal_name || company.name : 'Consolidated Enterprise Group',
      currency_code: company.base_currency_code || 'INR',
    },
    summary: {
      totalAssets,
      verifiedCount,
      overdueCount,
      neverVerifiedCount,
      discrepancyAssetsCount,
      compliancePct,
      totalGrossBlock: roundToMinor(totalGrossBlock),
      totalNetBookValue: roundToMinor(totalNbv),
      verifiedNetBookValue: roundToMinor(verifiedNbv),
      verifiedNbvPct,
    },
    sites,
    assertionText:
      'We hereby certify that the fixed asset register and physical verification records summarized above have been reconciled as of the valuation date stated herein, in accordance with internal fixed asset governance controls and applicable statutory audit requirements (including CARO / physical verification standards). Material discrepancies, if any, are formally logged and tracked to resolution.',
    signatories: [
      { role: 'Verification Lead / Asset Controller', label: 'Prepared & Verified By', caption: 'Physical Count & Tag Reconciliation' },
      { role: 'Finance Controller / CFO Office', label: 'Reviewed & Concurred By', caption: 'Fixed Asset Register & NBV Tie-Out' },
      { role: 'Internal / Statutory Auditor', label: 'Audit Observation Sign-Off', caption: 'Independent Compliance Verification' },
    ],
  };
}

// ============================================================================
// 2. CONSOLIDATED AUDIT EVIDENCE PACK (7 CANONICAL SCHEDULES + SHA-256 MANIFEST)
// ============================================================================

interface EvidenceSchedule {
  sheetName: string;
  key: string;
  title: string;
  description: string;
  rows: Record<string, any>[];
  rowCount: number;
  sha256: string;
}

async function queryAuditEvidenceSchedules(
  scopedCompanyId: number | null,
  asOf: string,
  domain: ReportDomainScope
): Promise<EvidenceSchedule[]> {
  const activeDb = getActiveDb();
  const assetWhere: string[] = ['1=1'];
  const assetParams: any[] = [];
  if (scopedCompanyId !== null) {
    assetWhere.push('a.company_id = ?');
    assetParams.push(scopedCompanyId);
  }
  if (domain === 'ITAM' || domain === 'EAM') {
    assetWhere.push('a.asset_domain = ?');
    assetParams.push(domain);
  }

  // Schedule 1: Fixed Asset Register
  const rawAssets = await activeDb.queryAll<any>(
    `
      SELECT a.*,
             c.code as company_code, c.name as company_name,
             cat.name as category_name,
             s.code as site_code, s.name as site_name,
             d.name as department_name,
             e.employee_number, e.display_name as custodian_name,
             v.name as vendor_name,
             p.book_method, p.book_wdv_rate, p.depreciable_cost, p.residual_value, p.useful_life_months,
             p.capitalization_date, p.in_service_date, p.capitalization_basis,
             p.depreciation_start_convention, p.depreciation_rounding
      FROM assets a
      JOIN companies c ON c.id = a.company_id
      JOIN asset_categories cat ON cat.id = a.category_id
      JOIN sites s ON s.id = a.site_id
      LEFT JOIN departments d ON d.id = a.department_id
      LEFT JOIN employees e ON e.id = a.assigned_employee_id
      LEFT JOIN vendors v ON v.id = a.acquisition_vendor_id
      ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
      WHERE ${assetWhere.join(' AND ')}
      ORDER BY a.asset_number ASC
    `,
    assetParams
  );

  const valCtx = await loadValuationContextForAssetsAsync(rawAssets.map((a) => Number(a.id)), activeDb);

  const farRows = rawAssets.map((a) => {
    const profiles =
      valCtx.profilesByAssetId.get(Number(a.id)) ??
      (a.capitalization_date && a.useful_life_months ? [a] : []);
    const v = resolveAssetValuationAsOf(a, asOf, {
      profiles,
      disposal: valCtx.disposalsByAssetId.get(Number(a.id)) ?? null,
      adjustments: valCtx.adjustmentsByAssetId.get(Number(a.id)) ?? [],
    });
    return {
      'Entity Code': a.company_code,
      'Asset Number': a.asset_number,
      'Asset Tag': a.asset_tag || a.asset_number,
      'Domain': a.asset_domain || 'ITAM',
      'Asset Name': a.name,
      'Category': a.category_name,
      'Status': a.status,
      'Condition': a.condition_code || 'GOOD',
      'Site Code': a.site_code,
      'Site Name': a.site_name,
      'Department': a.department_name || '',
      'Custodian': a.custodian_name || 'Unassigned',
      'Vendor': a.vendor_name || '',
      'PO Number': a.purchase_order_number || '',
      'Acquisition Date': a.acquisition_date || '',
      'Currency': a.currency_code || 'INR',
      'Acquisition Cost': roundToMinor(Number(a.acquisition_cost) || 0),
      'Accumulated Depreciation': roundToMinor(Number(v.accumulatedDepreciation) || 0),
      'Net Book Value': roundToMinor(Number(v.netBookValue) || 0),
      'Warranty End': a.warranty_end_date || '',
      'AMC End': a.amc_end_date || '',
    };
  });

  // Schedule 2: PO Spend Summary (ANSI-compliant GROUP BY without SELECT alias references)
  const poWhere = ["a.status != 'DISPOSED'", ...assetWhere.slice(1)];
  const poRowsRaw = await activeDb.queryAll<any>(
    `
      SELECT COALESCE(NULLIF(TRIM(a.purchase_order_number), ''), 'Unassigned / Opening Balance') as po_number,
             c.code as company_code,
             COALESCE(v.name, 'Direct / Unknown Vendor') as vendor_name,
             COUNT(a.id) as asset_count,
             SUM(COALESCE(a.acquisition_cost, 0)) as total_spend,
             MIN(a.acquisition_date) as earliest_date,
             MAX(a.acquisition_date) as latest_date
      FROM assets a
      JOIN companies c ON c.id = a.company_id
      LEFT JOIN vendors v ON v.id = a.acquisition_vendor_id
      WHERE ${poWhere.join(' AND ')}
      GROUP BY COALESCE(NULLIF(TRIM(a.purchase_order_number), ''), 'Unassigned / Opening Balance'),
               c.code,
               COALESCE(v.name, 'Direct / Unknown Vendor')
      ORDER BY total_spend DESC
    `,
    assetParams
  );

  const poRows = poRowsRaw.map((r) => ({
    'PO Number': r.po_number,
    'Entity Code': r.company_code,
    'Vendor': r.vendor_name,
    'Asset Count': Number(r.asset_count || 0),
    'Total PO Spend': roundToMinor(Number(r.total_spend) || 0),
    'Earliest Acquisition': r.earliest_date || '',
    'Latest Acquisition': r.latest_date || '',
  }));

  // Schedule 3: Location Rollup (full ANSI GROUP BY column list for SQL Server compatibility)
  const locRowsRaw = await activeDb.queryAll<any>(
    `
      SELECT c.code as company_code, s.code as site_code, s.name as site_name,
             COALESCE(s.city, '') as city, COALESCE(s.state_region, '') as state_region,
             COUNT(a.id) as asset_count,
             SUM(COALESCE(a.acquisition_cost, 0)) as total_cost
      FROM assets a
      JOIN companies c ON c.id = a.company_id
      JOIN sites s ON s.id = a.site_id
      WHERE ${poWhere.join(' AND ')}
      GROUP BY c.code, s.id, s.code, s.name, s.city, s.state_region
      ORDER BY total_cost DESC
    `,
    assetParams
  );

  const locRows = locRowsRaw.map((r) => ({
    'Entity Code': r.company_code,
    'Site Code': r.site_code,
    'Site Name': r.site_name,
    'City': r.city,
    'State / Region': r.state_region,
    'Active Assets': Number(r.asset_count || 0),
    'Total Acquisition Cost': roundToMinor(Number(r.total_cost) || 0),
  }));

  // Schedule 4: Verification Compliance
  const verCert = await buildStatutoryVerificationCertificate(scopedCompanyId, asOf, domain);
  const verRows = verCert.sites.map((s) => ({
    'Site Code': s.site_code,
    'Site Name': s.site_name,
    'City': s.city,
    'Active Assets': s.totalAssets,
    'Verified (<= 12M)': s.verifiedAssets,
    'Overdue (> 12M)': s.overdueAssets,
    'Never Verified': s.neverVerifiedAssets,
    'Open Discrepancies': s.openDiscrepancies,
    'Compliance %': s.compliancePct,
    'Gross Block': s.grossBlock,
    'Net Book Value': s.netBookValue,
  }));

  // Schedule 5: Open Verification Discrepancies
  const discWhere: string[] = ["vd.status IN ('OPEN', 'INVESTIGATING')"];
  const discParams: any[] = [];
  if (scopedCompanyId !== null) {
    discWhere.push('a.company_id = ?');
    discParams.push(scopedCompanyId);
  }
  if (domain === 'ITAM' || domain === 'EAM') {
    discWhere.push('a.asset_domain = ?');
    discParams.push(domain);
  }
  const discRowsRaw = await activeDb.queryAll<any>(
    `
      SELECT vd.discrepancy_number, vd.discrepancy_type, vd.severity, vd.status,
             vd.description, vd.expected_value, vd.found_value, vd.created_at,
             a.asset_number, a.name as asset_name, s.name as site_name
      FROM verification_discrepancies vd
      LEFT JOIN assets a ON a.id = vd.asset_id
      LEFT JOIN sites s ON s.id = a.site_id
      WHERE ${discWhere.join(' AND ')}
      ORDER BY vd.created_at DESC
    `,
    discParams
  );

  const discRows = discRowsRaw.map((d) => ({
    'Discrepancy #': d.discrepancy_number,
    'Type': d.discrepancy_type,
    'Severity': d.severity,
    'Status': d.status,
    'Asset Number': d.asset_number || 'Unregistered',
    'Asset Name': d.asset_name || '',
    'Site': d.site_name || '',
    'Expected': d.expected_value || '',
    'Found': d.found_value || '',
    'Description': d.description || '',
    'Logged At': d.created_at || '',
  }));

  // Schedule 6: Active Alerts & SLA
  const alertWhere: string[] = ["ar.workflow_status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'SNOOZED')"];
  const alertParams: any[] = [];
  if (scopedCompanyId !== null) {
    alertWhere.push('ar.company_id = ?');
    alertParams.push(scopedCompanyId);
  }
  if (domain === 'ITAM' || domain === 'EAM') {
    alertWhere.push("(ar.asset_domain = ? OR ar.asset_domain = 'SHARED')");
    alertParams.push(domain);
  }
  const alertRowsRaw = await activeDb.queryAll<any>(
    `
      SELECT ar.alert_key, ar.category_group, ar.alert_type, ar.severity, ar.workflow_status,
             ar.title, ar.due_date, ar.days_remaining, ar.sla_due_at, ar.escalation_level,
             u.display_name as assignee_name
      FROM alert_records ar
      LEFT JOIN users u ON u.id = ar.assigned_to_user_id
      WHERE ${alertWhere.join(' AND ')}
      ORDER BY ar.escalation_level DESC, ar.days_remaining ASC
    `,
    alertParams
  );

  const alertRows = alertRowsRaw.map((r) => ({
    'Alert Key': r.alert_key,
    'Category': r.category_group,
    'Type': r.alert_type,
    'Severity': r.severity,
    'Workflow Status': r.workflow_status,
    'Title': r.title,
    'Due Date': r.due_date || '',
    'Days Remaining': r.days_remaining,
    'SLA Due': r.sla_due_at || '',
    'Escalation Level': r.escalation_level,
    'Assignee': r.assignee_name || 'Unassigned',
  }));

  // Schedule 7: Master Contracts (AMC, Lease, WAN, Cloud, Software EA)
  const contractWhere: string[] = ['1=1'];
  const contractParams: any[] = [];
  if (scopedCompanyId !== null) {
    contractWhere.push('ct.company_id = ?');
    contractParams.push(scopedCompanyId);
  }
  if (domain === 'ITAM' || domain === 'EAM') {
    contractWhere.push("(ct.domain_scope = ? OR ct.domain_scope = 'SHARED')");
    contractParams.push(domain);
  }
  let contractRows: Record<string, any>[] = [];
  try {
    const rawContracts = await activeDb.queryAll<any>(
      `
        SELECT ct.contract_number, ct.title, ct.contract_type, ct.domain_scope, ct.status,
               ct.start_date, ct.end_date, ct.billing_cycle, ct.recurring_cost, ct.annual_value,
               ct.currency_code, ct.auto_renew, v.name as vendor_name, s.name as site_name
        FROM contracts ct
        LEFT JOIN vendors v ON v.id = ct.vendor_id
        LEFT JOIN sites s ON s.id = ct.site_id
        WHERE ${contractWhere.join(' AND ')}
        ORDER BY ct.end_date ASC
      `,
      contractParams
    );

    contractRows = rawContracts.map((c) => ({
      'Contract Number': c.contract_number,
      'Title': c.title,
      'Type': c.contract_type,
      'Domain Scope': c.domain_scope,
      'Status': c.status,
      'Vendor': c.vendor_name || '',
      'Site': c.site_name || 'All Sites',
      'Start Date': c.start_date,
      'End Date': c.end_date,
      'Billing Cycle': c.billing_cycle,
      'Currency': c.currency_code || 'INR',
      'Recurring Cost': roundToMinor(Number(c.recurring_cost) || 0),
      'Annual Value': roundToMinor(Number(c.annual_value) || 0),
      'Auto-Renew': c.auto_renew ? 'Yes' : 'No',
    }));
  } catch {
    contractRows = [];
  }

  const definitions: Array<{
    sheetName: string;
    key: string;
    title: string;
    description: string;
    rows: Record<string, any>[];
  }> = [
    {
      sheetName: '01_Fixed_Asset_Register',
      key: 'fixed_asset_register',
      title: 'Fixed Asset Register (FAR)',
      description: 'Complete asset register with live accumulated depreciation & Net Book Value as of valuation date.',
      rows: farRows,
    },
    {
      sheetName: '02_PO_Spend_Summary',
      key: 'po_spend_summary',
      title: 'Purchase Order Spend Summary',
      description: 'Grouped PO capitalization totals reconciled to active asset records.',
      rows: poRows,
    },
    {
      sheetName: '03_Location_Rollup',
      key: 'location_rollup',
      title: 'Facility & Location Rollup',
      description: 'Site-wise asset counts and gross capitalization cost.',
      rows: locRows,
    },
    {
      sheetName: '04_Verification_Compliance',
      key: 'verification_compliance',
      title: 'Physical Verification Compliance',
      description: 'Site-level 12-month verification coverage, overdue counts, and NBV tie-out.',
      rows: verRows,
    },
    {
      sheetName: '05_Open_Discrepancies',
      key: 'open_discrepancies',
      title: 'Open Verification Discrepancies',
      description: 'Active physical count exceptions requiring investigation or audit resolution.',
      rows: discRows,
    },
    {
      sheetName: '06_Active_Alerts_SLA',
      key: 'active_alerts_sla',
      title: 'Active Governance Alerts & SLA',
      description: 'Open contract, AMC/warranty, lifecycle, and compliance alerts with escalation tiers.',
      rows: alertRows,
    },
    {
      sheetName: '07_Master_Contracts',
      key: 'master_contracts',
      title: 'Master Contracts & Leases',
      description: 'Active enterprise AMC, WAN, Cloud IaaS, Lease, and Software EA commitments.',
      rows: contractRows,
    },
  ];

  return definitions.map((d) => ({
    ...d,
    rowCount: d.rows.length,
    sha256: sha256Hex(d.rows),
  }));
}

export async function buildAuditEvidencePack(
  scopedCompanyId: number | null,
  asOfInput?: string | null,
  domainInput?: string | null,
  generatedByName = 'System'
) {
  const asOf = normalizeDate(asOfInput);
  const domain = normalizeDomain(domainInput);
  const company = await getCompanyProfile(scopedCompanyId);
  const generatedAt = new Date().toISOString();
  const schedules = await queryAuditEvidenceSchedules(scopedCompanyId, asOf, domain);

  const packId = `AUD-${scopedCompanyId !== null ? company.code : 'ALL'}-${asOf.replace(/-/g, '')}${domain !== 'ALL' ? `-${domain}` : ''}`;
  const totalRecords = schedules.reduce((acc, s) => acc + s.rowCount, 0);

  const manifestCore = {
    packId,
    generatedAt,
    generatedBy: generatedByName,
    asOfDate: asOf,
    domain,
    company: {
      id: scopedCompanyId ?? 0,
      code: scopedCompanyId !== null ? company.code : 'CONSOLIDATED',
      name: scopedCompanyId !== null ? company.name : 'All Authorized Legal Entities',
      currency_code: company.base_currency_code || 'INR',
    },
    totalSchedules: schedules.length,
    totalRecords,
    schedules: schedules.map((s) => ({
      sheetName: s.sheetName,
      key: s.key,
      title: s.title,
      description: s.description,
      rowCount: s.rowCount,
      sha256: s.sha256,
    })),
  };

  const packSha256 = sha256Hex(manifestCore.schedules);

  return {
    manifest: {
      ...manifestCore,
      packSha256,
    },
    schedules,
  };
}

function appendAutoSizedSheet(wb: ExcelJS.Workbook, sheetName: string, rows: Record<string, any>[]) {
  appendAutoSizedExcelSheet(
    wb,
    sheetName,
    rows,
    'No records in scope for this schedule as of valuation date'
  );
}

export async function buildAuditEvidenceWorkbookBuffer(
  scopedCompanyId: number | null,
  asOfInput?: string | null,
  domainInput?: string | null,
  generatedByName = 'System'
) {
  const pack = await buildAuditEvidencePack(scopedCompanyId, asOfInput, domainInput, generatedByName);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'AssetPlus Enterprise Edition';
  wb.created = new Date();

  // Cover manifest sheet with tamper-evident SHA-256 checksums per schedule
  const coverRows = pack.manifest.schedules.map((s, idx) => ({
    'Schedule #': idx + 1,
    'Worksheet Name': s.sheetName,
    'Schedule Title': s.title,
    'Record Count': s.rowCount,
    'SHA-256 Digest': s.sha256,
    'Description': s.description,
  }));
  coverRows.unshift({
    'Schedule #': 0,
    'Worksheet Name': '00_Cover_Manifest',
    'Schedule Title': `Audit Pack ${pack.manifest.packId} (${pack.manifest.company.name})`,
    'Record Count': pack.manifest.totalRecords,
    'SHA-256 Digest': pack.manifest.packSha256,
    'Description': `As of ${pack.manifest.asOfDate} | Domain: ${pack.manifest.domain} | Generated by ${pack.manifest.generatedBy} at ${pack.manifest.generatedAt}`,
  });

  appendAutoSizedSheet(wb, '00_Cover_Manifest', coverRows);
  for (const s of pack.schedules) {
    appendAutoSizedSheet(wb, s.sheetName, s.rows);
  }

  const raw = await wb.xlsx.writeBuffer();
  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
  return {
    buffer,
    manifest: pack.manifest,
    filename: `${pack.manifest.packId}_Audit_Evidence_Pack.xlsx`,
  };
}

// ============================================================================
// 3. SCHEDULED REPORTS ENGINE & ON-DEMAND ARTIFACT GENERATOR
// ============================================================================

export function computeNextRunAt(
  frequency: ScheduleFrequency,
  dayOfWeek = 1,
  dayOfMonth = 1,
  timeOfDay = '08:00',
  fromDate = new Date()
): string {
  const [hStr, mStr] = (timeOfDay || '08:00').split(':');
  const hours = Math.min(23, Math.max(0, Number(hStr) || 8));
  const mins = Math.min(59, Math.max(0, Number(mStr) || 0));

  const next = new Date(fromDate.getTime());
  next.setUTCSeconds(0, 0);
  next.setUTCHours(hours, mins, 0, 0);

  if (frequency === 'DAILY') {
    if (next <= fromDate) {
      next.setUTCDate(next.getUTCDate() + 1);
    }
    return next.toISOString();
  }

  if (frequency === 'WEEKLY') {
    const targetDow = Math.min(6, Math.max(0, Number(dayOfWeek) || 1));
    let delta = (targetDow - next.getUTCDay() + 7) % 7;
    if (delta === 0 && next <= fromDate) delta = 7;
    next.setUTCDate(next.getUTCDate() + delta);
    return next.toISOString();
  }

  // MONTHLY
  const targetDom = Math.min(28, Math.max(1, Number(dayOfMonth) || 1));
  next.setUTCDate(targetDom);
  if (next <= fromDate) {
    next.setUTCMonth(next.getUTCMonth() + 1);
    next.setUTCDate(targetDom);
  }
  return next.toISOString();
}

function rowsToCsvString(rows: Record<string, any>[]): string {
  if (rows.length === 0) return 'Status\n"No records found"';
  const headers = Object.keys(rows[0]);
  const lines = [
    headers.map(escapeCsv).join(','),
    ...rows.map((row) => headers.map((h) => escapeCsv(row[h])).join(',')),
  ];
  return lines.join('\n');
}

async function rowsToXlsxBuffer(sheetName: string, rows: Record<string, any>[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'AssetPlus Enterprise Edition';
  wb.created = new Date();
  appendAutoSizedSheet(wb, sheetName, rows);
  const raw = await wb.xlsx.writeBuffer();
  return Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
}

export async function buildScheduledReportOutput(
  schedule: {
    id: number;
    company_id: number;
    name: string;
    report_key: string;
    output_format: ScheduledOutputFormat;
    asset_domain: ReportDomainScope;
  },
  asOfInput?: string | null,
  actorName = 'Scheduler'
): Promise<{
  filename: string;
  contentType: string;
  buffer: Buffer;
  rowCount: number;
  sha256: string;
  summaryText: string;
}> {
  const activeDb = getActiveDb();
  const asOf = normalizeDate(asOfInput);
  const domain = normalizeDomain(schedule.asset_domain);
  const safeBase = schedule.report_key.replace(/[^A-Za-z0-9_-]/g, '_');
  const domainTag = domain === 'ALL' ? '' : `${domain}_`;

  if (schedule.report_key === 'audit_evidence_pack') {
    if (schedule.output_format === 'JSON_MANIFEST') {
      const pack = await buildAuditEvidencePack(schedule.company_id, asOf, domain, actorName);
      const jsonStr = JSON.stringify(pack.manifest, null, 2);
      const buffer = Buffer.from(jsonStr, 'utf8');
      return {
        filename: `${pack.manifest.packId}_Manifest.json`,
        contentType: 'application/json; charset=utf-8',
        buffer,
        rowCount: pack.manifest.totalRecords,
        sha256: pack.manifest.packSha256,
        summaryText: `Audit Evidence Manifest (${pack.manifest.totalSchedules} schedules, ${pack.manifest.totalRecords} total records)`,
      };
    }
    const built = await buildAuditEvidenceWorkbookBuffer(schedule.company_id, asOf, domain, actorName);
    return {
      filename: built.filename,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: built.buffer,
      rowCount: built.manifest.totalRecords,
      sha256: built.manifest.packSha256,
      summaryText: `Multi-sheet Audit Workbook (${built.manifest.totalSchedules} schedules, ${built.manifest.totalRecords} rows)`,
    };
  }

  // Pull canonical schedule rows from the shared evidence builder or age query
  let rows: Record<string, any>[] = [];
  let sheetLabel = 'Report';

  if (schedule.report_key === 'age_cohorts') {
    sheetLabel = 'Age_Cohorts';
    const where: string[] = ["a.status != 'DISPOSED'", 'a.company_id = ?'];
    const params: any[] = [schedule.company_id];
    if (domain === 'ITAM' || domain === 'EAM') {
      where.push('a.asset_domain = ?');
      params.push(domain);
    }
    const raw = await activeDb.queryAll<any>(
      `
        SELECT a.asset_number, a.name, cat.name as category_name, s.name as site_name,
               a.acquisition_date, a.acquisition_cost, a.currency_code
        FROM assets a
        JOIN asset_categories cat ON cat.id = a.category_id
        JOIN sites s ON s.id = a.site_id
        WHERE ${where.join(' AND ')}
        ORDER BY a.acquisition_date ASC
      `,
      params
    );
    const asOfMs = new Date(`${asOf}T00:00:00Z`).getTime();
    rows = raw.map((r) => {
      const ageYrs = Math.max(0, (asOfMs - new Date(r.acquisition_date || asOf).getTime()) / (1000 * 60 * 60 * 24 * 365.25));
      const cohort = ageYrs < 1 ? '< 1 Year' : ageYrs < 3 ? '1-3 Years' : ageYrs < 5 ? '3-5 Years' : '> 5 Years';
      return {
        'Asset Number': r.asset_number,
        'Asset Name': r.name,
        'Category': r.category_name,
        'Site': r.site_name,
        'Acquisition Date': r.acquisition_date || '',
        'Age (Years)': Number(ageYrs.toFixed(1)),
        'Vintage Cohort': cohort,
        'Currency': r.currency_code || 'INR',
        'Acquisition Cost': roundToMinor(Number(r.acquisition_cost) || 0),
      };
    });
  } else {
    const schedules = await queryAuditEvidenceSchedules(schedule.company_id, asOf, domain);
    const keyMap: Record<string, string> = {
      asset_register: 'fixed_asset_register',
      po_summary: 'po_spend_summary',
      location_rollup: 'location_rollup',
      verification_compliance: 'verification_compliance',
      unified_alerts: 'active_alerts_sla',
    };
    const matched = schedules.find((s) => s.key === keyMap[schedule.report_key]);
    rows = matched ? matched.rows : [];
    sheetLabel = matched ? matched.sheetName : safeBase;
  }

  const digest = sha256Hex(rows);
  if (schedule.output_format === 'CSV') {
    const csv = '\uFEFF' + rowsToCsvString(rows);
    return {
      filename: `${domainTag}${safeBase}_${asOf}.csv`,
      contentType: 'text/csv; charset=utf-8',
      buffer: Buffer.from(csv, 'utf8'),
      rowCount: rows.length,
      sha256: digest,
      summaryText: `Generated ${rows.length} rows (${domain} scope) as CSV`,
    };
  }

  if (schedule.output_format === 'JSON_MANIFEST') {
    const payload = {
      scheduleId: schedule.id,
      name: schedule.name,
      reportKey: schedule.report_key,
      asOfDate: asOf,
      domain,
      rowCount: rows.length,
      sha256: digest,
      generatedAt: new Date().toISOString(),
    };
    return {
      filename: `${domainTag}${safeBase}_${asOf}_manifest.json`,
      contentType: 'application/json; charset=utf-8',
      buffer: Buffer.from(JSON.stringify(payload, null, 2), 'utf8'),
      rowCount: rows.length,
      sha256: digest,
      summaryText: `Generated JSON manifest for ${rows.length} rows`,
    };
  }

  return {
    filename: `${domainTag}${safeBase}_${asOf}.xlsx`,
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: await rowsToXlsxBuffer(sheetLabel, rows),
    rowCount: rows.length,
    sha256: digest,
    summaryText: `Generated ${rows.length} rows (${domain} scope) as Excel workbook`,
  };
}

const inFlightScheduledReportIds = new Set<number>();

export async function executeScheduledReport(
  scheduleId: number,
  triggerType: 'SCHEDULED' | 'MANUAL',
  triggeredByUserId: number | null = null,
  actorName = 'Background Scheduler'
) {
  if (triggerType === 'SCHEDULED') {
    if (isRestoreInProgress() || isMigrationMaintenanceBarrierActive().active) {
      return null;
    }
    if (inFlightScheduledReportIds.has(scheduleId)) {
      return null;
    }
  }

  const activeDb = getActiveDb();
  const started = Date.now();
  const nowIso = new Date().toISOString();

  if (triggerType === 'SCHEDULED') {
    const claim = await activeDb.execute(
      `UPDATE scheduled_reports
       SET last_run_status = 'RUNNING', updated_at = ?
       WHERE id = ? AND is_enabled = 1
         AND next_run_at IS NOT NULL AND next_run_at <= ?
         AND COALESCE(last_run_status, '') != 'RUNNING'`,
      [nowIso, scheduleId, nowIso]
    );
    if (claim.rowsAffected !== 1) {
      return null;
    }
  }

  const schedule = await activeDb.queryOne<any>('SELECT * FROM scheduled_reports WHERE id = ?', [scheduleId]);
  if (!schedule) return null;

  inFlightScheduledReportIds.add(scheduleId);
  try {
  let recipientsCount = 0;
  try {
    const parsed = JSON.parse(schedule.recipients_json || '[]');
    if (Array.isArray(parsed)) recipientsCount = parsed.length;
  } catch {
    recipientsCount = 0;
  }

  // Wave 2B/2E: Background scheduled report jobs MUST re-validate the creator/triggering user's
  // live Enterprise RBAC authorization for the target company before generating report output.
  const authorizingUserId = triggeredByUserId ?? (schedule.created_by_user_id ? Number(schedule.created_by_user_id) : null);
  if (authorizingUserId) {
    const ownerRow = await activeDb.queryOne<{ id: number; is_active: number }>(
      'SELECT id, is_active FROM users WHERE id = ?',
      [authorizingUserId]
    );
    const ownerAuthz = ownerRow && ownerRow.is_active ? await resolveUserAuthorizationContext(authorizingUserId, activeDb) : null;
    const permDecision = ownerAuthz
      ? evaluatePermission(ownerAuthz, {
          permission: 'reports.schedules.run',
          companyId: schedule.company_id ? Number(schedule.company_id) : null,
          allowSiteScopedWithinCompany: true,
        })
      : { allowed: false, reason: 'Schedule owner account is inactive or missing.' };

    if (!permDecision.allowed) {
      const durationMs = Math.max(1, Date.now() - started);
      await recordRbacAuditEvent(activeDb, {
        eventType: 'SCHEDULED_REPORT_RBAC_DENIED',
        actorUserId: authorizingUserId,
        companyId: schedule.company_id ? Number(schedule.company_id) : null,
        permissionCode: 'reports.schedules.run',
        decision: 'DENY',
        reason: `Scheduled report #${schedule.id} (${schedule.name}) skipped: ${permDecision.reason}`,
      });
      await activeDb.executeInsert(
        `INSERT INTO scheduled_report_runs (
          schedule_id, company_id, trigger_type, triggered_by_user_id,
          status, row_count, artifact_filename, sha256_hash, summary_text,
          recipients_count, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, 'FAILED', 0, NULL, NULL, ?, ?, ?, ?)`,
        [
          schedule.id,
          schedule.company_id,
          triggerType,
          triggeredByUserId,
          `Authorization revoked: ${permDecision.reason}`,
          recipientsCount,
          durationMs,
          nowIso,
        ]
      );
      await activeDb.execute(
        `UPDATE scheduled_reports SET last_run_at = ?, last_run_status = 'FAILED', updated_at = ? WHERE id = ?`,
        [nowIso, nowIso, schedule.id]
      );
      return null;
    }
  }

  try {
    const output = await buildScheduledReportOutput(
      {
        id: schedule.id,
        company_id: schedule.company_id,
        name: schedule.name,
        report_key: schedule.report_key,
        output_format: schedule.output_format,
        asset_domain: schedule.asset_domain,
      },
      nowIso.slice(0, 10),
      actorName
    );
    const durationMs = Math.max(1, Date.now() - started);

    const insertedRunId = await activeDb.executeInsert(
      `
        INSERT INTO scheduled_report_runs (
          schedule_id, company_id, trigger_type, triggered_by_user_id,
          status, row_count, artifact_filename, sha256_hash, summary_text,
          recipients_count, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, 'COMPLETED', ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        schedule.id,
        schedule.company_id,
        triggerType,
        triggeredByUserId,
        output.rowCount,
        output.filename,
        output.sha256,
        output.summaryText,
        recipientsCount,
        durationMs,
        nowIso,
      ]
    );

    const nextRunAt = computeNextRunAt(
      schedule.frequency,
      schedule.day_of_week,
      schedule.day_of_month,
      schedule.time_of_day,
      new Date()
    );

    await activeDb.execute(
      `
      UPDATE scheduled_reports
      SET last_run_at = ?, last_run_status = 'COMPLETED', next_run_at = ?, updated_at = ?
      WHERE id = ?
      `,
      [nowIso, nextRunAt, nowIso, schedule.id]
    );

    if (schedule.company_id) {
      void import('./automationIntegrationService.ts')
        .then(({ publishEnterpriseEvent }) =>
          publishEnterpriseEvent(activeDb, {
            companyId: Number(schedule.company_id),
            eventType: 'REPORT_SCHEDULE_COMPLETED',
            severity: 'INFO',
            title: `Scheduled Report Ready: ${schedule.name}`,
            message: `${output.summaryText} (${output.rowCount} rows, ${output.filename}, SHA-256 ${output.sha256.slice(0, 12)}…)`,
            entityType: 'SCHEDULED_REPORT',
            entityId: Number(schedule.id),
            idempotencyBaseKey: `RPT-RUN-${insertedRunId}`,
            actorUserId: triggeredByUserId,
            payload: {
              schedule_id: schedule.id,
              run_id: insertedRunId,
              filename: output.filename,
              row_count: output.rowCount,
              sha256: output.sha256,
              recipients_count: recipientsCount,
            },
          })
        )
        .catch(() => {});
    }

    return await activeDb.queryOne('SELECT * FROM scheduled_report_runs WHERE id = ?', [insertedRunId]);
  } catch (err: any) {
    const durationMs = Math.max(1, Date.now() - started);
    const insertedRunId = await activeDb.executeInsert(
      `
        INSERT INTO scheduled_report_runs (
          schedule_id, company_id, trigger_type, triggered_by_user_id,
          status, row_count, artifact_filename, sha256_hash, summary_text,
          recipients_count, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, 'FAILED', 0, NULL, NULL, ?, ?, ?, ?)
      `,
      [
        schedule.id,
        schedule.company_id,
        triggerType,
        triggeredByUserId,
        `Execution failed: ${err?.message || 'Unknown error'}`.slice(0, 300),
        recipientsCount,
        durationMs,
        nowIso,
      ]
    );

    await activeDb.execute(
      `
      UPDATE scheduled_reports
      SET last_run_at = ?, last_run_status = 'FAILED', updated_at = ?
      WHERE id = ?
      `,
      [nowIso, nowIso, schedule.id]
    );

    if (schedule.company_id) {
      void import('./automationIntegrationService.ts')
        .then(({ publishEnterpriseEvent }) =>
          publishEnterpriseEvent(activeDb, {
            companyId: Number(schedule.company_id),
            eventType: 'REPORT_SCHEDULE_FAILED',
            severity: 'WARNING',
            title: `Scheduled Report Failed: ${schedule.name}`,
            message: `Scheduled report execution failed: ${err?.message || 'Unknown error'}`,
            entityType: 'SCHEDULED_REPORT',
            entityId: Number(schedule.id),
            idempotencyBaseKey: `RPT-FAIL-${insertedRunId}`,
            actorUserId: triggeredByUserId,
            payload: { schedule_id: schedule.id, run_id: insertedRunId, error: err?.message || 'Unknown error' },
          })
        )
        .catch(() => {});
    }

    return await activeDb.queryOne('SELECT * FROM scheduled_report_runs WHERE id = ?', [insertedRunId]);
  }
  } finally {
    inFlightScheduledReportIds.delete(scheduleId);
  }
}

let schedulerIntervalHandle: ReturnType<typeof setInterval> | null = null;
let schedulerTickRunning = false;

export function startReportScheduler() {
  if (schedulerIntervalHandle) return;
  const tick = async () => {
    if (
      schedulerTickRunning ||
      !isBusinessApiReady() ||
      isRestoreInProgress() ||
      isMigrationMaintenanceBarrierActive().active
    ) {
      return;
    }
    schedulerTickRunning = true;
    try {
      const activeDb = getActiveDb();
      const nowIso = new Date().toISOString();

      // Consolidate competing report schedulers: when the unified automation scheduler is active,
      // per-company scheduled reports are dispatched authoritatively by SCHEDULED_REPORTS_DISPATCH.
      // This fallback loop only processes global (company_id IS NULL) schedules or runs when
      // the unified automation scheduler is stopped.
      const automationMod = await import('./automationIntegrationService.ts').catch(() => null);
      const automationRunning = Boolean(automationMod?.isAutomationSchedulerRunning?.());
      const dueSql = automationRunning
        ? `SELECT id
           FROM scheduled_reports
           WHERE company_id IS NULL AND is_enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
             AND COALESCE(last_run_status, '') != 'RUNNING'
           ORDER BY next_run_at ASC
           LIMIT 10`
        : `SELECT id
           FROM scheduled_reports
           WHERE is_enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
             AND COALESCE(last_run_status, '') != 'RUNNING'
           ORDER BY next_run_at ASC
           LIMIT 10`;

      const due = await activeDb.queryAll<{ id: number }>(dueSql, [nowIso]);

      for (const row of due) {
        if (isRestoreInProgress() || isMigrationMaintenanceBarrierActive().active) break;
        await executeScheduledReport(row.id, 'SCHEDULED', null, 'Automated Report Scheduler');
      }
    } catch (err) {
      if (!(err instanceof DatabaseProviderUnavailableError)) {
        console.error('[ReportScheduler] tick error:', err);
      }
    } finally {
      schedulerTickRunning = false;
    }
  };

  // Run every 60 seconds, unref'd so it never blocks graceful process shutdown
  schedulerIntervalHandle = setInterval(() => {
    void tick();
  }, 60_000);
  if (typeof schedulerIntervalHandle.unref === 'function') {
    schedulerIntervalHandle.unref();
  }
}

export function stopReportScheduler() {
  if (schedulerIntervalHandle) {
    clearInterval(schedulerIntervalHandle);
    schedulerIntervalHandle = null;
  }
}

export function isReportSchedulerRunning(): boolean {
  return Boolean(schedulerIntervalHandle);
}

registerRestoreSchedulerParticipant({
  name: 'reportGovernance',
  isRunning: () => Boolean(schedulerIntervalHandle),
  isTickInFlight: () => schedulerTickRunning,
  stop: stopReportScheduler,
  start: startReportScheduler,
});
