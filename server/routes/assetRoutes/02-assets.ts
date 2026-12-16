// Routes 02-assets of registerAssetRoutes (moved unchanged from assetRoutes.ts; audit A-14).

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

export function registerAssetPart2(app: Express) {
  // Register New Asset (FR-B-001, FR-B-002: transactional sequence generation)
  app.post('/api/assets', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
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
      const currentUser: AuthenticatedUser = req.user!;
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
}
