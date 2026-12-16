// Routes 01-assets of registerAssetRoutes (moved unchanged from assetRoutes.ts; audit A-14).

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
import {
  getAssetsExportData,
} from './helpers.ts';

export function registerAssetPart1(app: Express) {
  // ==========================================
  // 3. ASSET REGISTER ENDPOINTS (PHASE 1 & 2)
  // ==========================================

  // List assets with rich filters, search, allowlisted sorting & opt-in server-side pagination
  app.get('/api/assets', requireAuth, async (req: Request, res: Response) => {
    const currentUser: AuthenticatedUser = req.user!;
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
      const currentUser: AuthenticatedUser = req.user!;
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
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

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
}
