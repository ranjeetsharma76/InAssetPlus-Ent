// Shared helpers for setupVerificationRoutes (moved unchanged from verificationRoutes.ts; audit A-14).

import { Express, Request, Response } from 'express';
import { getActiveDb } from '../database/providerRegistry.ts';
import { dateDiffDays } from '../database/dialectSql.ts';
import { ITransactionContext } from '../database/types.ts';
import {
  AuthenticatedUser,
  assertTenantAccess,
  handleRouteError,
  hasAnyAppAccess,
  resolveTenantCompanyId,
} from '../authHelpers.ts';
import {
  parseSpreadsheetInput,
  evaluateAssetImportRows,
} from '../assetImportService.ts';
import {
  escapeCsv,
  sendCsvFile,
  sendExcelWorkbook,
} from '../utils/exportHelpers.ts';
import { roundToMinor } from '../depreciationEngine.ts';
import { loadValuationContextForAssetsAsync, resolveAssetValuationAsOf } from '../valuationService.ts';
import {
  assertPermissionInScope,
  hasPermissionInScope,
} from '../rbac/authorizationEngine.ts';
import { isGlobalAdmin } from '../authHelpers.ts';
import {
  closeVerificationCampaignWithSignoff,
  executeBatchVerificationScans,
  listFoundUnrecordedAssets,
  recordFoundUnrecordedAsset,
  resolveFoundUnrecordedAsset,
} from '../services/procurementContractVerificationService.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import { isCategoryAllowedInDomain } from '../../shared/assetDomainPolicy.ts';
import { queryListPage, readListPage } from '../utils/listPaging.ts';

// Helper for current authenticated user
export const getUser = (req: Request): AuthenticatedUser | null => {
  return req.user || null;
};

export const ALLOWED_VERIFICATION_TYPES = new Set([
  'QR_SCAN',
  'BARCODE_SCAN',
  'MANUAL_AUDIT',
  'RFID_SCAN',
  'GPS_CHECK',
  'EMPLOYEE_SELF_DECLARATION',
]);

export const ALLOWED_CONDITIONS = new Set(['EXCELLENT', 'GOOD', 'FAIR', 'POOR', 'DAMAGED']);

export const ALLOWED_RESOLUTION_TYPES = new Set([
  'RECONCILED_RECORD_UPDATED',
  'FOUND_AND_CONFIRMED',
  'REPAIR_INITIATED',
  'DISPOSAL_WRITEOFF',
  'FALSE_ALARM',
]);

export async function recalculateCampaignCounts(tx: ITransactionContext, campaignId: number, nowIso: string) {
  const verifiedRow = await tx.queryOne<{ count: number }>(
    "SELECT COUNT(*) as count FROM verification_campaign_assets WHERE campaign_id = ? AND status = 'VERIFIED'",
    [campaignId]
  );
  const discRow = await tx.queryOne<{ count: number }>(
    "SELECT COUNT(*) as count FROM verification_campaign_assets WHERE campaign_id = ? AND status = 'DISCREPANCY'",
    [campaignId]
  );
  const verifiedCount = Number(verifiedRow?.count ?? 0);
  const discCount = Number(discRow?.count ?? 0);
  await tx.execute(
    'UPDATE verification_campaigns SET verified_count = ?, discrepancies_count = ?, updated_at = ? WHERE id = ?',
    [verifiedCount, discCount, nowIso, campaignId]
  );
}

export const requireAuthMiddleware = (req: Request, res: Response, next: any) => {
  const user = req.user!;
  if (!user) {
    if ((req as any).maintenanceBlocked) {
      return res.status(403).json({ error: 'Emergency Maintenance Lockout is active. Non-administrator access is temporarily restricted.' });
    }
    return res.status(401).json({ error: 'Authentication required. Please log in.' });
  }
  next();
};

