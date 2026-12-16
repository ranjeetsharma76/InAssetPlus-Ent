// Routes 03-verification-self-confirm of setupVerificationRoutes (moved unchanged from verificationRoutes.ts; audit A-14).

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
import { withIdempotency } from '../utils/idempotency.ts';
import { isCategoryAllowedInDomain } from '../../shared/assetDomainPolicy.ts';
import { queryListPage, readListPage } from '../utils/listPaging.ts';
import {
  getUser,
  ALLOWED_VERIFICATION_TYPES,
  ALLOWED_CONDITIONS,
  ALLOWED_RESOLUTION_TYPES,
  recalculateCampaignCounts,
  requireAuthMiddleware,
  loadMyAssignedAssetsPayload,
  computeVerificationReport,
} from './helpers.ts';

export function registerVerificationPart3(app: Express) {
  // Employee Self-Declaration Submission
  app.post('/api/verification/self-confirm', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      const { asset_id, in_possession, location_matches, condition_verified = 'GOOD', remarks } = req.body;
      const now = new Date().toISOString();

      if (!asset_id) return res.status(400).json({ error: 'Asset ID is required' });
      if (!ALLOWED_CONDITIONS.has(String(condition_verified))) {
        return res.status(400).json({ error: 'Invalid condition_verified value' });
      }

      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [Number(asset_id)]);
      if (!asset) return res.status(404).json({ error: 'Asset not found' });

      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

      // Verification: must be assigned to current user's employee ID, unless Global Administrator
      if (!isGlobalAdmin(currentUser) && (!currentUser.employee_id || Number(asset.assigned_employee_id) !== Number(currentUser.employee_id))) {
        return res.status(403).json({ error: 'You are not assigned as the custodian of this asset.' });
      }

      const outcome = in_possession && location_matches && condition_verified !== 'DAMAGED' && condition_verified !== 'POOR' ? 'MATCHED' : 'DISCREPANCY';

      await activeDb.withTransaction(async (tx) => {
        await tx.execute(`
          INSERT INTO physical_verifications (
            asset_id, campaign_id, verification_type, verifier_user_id, verified_at,
            location_id, location_verified, custodian_verified, condition_verified, is_damaged,
            outcome, remarks, created_at
          ) VALUES (?, NULL, 'EMPLOYEE_SELF_DECLARATION', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          asset.id,
          currentUser.id,
          now,
          asset.site_id,
          location_matches ? 1 : 0,
          in_possession ? 1 : 0,
          condition_verified,
          condition_verified === 'DAMAGED' ? 1 : 0,
          outcome,
          remarks || 'Self-declared by employee through employee self-verification portal.',
          now,
        ]);

        // If discrepancy, deduplicate or log ticket with monotonic sequence
        if (outcome === 'DISCREPANCY') {
          const discType = !in_possession ? 'ASSET_NOT_FOUND' : !location_matches ? 'LOCATION_MISMATCH' : 'CONDITION_MISMATCH';
          const desc = `Employee ${currentUser.display_name} self-reported: ${remarks || 'Discrepancy during employee self-declaration'}`;
          const foundVal = !in_possession
            ? 'Asset Not in Employee Possession'
            : !location_matches
            ? 'Employee reported location mismatch'
            : `Reported condition: ${condition_verified}`;

          const existingOpen = await tx.queryOne<{ id: number }>(`
            SELECT id FROM verification_discrepancies
            WHERE asset_id = ? AND discrepancy_type = ? AND status IN ('OPEN', 'INVESTIGATING')
            ORDER BY id DESC
            LIMIT 1
          `, [asset.id, discType]);

          if (existingOpen) {
            await tx.execute(
              'UPDATE verification_discrepancies SET description = ?, found_value = ? WHERE id = ?',
              [desc, foundVal, existingOpen.id]
            );
          } else {
            const discSeqRow = await tx.queryOne<{ max_id: number }>('SELECT COALESCE(MAX(id), 0) as max_id FROM verification_discrepancies');
            const discSeq = Number(discSeqRow?.max_id || 0) + 1;
            await tx.execute(`
              INSERT INTO verification_discrepancies (
                asset_id, discrepancy_number, discrepancy_type, severity, description, expected_value, found_value, status, created_at, created_by_user_id
              ) VALUES (?, ?, ?, 'MAJOR', ?, 'Assigned Custodian Active', ?, 'OPEN', ?, ?)
            `, [
              asset.id,
              `DISC-EMP-${String(discSeq).padStart(5, '0')}`,
              discType,
              desc,
              foundVal,
              now,
              currentUser.id,
            ]);
          }
        }

        await appendAuditLog(tx, {
          companyId: Number(asset.company_id),
          siteId: asset.site_id ? Number(asset.site_id) : null,
          targetType: 'ASSET',
          targetId: Number(asset.id),
          eventType: 'EMPLOYEE_SELF_VERIFICATION',
          actorUserId: currentUser.id,
          occurredAt: now,
          reason: `Employee self-verification submitted by ${currentUser.display_name}. Outcome: ${outcome}.`,
        });
      });

      res.status(201).json({ success: true, outcome, timestamp: now });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  app.get('/api/reports/verification/:reportType/export.csv', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const result = await computeVerificationReport(req);
      if (!result) return res.status(400).json({ error: 'Unknown verification report type' });
      if (result.rows.length === 0) {
        return sendCsvFile(res, `${result.filenameBase}.csv`, 'Notice\nNo matching verification records.\n');
      }
      const keys = Object.keys(result.rows[0]);
      const headers = keys.map((k) => k.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()));
      let csv = headers.map(escapeCsv).join(',') + '\n';
      for (const r of result.rows) {
        csv += keys.map((k) => escapeCsv((r as any)[k])).join(',') + '\n';
      }
      sendCsvFile(res, `${result.filenameBase}.csv`, csv);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to export verification report CSV');
    }
  });

  app.get(['/api/reports/verification/:reportType/export.xlsx', '/api/reports/verification/:reportType/export'], requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const result = await computeVerificationReport(req);
      if (!result) return res.status(400).json({ error: 'Unknown verification report type' });
      const formatted = result.rows.map((r) => {
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(r)) {
          out[k.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())] = v;
        }
        return out;
      });
      await sendExcelWorkbook(res, `${result.filenameBase}.xlsx`, 'Verification Report', formatted);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to export verification report Excel');
    }
  });

  app.get('/api/reports/verification/:reportType', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const result = await computeVerificationReport(req);
      if (!result) {
        return res.status(400).json({ error: 'Unknown verification report type' });
      }
      res.json({
        reportType: result.reportType,
        asOfDate: result.asOfDate,
        summary: result.summary,
        rows: result.rows,
        totalCount: result.totalCount,
      });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // ========================================================
  // 8. ASSET-SPECIFIC VERIFICATION HISTORY & DISCREPANCIES
  // ========================================================
  app.get('/api/assets/:id/verifications', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      const assetId = Number(req.params.id);
      const asset = await activeDb.queryOne<any>('SELECT id, company_id, site_id, assigned_employee_id FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });
      const hasVerificationAccess = hasPermissionInScope(currentUser, 'verification.campaigns.read', {
        companyId: asset.company_id,
        siteId: asset.site_id,
      });
      if (!hasVerificationAccess && (!currentUser.employee_id || Number(asset.assigned_employee_id) !== Number(currentUser.employee_id))) {
        return res.status(403).json({ error: 'Forbidden: You can only view verification records for your own assigned assets.' });
      }

      const history = await activeDb.queryAll<any>(`
        SELECT pv.*,
               u.display_name as verifier_name,
               s.name as location_name,
               c.campaign_number, c.title as campaign_title
        FROM physical_verifications pv
        JOIN users u ON u.id = pv.verifier_user_id
        LEFT JOIN sites s ON s.id = pv.location_id
        LEFT JOIN verification_campaigns c ON c.id = pv.campaign_id
        WHERE pv.asset_id = ?
        ORDER BY pv.verified_at DESC
      `, [assetId]);

      const discrepancies = await activeDb.queryAll<any>(`
        SELECT d.*, u.display_name as assigned_to_name
        FROM verification_discrepancies d
        LEFT JOIN users u ON u.id = d.assigned_to_user_id
        WHERE d.asset_id = ?
        ORDER BY d.id DESC
      `, [assetId]);

      res.json({
        history,
        discrepancies,
      });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // ========================================================
  // 9. WAVE 6F — FOUND / UNRECORDED ASSETS, BATCH SCANS & SIGN-OFF
  // ========================================================
  app.get('/api/verification/found-assets', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      const companyId = resolveTenantCompanyId(currentUser, req.query.company_id, true)!;
      const campaignId = req.query.campaign_id ? Number(req.query.campaign_id) : undefined;
      const domainRaw = typeof req.query.asset_domain === 'string' ? req.query.asset_domain.toUpperCase() : '';
      const assetDomain = domainRaw === 'ITAM' || domainRaw === 'EAM' ? domainRaw : undefined;
      const rows = await listFoundUnrecordedAssets(activeDb, companyId, campaignId, assetDomain);
      res.json(rows);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load unrecorded found assets');
    }
  });

  app.post('/api/verification/found-assets', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      assertPermissionInScope(currentUser, 'verification.execute');
      const companyId = resolveTenantCompanyId(currentUser, req.body.company_id, true)!;
      const created = await recordFoundUnrecordedAsset(activeDb, {
        companyId,
        campaignId: Number(req.body.campaign_id),
        foundTagOrSerial: String(req.body.found_tag_or_serial || ''),
        observedName: String(req.body.observed_name || ''),
        observedCategory: req.body.observed_category ?? null,
        observedSiteId: req.body.observed_site_id ? Number(req.body.observed_site_id) : null,
        observedLocationText: req.body.observed_location_text ?? null,
        observedCustodianText: req.body.observed_custodian_text ?? null,
        conditionObserved: req.body.condition_observed || 'GOOD',
        photoUrl: req.body.photo_url ?? null,
        actorUserId: currentUser.id,
      });
      res.status(201).json(created);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to record unrecorded found asset');
    }
  });

  app.put('/api/verification/found-assets/:id/resolve', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      assertPermissionInScope(currentUser, 'verification.discrepancies.resolve');
      const foundId = Number(req.params.id);
      const existing = await activeDb.queryOne<any>('SELECT company_id FROM verification_found_assets WHERE id = ?', [foundId]);
      if (!existing) return res.status(404).json({ error: 'Found asset record not found.' });
      assertTenantAccess(currentUser, existing.company_id, 'found asset', { siteId: existing.site_id });

      const updated = await resolveFoundUnrecordedAsset(activeDb, {
        companyId: Number(existing.company_id),
        foundAssetId: foundId,
        resolutionStatus: req.body.resolution_status,
        matchedAssetId: req.body.matched_asset_id ? Number(req.body.matched_asset_id) : null,
        resolutionNotes: req.body.resolution_notes ?? null,
        actorUserId: currentUser.id,
      });
      res.json(updated);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to resolve found asset');
    }
  });

  app.post('/api/verification/campaigns/:id/batch-scan', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      assertPermissionInScope(currentUser, 'verification.execute');
      const campaignId = Number(req.params.id);
      const campaign = await activeDb.queryOne<any>('SELECT company_id FROM verification_campaigns WHERE id = ?', [campaignId]);
      if (!campaign) return res.status(404).json({ error: 'Verification campaign not found.' });
      assertTenantAccess(currentUser, campaign.company_id, 'verification campaign', { siteId: campaign.site_id });

      const result = await executeBatchVerificationScans(activeDb, {
        companyId: Number(campaign.company_id),
        campaignId,
        scans: Array.isArray(req.body.scans) ? req.body.scans : [],
        recordUnknownAsFound: req.body.record_unknown_as_found !== false,
        actorUserId: currentUser.id,
      });
      res.status(201).json(result);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to execute batch verification scans');
    }
  });

  app.post('/api/verification/campaigns/:id/signoff', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      assertPermissionInScope(currentUser, 'verification.campaigns.manage');
      const campaignId = Number(req.params.id);
      const campaign = await activeDb.queryOne<any>('SELECT company_id FROM verification_campaigns WHERE id = ?', [campaignId]);
      if (!campaign) return res.status(404).json({ error: 'Verification campaign not found.' });
      assertTenantAccess(currentUser, campaign.company_id, 'verification campaign', { siteId: campaign.site_id });

      return await withIdempotency(req, res, `verification-signoff:${campaignId}`, currentUser.id, async () => {
        const result = await closeVerificationCampaignWithSignoff(activeDb, {
          companyId: Number(campaign.company_id),
          campaignId,
          signoffNotes: req.body.signoff_notes ?? null,
          allowVarianceSignoff: Boolean(req.body.allow_variance_signoff),
          actorUserId: currentUser.id,
          overrideMakerChecker: Boolean(req.body.override_maker_checker),
          overrideReason: req.body.override_reason ?? null,
        });
        return { status: 200, body: result };
      });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to close verification campaign with sign-off');
    }
  });

  // CARO 2020 Clause 3(i)(b): Class-wise aggregate >= 10% discrepancy materiality analysis
  app.get('/api/verification/caro-materiality', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      assertPermissionInScope(currentUser, 'verification.discrepancies.read', {
        allowSiteScopedWithinCompany: true,
      });
      const companyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
      const domainRaw = typeof req.query.asset_domain === 'string' ? req.query.asset_domain.toUpperCase() : '';
      const assetDomain = domainRaw === 'ITAM' || domainRaw === 'EAM' ? domainRaw : null;
      const compFilter = (companyId !== null ? ' AND a.company_id = ?' : '') + (assetDomain ? " AND COALESCE(a.asset_domain, 'ITAM') = ?" : '');
      const params: any[] = [];
      if (companyId !== null) params.push(companyId);
      if (assetDomain) params.push(assetDomain);

      const activeAssets = await activeDb.queryAll<any>(
        `SELECT a.id, a.acquisition_cost, cat.name as category_name
         FROM assets a
         JOIN asset_categories cat ON cat.id = a.category_id
         WHERE a.status != 'DISPOSED'${compFilter}`,
        params
      );
      const openDiscRows = await activeDb.queryAll<any>(
        `SELECT DISTINCT d.asset_id
         FROM verification_discrepancies d
         JOIN assets a ON a.id = d.asset_id
         WHERE d.status IN ('OPEN', 'INVESTIGATING')${compFilter}`,
        params
      );
      const discAssetIds = new Set(openDiscRows.map((r) => Number(r.asset_id)));
      const byCategory = new Map<string, { category: string; totalGross: number; discrepancyGross: number; totalCount: number; discCount: number }>();

      for (const a of activeAssets) {
        const cat = String(a.category_name || 'Unclassified');
        const cost = Number(a.acquisition_cost) || 0;
        const row = byCategory.get(cat) || { category: cat, totalGross: 0, discrepancyGross: 0, totalCount: 0, discCount: 0 };
        row.totalGross += cost;
        row.totalCount += 1;
        if (discAssetIds.has(Number(a.id))) {
          row.discrepancyGross += cost;
          row.discCount += 1;
        }
        byCategory.set(cat, row);
      }

      const classes = Array.from(byCategory.values()).map((r) => {
        const variancePct = r.totalGross > 0 ? Number(((r.discrepancyGross / r.totalGross) * 100).toFixed(2)) : 0;
        return {
          ...r,
          totalGross: Math.round(r.totalGross * 100) / 100,
          discrepancyGross: Math.round(r.discrepancyGross * 100) / 100,
          variancePct,
          caroMaterialBreach: variancePct >= 10,
        };
      });

      res.json({
        thresholdPct: 10,
        materialBreachesCount: classes.filter((c) => c.caroMaterialBreach).length,
        classes: classes.sort((a, b) => b.variancePct - a.variancePct),
      });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to compute CARO 2020 materiality report');
    }
  });
}
