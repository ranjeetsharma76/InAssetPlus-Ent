// Shared helpers for registerAssetRoutes (moved unchanged from assetRoutes.ts; audit A-14).

import crypto from 'node:crypto';
import { Express, Request, Response } from 'express';
import { getActiveDb } from '../../database/providerRegistry.ts';
import { buildUpsertSql, paginateQuery } from '../../database/dialectSql.ts';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  hasAnyAppAccess,
  resolveTenantCompanyId,
} from '../../authHelpers.ts';
import { requireAuth } from '../../middleware/authMiddleware.ts';
import {
  escapeCsv,
  sendExcelWorkbook,
  sendCsvFile,
} from '../../utils/exportHelpers.ts';
import { roundToMinor } from '../../depreciationEngine.ts';
import {
  PRIMARY_BOOK_PROFILE_JOIN_SQL,
  loadValuationContextForAssetsAsync,
  resolveAssetValuationAsOf,
} from '../../valuationService.ts';
import {
  assertPermissionInScope,
  buildScopedSqlFilter,
  hasPermissionInScope,
} from '../../rbac/authorizationEngine.ts';
import {
  executeValidatedAssetImport,
  generateFinanceAssetTemplateWorkbook,
  parseSpreadsheetInput,
} from '../../assetImportService.ts';
import { appendAuditLog } from '../../services/auditLedgerService.ts';
import {
  classifyCategoryDomain,
  isCategoryAllowedInDomain,
  normalizeAssetDomain,
} from '../../../shared/assetDomainPolicy.ts';

// Helper to get formatted asset export rows
export async function getAssetsExportData(req: Request) {
  const activeDb = getActiveDb();
  const currentUser: AuthenticatedUser = req.user!;
  const {
    company_id,
    search,
    category_id,
    site_id,
    department_id,
    status,
    condition_code,
    asset_domain,
    as_of_date,
  } = req.query;

  let query = `
    SELECT a.*,
           c.name as company_name, c.code as company_code,
           cat.name as category_name, cat.code as category_code,
           cls.name as class_name,
           s.name as site_name, s.code as site_code,
           d.name as department_name,
           e.display_name as assigned_employee_name,
           v.name as vendor_name,
           p.book_method, p.book_wdv_rate, p.depreciable_cost, p.residual_value, p.useful_life_months,
           p.capitalization_date, p.in_service_date, p.capitalization_basis,
           p.depreciation_start_convention, p.depreciation_rounding
    FROM assets a
    JOIN companies c ON c.id = a.company_id
    JOIN asset_categories cat ON cat.id = a.category_id
    LEFT JOIN asset_classes cls ON cls.id = a.asset_class_id
    JOIN sites s ON s.id = a.site_id
    LEFT JOIN departments d ON d.id = a.department_id
    LEFT JOIN employees e ON e.id = a.assigned_employee_id
    LEFT JOIN vendors v ON v.id = a.acquisition_vendor_id
    ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
    WHERE 1=1
  `;

  const params: any[] = [];
  const scopedCompanyId = resolveTenantCompanyId(
    currentUser,
    company_id === 'ALL' ? undefined : company_id,
    false
  );
  if (scopedCompanyId !== null) {
    query += ' AND a.company_id = ?';
    params.push(scopedCompanyId);
  }

  if (category_id && category_id !== 'ALL') {
    query += ' AND a.category_id = ?';
    params.push(Number(category_id));
  }
  if (site_id && site_id !== 'ALL') {
    query += ' AND a.site_id = ?';
    params.push(Number(site_id));
  }
  if (department_id && department_id !== 'ALL') {
    query += ' AND a.department_id = ?';
    params.push(Number(department_id));
  }
  if (status && status !== 'ALL') {
    query += ' AND a.status = ?';
    params.push(status);
  }
  if (condition_code && condition_code !== 'ALL') {
    query += ' AND a.condition_code = ?';
    params.push(condition_code);
  }
  const domainFilter = typeof asset_domain === 'string' ? asset_domain.trim().toUpperCase() : '';
  if (domainFilter === 'ITAM' || domainFilter === 'EAM') {
    query += ` AND COALESCE(a.asset_domain, 'ITAM') = ?`;
    params.push(domainFilter);
  }

  if (search) {
    const s = `%${search}%`;
    query += ` AND (
      a.asset_number LIKE ? OR
      a.asset_tag LIKE ? OR
      a.name LIKE ? OR
      a.serial_number LIKE ? OR
      a.hostname LIKE ? OR
      e.display_name LIKE ?
    )`;
    params.push(s, s, s, s, s, s);
  }

  query += ' ORDER BY a.id DESC';
  const rows = await activeDb.queryAll<any>(query, params);

  const asOf =
    typeof as_of_date === 'string' && as_of_date.trim()
      ? as_of_date.trim().slice(0, 10)
      : new Date().toISOString().split('T')[0];
  const valuationCtx = await loadValuationContextForAssetsAsync(
    rows.map((r) => Number(r.id)),
    activeDb
  );

  return rows.map((asset) => {
    const assetProfiles =
      valuationCtx.profilesByAssetId.get(Number(asset.id)) ??
      (asset.capitalization_date && asset.useful_life_months ? [asset] : []);
    const valuation = resolveAssetValuationAsOf(asset, asOf, {
      profiles: assetProfiles,
      disposal: valuationCtx.disposalsByAssetId.get(Number(asset.id)) ?? null,
      adjustments: valuationCtx.adjustmentsByAssetId.get(Number(asset.id)) ?? [],
    });

    return {
      'Asset Number': asset.asset_number,
      'Asset Tag': asset.asset_tag || '',
      'Asset Name': asset.name,
      Category: asset.category_name,
      'Asset Class': asset.class_name || '',
      Manufacturer: asset.manufacturer || '',
      Model: asset.model || '',
      'Serial Number': asset.serial_number || '',
      Hostname: asset.hostname || '',
      'Operating Company': asset.company_name,
      Site: asset.site_name,
      Department: asset.department_name || '',
      'Assigned Custodian': asset.assigned_employee_name || 'Unassigned',
      Status: asset.status,
      Condition: asset.condition_code,
      'Acquisition Date': asset.acquisition_date || '',
      'Capitalization Date': valuation.capitalizationDate || asset.capitalization_date || '',
      'Date Put To Use':
        valuation.inServiceDate ||
        valuation.capitalizationDate ||
        asset.in_service_date ||
        asset.capitalization_date ||
        '',
      'Acquisition Cost': valuation.acquisitionCost,
      'Depreciable Cost': valuation.depreciableCost,
      Currency: asset.currency_code,
      'Book Method': valuation.effectiveProfile ? valuation.bookMethod : asset.book_method || '',
      'Useful Life (Months)':
        valuation.usefulLifeMonths ?? (asset.useful_life_months ? Number(asset.useful_life_months) : ''),
      'Approved Adjustments': valuation.approvedAdjustmentsTotal,
      'Accumulated Depreciation': valuation.accumulatedDepreciation,
      'Net Book Value': valuation.netBookValue,
      'Warranty End Date': asset.warranty_end_date || '',
      'AMC End Date': asset.amc_end_date || '',
      'Location / Room': asset.current_location_text || '',
      Notes: asset.notes || '',
      'Valuation Date': asOf,
    };
  });
}