// Dedicated Employee Self-Service: My Assigned Assets (strictly scoped to authenticated user's employee_id)
export async function loadMyAssignedAssetsPayload(currentUser: AuthenticatedUser) {
  const activeDb = getActiveDb();
  const empId = currentUser.employee_id ? Number(currentUser.employee_id) : null;
  if (!empId) {
    return {
      linked: false,
      employee: null,
      assets: [],
      custodyHistory: [],
      summary: {
        totalAssigned: 0,
        verifiedCount: 0,
        pendingVerificationCount: 0,
        openIssuesCount: 0,
        activeCoverageCount: 0,
        unacknowledgedCount: 0,
        itamCount: 0,
        eamCount: 0,
      },
    };
  }

  const employee = await activeDb.queryOne<any>(
    `SELECT e.id, e.company_id, e.employee_number, e.display_name, e.email,
            e.employment_status, e.department_id, e.site_id,
            c.name as company_name, c.code as company_code,
            d.name as department_name, s.name as site_name, s.code as site_code
     FROM employees e
     JOIN companies c ON c.id = e.company_id
     LEFT JOIN departments d ON d.id = e.department_id
     LEFT JOIN sites s ON s.id = e.site_id
     WHERE e.id = ?`,
    [empId]
  );

  if (!employee) {
    return {
      linked: false,
      employee: null,
      assets: [],
      custodyHistory: [],
      summary: {
        totalAssigned: 0,
        verifiedCount: 0,
        pendingVerificationCount: 0,
        openIssuesCount: 0,
        activeCoverageCount: 0,
        unacknowledgedCount: 0,
        itamCount: 0,
        eamCount: 0,
      },
    };
  }

  const isGlobal = isGlobalAdmin(currentUser);
  const scopedCid = isGlobal ? null : resolveTenantCompanyId(currentUser, undefined, false);
  const companyFilter = scopedCid !== null ? ' AND a.company_id = ?' : '';
  const assetParams: any[] =
    scopedCid !== null
      ? [empId, empId, scopedCid]
      : [empId, empId];

  const rawAssets = await activeDb.queryAll<any>(
    `SELECT a.id, a.company_id, a.asset_number, a.asset_tag, a.name, a.description,
            a.category_id, a.serial_number, a.manufacturer, a.model, a.hostname,
            a.site_id, a.department_id, a.assigned_employee_id, a.acquisition_date,
            a.status, a.condition_code, a.asset_domain, a.asset_sub_type,
            a.warranty_start_date, a.warranty_end_date, a.amc_start_date, a.amc_end_date,
            a.current_location_text, a.notes,
            cat.name as category_name, cat.code as category_code,
            s.name as site_name, s.code as site_code,
            d.name as department_name,
            lce.id as latest_custody_event_id,
            lce.effective_at as handover_date,
            lce.acknowledged_at as acknowledged_at,
            lv.id as last_ver_id,
            lv.verified_at as last_ver_at,
            lv.condition_verified as last_ver_condition,
            lv.verification_type as last_ver_type,
            lv.outcome as last_ver_outcome,
            (
              SELECT COUNT(*)
              FROM verification_discrepancies vd
              WHERE vd.asset_id = a.id AND vd.status IN ('OPEN', 'INVESTIGATING')
            ) as open_discrepancies_count
     FROM assets a
     JOIN asset_categories cat ON cat.id = a.category_id
     LEFT JOIN sites s ON s.id = a.site_id
     LEFT JOIN departments d ON d.id = a.department_id
     LEFT JOIN (
       SELECT ce.asset_id, ce.id, ce.effective_at, ce.acknowledged_at,
              ROW_NUMBER() OVER (PARTITION BY ce.asset_id ORDER BY ce.effective_at DESC, ce.id DESC) AS rn
       FROM asset_custody_events ce
       WHERE ce.to_employee_id = ?
     ) lce ON lce.asset_id = a.id AND lce.rn = 1
     LEFT JOIN (
       SELECT pv.asset_id, pv.id, pv.verified_at, pv.condition_verified, pv.verification_type, pv.outcome,
              ROW_NUMBER() OVER (PARTITION BY pv.asset_id ORDER BY pv.verified_at DESC, pv.id DESC) AS rn
       FROM physical_verifications pv
     ) lv ON lv.asset_id = a.id AND lv.rn = 1
     WHERE a.assigned_employee_id = ? AND a.status != 'DISPOSED'${companyFilter}
     ORDER BY a.asset_number ASC`,
    assetParams
  );

  const nowMs = Date.now();
  const calcDaysRemaining = (dateStr?: string | null): number | null => {
    if (!dateStr) return null;
    const ms = new Date(dateStr).getTime();
    if (Number.isNaN(ms)) return null;
    return Math.ceil((ms - nowMs) / 86400000);
  };

  const assets = rawAssets.map((row) => {
    const {
      last_ver_id,
      last_ver_at,
      last_ver_condition,
      last_ver_type,
      last_ver_outcome,
      ...cleanRow
    } = row;
    const lastVerification = last_ver_id
      ? {
          id: last_ver_id,
          verified_at: last_ver_at,
          condition: last_ver_condition,
          type: last_ver_type,
          outcome: last_ver_outcome,
        }
      : null;
    const warrantyDaysRemaining = calcDaysRemaining(row.warranty_end_date);
    const amcDaysRemaining = calcDaysRemaining(row.amc_end_date);
    const hasActiveCoverage =
      (warrantyDaysRemaining !== null && warrantyDaysRemaining >= 0) ||
      (amcDaysRemaining !== null && amcDaysRemaining >= 0);

    let verificationState: 'VERIFIED' | 'ISSUE_OPEN' | 'PENDING' = 'PENDING';
    if (Number(row.open_discrepancies_count || 0) > 0) {
      verificationState = 'ISSUE_OPEN';
    } else if (lastVerification && lastVerification.outcome === 'MATCHED') {
      verificationState = 'VERIFIED';
    }

    return {
      ...cleanRow,
      open_discrepancies_count: Number(row.open_discrepancies_count || 0),
      warranty_days_remaining: warrantyDaysRemaining,
      amc_days_remaining: amcDaysRemaining,
      has_active_coverage: hasActiveCoverage,
      last_verification: lastVerification,
      verification_state: verificationState,
    };
  });

  const historyParams: any[] =
    scopedCid !== null
      ? [empId, empId, scopedCid]
      : [empId, empId];

  const custodyHistory = await activeDb.queryAll<any>(
    `SELECT ce.id, ce.asset_id, ce.event_type, ce.effective_at, ce.return_condition,
            ce.notes, ce.acknowledged_at, ce.from_employee_id, ce.to_employee_id,
            a.asset_number, a.name as asset_name, a.serial_number,
            fe.display_name as from_employee_name,
            te.display_name as to_employee_name
     FROM asset_custody_events ce
     JOIN assets a ON a.id = ce.asset_id
     LEFT JOIN employees fe ON fe.id = ce.from_employee_id
     LEFT JOIN employees te ON te.id = ce.to_employee_id
     WHERE (ce.from_employee_id = ? OR ce.to_employee_id = ?)${companyFilter}
     ORDER BY ce.effective_at DESC, ce.id DESC
     LIMIT 25`,
    historyParams
  );

  const summary = {
    totalAssigned: assets.length,
    verifiedCount: assets.filter((a) => a.verification_state === 'VERIFIED').length,
    pendingVerificationCount: assets.filter((a) => a.verification_state === 'PENDING').length,
    openIssuesCount: assets.reduce((acc, a) => acc + a.open_discrepancies_count, 0),
    activeCoverageCount: assets.filter((a) => a.has_active_coverage).length,
    unacknowledgedCount: assets.filter((a) => !a.acknowledged_at).length,
    itamCount: assets.filter((a) => (a.asset_domain || 'ITAM') === 'ITAM').length,
    eamCount: assets.filter((a) => a.asset_domain === 'EAM').length,
  };

  return {
    linked: true,
    employee,
    assets,
    custodyHistory,
    summary,
  };
}

