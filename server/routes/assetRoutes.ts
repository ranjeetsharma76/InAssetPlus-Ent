import crypto from 'node:crypto';
import { Express, Request, Response } from 'express';
import { getActiveDb } from '../database/providerRegistry.ts';
import { buildUpsertSql, paginateQuery } from '../database/dialectSql.ts';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  hasAnyAppAccess,
  resolveTenantCompanyId,
} from '../authHelpers.ts';
import { requireAuth } from '../middleware/authMiddleware.ts';
import {
  escapeCsv,
  sendExcelWorkbook,
  sendCsvFile,
} from '../utils/exportHelpers.ts';
import { roundToMinor } from '../depreciationEngine.ts';
import {
  PRIMARY_BOOK_PROFILE_JOIN_SQL,
  loadValuationContextForAssetsAsync,
  resolveAssetValuationAsOf,
} from '../valuationService.ts';
import {
  assertPermissionInScope,
  buildScopedSqlFilter,
  hasPermissionInScope,
} from '../rbac/authorizationEngine.ts';
import {
  executeValidatedAssetImport,
  generateFinanceAssetTemplateWorkbook,
  parseSpreadsheetInput,
} from '../assetImportService.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import {
  classifyCategoryDomain,
  isCategoryAllowedInDomain,
  normalizeAssetDomain,
} from '../../shared/assetDomainPolicy.ts';

