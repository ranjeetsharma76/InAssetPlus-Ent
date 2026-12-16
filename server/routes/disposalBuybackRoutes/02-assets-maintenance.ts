// Routes 02-assets-maintenance of registerDisposalBuybackRoutes (moved unchanged from disposalBuybackRoutes.ts; audit A-14).

import { Express, Request, Response } from 'express';
import { getActiveDb } from '../../database/providerRegistry.ts';
import { buildUpsertSql } from '../../database/dialectSql.ts';
import { ITransactionContext } from '../../database/types.ts';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../../authHelpers.ts';
import {
  requireAuth,
} from '../../middleware/authMiddleware.ts';
import {
  escapeCsv,
  sendExcelWorkbook,
  sendCsvFile,
} from '../../utils/exportHelpers.ts';
import QRCode from 'qrcode';
import { roundToMinor } from '../../depreciationEngine.ts';
import {
  PRIMARY_BOOK_PROFILE_JOIN_SQL,
  loadValuationContextForAssetsAsync,
  resolveAssetValuationAsOf,
} from '../../valuationService.ts';
import {
  assertPermissionInScope,
  hasPermissionInScope,
} from '../../rbac/authorizationEngine.ts';
import { appendAuditLog } from '../../services/auditLedgerService.ts';
import {
  canViewBuybackOverrideAudit,
  serializeDisposalRecordForUser,
  getDisposalsExportData,
  VALID_DISPOSAL_TYPES,
  BUYBACK_ELIGIBLE_CATEGORY_CODES,
  isBuybackEligibleCategory,
  parseStrictYmd,
  parseStrictNonNegativeAmount,
  executeAssetDisposal,
  buildEmployeeClearanceExport,
  normalizeYmd,
  addExactMonthsToYmd,
  addDaysYmd,
  resolveActiveBuybackPolicy,
  evaluateBuybackEligibility,
  DisposalValidationError,
} from './helpers.ts';

