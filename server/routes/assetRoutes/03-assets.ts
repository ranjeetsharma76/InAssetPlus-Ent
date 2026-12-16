// Routes 03-assets of registerAssetRoutes (moved unchanged from assetRoutes.ts; audit A-14).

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

export function registerAssetPart3(app: Express) {
  // Update asset fields (cannot update asset_number or company_id per FR-C-001)
  app.put('/api/assets/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const assetId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'assets.update');

      const existing = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!existing) {
        return res.status(404).json({ error: 'Asset not found' });
      }

      assertTenantAccess(currentUser, existing.company_id, 'asset', { siteId: existing.site_id });

      const now = new Date().toISOString();
      const body = req.body || {};
      const rawExpectedUpdatedAt =
        body.expected_updated_at !== undefined && body.expected_updated_at !== null
          ? String(body.expected_updated_at).trim()
          : req.header('if-unmodified-since')
          ? String(req.header('if-unmodified-since')).trim()
          : '';
      const expectedUpdatedAt = rawExpectedUpdatedAt || null;
      if (expectedUpdatedAt && String(existing.updated_at || '') !== expectedUpdatedAt) {
        return res.status(409).json({
          error:
            'Conflict: This asset was modified by another user or session since you opened it. Reload before saving.',
        });
      }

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
        const updateSql = expectedUpdatedAt
          ? `UPDATE assets SET
               asset_domain = ?, asset_tag = ?, name = ?, description = ?, category_id = ?, asset_class_id = ?, serial_number = ?,
               manufacturer = ?, model = ?, hostname = ?, site_id = ?, department_id = ?,
               acquisition_vendor_id = ?, amc_vendor_id = ?, purchase_order_number = ?, ownership_type = ?,
               acquisition_date = ?, acquisition_cost = ?,
               condition_code = ?, status = ?, warranty_start_date = ?, warranty_end_date = ?,
               amc_start_date = ?, amc_end_date = ?, amc_cost = ?, operational_useful_life_months = ?,
               current_location_text = ?, notes = ?,
               hsn_code = ?, itc_eligibility = ?, itc_claimed_amount = ?, gst_rate_pct = ?, shift_mode = ?, residual_justification = ?,
               updated_at = ?, updated_by_user_id = ?
             WHERE id = ? AND updated_at = ?`
          : `UPDATE assets SET
               asset_domain = ?, asset_tag = ?, name = ?, description = ?, category_id = ?, asset_class_id = ?, serial_number = ?,
               manufacturer = ?, model = ?, hostname = ?, site_id = ?, department_id = ?,
               acquisition_vendor_id = ?, amc_vendor_id = ?, purchase_order_number = ?, ownership_type = ?,
               acquisition_date = ?, acquisition_cost = ?,
               condition_code = ?, status = ?, warranty_start_date = ?, warranty_end_date = ?,
               amc_start_date = ?, amc_end_date = ?, amc_cost = ?, operational_useful_life_months = ?,
               current_location_text = ?, notes = ?,
               hsn_code = ?, itc_eligibility = ?, itc_claimed_amount = ?, gst_rate_pct = ?, shift_mode = ?, residual_justification = ?,
               updated_at = ?, updated_by_user_id = ?
             WHERE id = ?`;
        const updateParams = [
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
        ];
        if (expectedUpdatedAt) {
          updateParams.push(expectedUpdatedAt);
        }
        const upd = await tx.execute(updateSql, updateParams);
        if (expectedUpdatedAt && Number(upd.rowsAffected) !== 1) {
          throw new HttpError(
            409,
            'Conflict: Asset was updated concurrently by another user or session. Reload before saving.'
          );
        }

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
      const currentUser: AuthenticatedUser = req.user!;
      const asset = await activeDb.queryOne<any>('SELECT id, company_id FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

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
      const currentUser: AuthenticatedUser = req.user!;
      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });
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
}