export function registerAssetRoutes(app: Express) {
  // ==========================================
  // 3. ASSET REGISTER ENDPOINTS (PHASE 1 & 2)
  // ==========================================

  // List assets with rich filters, search, allowlisted sorting & opt-in server-side pagination
  app.get('/api/assets', requireAuth, async (req: Request, res: Response) => {
    const currentUser: AuthenticatedUser = (req as any).user;
    const {
      company_id,
      search,
      category_id,
      site_id,
      department_id,
      status,
      condition_code,
      warranty_expiring_days,
      amc_expiring_days,
      as_of_date,
      asset_domain,
      tab,
      sort_by,
      sort_dir,
      page,
      page_size,
      paginate,
    } = req.query;

    const asOf =
      typeof as_of_date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(as_of_date.trim())
        ? as_of_date.trim().slice(0, 10)
        : new Date().toISOString().split('T')[0];

    const baseFromAndJoins = `
      FROM assets a
      JOIN companies c ON c.id = a.company_id
      JOIN asset_categories cat ON cat.id = a.category_id
      LEFT JOIN asset_classes cls ON cls.id = a.asset_class_id
      JOIN sites s ON s.id = a.site_id
      LEFT JOIN departments d ON d.id = a.department_id
      LEFT JOIN employees e ON e.id = a.assigned_employee_id
      LEFT JOIN vendors v ON v.id = a.acquisition_vendor_id
      LEFT JOIN vendors amcV ON amcV.id = a.amc_vendor_id
      ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
    `;

    const selectFromAndJoins = `
      ${baseFromAndJoins}
      LEFT JOIN (
        SELECT asset_id, verified_at, condition_verified,
               ROW_NUMBER() OVER (PARTITION BY asset_id ORDER BY verified_at DESC, id DESC) AS rn
        FROM physical_verifications
        WHERE verification_type != 'EMPLOYEE_SELF_DECLARATION'
      ) latest_pv ON latest_pv.asset_id = a.id AND latest_pv.rn = 1
    `;

    const whereClauses: string[] = ['1=1'];
    const params: any[] = [];

    try {
      const activeDb = getActiveDb();
      const datePrefixExpr = (col: string) =>
        activeDb.dialect === 'mssql' ? `LEFT(${col}, 10)` : `substr(${col}, 1, 10)`;

      // Wave 2E: Strict Company + Site + Employee/Custodian resource-level scoping
      const canReadGeneralAssets = hasPermissionInScope(currentUser, 'assets.read', {
        companyId: company_id && String(company_id).toUpperCase() !== 'ALL' ? Number(company_id) : null,
        siteId: site_id && String(site_id).toUpperCase() !== 'ALL' ? Number(site_id) : null,
        allowSiteScopedWithinCompany: true,
      });

      if (canReadGeneralAssets) {
        const scopedSql = buildScopedSqlFilter(
          currentUser,
          'assets.read',
          { companyCol: 'a.company_id', siteCol: 'a.site_id' },
          { requestedCompanyId: company_id, requestedSiteId: site_id }
        );
        whereClauses.push(scopedSql.clause);
        params.push(...scopedSql.params);
      } else if (hasPermissionInScope(currentUser, 'assets.self.read', { allowSiteScopedWithinCompany: true })) {
        // Employee / Custodian self-only isolation: strictly return assets assigned to this employee
        if (!currentUser.employee_id) {
          return res.json(paginate === 'true' ? { items: [], total: 0, page: 1, pageSize: 25, totalPages: 0 } : []);
        }
        const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
        if (scopedCompanyId !== null) {
          whereClauses.push('a.company_id = ?');
          params.push(scopedCompanyId);
        }
        whereClauses.push('a.assigned_employee_id = ?');
        params.push(Number(currentUser.employee_id));
      } else {
        return res.status(403).json({ error: 'Forbidden: Missing permission to view assets in the requested scope.' });
      }

      if (asset_domain === 'ITAM' || asset_domain === 'EAM') {
        whereClauses.push('a.asset_domain = ?');
        params.push(asset_domain);
      }
      if (tab === 'allocated') {
        whereClauses.push('a.assigned_employee_id IS NOT NULL');
      } else if (tab === 'available') {
        whereClauses.push("a.assigned_employee_id IS NULL AND a.status IN ('IN_STOCK', 'AVAILABLE')");
      }

      if (category_id && !Number.isNaN(Number(category_id))) {
        whereClauses.push('a.category_id = ?');
        params.push(Number(category_id));
      }
      if (site_id && !Number.isNaN(Number(site_id))) {
        whereClauses.push('a.site_id = ?');
        params.push(Number(site_id));
      }
      if (department_id && !Number.isNaN(Number(department_id))) {
        whereClauses.push('a.department_id = ?');
        params.push(Number(department_id));
      }
      if (typeof status === 'string' && status.trim()) {
        whereClauses.push('a.status = ?');
        params.push(status.trim());
      }
      if (typeof condition_code === 'string' && condition_code.trim()) {
        whereClauses.push('a.condition_code = ?');
        params.push(condition_code.trim());
      }

      if (typeof search === 'string' && search.trim()) {
        const s = `%${search.trim()}%`;
        whereClauses.push(`(
          a.asset_number LIKE ? OR
          a.asset_tag LIKE ? OR
          a.name LIKE ? OR
          a.serial_number LIKE ? OR
          a.hostname LIKE ? OR
          e.display_name LIKE ?
        )`);
        params.push(s, s, s, s, s, s);
      }

      // Translate warranty / AMC expiry window filters into SQL date bounds so pagination runs pre-valuation
      const addDaysIso = (baseIso: string, deltaDays: number) => {
        const dt = new Date(`${baseIso}T00:00:00Z`);
        dt.setUTCDate(dt.getUTCDate() + deltaDays);
        return dt.toISOString().slice(0, 10);
      };

      if (
        warranty_expiring_days !== undefined &&
        warranty_expiring_days !== '' &&
        !Number.isNaN(Number(warranty_expiring_days))
      ) {
        const days = Math.max(0, Math.min(3650, Math.floor(Number(warranty_expiring_days))));
        const wPrefix = datePrefixExpr('a.warranty_end_date');
        whereClauses.push(
          `a.warranty_end_date IS NOT NULL AND a.warranty_end_date != '' AND ${wPrefix} >= ? AND ${wPrefix} <= ?`
        );
        params.push(asOf, addDaysIso(asOf, days));
      }
      if (
        amc_expiring_days !== undefined &&
        amc_expiring_days !== '' &&
        !Number.isNaN(Number(amc_expiring_days))
      ) {
        const days = Math.max(0, Math.min(3650, Math.floor(Number(amc_expiring_days))));
        const aPrefix = datePrefixExpr('a.amc_end_date');
        whereClauses.push(
          `a.amc_end_date IS NOT NULL AND a.amc_end_date != '' AND ${aPrefix} >= ? AND ${aPrefix} <= ?`
        );
        params.push(asOf, addDaysIso(asOf, days));
      }

      const SORT_COLUMN_ALLOWLIST: Record<string, string> = {
        id: 'a.id',
        asset_number: 'a.asset_number',
        name: 'a.name',
        acquisition_date: 'a.acquisition_date',
        acquisition_cost: 'a.acquisition_cost',
        status: 'a.status',
      };
      const sortCol =
        typeof sort_by === 'string' && SORT_COLUMN_ALLOWLIST[sort_by]
          ? SORT_COLUMN_ALLOWLIST[sort_by]
          : 'a.id';
      const sortDirSql = sort_dir === 'asc' ? 'ASC' : 'DESC';

      const whereSql = `WHERE ${whereClauses.join(' AND ')}`;
      const isPaginated =
        paginate === 'true' ||
        page !== undefined ||
        page_size !== undefined;

      const selectColumns = `
        SELECT a.*,
               c.name as company_name, c.code as company_code,
               cat.name as category_name, cat.code as category_code,
               cls.name as class_name, cls.default_useful_life_months as class_useful_life,
               s.name as site_name, s.code as site_code,
               d.name as department_name,
               e.display_name as assigned_employee_name,
               v.name as vendor_name,
               amcV.name as amc_vendor_name,
               p.book_method, p.book_wdv_rate, p.depreciable_cost, p.residual_value, p.useful_life_months,
               p.capitalization_date, p.in_service_date, p.capitalization_basis,
               p.depreciation_start_convention, p.depreciation_rounding,
               latest_pv.verified_at as last_verified_at,
               latest_pv.condition_verified as last_verified_condition,
               (
                 SELECT COUNT(*)
                 FROM verification_discrepancies vd
                 WHERE vd.asset_id = a.id AND vd.status = 'OPEN'
               ) as open_discrepancies_count
      `;

      let rows: any[];
      let totalItems = 0;
      let paginationMeta:
        | { page: number; pageSize: number; totalItems: number; totalPages: number }
        | undefined;

      if (isPaginated) {
        const countRow = await activeDb.queryOne<{ total: number }>(
          `SELECT COUNT(*) as total ${baseFromAndJoins} ${whereSql}`,
          params
        );
        totalItems = Number(countRow?.total || 0);
        const safePageSize = Math.min(200, Math.max(5, Number(page_size) || 25));
        const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
        const safePage = Math.min(Math.max(1, Number(page) || 1), totalPages);
        const offset = (safePage - 1) * safePageSize;

        const paged = paginateQuery(
          activeDb.dialect,
          `${selectColumns} ${selectFromAndJoins} ${whereSql}`,
          {
            orderBy: `${sortCol} ${sortDirSql}, a.id DESC`,
            limit: safePageSize,
            offset,
            existingParams: params,
          }
        );

        rows = await activeDb.queryAll<any>(paged.sql, paged.params);

        paginationMeta = {
          page: safePage,
          pageSize: safePageSize,
          totalItems,
          totalPages,
        };
      } else {
        rows = await activeDb.queryAll<any>(
          `${selectColumns} ${selectFromAndJoins} ${whereSql} ORDER BY ${sortCol} ${sortDirSql}, a.id DESC`,
          params
        );
        totalItems = rows.length;
      }

      const nowTime = new Date().getTime();
      const asOfTime = new Date(asOf).getTime();
      const valuationCtx = await loadValuationContextForAssetsAsync(
        rows.map((r) => Number(r.id)),
        activeDb
      );

      // Attach live valuation only to the returned rows (current page when paginated)
      const assetsWithCalculations = rows.map((asset) => {
        const assetProfiles =
          valuationCtx.profilesByAssetId.get(Number(asset.id)) ??
          (asset.capitalization_date && asset.useful_life_months ? [asset] : []);
        const valuation = resolveAssetValuationAsOf(asset, asOf, {
          profiles: assetProfiles,
          disposal: valuationCtx.disposalsByAssetId.get(Number(asset.id)) ?? null,
          adjustments: valuationCtx.adjustmentsByAssetId.get(Number(asset.id)) ?? [],
        });
        const effP = valuation.effectiveProfile;

        // Days remaining for Warranty & AMC
        let warrantyDaysRemaining: number | null = null;
        if (asset.warranty_end_date) {
          const wDate = new Date(asset.warranty_end_date).getTime();
          warrantyDaysRemaining = Math.ceil((wDate - asOfTime) / (1000 * 60 * 60 * 24));
        }

        let amcDaysRemaining: number | null = null;
        if (asset.amc_end_date) {
          const aDate = new Date(asset.amc_end_date).getTime();
          amcDaysRemaining = Math.ceil((aDate - asOfTime) / (1000 * 60 * 60 * 24));
        }

        // Verification Status calculation
        let verificationStatus: 'VERIFIED' | 'DUE_SOON' | 'OVERDUE' | 'DISCREPANCY' | 'NOT_VERIFIED' =
          'NOT_VERIFIED';
        let daysSinceVerification: number | null = null;
        if (asset.open_discrepancies_count && asset.open_discrepancies_count > 0) {
          verificationStatus = 'DISCREPANCY';
        } else if (asset.last_verified_at) {
          const vDate = new Date(asset.last_verified_at).getTime();
          daysSinceVerification = Math.floor((nowTime - vDate) / (1000 * 60 * 60 * 24));
          if (daysSinceVerification <= 90) {
            verificationStatus = 'VERIFIED';
          } else if (daysSinceVerification <= 120) {
            verificationStatus = 'DUE_SOON';
          } else {
            verificationStatus = 'OVERDUE';
          }
        } else {
          verificationStatus = 'NOT_VERIFIED';
        }

        return {
          ...asset,
          ...(effP
            ? {
                book_method: effP.book_method ?? asset.book_method,
                book_wdv_rate: effP.book_wdv_rate !== undefined ? effP.book_wdv_rate : asset.book_wdv_rate,
                residual_value: effP.residual_value !== undefined ? effP.residual_value : asset.residual_value,
                useful_life_months: effP.useful_life_months ?? asset.useful_life_months,
                capitalization_date: effP.capitalization_date ?? asset.capitalization_date,
                in_service_date: effP.in_service_date ?? asset.in_service_date,
                capitalization_basis: effP.capitalization_basis ?? asset.capitalization_basis,
                depreciation_start_convention:
                  effP.depreciation_start_convention ?? asset.depreciation_start_convention,
                depreciation_rounding: effP.depreciation_rounding ?? asset.depreciation_rounding,
              }
            : {}),
          depreciable_cost:
            asset.depreciable_cost !== null && asset.depreciable_cost !== undefined
              ? valuation.depreciableCost
              : asset.depreciable_cost,
          warrantyDaysRemaining,
          amcDaysRemaining,
          accumulatedDepreciation: valuation.accumulatedDepreciation,
          netBookValue: valuation.netBookValue,
          isFullyDepreciated: valuation.isFullyDepreciated,
          approvedAdjustmentsTotal: valuation.approvedAdjustmentsTotal,
          totalSignedAdjustment: valuation.approvedAdjustmentsTotal,
          isDisposedAsOf: valuation.isDisposedAsOf,
          disposalDate: valuation.disposalDate,
          disposalType: valuation.disposalType,
          netBookValueAtDisposal: valuation.netBookValueAtDisposal,
          expectedLifeEndDate: valuation.expectedLifeEndDate,
          verification_status: verificationStatus,
          days_since_verification: daysSinceVerification,
        };
      });

      res.json({
        assets: assetsWithCalculations,
        totalCount: totalItems,
        asOfDate: asOf,
        ...(paginationMeta ? { pagination: paginationMeta } : {}),
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch assets');
    }
  });

  // Helper to get formatted asset export rows
  async function getAssetsExportData(req: Request) {
    const activeDb = getActiveDb();
    const currentUser: AuthenticatedUser = (req as any).user;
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

  // Export Current Asset Register Data as Excel Workbook (.xlsx)
  app.get(['/api/assets/export.xlsx', '/api/assets/export'], async (req: Request, res: Response) => {
    try {
      const asOf =
        typeof req.query.as_of_date === 'string'
          ? req.query.as_of_date
          : new Date().toISOString().split('T')[0];
      const rows = await getAssetsExportData(req);
      await sendExcelWorkbook(res, `InAsset_Register_${asOf}.xlsx`, 'Asset Register', rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export assets');
    }
  });

  // Export Current Asset Register Data as CSV
  app.get('/api/assets/export.csv', async (req: Request, res: Response) => {
    try {
      const asOf =
        typeof req.query.as_of_date === 'string'
          ? req.query.as_of_date
          : new Date().toISOString().split('T')[0];
      const rows = await getAssetsExportData(req);
      if (rows.length === 0) {
        return sendCsvFile(
          res,
          `InAsset_Register_${asOf}.csv`,
          'Asset Number,Asset Tag,Asset Name,Category,Status,Acquisition Cost,Net Book Value\n'
        );
      }
      const headers = Object.keys(rows[0]);
      let csv = headers.join(',') + '\n';
      for (const r of rows) {
        csv += headers.map((h) => escapeCsv((r as any)[h])).join(',') + '\n';
      }
      sendCsvFile(res, `InAsset_Register_${asOf}.csv`, csv);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export assets CSV');
    }
  });

  // Download Bulk Asset Import CSV Template
  app.get('/api/assets/template.csv', (_req: Request, res: Response) => {
    const template = `asset_tag,name,description,category_code,class_code,manufacturer,model,serial_number,hostname,site_code,department_code,employee_number,acquisition_cost,acquisition_date,book_method,useful_life_months,residual_value,vendor_code,purchase_order_number,warranty_end_date,amc_end_date,location_text
  TAG-LT-101,Dell Latitude 7440 Ultrabook,Corporate laptop with Intel Core i7 32GB,LAPTOP,CLS-IT-COMP,Dell,Latitude 7440,SN-DELL-74401,blr-eng-lt-101,BLR-HQ,IT-ENG,EMP-1001,85000.00,2025-04-01,SLM,36,4250.00,VND-DELL,PO-2025-0201,2028-03-31,,Floor 4 Desk 412
  TAG-SRV-102,PowerEdge R660 Rack Server,Virtualization database server 256GB RAM,SERVER,CLS-DC-INFRA,Dell,PowerEdge R660,SN-SRV-6601,del-dc-db-02,DEL-DC,IT-ENG,EMP-1005,225000.00,2025-04-01,WDV,60,11250.00,VND-DELL,PO-2025-0202,2028-03-31,2028-03-31,Rack R-12 Room A
  TAG-CHR-103,Herman Miller Aeron Task Chair,Ergonomic executive mesh chair,FURNITURE,CLS-OFFICE-EQ,Herman Miller,Aeron Size B,SN-HM-8812,,MUM-HUB,FIN-ACC,EMP-1002,52000.00,2025-05-01,SLM,120,5200.00,VND-HERMAN,PO-2025-0203,2035-04-30,,Floor 8 Suite 802`;

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="asset_import_template.csv"');
    res.send(template);
  });

  // Download Finance Fixed Asset Master Excel Template (Wave 6H — all 49 columns incl. 18 Stage-2 fields)
  app.get('/api/assets/template.xlsx', async (_req: Request, res: Response) => {
    try {
      const buffer = await generateFinanceAssetTemplateWorkbook();
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="InAsset_Finance_Master_Template.xlsx"'
      );
      res.send(buffer);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to generate Finance Excel template');
    }
  });

  // Get single asset detail with full tabs: Overview, Custody, Financials, Documents, Audit
  app.get('/api/assets/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const assetId = Number(req.params.id);
      const currentUser: AuthenticatedUser = (req as any).user;
      const { as_of_date } = req.query;

      const asset = await activeDb.queryOne<any>(
        `SELECT a.*,
                c.name as company_name, c.code as company_code,
                cat.name as category_name, cat.code as category_code,
                cls.name as class_name, cls.code as class_code,
                s.name as site_name, s.code as site_code,
                d.name as department_name, d.code as department_code,
                e.display_name as assigned_employee_name, e.employee_number,
                v.name as vendor_name,
                amcV.name as amc_vendor_name,
                u1.display_name as created_by_name,
                u2.display_name as updated_by_name
         FROM assets a
         JOIN companies c ON c.id = a.company_id
         JOIN asset_categories cat ON cat.id = a.category_id
         LEFT JOIN asset_classes cls ON cls.id = a.asset_class_id
         JOIN sites s ON s.id = a.site_id
         LEFT JOIN departments d ON d.id = a.department_id
         LEFT JOIN employees e ON e.id = a.assigned_employee_id
         LEFT JOIN vendors v ON v.id = a.acquisition_vendor_id
         LEFT JOIN vendors amcV ON amcV.id = a.amc_vendor_id
         LEFT JOIN users u1 ON u1.id = a.created_by_user_id
         LEFT JOIN users u2 ON u2.id = a.updated_by_user_id
         WHERE a.id = ?`,
        [assetId]
      );

      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }

      // Cross-company & site-level RBAC check (Wave 2E)
      assertTenantAccess(currentUser, asset.company_id, 'asset');

      const canReadAssetInScope = hasPermissionInScope(currentUser, 'assets.read', {
        companyId: asset.company_id,
        siteId: asset.site_id,
      });
      const isPortalOnly = !canReadAssetInScope;
      if (!canReadAssetInScope) {
        const canSelfRead = hasPermissionInScope(currentUser, 'assets.self.read', {
          companyId: asset.company_id,
          allowSiteScopedWithinCompany: true,
          ownerEmployeeId: asset.assigned_employee_id,
        });
        if (!canSelfRead) {
          return res.status(403).json({
            error: 'Forbidden: You are not authorized to view this asset in its company/site scope.',
          });
        }
      }

      // Financial profiles (ordered newest first for revision history UI)
      const profiles = await activeDb.queryAll<any>(
        'SELECT * FROM asset_financial_profiles WHERE asset_id = ? ORDER BY profile_revision DESC',
        [assetId]
      );

      // Load disposal + adjustments asynchronously via IDatabaseProvider so valuation never touches sync SQLite
      const valCtx = await loadValuationContextForAssetsAsync([assetId], activeDb);

      // Resolve authoritative segmented valuation (effective-dated revisions + disposal cutoff + approved adjustments + engine)
      const asOf =
        typeof as_of_date === 'string' && as_of_date.trim()
          ? as_of_date.trim().slice(0, 10)
          : new Date().toISOString().split('T')[0];

      const valuation = resolveAssetValuationAsOf(asset, asOf, {
        profiles,
        disposal: valCtx.disposalsByAssetId.get(assetId) ?? null,
        adjustments: valCtx.adjustmentsByAssetId.get(assetId) ?? [],
        includeComparisons: true,
      });

      const activeProfile = valuation.effectiveProfile ?? profiles[0] ?? null;

      const slmResult = valuation.slmResult;
      const wdvResult = valuation.wdvResult;
      const adjustments = valuation.allAdjustments;
      const totalSignedAdjustment = valuation.approvedAdjustmentsTotal;

      // Compute warranty and AMC days remaining (FR-B-009)
      const asOfTime = new Date(asOf).getTime();
      let warrantyDaysRemaining: number | null = null;
      let amcDaysRemaining: number | null = null;
      if (asset.warranty_end_date) {
        const wEnd = new Date(asset.warranty_end_date).getTime();
        warrantyDaysRemaining = Math.ceil((wEnd - asOfTime) / (1000 * 60 * 60 * 24));
      }
      if (asset.amc_end_date) {
        const aEnd = new Date(asset.amc_end_date).getTime();
        amcDaysRemaining = Math.ceil((aEnd - asOfTime) / (1000 * 60 * 60 * 24));
      }

      asset.warrantyDaysRemaining = warrantyDaysRemaining;
      asset.amcDaysRemaining = amcDaysRemaining;
      asset.accumulatedDepreciation = valuation.accumulatedDepreciation;
      asset.netBookValue = valuation.netBookValue;
      asset.totalSignedAdjustment = totalSignedAdjustment;
      asset.approvedAdjustmentsTotal = totalSignedAdjustment;
      asset.isDisposedAsOf = valuation.isDisposedAsOf;
      asset.disposalDate = valuation.disposalDate;
      asset.disposalType = valuation.disposalType;
      asset.netBookValueAtDisposal = valuation.netBookValueAtDisposal;
      asset.expectedLifeEndDate = valuation.expectedLifeEndDate;

      // Custody events
      const custodyEvents = await activeDb.queryAll(
        `SELECT ace.*,
                fE.display_name as from_employee_name,
                tE.display_name as to_employee_name,
                u.display_name as actor_name
         FROM asset_custody_events ace
         LEFT JOIN employees fE ON fE.id = ace.from_employee_id
         LEFT JOIN employees tE ON tE.id = ace.to_employee_id
         LEFT JOIN users u ON u.id = ace.actor_user_id
         WHERE ace.asset_id = ?
         ORDER BY ace.id DESC`,
        [assetId]
      );

      // Movement history
      const movements = await activeDb.queryAll(
        `SELECT amh.*,
                fS.name as from_site_name,
                tS.name as to_site_name,
                u.display_name as performed_by_name
         FROM asset_movement_history amh
         LEFT JOIN sites fS ON fS.id = amh.from_site_id
         JOIN sites tS ON tS.id = amh.to_site_id
         LEFT JOIN users u ON u.id = amh.performed_by_user_id
         WHERE amh.asset_id = ?
         ORDER BY amh.id DESC`,
        [assetId]
      );

      // Documents
      const documents = await activeDb.queryAll(
        `SELECT d.*, u.display_name as uploaded_by_name, v.name as vendor_name
         FROM asset_documents d
         LEFT JOIN users u ON u.id = d.uploaded_by_user_id
         LEFT JOIN vendors v ON v.id = d.vendor_id
         WHERE d.asset_id = ? AND d.deleted_at IS NULL
         ORDER BY d.id DESC`,
        [assetId]
      );

      // Audit Logs
      const auditLogs = await activeDb.queryAll(
        `SELECT al.*, u.display_name as actor_name
         FROM audit_logs al
         LEFT JOIN users u ON u.id = al.actor_user_id
         WHERE al.target_type = 'ASSET' AND al.target_id = ?
         ORDER BY al.id DESC`,
        [assetId]
      );

      // AMC Renewal History
      const amcRenewals = await activeDb.queryAll(
        `SELECT r.*, v.name as amc_vendor_name, u.display_name as renewed_by_name
         FROM asset_amc_renewals r
         LEFT JOIN vendors v ON v.id = r.amc_vendor_id
         LEFT JOIN users u ON u.id = r.renewed_by_user_id
         WHERE r.asset_id = ?
         ORDER BY r.id DESC`,
        [assetId]
      );

      if (isPortalOnly) {
        const safeAsset = {
          ...asset,
          acquisition_cost: undefined,
          accumulatedDepreciation: undefined,
          netBookValue: undefined,
          totalSignedAdjustment: undefined,
          approvedAdjustmentsTotal: undefined,
          netBookValueAtDisposal: undefined,
          amc_cost: undefined,
        };
        return res.json({
          asset: safeAsset,
          activeProfile: null,
          profiles: [],
          slmResult: null,
          wdvResult: null,
          valuation: null,
          disposal: null,
          adjustments: [],
          custodyEvents,
          movements,
          documents: [],
          auditLogs: [],
          amcRenewals: [],
          asOfDate: asOf,
          portalScoped: true,
        });
      }

      res.json({
        asset,
        activeProfile,
        profiles,
        slmResult,
        wdvResult,
        valuation: {
          asOfDate: valuation.asOfDate,
          effectiveCalculationDate: valuation.effectiveCalculationDate,
          acquisitionCost: valuation.acquisitionCost,
          depreciableCost: valuation.depreciableCost,
          accumulatedDepreciation: valuation.accumulatedDepreciation,
          netBookValue: valuation.netBookValue,
          approvedAdjustmentsTotal: valuation.approvedAdjustmentsTotal,
          isDisposedAsOf: valuation.isDisposedAsOf,
          disposalDate: valuation.disposalDate,
          disposalType: valuation.disposalType,
          netBookValueAtDisposal: valuation.netBookValueAtDisposal,
          expectedLifeEndDate: valuation.expectedLifeEndDate,
        },
        disposal: valuation.disposal,
        adjustments,
        custodyEvents,
        movements,
        documents,
        auditLogs,
        amcRenewals,
        asOfDate: asOf,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load asset details');
    }
  });

  // Register New Asset (FR-B-001, FR-B-002: transactional sequence generation)
  app.post('/api/assets', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      assertPermissionInScope(currentUser, 'assets.create', {
        companyId: req.body?.company_id ? Number(req.body.company_id) : null,
        siteId: req.body?.site_id ? Number(req.body.site_id) : null,
      });

      const {
        company_id,
        asset_domain,
        asset_tag,
        name,
        description,
        category_id,
        asset_class_id,
        serial_number,
        manufacturer,
        model,
        hostname,
        site_id,
        department_id,
        assigned_employee_id,
        acquisition_vendor_id,
        amc_vendor_id,
        purchase_order_number,
        acquisition_date,
        acquisition_cost,
        currency_code = 'INR',
        capitalization_type = 'CAPITALIZED',
        ownership_type = 'OWNED',
        status = 'IN_STOCK',
        condition_code = 'GOOD',
        warranty_start_date,
        warranty_end_date,
        amc_start_date,
        amc_end_date,
        amc_cost,
        operational_useful_life_months,
        current_location_text,
        notes,
        // Financial Profile Initial Fields
        capitalization_date,
        in_service_date,
        depreciable_cost,
        book_method,
        residual_value,
        useful_life_months,
        book_wdv_rate = '0.40',
        depreciation_start_convention = 'NEXT_MONTH',
        depreciation_rounding = 'PER_PERIOD',
        hsn_code = null,
        itc_eligibility = 'ELIGIBLE',
        itc_claimed_amount = 0,
        gst_rate_pct = 18,
        shift_mode = 'SINGLE',
        residual_justification = null,
      } = req.body;

      const targetCompanyId = resolveTenantCompanyId(currentUser, company_id, true)!;
      const now = new Date().toISOString();
      const todayYmd = now.split('T')[0];

      const acqCostNum = Number(acquisition_cost);
      if (!Number.isFinite(acqCostNum) || acqCostNum < 0) {
        return res.status(400).json({ error: 'Acquisition Cost must be a valid non-negative number' });
      }
      const hasExplicitDepCost =
        depreciable_cost !== undefined && depreciable_cost !== null && String(depreciable_cost).trim() !== '';
      const depCostNum = hasExplicitDepCost ? Number(depreciable_cost) : acqCostNum;
      if (!Number.isFinite(depCostNum) || depCostNum < 0) {
        return res.status(400).json({ error: 'Depreciable Cost must be a valid non-negative number' });
      }

      // Optional asset class defaults when explicit financial parameters are omitted
      const classDefaults = asset_class_id
        ? await activeDb.queryOne<{
            default_useful_life_months?: number | null;
            default_residual_percent?: string | null;
            default_book_method?: 'SLM' | 'WDV' | null;
          }>(
            'SELECT default_useful_life_months, default_residual_percent, default_book_method FROM asset_classes WHERE id = ?',
            [Number(asset_class_id)]
          )
        : undefined;

      const resolvedBookMethod: 'SLM' | 'WDV' =
        book_method === 'WDV' || book_method === 'SLM'
          ? book_method
          : classDefaults?.default_book_method === 'WDV' || classDefaults?.default_book_method === 'SLM'
          ? classDefaults.default_book_method
          : 'SLM';

      const hasFinLife =
        useful_life_months !== undefined && useful_life_months !== null && String(useful_life_months).trim() !== '';
      const hasOpLife =
        operational_useful_life_months !== undefined &&
        operational_useful_life_months !== null &&
        String(operational_useful_life_months).trim() !== '';

      const resolvedFinLife = hasFinLife
        ? Number(useful_life_months)
        : hasOpLife
        ? Number(operational_useful_life_months)
        : Number(classDefaults?.default_useful_life_months) || 36;
      const resolvedOpLife = hasOpLife ? Number(operational_useful_life_months) : resolvedFinLife;

      if (
        !Number.isFinite(resolvedFinLife) ||
        resolvedFinLife < 1 ||
        !Number.isFinite(resolvedOpLife) ||
        resolvedOpLife < 1
      ) {
        return res.status(400).json({ error: 'Useful life (months) must be at least 1' });
      }

      const hasExplicitResidual =
        residual_value !== undefined && residual_value !== null && String(residual_value).trim() !== '';
      const resolvedResidualNum = hasExplicitResidual
        ? Number(residual_value)
        : classDefaults?.default_residual_percent !== undefined && classDefaults?.default_residual_percent !== null
        ? roundToMinor(depCostNum * (Number(classDefaults.default_residual_percent) / 100))
        : 0;
      if (!Number.isFinite(resolvedResidualNum) || resolvedResidualNum < 0) {
        return res.status(400).json({ error: 'Residual value must be a valid non-negative number' });
      }
      if (resolvedResidualNum > depCostNum) {
        return res.status(400).json({ error: 'Residual value cannot exceed depreciable cost' });
      }
      const normalizedShiftMode = ['SINGLE', 'DOUBLE', 'TRIPLE', 'NESD'].includes(String(shift_mode || 'SINGLE').toUpperCase())
        ? String(shift_mode || 'SINGLE').toUpperCase()
        : 'SINGLE';
      const normalizedItcEligibility = ['ELIGIBLE', 'BLOCKED_17_5', 'INELIGIBLE'].includes(String(itc_eligibility || 'ELIGIBLE').toUpperCase())
        ? String(itc_eligibility || 'ELIGIBLE').toUpperCase()
        : 'ELIGIBLE';
      const parsedItcClaimed = Math.max(0, Number(itc_claimed_amount) || 0);
      const parsedGstRate = Math.min(28, Math.max(0, Number(gst_rate_pct ?? 18) || 0));

      const resolvedAcqDate =
        acquisition_date && String(acquisition_date).trim() ? String(acquisition_date).trim() : todayYmd;
      const resolvedCapDate =
        capitalization_date && String(capitalization_date).trim()
          ? String(capitalization_date).trim()
          : resolvedAcqDate;
      const resolvedInServiceDate =
        in_service_date && String(in_service_date).trim()
          ? String(in_service_date).trim()
          : resolvedCapDate;

      // Enforce Locked Fiscal Period Guard: Reject backdated capitalization into an APPROVED close
      if (resolvedCapDate) {
        const lockedClose = await activeDb.queryOne<{ fiscal_year: string }>(
          `SELECT fiscal_year FROM financial_year_closes
           WHERE company_id = ? AND status = 'APPROVED' AND ? >= period_start AND ? <= period_end
           ORDER BY id DESC LIMIT 1`,
          [targetCompanyId, resolvedCapDate, resolvedCapDate]
        );
        if (lockedClose) {
          return res.status(400).json({
            error: `Period Lock Violation: Fiscal Year ${lockedClose.fiscal_year} is APPROVED and locked. Cannot register backdated assets in a closed period unless reopened by Finance.`,
          });
        }
      }

      // Retrieve company code
      const company = await activeDb.queryOne<{ code: string }>('SELECT code FROM companies WHERE id = ?', [
        targetCompanyId,
      ]);
      if (!company) {
        return res.status(400).json({ error: 'Invalid company' });
      }

      // Validate tenant ownership of site, department, assigned employee, vendors, and asset class
      if (site_id) {
        const siteRow = await activeDb.queryOne<{ company_id: number }>('SELECT company_id FROM sites WHERE id = ?', [
          Number(site_id),
        ]);
        if (!siteRow || Number(siteRow.company_id) !== targetCompanyId) {
          return res.status(403).json({ error: 'Site does not belong to target company' });
        }
      }
      if (department_id) {
        const deptRow = await activeDb.queryOne<{ company_id: number }>(
          'SELECT company_id FROM departments WHERE id = ?',
          [Number(department_id)]
        );
        if (!deptRow || Number(deptRow.company_id) !== targetCompanyId) {
          return res.status(403).json({ error: 'Department does not belong to target company' });
        }
      }
      if (assigned_employee_id) {
        const empRow = await activeDb.queryOne<{ company_id: number; employment_status?: string }>(
          'SELECT company_id, employment_status FROM employees WHERE id = ?',
          [Number(assigned_employee_id)]
        );
        if (!empRow || Number(empRow.company_id) !== targetCompanyId) {
          return res.status(403).json({ error: 'Assigned employee does not belong to target company' });
        }
        const empStatus = String(empRow.employment_status || 'ACTIVE').toUpperCase();
        if (empStatus === 'INACTIVE' || empStatus === 'LEFT') {
          return res.status(400).json({ error: `Cannot assign asset custody to an employee in ${empStatus} status.` });
        }
      }
      if (acquisition_vendor_id) {
        const vRow = await activeDb.queryOne<{ scope_company_id: number | null }>(
          'SELECT scope_company_id FROM vendors WHERE id = ?',
          [Number(acquisition_vendor_id)]
        );
        if (!vRow || (vRow.scope_company_id !== null && Number(vRow.scope_company_id) !== targetCompanyId)) {
          return res.status(403).json({ error: 'Acquisition vendor does not belong to target company' });
        }
      }
      if (amc_vendor_id) {
        const vRow = await activeDb.queryOne<{ scope_company_id: number | null }>(
          'SELECT scope_company_id FROM vendors WHERE id = ?',
          [Number(amc_vendor_id)]
        );
        if (!vRow || (vRow.scope_company_id !== null && Number(vRow.scope_company_id) !== targetCompanyId)) {
          return res.status(403).json({ error: 'AMC vendor does not belong to target company' });
        }
      }
      if (asset_class_id) {
        const clsRow = await activeDb.queryOne<{ scope_company_id: number | null }>(
          'SELECT scope_company_id FROM asset_classes WHERE id = ?',
          [Number(asset_class_id)]
        );
        if (!clsRow || (clsRow.scope_company_id !== null && Number(clsRow.scope_company_id) !== targetCompanyId)) {
          return res.status(403).json({ error: 'Asset class does not belong to target company' });
        }
      }
      const normalizedInitialStatus = String(assigned_employee_id ? 'IN_USE' : status || 'IN_STOCK').toUpperCase();
      if (normalizedInitialStatus === 'DISPOSED' || normalizedInitialStatus === 'WRITTEN_OFF') {
        return res.status(400).json({ error: 'Cannot register a new asset directly in DISPOSED or WRITTEN_OFF status.' });
      }

      const categoryRow = await activeDb.queryOne<{ id: number; code: string; name: string }>(
        'SELECT id, code, name FROM asset_categories WHERE id = ?',
        [Number(category_id)]
      );
      if (!categoryRow) {
        return res.status(400).json({ error: 'Selected Asset Category does not exist.' });
      }
      const explicitDomain =
        asset_domain !== undefined && asset_domain !== null && String(asset_domain).trim() !== ''
          ? String(asset_domain).trim().toUpperCase()
          : '';
      if (explicitDomain && explicitDomain !== 'ITAM' && explicitDomain !== 'EAM') {
        return res.status(400).json({ error: "asset_domain must be either 'ITAM' or 'EAM'." });
      }
      const inferredFromCategory = classifyCategoryDomain(categoryRow);
      const resolvedAssetDomain =
        explicitDomain === 'ITAM' || explicitDomain === 'EAM'
          ? (explicitDomain as 'ITAM' | 'EAM')
          : inferredFromCategory === 'EAM'
          ? 'EAM'
          : 'ITAM';
      if (!isCategoryAllowedInDomain(categoryRow, resolvedAssetDomain)) {
        return res.status(400).json({
          error: `Domain mismatch: Category '${categoryRow.name}' (${categoryRow.code}) belongs to ${inferredFromCategory} and cannot be registered under ${resolvedAssetDomain}.`,
        });
      }

      // Transactionally allocate next sequence number
      const created = await activeDb.withTransaction(async (tx) => {
        const seqRow = await tx.queryOne<{ last_value: number }>(
          'SELECT last_value FROM asset_number_sequences WHERE company_id = ? AND sequence_name = ?',
          [targetCompanyId, 'ASSET']
        );

        const nextSeq = (seqRow ? Number(seqRow.last_value) : 0) + 1;

        if (seqRow) {
          await tx.execute(
            'UPDATE asset_number_sequences SET last_value = ?, updated_at = ? WHERE company_id = ? AND sequence_name = ?',
            [nextSeq, now, targetCompanyId, 'ASSET']
          );
        } else {
          await tx.execute(
            'INSERT INTO asset_number_sequences (company_id, sequence_name, last_value, updated_at) VALUES (?, ?, ?, ?)',
            [targetCompanyId, 'ASSET', nextSeq, now]
          );
        }

        const paddedSeq = String(nextSeq).padStart(6, '0');
        const assetNumber = `INA-${company.code}-${paddedSeq}`;

        // Insert Asset
        const newAssetId = await tx.executeInsert(
          `INSERT INTO assets (
             company_id, asset_domain, asset_number, asset_tag, name, description, category_id, asset_class_id,
             serial_number, manufacturer, model, hostname, site_id, department_id, assigned_employee_id,
             acquisition_vendor_id, amc_vendor_id, purchase_order_number, acquisition_date, acquisition_cost,
             currency_code, capitalization_type, ownership_type, status, condition_code,
             warranty_start_date, warranty_end_date, amc_start_date, amc_end_date, amc_cost, amc_currency_code,
             operational_useful_life_months, current_location_text, notes,
             hsn_code, itc_eligibility, itc_claimed_amount, gst_rate_pct, shift_mode, residual_justification,
             created_at, created_by_user_id, updated_at, updated_by_user_id
           ) VALUES (
             ?, ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?,
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?
           )`,
          [
            targetCompanyId,
            resolvedAssetDomain,
            assetNumber,
            asset_tag || null,
            name,
            description || null,
            category_id,
            asset_class_id || null,
            serial_number || null,
            manufacturer || null,
            model || null,
            hostname || null,
            site_id,
            department_id || null,
            assigned_employee_id || null,
            acquisition_vendor_id || null,
            amc_vendor_id || null,
            purchase_order_number || null,
            resolvedAcqDate,
            acqCostNum.toFixed(2),
            currency_code,
            capitalization_type,
            ownership_type,
            assigned_employee_id ? 'IN_USE' : status,
            condition_code,
            warranty_start_date || null,
            warranty_end_date || null,
            amc_start_date || null,
            amc_end_date || null,
            amc_cost ? String(amc_cost) : null,
            amc_cost ? currency_code : null,
            resolvedOpLife,
            current_location_text || null,
            notes || null,
            hsn_code ? String(hsn_code).trim().slice(0, 32) : null,
            normalizedItcEligibility,
            normalizedItcEligibility === 'ELIGIBLE' ? roundToMinor(parsedItcClaimed) : 0,
            parsedGstRate,
            normalizedShiftMode,
            residual_justification ? String(residual_justification).trim().slice(0, 500) : null,
            now,
            currentUser.id,
            now,
            currentUser.id,
          ]
        );

        // Resolve company-owned primary financial book (never hardcode financial_book_id = 1)
        let primaryBook = await tx.queryOne<{ id: number; currency_code: string | null }>(
          `SELECT id, currency_code
           FROM financial_books
           WHERE company_id = ?
           ORDER BY CASE WHEN is_primary = 1 THEN 0 ELSE 1 END ASC, id ASC
           LIMIT 1`,
          [targetCompanyId]
        );
        if (!primaryBook) {
          const compMeta = await tx.queryOne<{ base_currency_code: string | null; fiscal_year_start_month: number | null }>(
            'SELECT base_currency_code, fiscal_year_start_month FROM companies WHERE id = ?',
            [targetCompanyId]
          );
          const bookCurrency = compMeta?.base_currency_code || currency_code || 'INR';
          const fyStartMonth = Number(compMeta?.fiscal_year_start_month || 4);
          const newBookId = await tx.executeInsert(
            `INSERT INTO financial_books (
               company_id, book_code, book_name, book_type, currency_code,
               financial_year_start_month, is_primary, is_active, created_at, updated_at
             ) VALUES (?, 'CORPORATE', 'Corporate Statutory Book', 'STATUTORY', ?, ?, 1, 1, ?, ?)`,
            [targetCompanyId, bookCurrency, fyStartMonth, now, now]
          );
          primaryBook = { id: Number(newBookId), currency_code: bookCurrency };
        }

        // Initial Financial Profile bound strictly to the target company's primary financial book
        await tx.execute(
          `INSERT INTO asset_financial_profiles (
             company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
             capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
             book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
             effective_from, change_reason, created_by_user_id, created_at, approved_by_user_id, approved_at
           ) VALUES (
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?
           )`,
          [
            targetCompanyId,
            newAssetId,
            Number(primaryBook.id),
            1,
            resolvedCapDate,
            resolvedInServiceDate,
            capitalization_type,
            depCostNum.toFixed(2),
            primaryBook.currency_code || currency_code,
            resolvedResidualNum.toFixed(2),
            resolvedFinLife,
            resolvedBookMethod,
            resolvedBookMethod === 'WDV' ? String(book_wdv_rate || '0.40') : null,
            resolvedBookMethod === 'WDV' ? 'NOMINAL_ANNUAL_DIV_12' : null,
            depreciation_start_convention,
            depreciation_rounding,
            resolvedCapDate,
            'Initial asset registration',
            currentUser.id,
            now,
            currentUser.id,
            now,
          ]
        );

        // If employee assigned, create initial custody event
        if (assigned_employee_id) {
          await tx.execute(
            `INSERT INTO asset_custody_events (
               company_id, asset_id, event_type, from_employee_id, to_employee_id,
               effective_at, return_condition, notes, actor_user_id, acknowledged_by_employee_id, acknowledged_at, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              targetCompanyId,
              newAssetId,
              'ISSUE',
              null,
              assigned_employee_id,
              resolvedInServiceDate,
              condition_code,
              'Initial assignment on asset registration',
              currentUser.id,
              assigned_employee_id,
              resolvedInServiceDate,
              now,
            ]
          );
        }

        // Audit log
        await appendAuditLog(tx, {
          companyId: targetCompanyId,
          siteId: site_id ? Number(site_id) : null,
          targetType: 'ASSET',
          targetId: Number(newAssetId),
          eventType: 'ASSET_REGISTERED',
          actorUserId: currentUser.id,
          occurredAt: now,
          after: {
            assetNumber,
            name,
            acquisition_cost: acqCostNum.toFixed(2),
            depreciable_cost: depCostNum.toFixed(2),
            acquisition_date: resolvedAcqDate,
            capitalization_date: resolvedCapDate,
            in_service_date: resolvedInServiceDate,
            useful_life_months: resolvedFinLife,
            operational_useful_life_months: resolvedOpLife,
            book_method: resolvedBookMethod,
          },
          reason: 'New asset registered via Asset Register',
        });

        return { id: newAssetId, assetNumber };
      });

      res.status(201).json(created);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to register asset');
    }
  });

  // Bulk Import Assets via Finance Excel (.xlsx) or CSV (Wave 6H — Unified Stage-2 Engine & Batch Governance)
  app.post('/api/assets/import-csv', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const {
        company_id,
        asset_domain,
        csv_content,
        file_base64,
        rows,
        filename,
        auto_create_locations,
        skip_invalid_or_duplicates,
      } = req.body || {};

      const targetCompanyId = resolveTenantCompanyId(currentUser, company_id, true)!;
      assertPermissionInScope(currentUser, 'assets.import', { companyId: targetCompanyId });

      if (
        (!csv_content || typeof csv_content !== 'string') &&
        (!file_base64 || typeof file_base64 !== 'string') &&
        (!Array.isArray(rows) || rows.length === 0)
      ) {
        return res.status(400).json({ error: 'Provide csv_content, file_base64 (.xlsx), or rows array.' });
      }

      const parsed = await parseSpreadsheetInput({
        rows: Array.isArray(rows) && rows.length > 0 ? rows : undefined,
        csv_content: typeof csv_content === 'string' ? csv_content : undefined,
        file_base64: typeof file_base64 === 'string' ? file_base64 : undefined,
        filename: typeof filename === 'string' ? filename : undefined,
      });

      if (parsed.rows.length === 0) {
        return res.status(400).json({ error: 'Uploaded file contains no data rows.' });
      }

      // Enforce Finance/Administrator permission when restricted financial/opening-balance columns are populated
      const isFinanceOrAdmin = hasPermissionInScope(currentUser, 'financial.profiles.create', {
        companyId: targetCompanyId,
      });
      if (!isFinanceOrAdmin) {
        const restrictedNormKeys = new Set([
          'acquisitioncost',
          'acqcost',
          'purchasedprice',
          'purchaseprice',
          'cost',
          'price',
          'depreciablecost',
          'depcost',
          'capitalizationdate',
          'capdate',
          'inservicedate',
          'dateputtouse',
          'puttousedate',
          'bookmethod',
          'method',
          'usefullifemonths',
          'usefullife',
          'lifespan',
          'financiallife',
          'residualvalue',
          'salvagevalue',
          'bookwdvrate',
          'wdvrate',
          'isdepapplicable',
          'accumulateddepreciation',
          'openingaccumulateddepreciation',
          'openingbalanceasof',
          'taxopeningwdv',
          'expectedlifeenddate',
          'glaccount',
          'glaccountcode',
        ]);
        for (let idx = 0; idx < parsed.rows.length; idx++) {
          const r = parsed.rows[idx] || {};
          const presentRestricted = Object.entries(r)
            .filter(([k, v]) => {
              const norm = String(k).toLowerCase().replace(/[\s_-]+/g, '');
              return restrictedNormKeys.has(norm) && String(v ?? '').trim() !== '';
            })
            .map(([k]) => k);
          if (presentRestricted.length > 0) {
            return res.status(403).json({
              error: `Only Finance or Administrators can import restricted financial columns (${presentRestricted.join(', ')}). Found restricted values in row ${idx + 2}.`,
            });
          }
        }
      }

      const rawHashSource =
        typeof file_base64 === 'string' && file_base64.trim()
          ? Buffer.from(file_base64.trim(), 'base64')
          : typeof csv_content === 'string' && csv_content.trim()
          ? Buffer.from(csv_content, 'utf8')
          : Buffer.from(JSON.stringify(parsed.rows), 'utf8');
      const fileSha256 = crypto.createHash('sha256').update(rawHashSource).digest('hex');

      const importDomainRaw = typeof asset_domain === 'string' ? asset_domain.trim().toUpperCase() : '';
      const result = await executeValidatedAssetImport(currentUser, targetCompanyId, parsed.rows, {
        filename:
          typeof filename === 'string' && filename.trim()
            ? filename.trim()
            : `bulk_import.${parsed.fileFormat.toLowerCase()}`,
        fileFormat: parsed.fileFormat,
        fileSha256,
        skipInvalidOrDuplicates: skip_invalid_or_duplicates !== false,
        autoCreateLocations: Boolean(auto_create_locations),
        openingBalanceStatus: isFinanceOrAdmin ? 'APPROVED' : 'DRAFT',
        assetDomain: importDomainRaw === 'ITAM' || importDomainRaw === 'EAM' ? importDomainRaw : undefined,
      });

      if (!result.success) {
        return res.status(400).json({
          ...result,
          count: result.importedCount,
          skippedCount: result.duplicateCount,
          error:
            result.errors[0] ||
            (result.duplicateCount > 0
              ? `All ${result.duplicateCount} rows were duplicates and skipped.`
              : 'No valid rows were eligible for import.'),
        });
      }

      res.json({
        ...result,
        count: result.importedCount,
        skippedCount: result.duplicateCount,
      });
    } catch (err: any) {
      if (err instanceof HttpError) {
        return res.status(err.status).json({ error: err.message, errors: [err.message] });
      }
      return handleRouteError(res, err, 'Bulk asset import failed');
    }
  });

  // Update asset fields (cannot update asset_number or company_id per FR-C-001)
  app.put('/api/assets/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const assetId = Number(req.params.id);
      const currentUser: AuthenticatedUser = (req as any).user;
      assertPermissionInScope(currentUser, 'assets.update');

      const existing = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!existing) {
        return res.status(404).json({ error: 'Asset not found' });
      }

      assertTenantAccess(currentUser, existing.company_id, 'asset');

      const now = new Date().toISOString();
      const body = req.body || {};

      const cleanOptStr = (val: any, fallback: any) => {
        if (val === undefined) return fallback;
        if (val === null) return null;
        const trimmed = String(val).trim();
        return trimmed.length > 0 ? trimmed : null;
      };

      const cleanOptNum = (val: any, fallback: any) => {
        if (val === undefined) return fallback;
        if (val === null || val === '') return null;
        const n = Number(val);
        return Number.isFinite(n) ? n : fallback;
      };

      const name = body.name !== undefined ? String(body.name).trim() : existing.name;
      if (!name) {
        return res.status(400).json({ error: 'Asset name is required' });
      }

      const asset_tag = cleanOptStr(body.asset_tag, existing.asset_tag);
      const description = cleanOptStr(body.description, existing.description);
      const category_id = body.category_id !== undefined ? Number(body.category_id) : existing.category_id;
      const requestedDomainRaw =
        body.asset_domain !== undefined && body.asset_domain !== null && String(body.asset_domain).trim() !== ''
          ? String(body.asset_domain).trim().toUpperCase()
          : '';
      if (requestedDomainRaw && requestedDomainRaw !== 'ITAM' && requestedDomainRaw !== 'EAM') {
        return res.status(400).json({ error: "asset_domain must be either 'ITAM' or 'EAM'." });
      }
      const nextAssetDomain = requestedDomainRaw
        ? (requestedDomainRaw as 'ITAM' | 'EAM')
        : normalizeAssetDomain(existing.asset_domain, 'ITAM');
      const editCategoryRow = await activeDb.queryOne<{ id: number; code: string; name: string }>(
        'SELECT id, code, name FROM asset_categories WHERE id = ?',
        [Number(category_id)]
      );
      if (!editCategoryRow) {
        return res.status(400).json({ error: 'Selected Asset Category does not exist.' });
      }
      if (!isCategoryAllowedInDomain(editCategoryRow, nextAssetDomain)) {
        return res.status(400).json({
          error: `Domain mismatch: Category '${editCategoryRow.name}' (${editCategoryRow.code}) cannot be assigned to a ${nextAssetDomain} asset.`,
        });
      }
      const asset_class_id = cleanOptNum(body.asset_class_id, existing.asset_class_id);
      const serial_number = cleanOptStr(body.serial_number, existing.serial_number);
      const manufacturer = cleanOptStr(body.manufacturer, existing.manufacturer);
      const model = cleanOptStr(body.model, existing.model);
      const hostname = cleanOptStr(body.hostname, existing.hostname);
      const site_id = body.site_id !== undefined ? Number(body.site_id) : existing.site_id;
      const department_id = cleanOptNum(body.department_id, existing.department_id);
      const acquisition_vendor_id = cleanOptNum(body.acquisition_vendor_id, existing.acquisition_vendor_id);
      const amc_vendor_id = cleanOptNum(body.amc_vendor_id, existing.amc_vendor_id);
      const purchase_order_number = cleanOptStr(body.purchase_order_number, existing.purchase_order_number);
      const ownership_type = body.ownership_type !== undefined ? String(body.ownership_type) : existing.ownership_type;
      const acquisition_date = cleanOptStr(body.acquisition_date, existing.acquisition_date);
      let acquisition_cost = existing.acquisition_cost;
      if (
        body.acquisition_cost !== undefined &&
        body.acquisition_cost !== null &&
        String(body.acquisition_cost).trim() !== ''
      ) {
        const parsedAcqCost = Number(body.acquisition_cost);
        if (!Number.isFinite(parsedAcqCost) || parsedAcqCost < 0) {
          return res.status(400).json({ error: 'Acquisition Cost must be a valid non-negative number' });
        }
        const nextAcqCostStr = parsedAcqCost.toFixed(2);
        const prevAcqCostStr = Number(existing.acquisition_cost || 0).toFixed(2);
        if (nextAcqCostStr !== prevAcqCostStr) {
          assertPermissionInScope(currentUser, 'financial.profiles.revise', {
            companyId: existing.company_id,
            requiresCompanyWide: true,
          });
          acquisition_cost = nextAcqCostStr;
        }
      }
      const condition_code = body.condition_code !== undefined ? String(body.condition_code) : existing.condition_code;
      const status = body.status !== undefined ? String(body.status) : existing.status;
      const warranty_start_date = cleanOptStr(body.warranty_start_date, existing.warranty_start_date);
      const warranty_end_date = cleanOptStr(body.warranty_end_date, existing.warranty_end_date);
      const amc_start_date = cleanOptStr(body.amc_start_date, existing.amc_start_date);
      const amc_end_date = cleanOptStr(body.amc_end_date, existing.amc_end_date);
      const amc_cost =
        body.amc_cost !== undefined
          ? body.amc_cost === null || String(body.amc_cost).trim() === ''
            ? null
            : String(Number(body.amc_cost).toFixed(2))
          : existing.amc_cost;
      const operational_useful_life_months =
        body.operational_useful_life_months !== undefined && body.operational_useful_life_months !== ''
          ? Number(body.operational_useful_life_months)
          : existing.operational_useful_life_months;
      const current_location_text = cleanOptStr(body.current_location_text, existing.current_location_text);
      const notes = cleanOptStr(body.notes, existing.notes);
      const reason = cleanOptStr(body.reason, 'General asset property update') || 'General asset property update';
      const hsn_code = body.hsn_code !== undefined ? cleanOptStr(body.hsn_code, existing.hsn_code) : (existing.hsn_code ?? null);
      const itc_eligibility =
        body.itc_eligibility !== undefined && ['ELIGIBLE', 'BLOCKED_17_5', 'INELIGIBLE'].includes(String(body.itc_eligibility).toUpperCase())
          ? String(body.itc_eligibility).toUpperCase()
          : (existing.itc_eligibility || 'ELIGIBLE');
      const itc_claimed_amount =
        body.itc_claimed_amount !== undefined
          ? itc_eligibility === 'ELIGIBLE' ? Math.max(0, Number(body.itc_claimed_amount) || 0) : 0
          : Number(existing.itc_claimed_amount || 0);
      const gst_rate_pct =
        body.gst_rate_pct !== undefined
          ? Math.min(28, Math.max(0, Number(body.gst_rate_pct) || 0))
          : Number(existing.gst_rate_pct ?? 18);
      const shift_mode =
        body.shift_mode !== undefined && ['SINGLE', 'DOUBLE', 'TRIPLE', 'NESD'].includes(String(body.shift_mode).toUpperCase())
          ? String(body.shift_mode).toUpperCase()
          : (existing.shift_mode || 'SINGLE');
      const residual_justification =
        body.residual_justification !== undefined
          ? cleanOptStr(body.residual_justification, existing.residual_justification)
          : (existing.residual_justification ?? null);

      const acqDateChanged =
        String(acquisition_date || '').slice(0, 10) !== String(existing.acquisition_date || '').slice(0, 10);
      const acqCostChanged =
        Math.abs(Number(acquisition_cost || 0) - Number(existing.acquisition_cost || 0)) > 0.009;
      if (acqDateChanged || acqCostChanged) {
        const checkDates = [
          existing.acquisition_date ? String(existing.acquisition_date).slice(0, 10) : null,
          acquisition_date ? String(acquisition_date).slice(0, 10) : null,
        ].filter((d): d is string => Boolean(d));
        for (const chkDate of checkDates) {
          const lockedClose = await activeDb.queryOne<{ fiscal_year: string }>(
            `SELECT fiscal_year FROM financial_year_closes
             WHERE company_id = ? AND status = 'APPROVED' AND ? >= period_start AND ? <= period_end
             ORDER BY id DESC LIMIT 1`,
            [existing.company_id, chkDate, chkDate]
          );
          if (lockedClose) {
            return res.status(409).json({
              error: `Period Lock Violation: Fiscal Year ${lockedClose.fiscal_year} is APPROVED and locked. Acquisition cost/date (${chkDate}) cannot be modified via Register Edit unless reopened by Finance.`,
            });
          }
        }
      }

      const existingStatusUpper = String(existing.status || '').toUpperCase();
      const nextStatusUpper = String(status || '').toUpperCase();
      const TERMINAL_STATUSES = new Set(['DISPOSED', 'WRITTEN_OFF']);
      const ALLOWED_ASSET_TRANSITIONS: Record<string, Set<string>> = {
        IN_STOCK: new Set(['IN_STOCK', 'IN_USE', 'IN_REPAIR', 'UNDER_MAINTENANCE', 'PENDING_DISPOSAL', 'RETIRED', 'MISSING']),
        IN_USE: new Set(['IN_USE', 'IN_STOCK', 'IN_REPAIR', 'UNDER_MAINTENANCE', 'PENDING_DISPOSAL', 'RETIRED', 'MISSING']),
        IN_REPAIR: new Set(['IN_REPAIR', 'IN_STOCK', 'IN_USE', 'UNDER_MAINTENANCE', 'PENDING_DISPOSAL', 'RETIRED']),
        UNDER_MAINTENANCE: new Set(['UNDER_MAINTENANCE', 'IN_STOCK', 'IN_USE', 'IN_REPAIR', 'PENDING_DISPOSAL', 'RETIRED']),
        MISSING: new Set(['MISSING', 'IN_STOCK', 'IN_USE', 'PENDING_DISPOSAL', 'RETIRED']),
        PENDING_DISPOSAL: new Set(['PENDING_DISPOSAL', 'IN_STOCK', 'RETIRED']),
        RETIRED: new Set(['RETIRED', 'PENDING_DISPOSAL']),
        DISPOSED: new Set(['DISPOSED']),
        WRITTEN_OFF: new Set(['WRITTEN_OFF']),
      };

      // Block prohibited modifications to disposed / written-off assets (allow notes-only annotation only if no core fields changed)
      if (TERMINAL_STATUSES.has(existingStatusUpper)) {
        const prohibitedMutation =
          nextStatusUpper !== existingStatusUpper ||
          name !== existing.name ||
          (asset_tag || null) !== (existing.asset_tag || null) ||
          Number(category_id) !== Number(existing.category_id) ||
          (asset_class_id ?? null) !== (existing.asset_class_id ?? null) ||
          Number(site_id) !== Number(existing.site_id) ||
          (department_id ?? null) !== (existing.department_id ?? null) ||
          (acquisition_vendor_id ?? null) !== (existing.acquisition_vendor_id ?? null) ||
          (amc_vendor_id ?? null) !== (existing.amc_vendor_id ?? null) ||
          String(acquisition_date || '') !== String(existing.acquisition_date || '') ||
          String(acquisition_cost || '') !== String(existing.acquisition_cost || '') ||
          (current_location_text || null) !== (existing.current_location_text || null);
        if (prohibitedMutation) {
          return res.status(409).json({
            error: `Prohibited modification: Asset ${existing.asset_number} is in terminal ${existingStatusUpper} status and its core, location, or financial attributes cannot be altered.`,
          });
        }
      }

      if (nextStatusUpper !== existingStatusUpper) {
        if (TERMINAL_STATUSES.has(nextStatusUpper)) {
          return res.status(400).json({
            error: `Direct transition to ${nextStatusUpper} via register edit is prohibited. Use the governed Asset Disposal workflow.`,
          });
        }
        const allowedTargets = ALLOWED_ASSET_TRANSITIONS[existingStatusUpper];
        if (allowedTargets && !allowedTargets.has(nextStatusUpper)) {
          return res.status(400).json({
            error: `Invalid asset lifecycle transition from ${existingStatusUpper} to ${nextStatusUpper}.`,
          });
        }
      }

      if (asset_tag && asset_tag !== existing.asset_tag) {
        const dupTag = await activeDb.queryOne<{ id: number; asset_number: string }>(
          'SELECT id, asset_number FROM assets WHERE asset_tag = ? AND id != ?',
          [asset_tag, assetId]
        );
        if (dupTag) {
          return res.status(400).json({
            error: `Physical Asset Tag '${asset_tag}' is already assigned to asset ${dupTag.asset_number}.`,
          });
        }
      }

      if (site_id !== undefined && site_id !== null && Number(site_id) !== Number(existing.site_id)) {
        const siteRow = await activeDb.queryOne<{ company_id: number }>('SELECT company_id FROM sites WHERE id = ?', [
          Number(site_id),
        ]);
        if (!siteRow || Number(siteRow.company_id) !== Number(existing.company_id)) {
          return res.status(403).json({ error: 'Target site does not belong to asset company' });
        }
      }
      if (department_id !== undefined && department_id !== null && Number(department_id) !== Number(existing.department_id)) {
        const deptRow = await activeDb.queryOne<{ company_id: number }>(
          'SELECT company_id FROM departments WHERE id = ?',
          [Number(department_id)]
        );
        if (!deptRow || Number(deptRow.company_id) !== Number(existing.company_id)) {
          return res.status(403).json({ error: 'Target department does not belong to asset company' });
        }
      }
      if (acquisition_vendor_id !== undefined && acquisition_vendor_id !== null && Number(acquisition_vendor_id) !== Number(existing.acquisition_vendor_id)) {
        const vRow = await activeDb.queryOne<{ scope_company_id: number | null }>(
          'SELECT scope_company_id FROM vendors WHERE id = ?',
          [Number(acquisition_vendor_id)]
        );
        if (!vRow || (vRow.scope_company_id !== null && Number(vRow.scope_company_id) !== Number(existing.company_id))) {
          return res.status(403).json({ error: 'Acquisition vendor does not belong to asset company' });
        }
      }
      if (amc_vendor_id !== undefined && amc_vendor_id !== null && Number(amc_vendor_id) !== Number(existing.amc_vendor_id)) {
        const vRow = await activeDb.queryOne<{ scope_company_id: number | null }>(
          'SELECT scope_company_id FROM vendors WHERE id = ?',
          [Number(amc_vendor_id)]
        );
        if (!vRow || (vRow.scope_company_id !== null && Number(vRow.scope_company_id) !== Number(existing.company_id))) {
          return res.status(403).json({ error: 'AMC vendor does not belong to asset company' });
        }
      }
      if (asset_class_id !== undefined && asset_class_id !== null && Number(asset_class_id) !== Number(existing.asset_class_id)) {
        const clsRow = await activeDb.queryOne<{ scope_company_id: number | null }>(
          'SELECT scope_company_id FROM asset_classes WHERE id = ?',
          [Number(asset_class_id)]
        );
        if (!clsRow || (clsRow.scope_company_id !== null && Number(clsRow.scope_company_id) !== Number(existing.company_id))) {
          return res.status(403).json({ error: 'Asset class does not belong to asset company' });
        }
      }

      const siteChanged = Number(site_id) !== Number(existing.site_id);
      const locationChanged = (current_location_text || null) !== (existing.current_location_text || null);

      await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          `UPDATE assets SET
             asset_domain = ?, asset_tag = ?, name = ?, description = ?, category_id = ?, asset_class_id = ?, serial_number = ?,
             manufacturer = ?, model = ?, hostname = ?, site_id = ?, department_id = ?,
             acquisition_vendor_id = ?, amc_vendor_id = ?, purchase_order_number = ?, ownership_type = ?,
             acquisition_date = ?, acquisition_cost = ?,
             condition_code = ?, status = ?, warranty_start_date = ?, warranty_end_date = ?,
             amc_start_date = ?, amc_end_date = ?, amc_cost = ?, operational_useful_life_months = ?,
             current_location_text = ?, notes = ?,
             hsn_code = ?, itc_eligibility = ?, itc_claimed_amount = ?, gst_rate_pct = ?, shift_mode = ?, residual_justification = ?,
             updated_at = ?, updated_by_user_id = ?
           WHERE id = ?`,
          [
            nextAssetDomain,
            asset_tag,
            name,
            description,
            category_id,
            asset_class_id,
            serial_number,
            manufacturer,
            model,
            hostname,
            site_id,
            department_id,
            acquisition_vendor_id,
            amc_vendor_id,
            purchase_order_number,
            ownership_type,
            acquisition_date,
            acquisition_cost,
            condition_code,
            status,
            warranty_start_date,
            warranty_end_date,
            amc_start_date,
            amc_end_date,
            amc_cost,
            operational_useful_life_months,
            current_location_text,
            notes,
            hsn_code,
            itc_eligibility,
            itc_claimed_amount,
            gst_rate_pct,
            shift_mode,
            residual_justification,
            now,
            currentUser.id,
            assetId,
          ]
        );

        if (siteChanged || locationChanged) {
          await tx.execute(
            `INSERT INTO asset_movement_history (
               company_id, asset_id, from_site_id, to_site_id, from_location_text, to_location_text,
               effective_at, reason, notes, performed_by_user_id, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              existing.company_id,
              assetId,
              existing.site_id,
              site_id,
              existing.current_location_text,
              current_location_text,
              now.split('T')[0],
              reason,
              'Updated via Asset Register edit',
              currentUser.id,
              now,
            ]
          );
        }

        const beforeSnapshot = {
          asset_tag: existing.asset_tag,
          name: existing.name,
          category_id: existing.category_id,
          asset_class_id: existing.asset_class_id,
          serial_number: existing.serial_number,
          manufacturer: existing.manufacturer,
          model: existing.model,
          hostname: existing.hostname,
          site_id: existing.site_id,
          department_id: existing.department_id,
          acquisition_vendor_id: existing.acquisition_vendor_id,
          amc_vendor_id: existing.amc_vendor_id,
          purchase_order_number: existing.purchase_order_number,
          ownership_type: existing.ownership_type,
          acquisition_date: existing.acquisition_date,
          acquisition_cost: existing.acquisition_cost,
          status: existing.status,
          condition_code: existing.condition_code,
          warranty_start_date: existing.warranty_start_date,
          warranty_end_date: existing.warranty_end_date,
          amc_start_date: existing.amc_start_date,
          amc_end_date: existing.amc_end_date,
          amc_cost: existing.amc_cost,
          operational_useful_life_months: existing.operational_useful_life_months,
          current_location_text: existing.current_location_text,
        };
        const afterSnapshot = {
          asset_tag,
          name,
          category_id,
          asset_class_id,
          serial_number,
          manufacturer,
          model,
          hostname,
          site_id,
          department_id,
          acquisition_vendor_id,
          amc_vendor_id,
          purchase_order_number,
          ownership_type,
          acquisition_date,
          acquisition_cost,
          status,
          condition_code,
          warranty_start_date,
          warranty_end_date,
          amc_start_date,
          amc_end_date,
          amc_cost,
          operational_useful_life_months,
          current_location_text,
        };

        await appendAuditLog(tx, {
          companyId: Number(existing.company_id),
          siteId: site_id ? Number(site_id) : existing.site_id ? Number(existing.site_id) : null,
          targetType: 'ASSET',
          targetId: assetId,
          eventType: 'ASSET_UPDATED',
          actorUserId: currentUser.id,
          occurredAt: now,
          before: beforeSnapshot,
          after: afterSnapshot,
          reason,
        });
      });

      const updated = await activeDb.queryOne('SELECT * FROM assets WHERE id = ?', [assetId]);
      res.json({ success: true, asset: updated });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to update asset');
    }
  });

  // Get AMC Renewal History for an Asset
  app.get('/api/assets/:id/amc-renewals', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const assetId = Number(req.params.id);
      const currentUser: AuthenticatedUser = (req as any).user;
      const asset = await activeDb.queryOne<any>('SELECT id, company_id FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset');

      const renewals = await activeDb.queryAll(
        `SELECT r.*, v.name as amc_vendor_name, u.display_name as renewed_by_name
         FROM asset_amc_renewals r
         LEFT JOIN vendors v ON v.id = r.amc_vendor_id
         LEFT JOIN users u ON u.id = r.renewed_by_user_id
         WHERE r.asset_id = ?
         ORDER BY r.id DESC`,
        [assetId]
      );

      res.json({ renewals });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load AMC renewal history');
    }
  });

  // Process AMC Renewal / Enrollment for an Asset
  app.post('/api/assets/:id/amc-renewal', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const assetId = Number(req.params.id);
      const currentUser: AuthenticatedUser = (req as any).user;
      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset');
      assertPermissionInScope(currentUser, 'assets.update', {
        companyId: Number(asset.company_id),
        siteId: asset.site_id ? Number(asset.site_id) : null,
      });

      if (asset.status === 'DISPOSED') {
        return res.status(400).json({ error: 'Cannot renew AMC contract for a disposed asset.' });
      }

      const {
        amc_vendor_id,
        contract_number,
        new_amc_start_date,
        new_amc_end_date,
        amc_cost,
        currency_code = asset.amc_currency_code || asset.currency_code || 'INR',
        renewal_duration_months,
        sla_terms,
        po_number,
        invoice_number,
        notes,
      } = req.body || {};

      if (!new_amc_start_date || !new_amc_end_date) {
        return res.status(400).json({ error: 'New AMC start date and end date are required.' });
      }

      if (new Date(new_amc_end_date).getTime() <= new Date(new_amc_start_date).getTime()) {
        return res.status(400).json({ error: 'AMC end date must be after the AMC start date.' });
      }

      const costNum =
        amc_cost !== undefined && amc_cost !== null && String(amc_cost).trim() !== '' ? Number(amc_cost) : 0;
      if (!Number.isFinite(costNum) || costNum < 0) {
        return res.status(400).json({ error: 'AMC cost must be a valid non-negative amount.' });
      }
      const formattedCost = costNum.toFixed(2);
      const resolvedVendorId = amc_vendor_id ? Number(amc_vendor_id) : asset.amc_vendor_id || null;

      if (resolvedVendorId) {
        const vendorExists = await activeDb.queryOne('SELECT id FROM vendors WHERE id = ?', [resolvedVendorId]);
        if (!vendorExists) {
          return res.status(400).json({ error: 'Selected AMC vendor does not exist.' });
        }
      }

      if (asset.status === 'DISPOSED' || asset.status === 'WRITTEN_OFF') {
        return res.status(409).json({
          error: `Cannot renew AMC for asset ${asset.asset_number} because its status is ${asset.status}.`,
        });
      }
      const now = new Date().toISOString();
      const durationMonths = renewal_duration_months ? Number(renewal_duration_months) : null;

      const renewalId = await activeDb.withTransaction(async (tx) => {
        const insertedId = await tx.executeInsert(
          `INSERT INTO asset_amc_renewals (
             company_id, asset_id, contract_number, amc_vendor_id,
             previous_amc_start_date, previous_amc_end_date, previous_amc_cost,
             new_amc_start_date, new_amc_end_date, amc_cost, currency_code,
             renewal_duration_months, sla_terms, po_number, invoice_number, notes,
             renewed_by_user_id, renewed_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            asset.company_id,
            assetId,
            contract_number ? String(contract_number).trim() : null,
            resolvedVendorId,
            asset.amc_start_date || null,
            asset.amc_end_date || null,
            asset.amc_cost || null,
            new_amc_start_date,
            new_amc_end_date,
            formattedCost,
            currency_code,
            durationMonths,
            sla_terms ? String(sla_terms).trim() : null,
            po_number ? String(po_number).trim() : null,
            invoice_number ? String(invoice_number).trim() : null,
            notes ? String(notes).trim() : null,
            currentUser.id,
            now,
            now,
          ]
        );

        await tx.execute(
          `UPDATE assets SET
             amc_vendor_id = ?,
             amc_start_date = ?,
             amc_end_date = ?,
             amc_cost = ?,
             amc_currency_code = ?,
             updated_at = ?,
             updated_by_user_id = ?
           WHERE id = ?`,
          [
            resolvedVendorId,
            new_amc_start_date,
            new_amc_end_date,
            formattedCost,
            currency_code,
            now,
            currentUser.id,
            assetId,
          ]
        );

        await appendAuditLog(tx, {
          companyId: Number(asset.company_id),
          siteId: asset.site_id ? Number(asset.site_id) : null,
          targetType: 'ASSET',
          targetId: assetId,
          eventType: 'AMC_RENEWED',
          actorUserId: currentUser.id,
          occurredAt: now,
          before: {
            amc_vendor_id: asset.amc_vendor_id,
            amc_start_date: asset.amc_start_date,
            amc_end_date: asset.amc_end_date,
            amc_cost: asset.amc_cost,
          },
          after: {
            amc_vendor_id: resolvedVendorId,
            amc_start_date: new_amc_start_date,
            amc_end_date: new_amc_end_date,
            amc_cost: formattedCost,
            contract_number: contract_number || null,
            po_number: po_number || null,
          },
          reason: notes || `AMC renewed from ${new_amc_start_date} to ${new_amc_end_date}`,
        });

        return insertedId;
      });

      // Best-effort clear of any snoozed AMC/Warranty alerts after transaction commits
      try {
        await activeDb.execute(
          `DELETE FROM alert_snoozes
           WHERE asset_id = ? AND alert_type IN ('AMC_EXPIRED', 'AMC_RENEWAL_DUE', 'AMC_UPCOMING', 'WARRANTY_LAPSED')`,
          [assetId]
        );
      } catch {}

      const renewalRecord = await activeDb.queryOne(
        `SELECT r.*, v.name as amc_vendor_name, u.display_name as renewed_by_name
         FROM asset_amc_renewals r
         LEFT JOIN vendors v ON v.id = r.amc_vendor_id
         LEFT JOIN users u ON u.id = r.renewed_by_user_id
         WHERE r.id = ?`,
        [Number(renewalId)]
      );

      res.status(201).json({ success: true, renewal: renewalRecord });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to process AMC renewal');
    }
  });

  // Custody operations: Issue, Transfer, Return (Group C)
  app.post('/api/assets/:id/custody', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const assetId = Number(req.params.id);
      const currentUser: AuthenticatedUser = (req as any).user;
      assertPermissionInScope(currentUser, 'assets.custody.manage');

      const { event_type, to_employee_id, effective_at, return_condition, notes, acknowledged } = req.body;
      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }

      assertTenantAccess(currentUser, asset.company_id, 'asset');

      const normalizedEventType = String(event_type || '').trim().toUpperCase();
      if (!['ISSUE', 'TRANSFER', 'RETURN', 'ACKNOWLEDGE'].includes(normalizedEventType)) {
        return res.status(400).json({ error: 'Invalid custody event_type. Expected ISSUE, TRANSFER, RETURN, or ACKNOWLEDGE.' });
      }
      if (['DISPOSED', 'WRITTEN_OFF', 'RETIRED', 'TRANSFERRED_OUT'].includes(String(asset.status || '').toUpperCase())) {
        return res.status(409).json({
          error: `Custody operation ${normalizedEventType} is prohibited for asset ${asset.asset_number} in ${asset.status} status.`,
        });
      }

      const now = new Date().toISOString();
      const effDate = effective_at || now.split('T')[0];

      await activeDb.withTransaction(async (tx) => {
        const liveAsset = await tx.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
        if (!liveAsset || ['DISPOSED', 'WRITTEN_OFF', 'RETIRED', 'TRANSFERRED_OUT'].includes(String(liveAsset.status || '').toUpperCase())) {
          throw new HttpError(409, 'Asset is in a terminal state and cannot undergo custody changes.');
        }

        const targetEmpId = to_employee_id ? Number(to_employee_id) : null;
        if (targetEmpId) {
          const empRow = await tx.queryOne<{ company_id: number; employment_status: string | null }>(
            'SELECT company_id, employment_status FROM employees WHERE id = ?',
            [targetEmpId]
          );
          if (!empRow || Number(empRow.company_id) !== Number(liveAsset.company_id)) {
            throw new HttpError(403, 'Target employee does not belong to the asset company');
          }
          if (empRow.employment_status && ['INACTIVE', 'LEFT', 'TERMINATED'].includes(String(empRow.employment_status).toUpperCase())) {
            throw new HttpError(400, 'Cannot assign asset custody to an inactive or separated employee.');
          }
        }

        if (normalizedEventType === 'ISSUE') {
          if (liveAsset.assigned_employee_id) {
            throw new HttpError(
              400,
              'FR-C-009: Issuing an already-assigned asset is rejected. Return or transfer first.'
            );
          }
          if (!targetEmpId) {
            throw new HttpError(400, 'Target employee is required for issue');
          }

          await tx.execute(
            `INSERT INTO asset_custody_events (
               company_id, asset_id, event_type, from_employee_id, to_employee_id,
               effective_at, notes, actor_user_id, acknowledged_by_employee_id, acknowledged_at, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              liveAsset.company_id,
              assetId,
              'ISSUE',
              null,
              targetEmpId,
              effDate,
              notes || 'Issued to custodian',
              currentUser.id,
              acknowledged ? targetEmpId : null,
              acknowledged ? now : null,
              now,
            ]
          );

          const upd = await tx.execute(
            `UPDATE assets SET assigned_employee_id = ?, status = 'IN_USE', updated_at = ?, updated_by_user_id = ?
             WHERE id = ? AND assigned_employee_id IS NULL AND status NOT IN ('DISPOSED', 'WRITTEN_OFF')`,
            [targetEmpId, now, currentUser.id, assetId]
          );
          if (Number(upd.rowsAffected) !== 1) {
            throw new HttpError(409, 'Asset custody or lifecycle status changed concurrently.');
          }
        } else if (normalizedEventType === 'TRANSFER') {
          if (!liveAsset.assigned_employee_id) {
            throw new HttpError(400, 'FR-C-010: Transferring an unassigned asset is rejected.');
          }
          if (!targetEmpId) {
            throw new HttpError(400, 'Target employee is required for transfer');
          }
          if (Number(targetEmpId) === Number(liveAsset.assigned_employee_id)) {
            throw new HttpError(400, 'Target custodian must be different from the current custodian.');
          }

          const custodyEventId = await tx.executeInsert(
            `INSERT INTO asset_custody_events (
               company_id, asset_id, event_type, from_employee_id, to_employee_id,
               effective_at, notes, actor_user_id, acknowledged_by_employee_id, acknowledged_at, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              liveAsset.company_id,
              assetId,
              'TRANSFER',
              liveAsset.assigned_employee_id,
              targetEmpId,
              effDate,
              notes || 'Administrative custody transfer',
              currentUser.id,
              acknowledged ? targetEmpId : null,
              acknowledged ? now : null,
              now,
            ]
          );

          const upd = await tx.execute(
            `UPDATE assets SET assigned_employee_id = ?, status = 'IN_USE', updated_at = ?, updated_by_user_id = ?
             WHERE id = ? AND assigned_employee_id = ? AND status NOT IN ('DISPOSED', 'WRITTEN_OFF')`,
            [targetEmpId, now, currentUser.id, assetId, liveAsset.assigned_employee_id]
          );
          if (Number(upd.rowsAffected) !== 1) {
            throw new HttpError(409, 'Asset custody or lifecycle status changed concurrently.');
          }

          // Dispatch Administrative Transfer Notification Log (Old Custodian & New Custodian)
          try {
            const oldEmp = await tx.queryOne<any>('SELECT display_name, email FROM employees WHERE id = ?', [
              asset.assigned_employee_id,
            ]);
            const newEmp = await tx.queryOne<any>('SELECT display_name, email FROM employees WHERE id = ?', [
              targetEmpId,
            ]);

            if (oldEmp?.email) {
              await tx.execute(
                `INSERT INTO transfer_notification_logs (
                   company_id, asset_id, custody_event_id, recipient_email, recipient_type, subject, body_preview, sent_status, created_at
                 ) VALUES (?, ?, ?, ?, 'OLD_CUSTODIAN', ?, ?, 'DELIVERED', ?)`,
                [
                  asset.company_id,
                  assetId,
                  custodyEventId,
                  oldEmp.email,
                  `InAsset Custody Relieved: ${asset.name} (${asset.asset_number})`,
                  `Asset ${asset.asset_number} custody has been administratively re-assigned to ${newEmp?.display_name || 'new custodian'}.`,
                  now,
                ]
              );
            }

            if (newEmp?.email) {
              await tx.execute(
                `INSERT INTO transfer_notification_logs (
                   company_id, asset_id, custody_event_id, recipient_email, recipient_type, subject, body_preview, sent_status, created_at
                 ) VALUES (?, ?, ?, ?, 'NEW_CUSTODIAN', ?, ?, 'DELIVERED', ?)`,
                [
                  asset.company_id,
                  assetId,
                  custodyEventId,
                  newEmp.email,
                  `InAsset Custody Handover Notice: ${asset.name} (${asset.asset_number})`,
                  `You have been designated as the primary custodian for asset ${asset.asset_number} (${asset.name}) by Asset Administration.`,
                  now,
                ]
              );
            }
          } catch (notifyErr) {
            console.error('Warning dispatching transfer notification log:', notifyErr);
          }
        } else if (normalizedEventType === 'RETURN') {
          if (!liveAsset.assigned_employee_id) {
            throw new HttpError(400, 'FR-C-010: Returning an unassigned asset is rejected.');
          }
          const normalizedReturnCond = String(return_condition || '').trim().toUpperCase();
          if (!['EXCELLENT', 'GOOD', 'FAIR', 'POOR', 'DAMAGED'].includes(normalizedReturnCond)) {
            throw new HttpError(
              400,
              'FR-C-006: Return requires selecting a condition (EXCELLENT, GOOD, FAIR, POOR, DAMAGED).'
            );
          }

          await tx.execute(
            `INSERT INTO asset_custody_events (
               company_id, asset_id, event_type, from_employee_id, to_employee_id,
               effective_at, return_condition, notes, actor_user_id, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              liveAsset.company_id,
              assetId,
              'RETURN',
              liveAsset.assigned_employee_id,
              null,
              effDate,
              normalizedReturnCond,
              notes || 'Returned to central inventory',
              currentUser.id,
              now,
            ]
          );

          const newStatus = normalizedReturnCond === 'DAMAGED' || normalizedReturnCond === 'POOR' ? 'IN_REPAIR' : 'IN_STOCK';
          const upd = await tx.execute(
            `UPDATE assets SET assigned_employee_id = NULL, status = ?, condition_code = ?, updated_at = ?, updated_by_user_id = ?
             WHERE id = ? AND assigned_employee_id = ? AND status NOT IN ('DISPOSED', 'WRITTEN_OFF')`,
            [newStatus, normalizedReturnCond, now, currentUser.id, assetId, liveAsset.assigned_employee_id]
          );
          if (Number(upd.rowsAffected) !== 1) {
            throw new HttpError(409, 'Asset custody or lifecycle status changed concurrently.');
          }
        } else if (normalizedEventType === 'ACKNOWLEDGE') {
          if (!liveAsset.assigned_employee_id) {
            throw new HttpError(400, 'Cannot acknowledge custody for an unassigned asset.');
          }
          await tx.execute(
            `UPDATE asset_custody_events
             SET acknowledged_by_employee_id = ?, acknowledged_at = ?
             WHERE asset_id = ? AND acknowledged_at IS NULL`,
            [liveAsset.assigned_employee_id, now, assetId]
          );
        }

        // Audit log
        await appendAuditLog(tx, {
          companyId: Number(liveAsset.company_id),
          siteId: liveAsset.site_id ? Number(liveAsset.site_id) : null,
          targetType: 'ASSET',
          targetId: assetId,
          eventType: `CUSTODY_${normalizedEventType}`,
          actorUserId: currentUser.id,
          occurredAt: now,
          reason: notes || `Custody event: ${normalizedEventType}`,
        });
      });

      res.json({ success: true });
    } catch (err: any) {
      return handleRouteError(res, err, 'Custody operation failed');
    }
  });
}