export function registerDisposalBuybackPart2(app: Express) {
  // Maintenance & Service logging endpoint
  app.post('/api/assets/:id/maintenance', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const assetId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'assets.maintenance.create');

      const { status, condition_code, service_notes, service_vendor, service_cost } = req.body;
      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

      const now = new Date().toISOString();
      const newStatus = status || asset.status;
      const newCondition = condition_code || asset.condition_code;
      const updatedNotes = service_notes
        ? `${asset.notes ? asset.notes + '\n' : ''}[${now.split('T')[0]} Maintenance: ${service_vendor ? service_vendor + ' - ' : ''}${service_notes}${service_cost ? ' (Cost: ' + service_cost + ')' : ''}]`
        : asset.notes;

      await activeDb.withTransaction(async (tx) => {
        await tx.execute(`
          UPDATE assets SET status = ?, condition_code = ?, notes = ?, updated_at = ?, updated_by_user_id = ?
          WHERE id = ?
        `, [newStatus, newCondition, updatedNotes, now, currentUser.id, assetId]);

        await appendAuditLog(tx, {
          companyId: Number(asset.company_id),
          siteId: asset.site_id ? Number(asset.site_id) : null,
          targetType: 'ASSET',
          targetId: assetId,
          eventType: 'MAINTENANCE_LOGGED',
          actorUserId: currentUser.id,
          occurredAt: now,
          reason: `Maintenance & Lifecycle action: Status changed to ${newStatus}, Condition: ${newCondition}. ${service_notes || ''}`,
        });
      });

      res.json({ success: true, status: newStatus, condition_code: newCondition });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to log maintenance');
    }
  });

  // QR Code Generator (FR-B-007)
  app.get('/api/assets/:id/qr', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const assetId = Number(req.params.id);
      const asset = await activeDb.queryOne<any>('SELECT company_id, asset_number, name, serial_number FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

      const payload = JSON.stringify({
        system: 'InAsset',
        assetNumber: asset.asset_number,
        name: asset.name,
        serial: asset.serial_number,
      });

      const qrDataUrl = await QRCode.toDataURL(payload, {
        errorCorrectionLevel: 'H',
        margin: 2,
        width: 256,
        color: {
          dark: '#0f172a',
          light: '#ffffff',
        },
      });

      res.json({
        assetNumber: asset.asset_number,
        qrDataUrl,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to generate QR code');
    }
  });

  // Printable Asset Card Data (FR-B-008)
  app.get('/api/assets/:id/card', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const assetId = Number(req.params.id);
      const asset = await activeDb.queryOne<any>(
        `SELECT a.*, c.name as company_name, c.code as company_code, c.logo_url as company_logo_url,
                cat.name as category_name, s.name as site_name, d.name as department_name,
                e.display_name as assigned_employee_name, e.employee_number,
                p.book_method, p.depreciable_cost, p.capitalization_date
         FROM assets a
         JOIN companies c ON c.id = a.company_id
         JOIN asset_categories cat ON cat.id = a.category_id
         JOIN sites s ON s.id = a.site_id
         LEFT JOIN departments d ON d.id = a.department_id
         LEFT JOIN employees e ON e.id = a.assigned_employee_id
         ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
         WHERE a.id = ?`,
        [assetId]
      );

      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

      const cardValuationCtx = await loadValuationContextForAssetsAsync([assetId], activeDb, {
        companyId: Number(asset.company_id),
      });
      const cardProfiles = cardValuationCtx.profilesByAssetId.get(assetId) ?? [];
      if (cardProfiles.length > 0) {
        const cardValuation = resolveAssetValuationAsOf(asset, new Date().toISOString().split('T')[0], {
          profiles: cardProfiles,
          disposal: cardValuationCtx.disposalsByAssetId.get(assetId) ?? null,
          adjustments: cardValuationCtx.adjustmentsByAssetId.get(assetId) ?? [],
        });
        if (cardValuation.effectiveProfile) {
          asset.book_method = cardValuation.effectiveProfile.book_method ?? asset.book_method;
          asset.depreciable_cost = cardValuation.effectiveProfile.depreciable_cost ?? asset.depreciable_cost;
          asset.capitalization_date = cardValuation.effectiveProfile.capitalization_date ?? asset.capitalization_date;
        }
      }

      const qrDataUrl = await QRCode.toDataURL(asset.asset_number, { width: 180, margin: 1 });

      res.json({
        asset,
        qrDataUrl,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to generate asset card');
    }
  });

  // 1. List Eligible IT Assets & Policy Valuation
  app.get('/api/buyback/eligible-assets', requireAuth, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const { company_id, as_of_date } = req.query;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
      let asOfYmd = new Date().toISOString().split('T')[0];
      if (as_of_date !== undefined && String(as_of_date).trim() !== '') {
        const parsedAsOf = parseStrictYmd(String(as_of_date));
        if (!parsedAsOf) {
          return res.status(400).json({ error: 'Invalid as_of_date parameter; expected strict YYYY-MM-DD format' });
        }
        asOfYmd = parsedAsOf;
      }

      const defaultCompanyRow = scopedCompanyId === null
        ? await activeDb.queryOne<{ id: number }>('SELECT id FROM companies WHERE is_active = 1 ORDER BY id ASC LIMIT 1')
        : undefined;
      const policyLookupCompanyId = scopedCompanyId ?? defaultCompanyRow?.id ?? 1;
      const activePolicy = await resolveActiveBuybackPolicy(policyLookupCompanyId, asOfYmd, activeDb);

      let assetSql = `
        SELECT a.id, a.company_id, a.name, a.asset_number, a.asset_tag, a.serial_number, a.manufacturer, a.model,
               a.acquisition_cost, a.acquisition_date, a.capitalization_type, a.currency_code, a.status, a.condition_code,
               a.buyback_override_eligible, a.assigned_employee_id, a.created_at,
               cat.code as category_code, cat.name as category_name, cat.eligible_for_buyback,
               s.name as site_name, d.name as department_name,
               e.display_name as assigned_employee_name, e.employee_number,
               p.capitalization_date, p.in_service_date, p.capitalization_basis, p.depreciable_cost, p.residual_value, p.useful_life_months, p.book_method, p.book_wdv_rate, p.depreciation_start_convention, p.depreciation_rounding
        FROM assets a
        JOIN asset_categories cat ON cat.id = a.category_id
        JOIN sites s ON s.id = a.site_id
        LEFT JOIN departments d ON d.id = a.department_id
        LEFT JOIN employees e ON e.id = a.assigned_employee_id
        ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
        WHERE a.status != 'DISPOSED'
          AND COALESCE(a.asset_domain, 'ITAM') = 'ITAM'
      `;
      const assetParams: any[] = [];
      if (scopedCompanyId !== null) {
        assetSql += ' AND a.company_id = ?';
        assetParams.push(scopedCompanyId);
      }
      assetSql += ' ORDER BY a.asset_number ASC';

      const rawAssets = await activeDb.queryAll<any>(assetSql, assetParams);
      const categoryEligibleAssets = rawAssets.filter((asset) =>
        isBuybackEligibleCategory(asset.category_code, asset.category_name)
      );
      const valuationCtx = await loadValuationContextForAssetsAsync(categoryEligibleAssets.map((a) => Number(a.id)), activeDb);

      const policyCache = new Map<number, any>();
      if (scopedCompanyId !== null) {
        policyCache.set(scopedCompanyId, activePolicy);
      }

      const evaluated = [];
      for (const asset of categoryEligibleAssets) {
        const assetCompanyId = Number(asset.company_id || 1);
        let assetPolicy = policyCache.get(assetCompanyId);
        if (!assetPolicy) {
          assetPolicy = await resolveActiveBuybackPolicy(assetCompanyId, asOfYmd, activeDb);
          policyCache.set(assetCompanyId, assetPolicy);
        }
        const assetProfiles =
          valuationCtx.profilesByAssetId.get(Number(asset.id)) ??
          (asset.capitalization_date && asset.useful_life_months ? [asset] : []);
        const valuation = resolveAssetValuationAsOf(asset, asOfYmd, {
          profiles: assetProfiles,
          disposal: valuationCtx.disposalsByAssetId.get(Number(asset.id)) ?? null,
          adjustments: valuationCtx.adjustmentsByAssetId.get(Number(asset.id)) ?? [],
        });
        const effP = valuation.effectiveProfile;
        const effectiveAssetForBuyback = effP
          ? {
              ...asset,
              capitalization_date: effP.capitalization_date ?? asset.capitalization_date,
              in_service_date: effP.in_service_date ?? asset.in_service_date,
              capitalization_basis: effP.capitalization_basis ?? asset.capitalization_basis,
              depreciable_cost: effP.depreciable_cost ?? asset.depreciable_cost,
              book_method: effP.book_method ?? asset.book_method,
              useful_life_months: effP.useful_life_months ?? asset.useful_life_months,
            }
          : asset;
        const evalResult = await evaluateBuybackEligibility(effectiveAssetForBuyback, asOfYmd, assetPolicy, activeDb);
        evaluated.push({
          ...effectiveAssetForBuyback,
          accumulatedDepreciation: valuation.accumulatedDepreciation,
          netBookValue: valuation.netBookValue,
          buyback: evalResult,
        });
      }

      const eligibleNow = evaluated.filter((a) => a.buyback.isEligible);
      const tier5To6Count = eligibleNow.filter((a) => a.buyback.bracketCode === 'TIER_5_TO_6').length;
      const tierOver6Count = eligibleNow.filter((a) => a.buyback.bracketCode === 'TIER_OVER_6').length;
      const totalEstimatedValue = roundToMinor(eligibleNow.reduce((sum, a) => sum + (a.buyback.offerPrice || 0), 0));

      res.json({
        asOfDate: asOfYmd,
        policy: activePolicy,
        assets: evaluated,
        summary: {
          assessedCount: evaluated.length,
          eligibleCount: eligibleNow.length,
          ineligibleCount: evaluated.length - eligibleNow.length,
          tier5To6Count,
          tierOver6Count,
          totalEstimatedValue,
        },
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch buyback eligible assets');
    }
  });

  // 1b. Evaluate Single Asset Against Active Buyback Policy
  app.get('/api/buyback/evaluate/:assetId', requireAuth, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const assetId = Number(req.params.assetId);
      const { as_of_date } = req.query;
      let asOfYmd = new Date().toISOString().split('T')[0];
      if (as_of_date !== undefined && String(as_of_date).trim() !== '') {
        const parsedAsOf = parseStrictYmd(String(as_of_date));
        if (!parsedAsOf) {
          return res.status(400).json({ error: 'Invalid as_of_date parameter; expected strict YYYY-MM-DD format' });
        }
        asOfYmd = parsedAsOf;
      }

      const asset = await activeDb.queryOne<any>(`
        SELECT a.*, cat.code as category_code, cat.name as category_name, cat.eligible_for_buyback,
               p.capitalization_date, p.capitalization_basis, p.depreciable_cost
        FROM assets a
        JOIN asset_categories cat ON cat.id = a.category_id
        ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
        WHERE a.id = ?
      `, [assetId]);

      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

      const evalValuationCtx = await loadValuationContextForAssetsAsync([assetId], activeDb, {
        companyId: Number(asset.company_id),
      });
      const assetProfiles = evalValuationCtx.profilesByAssetId.get(assetId) ?? [];
      let effectiveAssetForBuyback = asset;
      if (assetProfiles.length > 0) {
        const evalValuation = resolveAssetValuationAsOf(asset, asOfYmd, {
          profiles: assetProfiles,
          disposal: evalValuationCtx.disposalsByAssetId.get(assetId) ?? null,
          adjustments: evalValuationCtx.adjustmentsByAssetId.get(assetId) ?? [],
        });
        if (evalValuation.effectiveProfile) {
          effectiveAssetForBuyback = {
            ...asset,
            capitalization_date: evalValuation.effectiveProfile.capitalization_date ?? asset.capitalization_date,
            in_service_date: evalValuation.effectiveProfile.in_service_date ?? asset.in_service_date,
            capitalization_basis: evalValuation.effectiveProfile.capitalization_basis ?? asset.capitalization_basis,
            depreciable_cost: evalValuation.effectiveProfile.depreciable_cost ?? asset.depreciable_cost,
          };
        }
      }

      const policy = await resolveActiveBuybackPolicy(asset.company_id, asOfYmd, activeDb);
      const buyback = await evaluateBuybackEligibility(effectiveAssetForBuyback, asOfYmd, policy, activeDb);
      res.json({ asOfDate: asOfYmd, policy, buyback });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to evaluate buyback eligibility');
    }
  });

  // 2. Retire & Record Buyback Disposal (Disposal Method = BUYBACK)
  app.post('/api/buyback/retire', requireAuth, async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'buyback.execute');

      const {
        asset_id,
        disposal_date,
        sale_proceeds,
        buyer_or_vendor_name,
        invoice_reference,
        certificate_number,
        reason,
        notes,
        override_reason,
        price_override_reason,
      } = req.body || {};

      if (!asset_id) {
        return res.status(400).json({ error: 'asset_id is required' });
      }
      if (!disposal_date) {
        return res.status(400).json({ error: 'disposal_date is required in strict YYYY-MM-DD format' });
      }

      const targetDate = parseStrictYmd(disposal_date);
      if (!targetDate) {
        return res.status(400).json({ error: 'A valid disposal_date in strict YYYY-MM-DD format is required' });
      }

      const result = await executeAssetDisposal(currentUser, {
        asset_id,
        disposal_type: 'BUYBACK',
        disposal_date: targetDate,
        sale_proceeds,
        disposal_expenses: '0.00',
        buyer_or_vendor_name,
        invoice_reference,
        certificate_number,
        reason: reason && String(reason).trim() ? String(reason).trim() : undefined,
        notes: notes || 'Employee selection, HR/Finance approvals, and settlement completed outside InAsset.',
        override_reason,
        price_override_reason,
      });

      if ('error' in result) {
        return res.status(result.status).json({ error: result.error });
      }
      return res.status(result.status).json(result.data);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to process buyback retirement');
    }
  });

  // 3. Buyback History (Preserves Complete History of BUYBACK Disposals)
  app.get('/api/buyback/history', requireAuth, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const allowOverrideAudit = canViewBuybackOverrideAudit(currentUser);
      const { company_id } = req.query;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);

      let historySql = `
        SELECT d.*,
               a.asset_number, a.asset_tag, a.name as asset_name,
               a.serial_number, a.manufacturer, a.model, a.acquisition_date,
               cat.name as category_name, cat.code as category_code,
               s.name as site_name,
               dep.name as department_name,
               c.name as company_name, c.code as company_code,
               u.display_name as recorded_by_name,
               bp.policy_name, bp.effective_from as policy_effective_from,
               ov.reason as override_reason,
               ov.occurred_at as overridden_at,
               ov.actor_user_id as overridden_by_user_id,
               ov.after_json as override_after_json,
               ovu.display_name as overridden_by_name
        FROM asset_disposals d
        JOIN assets a ON a.id = d.asset_id
        JOIN companies c ON c.id = d.company_id
        JOIN asset_categories cat ON cat.id = a.category_id
        LEFT JOIN sites s ON s.id = a.site_id
        LEFT JOIN departments dep ON dep.id = a.department_id
        JOIN users u ON u.id = d.recorded_by_user_id
        LEFT JOIN buyback_policies bp ON bp.id = d.buyback_policy_id
        LEFT JOIN audit_logs ov ON ov.id = (
          SELECT MAX(al.id) FROM audit_logs al
          WHERE al.target_type = 'ASSET_DISPOSAL'
            AND al.target_id = d.id
            AND al.event_type = 'BUYBACK_PRICE_OVERRIDDEN'
        )
        LEFT JOIN users ovu ON ovu.id = ov.actor_user_id
        WHERE d.disposal_type = 'BUYBACK'
          AND COALESCE(a.asset_domain, 'ITAM') = 'ITAM'
          AND COALESCE(d.status, 'RECORDED') NOT IN ('REVERSED', 'CANCELLED')
      `;
      const historyParams: any[] = [];
      if (scopedCompanyId !== null) {
        historySql += ' AND d.company_id = ?';
        historyParams.push(scopedCompanyId);
      }
      historySql += ' ORDER BY d.disposal_date DESC, d.id DESC';

      const rawRows = await activeDb.queryAll<any>(historySql, historyParams);
      const rows = rawRows.map((r) => serializeDisposalRecordForUser(r, allowOverrideAudit));

      const totalProceeds = roundToMinor(rows.reduce((sum, r) => sum + (Number(r.sale_proceeds) || 0), 0));
      const totalCapitalizedCost = roundToMinor(rows.reduce((sum, r) => sum + (Number(r.capitalized_cost_snapshot || r.gross_book_value) || 0), 0));
      const totalProfitLoss = roundToMinor(rows.reduce((sum, r) => sum + (Number(r.profit_loss_amount) || 0), 0));

      res.json({
        history: rows,
        summary: {
          count: rows.length,
          totalProceeds,
          totalCapitalizedCost,
          totalProfitLoss,
        },
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch buyback history');
    }
  });

  // 4. Configurable Buyback Policy Settings & Audit History
  app.get('/api/buyback/policies', requireAuth, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const { company_id, as_of_date } = req.query;
      const scoped = resolveTenantCompanyId(currentUser, company_id, false);
      const defaultCompanyRow = scoped === null
        ? await activeDb.queryOne<{ id: number }>('SELECT id FROM companies WHERE is_active = 1 ORDER BY id ASC LIMIT 1')
        : undefined;
      const targetCompany = scoped ?? defaultCompanyRow?.id ?? 1;

      const activePolicy = await resolveActiveBuybackPolicy(
        targetCompany,
        typeof as_of_date === 'string' ? as_of_date : undefined,
        activeDb
      );

      const policies = await activeDb.queryAll<any>(`
        SELECT p.*, u.display_name as created_by_name, u.role_code as created_by_role
        FROM buyback_policies p
        LEFT JOIN users u ON u.id = p.created_by_user_id
        WHERE p.company_id = ?
        ORDER BY p.effective_from DESC, p.id DESC
      `, [targetCompany]);

      const auditHistory = await activeDb.queryAll<any>(`
        SELECT l.*, u.display_name as actor_name, u.username as actor_username, u.role_code as actor_role
        FROM audit_logs l
        LEFT JOIN users u ON u.id = l.actor_user_id
        WHERE l.target_type = 'BUYBACK_POLICY' AND l.company_id = ?
        ORDER BY l.occurred_at DESC, l.id DESC
      `, [targetCompany]);

      res.json({
        activePolicy,
        policies,
        auditHistory,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch buyback policies');
    }
  });

  app.post('/api/buyback/policies', requireAuth, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'buyback.policies.manage', {
        companyId: req.body?.company_id ? Number(req.body.company_id) : null,
        requiresCompanyWide: true,
      });

      const {
        company_id,
        policy_name,
        min_age_years = 5,
        mid_tier_max_years = 6,
        tier_5_to_6_pct,
        tier_over_6_pct,
        effective_from,
        change_reason,
      } = req.body;

      const scoped = resolveTenantCompanyId(currentUser, company_id, false);
      const defaultCompanyRow = scoped === null
        ? await activeDb.queryOne<{ id: number }>('SELECT id FROM companies WHERE is_active = 1 ORDER BY id ASC LIMIT 1')
        : undefined;
      const targetCompany = scoped ?? defaultCompanyRow?.id ?? 1;

      const minAge = Number(min_age_years);
      const midMax = Number(mid_tier_max_years);
      const rate5To6 = Number(tier_5_to_6_pct);
      const rateOver6 = Number(tier_over_6_pct);
      const effectiveYmd = normalizeYmd(effective_from);
      const reasonText = String(change_reason || '').trim();

      if (isNaN(minAge) || minAge < 0 || minAge > 50) {
        return res.status(400).json({ error: 'Minimum eligibility age must be between 0 and 50 years.' });
      }
      if (isNaN(midMax) || midMax < minAge || midMax > 50) {
        return res.status(400).json({ error: 'Mid-tier upper bound age must be greater than or equal to minimum age.' });
      }
      if (isNaN(rate5To6) || rate5To6 < 0 || rate5To6 > 100) {
        return res.status(400).json({ error: '5 to 6 years inclusive rate (%) must be between 0 and 100.' });
      }
      if (isNaN(rateOver6) || rateOver6 < 0 || rateOver6 > 100) {
        return res.status(400).json({ error: 'More than 6 years rate (%) must be between 0 and 100.' });
      }
      if (!effective_from || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveYmd)) {
        return res.status(400).json({ error: 'A valid effective_from date (YYYY-MM-DD) is required.' });
      }
      if (!reasonText) {
        return res.status(400).json({ error: 'A policy change justification / approval reference is required for audit compliance.' });
      }

      const now = new Date().toISOString();

      const createdPolicy = await activeDb.withTransaction(async (tx) => {
        const prevPolicy = await resolveActiveBuybackPolicy(targetCompany, effectiveYmd, tx);

        // Close or supersede existing active policies whose window overlaps effectiveYmd
        const priorPolicies = await tx.queryAll<any>(`
          SELECT * FROM buyback_policies
          WHERE company_id = ? AND is_active = 1
          ORDER BY effective_from DESC, id DESC
        `, [targetCompany]);

        const dayBefore = addDaysYmd(effectiveYmd, -1);
        for (const oldPol of priorPolicies) {
          if (oldPol.effective_from >= effectiveYmd) {
            await tx.execute('UPDATE buyback_policies SET is_active = 0 WHERE id = ?', [oldPol.id]);
          } else if (!oldPol.effective_to || oldPol.effective_to >= effectiveYmd) {
            await tx.execute('UPDATE buyback_policies SET effective_to = ? WHERE id = ?', [dayBefore, oldPol.id]);
          }
        }

        const resolvedName = String(policy_name || prevPolicy?.policy_name || 'Approved Employee IT Asset Buyback Policy').trim();
        const newPolicyId = await tx.executeInsert(`
          INSERT INTO buyback_policies (
            company_id, policy_name, min_age_years, mid_tier_max_years,
            tier_5_to_6_pct, tier_over_6_pct, effective_from, effective_to,
            is_active, change_reason, created_by_user_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?)
        `, [
          targetCompany,
          resolvedName,
          minAge,
          midMax,
          rate5To6,
          rateOver6,
          effectiveYmd,
          reasonText,
          currentUser.id,
          now,
        ]);

        if (!newPolicyId) {
          throw new Error('Failed to create buyback policy');
        }

        const policyRow = await tx.queryOne<any>(`
          SELECT p.*, u.display_name as created_by_name, u.role_code as created_by_role
          FROM buyback_policies p
          LEFT JOIN users u ON u.id = p.created_by_user_id
          WHERE p.id = ?
        `, [newPolicyId]);

        await appendAuditLog(tx, {
          companyId: targetCompany,
          targetType: 'BUYBACK_POLICY',
          targetId: Number(newPolicyId),
          eventType: 'POLICY_UPDATED',
          actorUserId: currentUser.id,
          occurredAt: now,
          before: prevPolicy
            ? {
                policy_id: prevPolicy.id,
                min_age_years: prevPolicy.min_age_years,
                mid_tier_max_years: prevPolicy.mid_tier_max_years,
                tier_5_to_6_pct: prevPolicy.tier_5_to_6_pct,
                tier_over_6_pct: prevPolicy.tier_over_6_pct,
                effective_from: prevPolicy.effective_from,
              }
            : null,
          after: {
            policy_id: newPolicyId,
            min_age_years: minAge,
            mid_tier_max_years: midMax,
            tier_5_to_6_pct: rate5To6,
            tier_over_6_pct: rateOver6,
            effective_from: effectiveYmd,
          },
          reason: reasonText,
        });

        return policyRow;
      });

      res.status(201).json({
        success: true,
        policy: createdPolicy,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update buyback policy');
    }
  });
}