// ========================================================
// 7. VERIFICATION REPORTS & COMPLIANCE METRICS (SERVER-SIDE AGGREGATION)
// ========================================================
export async function computeVerificationReport(req: Request) {
  const activeDb = getActiveDb();
  const { reportType } = req.params;
  const currentUser = getUser(req)!;
  const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
  const domainFilter =
    req.query.asset_domain === 'ITAM' || req.query.asset_domain === 'EAM'
      ? String(req.query.asset_domain)
      : null;
  const asOf =
    typeof req.query.as_of_date === 'string' && req.query.as_of_date.trim()
      ? req.query.as_of_date.trim().slice(0, 10)
      : new Date().toISOString().split('T')[0];

  const assetClauses = ["a.status != 'DISPOSED'"];
  const assetParams: any[] = [];
  if (scopedCompanyId !== null) {
    assetClauses.push('a.company_id = ?');
    assetParams.push(scopedCompanyId);
  }
  if (domainFilter) {
    assetClauses.push('a.asset_domain = ?');
    assetParams.push(domainFilter);
  }
  const assetWhere = assetClauses.join(' AND ');

  const datePrefixExpr =
    activeDb.dialect === 'mssql'
      ? 'LEFT(la.last_verified_at, 10)'
      : 'substr(la.last_verified_at, 1, 10)';
  const daysElapsedExpr = dateDiffDays(activeDb.dialect, datePrefixExpr, '?');

  // Hoisted CTE prefix (valid in both SQLite and Microsoft SQL Server; never nested inside FROM (...))
  const assetStatusCte = `
    WITH latest_audit AS (
      SELECT pv.asset_id, MAX(pv.verified_at) AS last_verified_at
      FROM physical_verifications pv
      WHERE pv.verification_type != 'EMPLOYEE_SELF_DECLARATION'
      GROUP BY pv.asset_id
    ),
    latest_self AS (
      SELECT pv.asset_id, MAX(pv.verified_at) AS last_self_declared_at
      FROM physical_verifications pv
      WHERE pv.verification_type = 'EMPLOYEE_SELF_DECLARATION'
      GROUP BY pv.asset_id
    ),
    open_disc AS (
      SELECT vd.asset_id, COUNT(*) AS open_disc_count
      FROM verification_discrepancies vd
      WHERE vd.status = 'OPEN'
      GROUP BY vd.asset_id
    ),
    asset_status AS (
      SELECT
        a.id, a.company_id, a.asset_number, a.asset_tag, a.name, a.serial_number,
        a.acquisition_cost, a.currency_code, a.condition_code, a.status, a.asset_domain,
        a.site_id, s.name AS site_name, s.code AS site_code, s.city AS site_city,
        a.category_id, cat.name AS category_name, cat.code AS category_code,
        e.display_name AS assigned_employee_name,
        la.last_verified_at,
        ls.last_self_declared_at,
        COALESCE(od.open_disc_count, 0) AS open_discrepancies_count,
        CASE
          WHEN la.last_verified_at IS NULL THEN NULL
          ELSE ${daysElapsedExpr}
        END AS days_since_verification,
        CASE
          WHEN la.last_verified_at IS NULL THEN 'NOT_VERIFIED'
          WHEN (${daysElapsedExpr}) > 90 THEN 'OVERDUE'
          WHEN (${daysElapsedExpr}) > 60 THEN 'DUE_SOON'
          ELSE 'VERIFIED'
        END AS verification_status
      FROM assets a
      JOIN sites s ON s.id = a.site_id
      JOIN asset_categories cat ON cat.id = a.category_id
      LEFT JOIN employees e ON e.id = a.assigned_employee_id
      LEFT JOIN latest_audit la ON la.asset_id = a.id
      LEFT JOIN latest_self ls ON ls.asset_id = a.id
      LEFT JOIN open_disc od ON od.asset_id = a.id
      WHERE ${assetWhere}
    )
  `;

  const summaryRow = await activeDb.queryOne<any>(
    `${assetStatusCte}
     SELECT
       COUNT(*) AS total_assets,
       SUM(CASE WHEN verification_status = 'VERIFIED' THEN 1 ELSE 0 END) AS verified_count,
       SUM(CASE WHEN verification_status = 'DUE_SOON' THEN 1 ELSE 0 END) AS due_soon_count,
       SUM(CASE WHEN verification_status = 'OVERDUE' THEN 1 ELSE 0 END) AS overdue_count,
       SUM(CASE WHEN verification_status = 'NOT_VERIFIED' THEN 1 ELSE 0 END) AS not_verified_count
     FROM asset_status t`,
    [asOf, asOf, asOf, ...assetParams]
  );

  const discWhereClauses: string[] = [];
  const discParams: any[] = [];
  if (scopedCompanyId !== null) {
    discWhereClauses.push('a.company_id = ?');
    discParams.push(scopedCompanyId);
  }
  if (domainFilter) {
    discWhereClauses.push('a.asset_domain = ?');
    discParams.push(domainFilter);
  }
  const discWhere = discWhereClauses.length > 0 ? `WHERE ${discWhereClauses.join(' AND ')}` : '';

  const openDiscRow = await activeDb.queryOne<{ count: number }>(
    `SELECT COUNT(*) AS count
     FROM verification_discrepancies vd
     LEFT JOIN assets a ON a.id = vd.asset_id
     ${discWhere ? `${discWhere} AND vd.status = 'OPEN'` : `WHERE vd.status = 'OPEN'`}`,
    discParams
  );
  const openDiscrepancies = Number(openDiscRow?.count ?? 0);

  const campWhere = scopedCompanyId !== null ? "WHERE company_id = ? AND status = 'ACTIVE'" : "WHERE status = 'ACTIVE'";
  const activeCampRow = await activeDb.queryOne<{ count: number }>(
    `SELECT COUNT(*) AS count FROM verification_campaigns ${campWhere}`,
    scopedCompanyId !== null ? [scopedCompanyId] : []
  );
  const activeCampaigns = Number(activeCampRow?.count ?? 0);

  const totalAssets = Number(summaryRow?.total_assets) || 0;
  const verifiedCount = Number(summaryRow?.verified_count) || 0;
  const dueSoonCount = Number(summaryRow?.due_soon_count) || 0;
  const overdueCount = Number(summaryRow?.overdue_count) || 0;
  const notVerifiedCount = Number(summaryRow?.not_verified_count) || 0;

  const summary = {
    totalAssets,
    verifiedCount,
    complianceRate: totalAssets > 0 ? Math.round((verifiedCount / totalAssets) * 100) : 0,
    openDiscrepancies,
    activeCampaigns,
  };

  let rows: any[] = [];

  if (reportType === 'compliance-summary') {
    rows = [
      { metric: 'Total Capitalized & Tracked Assets', count: totalAssets, compliance: '100% Registered', status: 'ON_RECORD' },
      { metric: 'Physically Verified Assets (Within 90-Day Window)', count: verifiedCount, compliance: `${summary.complianceRate}% Coverage`, status: 'VERIFIED' },
      { metric: 'Verification Due Soon (61–90 Days)', count: dueSoonCount, compliance: 'Scheduled in Current Cycle', status: 'DUE_SOON' },
      { metric: 'Audit Overdue (> 90-Day Threshold)', count: overdueCount, compliance: 'Action Required', status: 'OVERDUE' },
      { metric: 'Open Discrepancy Tickets', count: openDiscrepancies, compliance: 'Investigation Required', status: 'DISCREPANCY' },
      { metric: 'Unverified Assets (Never Inspected)', count: notVerifiedCount, compliance: 'Pending Initial Campaign', status: 'NOT_VERIFIED' },
    ];
  } else if (reportType === 'site-progress') {
    const siteRows = await activeDb.queryAll<any>(
      `${assetStatusCte}
       SELECT
         site_name,
         site_code,
         COALESCE(site_city, 'India') AS city,
         COUNT(*) AS total_assets,
         SUM(CASE WHEN verification_status = 'VERIFIED' THEN 1 ELSE 0 END) AS verified_count,
         SUM(open_discrepancies_count) AS open_discrepancies
       FROM asset_status t
       GROUP BY site_id, site_name, site_code, site_city
       ORDER BY site_name ASC`,
      [asOf, asOf, asOf, ...assetParams]
    );

    rows = siteRows.map((s) => {
      const tot = Number(s.total_assets) || 0;
      const ver = Number(s.verified_count) || 0;
      return {
        site_name: s.site_name,
        site_code: s.site_code,
        city: s.city,
        total_assets: tot,
        verified_count: ver,
        open_discrepancies: Number(s.open_discrepancies) || 0,
        compliance_percentage: `${tot > 0 ? Math.round((ver / tot) * 100) : 0}%`,
      };
    });
  } else if (reportType === 'category-compliance') {
    const catRows = await activeDb.queryAll<any>(
      `${assetStatusCte}
       SELECT
         category_name,
         category_code,
         COUNT(*) AS total_assets,
         SUM(CASE WHEN verification_status = 'VERIFIED' THEN 1 ELSE 0 END) AS verified_count,
         SUM(CASE WHEN verification_status = 'OVERDUE' THEN 1 ELSE 0 END) AS overdue_count
       FROM asset_status t
       GROUP BY category_id, category_name, category_code
       ORDER BY category_name ASC`,
      [asOf, asOf, asOf, ...assetParams]
    );

    rows = catRows.map((c) => {
      const tot = Number(c.total_assets) || 0;
      const ver = Number(c.verified_count) || 0;
      return {
        category_name: c.category_name,
        category_code: c.category_code,
        total_assets: tot,
        verified_count: ver,
        overdue_count: Number(c.overdue_count) || 0,
        compliance_rate: `${tot > 0 ? Math.round((ver / tot) * 100) : 0}%`,
      };
    });
  } else if (reportType === 'custodian-register') {
    const custRows = await activeDb.queryAll<any>(
      `${assetStatusCte}
       SELECT asset_number, name AS asset_name, assigned_employee_name AS custodian_name,
              site_name, condition_code AS condition, verification_status, last_verified_at
       FROM asset_status t
       WHERE assigned_employee_name IS NOT NULL
       ORDER BY assigned_employee_name ASC, asset_number ASC`,
      [asOf, asOf, asOf, ...assetParams]
    );

    rows = custRows.map((a) => ({
      asset_number: a.asset_number,
      asset_name: a.asset_name,
      custodian_name: a.custodian_name,
      site_name: a.site_name,
      condition: a.condition,
      verification_status: a.verification_status,
      last_verified: a.last_verified_at ? String(a.last_verified_at).split('T')[0] : 'Never',
    }));
  } else if (reportType === 'overdue-audit') {
    const overdueRows = await activeDb.queryAll<any>(
      `${assetStatusCte}
       SELECT asset_number, name AS asset_name, category_name AS category, site_name AS site,
              assigned_employee_name, last_verified_at, days_since_verification
       FROM asset_status t
       WHERE verification_status IN ('OVERDUE', 'NOT_VERIFIED')
       ORDER BY CASE WHEN days_since_verification IS NULL THEN 0 ELSE 1 END ASC, days_since_verification DESC, asset_number ASC`,
      [asOf, asOf, asOf, ...assetParams]
    );

    rows = overdueRows.map((a) => ({
      asset_number: a.asset_number,
      asset_name: a.asset_name,
      category: a.category,
      site: a.site,
      custodian: a.assigned_employee_name || 'In Stock',
      last_verified: a.last_verified_at ? String(a.last_verified_at).split('T')[0] : 'Never',
      days_overdue: a.days_since_verification != null ? Math.max(0, Number(a.days_since_verification) - 90) : 'Never Audited',
    }));
  } else if (reportType === 'missing-unlocated') {
    const missingRows = await activeDb.queryAll<any>(
      `SELECT vd.discrepancy_number, a.asset_number, a.name AS asset_name, s.name AS site_name,
              vd.description, vd.severity, vd.status, vd.created_at
       FROM verification_discrepancies vd
       LEFT JOIN assets a ON a.id = vd.asset_id
       LEFT JOIN sites s ON s.id = a.site_id
       ${discWhere ? `${discWhere} AND vd.discrepancy_type = 'ASSET_NOT_FOUND'` : `WHERE vd.discrepancy_type = 'ASSET_NOT_FOUND'`}
       ORDER BY vd.id DESC`,
      discParams
    );

    rows = missingRows.map((d) => ({
      discrepancy_number: d.discrepancy_number,
      asset_number: d.asset_number || 'Unregistered',
      asset_name: d.asset_name || 'N/A',
      site_name: d.site_name || 'All Sites',
      description: d.description,
      severity: d.severity,
      status: d.status,
      reported_date: d.created_at ? String(d.created_at).split('T')[0] : '',
    }));
  } else if (reportType === 'open-discrepancies') {
    const openRows = await activeDb.queryAll<any>(
      `SELECT vd.discrepancy_number, a.asset_number, a.name AS asset_name,
              vd.discrepancy_type, vd.expected_value, vd.found_value, vd.severity, vd.created_at
       FROM verification_discrepancies vd
       LEFT JOIN assets a ON a.id = vd.asset_id
       ${discWhere ? `${discWhere} AND vd.status = 'OPEN'` : `WHERE vd.status = 'OPEN'`}
       ORDER BY vd.id DESC`,
      discParams
    );

    rows = openRows.map((d) => ({
      discrepancy_number: d.discrepancy_number,
      asset_number: d.asset_number || 'N/A',
      asset_name: d.asset_name || '',
      type: d.discrepancy_type,
      expected_value: d.expected_value || '',
      found_value: d.found_value || '',
      severity: d.severity,
      created_at: d.created_at ? String(d.created_at).split('T')[0] : '',
    }));
  } else if (reportType === 'reconciled-resolutions') {
    const resolvedRows = await activeDb.queryAll<any>(
      `SELECT vd.discrepancy_number, a.asset_number, vd.discrepancy_type,
              vd.resolution_type, vd.resolution_notes, vd.resolved_at
       FROM verification_discrepancies vd
       LEFT JOIN assets a ON a.id = vd.asset_id
       ${discWhere ? `${discWhere} AND vd.status = 'RESOLVED'` : `WHERE vd.status = 'RESOLVED'`}
       ORDER BY vd.resolved_at DESC, vd.id DESC`,
      discParams
    );

    rows = resolvedRows.map((d) => ({
      discrepancy_number: d.discrepancy_number,
      asset_number: d.asset_number || 'N/A',
      type: d.discrepancy_type,
      resolution_type: d.resolution_type || 'Reconciled',
      resolution_notes: d.resolution_notes || '',
      resolved_at: d.resolved_at ? String(d.resolved_at).split('T')[0] : '',
    }));
  } else if (reportType === 'employee-self-declaration') {
    const selfRows = await activeDb.queryAll<any>(
      `${assetStatusCte}
       SELECT assigned_employee_name AS employee_name, asset_number, name AS asset_name,
              site_name AS site, condition_code AS condition, last_self_declared_at
       FROM asset_status t
       WHERE assigned_employee_name IS NOT NULL
       ORDER BY assigned_employee_name ASC, asset_number ASC`,
      [asOf, asOf, asOf, ...assetParams]
    );

    rows = selfRows.map((a) => ({
      employee_name: a.employee_name,
      asset_number: a.asset_number,
      asset_name: a.asset_name,
      site: a.site,
      condition: a.condition,
      declaration_status: a.last_self_declared_at ? 'Self-Declared Active' : 'Pending Affirmation',
      declared_at: a.last_self_declared_at ? String(a.last_self_declared_at).split('T')[0] : 'Pending',
    }));
  } else if (reportType === 'statutory-certificate') {
    const certAssets = await activeDb.queryAll<any>(
      `${assetStatusCte}
       SELECT id, company_id, asset_number, asset_tag, name, serial_number,
              category_name, site_name, acquisition_cost, currency_code,
              condition_code, verification_status, last_verified_at
       FROM asset_status t
       ORDER BY site_name ASC, category_name ASC, asset_number ASC`,
      [asOf, asOf, asOf, ...assetParams]
    );

    const valuationCtx = await loadValuationContextForAssetsAsync(certAssets.map((a) => Number(a.id)), activeDb);
    rows = certAssets.map((a) => {
      const profiles = valuationCtx.profilesByAssetId.get(Number(a.id)) ?? [];
      const valuation = resolveAssetValuationAsOf(a, asOf, {
        profiles,
        disposal: valuationCtx.disposalsByAssetId.get(Number(a.id)) ?? null,
        adjustments: valuationCtx.adjustmentsByAssetId.get(Number(a.id)) ?? [],
      });
      return {
        asset_number: a.asset_number,
        asset_tag: a.asset_tag || '',
        asset_name: a.name,
        serial_number: a.serial_number || '',
        category: a.category_name,
        site: a.site_name,
        acquisition_cost: roundToMinor(Number(a.acquisition_cost) || 0),
        net_book_value: roundToMinor(Number(valuation.netBookValue ?? a.acquisition_cost) || 0),
        condition: a.condition_code,
        verification_outcome: a.verification_status === 'VERIFIED' ? 'PHYSICALLY_VERIFIED' : a.verification_status,
        certified_by: a.last_verified_at ? 'Appointed Asset Auditor' : 'Pending Inspection',
      };
    });
  } else if (reportType === 'discrepancy-log') {
    const disc = await activeDb.queryAll<any>(
      `SELECT vd.*, a.asset_number, a.name as asset_name, s.name as site_name
       FROM verification_discrepancies vd
       JOIN assets a ON a.id = vd.asset_id
       LEFT JOIN sites s ON s.id = a.site_id
       ${discWhere}
       ORDER BY vd.id DESC`,
      discParams
    );
    rows = disc;
  } else {
    return null;
  }

  const domainPrefix = domainFilter ? `${domainFilter}_` : '';
  return {
    reportType,
    asOfDate: asOf,
    summary,
    rows,
    totalCount: rows.length,
    filenameBase: `${domainPrefix}Verification_${reportType}_${asOf}`,
  };
}
