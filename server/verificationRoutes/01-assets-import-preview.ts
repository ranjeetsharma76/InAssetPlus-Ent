// Routes 01-assets-import-preview of setupVerificationRoutes (moved unchanged from verificationRoutes.ts; audit A-14).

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

export function registerVerificationPart1(app: Express) {
  // ========================================================
  // 1. IMPORT PREVIEW & DUPLICATE PREVENTION
  // ========================================================
  app.post('/api/assets/import-preview', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const currentUser = getUser(req)!;
      assertPermissionInScope(currentUser, 'assets.import');

      const { rows, csv_content, file_base64, filename, company_id, auto_create_locations, asset_domain } = req.body || {};
      const targetCompanyId = resolveTenantCompanyId(currentUser, company_id, true)!;

      const parsed = await parseSpreadsheetInput({
        rows: Array.isArray(rows) && rows.length > 0 ? rows : undefined,
        csv_content,
        file_base64,
        filename,
      });

      const importDomRaw = typeof asset_domain === 'string' ? asset_domain.trim().toUpperCase() : '';
      const evaluation = await evaluateAssetImportRows(targetCompanyId, parsed.rows, undefined, {
        autoCreateLocations: Boolean(auto_create_locations),
        assetDomain: importDomRaw === 'ITAM' || importDomRaw === 'EAM' ? importDomRaw : undefined,
      });
      res.json({
        fileFormat: parsed.fileFormat,
        headers: parsed.headers,
        ...evaluation,
      });
    } catch (err: any) {
      return handleRouteError(res, err, 'Import validation preview failed');
    }
  });

  // ========================================================
  // 2. VERIFICATION POLICIES
  // ========================================================
  app.get('/api/verification/policies', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      const companyId = resolveTenantCompanyId(currentUser, req.query.company_id, true)!;
      const domainRaw = typeof req.query.asset_domain === 'string' ? req.query.asset_domain.trim().toUpperCase() : '';
      const normalizedDomain = domainRaw === 'ITAM' || domainRaw === 'EAM' ? domainRaw : null;

      const policies = await activeDb.queryAll<any>(`
        SELECT p.*, c.name as company_name, s.name as site_name, cat.code as category_code, cat.name as category_name
        FROM verification_policies p
        JOIN companies c ON c.id = p.company_id
        LEFT JOIN sites s ON s.id = p.site_id
        LEFT JOIN asset_categories cat ON cat.id = p.category_id
        WHERE p.is_active = 1 AND p.company_id = ?
        ORDER BY p.id ASC
      `, [companyId]);

      const filteredPolicies = normalizedDomain
        ? policies.filter((p) => {
            if (p.category_id && !isCategoryAllowedInDomain({ code: p.category_code, name: p.category_name }, normalizedDomain)) {
              return false;
            }
            const nameLower = String(p.policy_name || '').toLowerCase();
            const isExplicitEam = /(plant\s*&\s*machinery|tooling|dies|forklift|cnc|hvac|safety\s*equipment|eam)/i.test(nameLower);
            const isExplicitItam = /(\bit\b|\bit\s+hardware|laptop|server\s+room|workstation|endpoint|itam)/i.test(nameLower);
            if (normalizedDomain === 'ITAM' && isExplicitEam && !isExplicitItam) return false;
            if (normalizedDomain === 'EAM' && isExplicitItam && !isExplicitEam) return false;
            return true;
          })
        : policies;

      res.json(filteredPolicies);
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  app.post('/api/verification/policies', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      assertPermissionInScope(currentUser, 'verification.policies.manage', { requiresCompanyWide: true });

      const {
        policy_name,
        frequency_code,
        frequency_months = 12,
        grace_period_days = 15,
        company_id,
        site_id,
        category_id,
        is_mandatory = 1,
        requires_photo = 1,
        requires_gps = 0,
      } = req.body;

      if (!policy_name || !frequency_code) {
        return res.status(400).json({ error: 'Policy name and frequency code are required' });
      }

      const now = new Date().toISOString();
      const targetCompany = resolveTenantCompanyId(currentUser, company_id, true)!;

      if (site_id) {
        const site = await activeDb.queryOne<any>('SELECT company_id FROM sites WHERE id = ?', [Number(site_id)]);
        if (!site) return res.status(400).json({ error: 'Invalid site_id' });
        assertTenantAccess(currentUser, site.company_id, 'site');
        if (Number(site.company_id) !== targetCompany) {
          return res.status(400).json({ error: 'Site does not belong to target company' });
        }
      }

      const newPolicyId = await activeDb.executeInsert(`
        INSERT INTO verification_policies (
          policy_name, frequency_code, frequency_months, grace_period_days, company_id,
          site_id, category_id, is_mandatory, requires_photo, requires_gps, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `, [
        policy_name,
        frequency_code,
        Number(frequency_months),
        Number(grace_period_days),
        targetCompany,
        site_id ? Number(site_id) : null,
        category_id ? Number(category_id) : null,
        is_mandatory ? 1 : 0,
        requires_photo ? 1 : 0,
        requires_gps ? 1 : 0,
        now,
        now,
      ]);

      res.status(201).json({ success: true, id: Number(newPolicyId) });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // ========================================================
  // 3. VERIFICATION CAMPAIGNS
  // ========================================================
  app.get('/api/verification/campaigns', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      const { company_id, status, asset_domain } = req.query;
      const effectiveCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
      const normalizedDomain =
        typeof asset_domain === 'string' && (asset_domain.toUpperCase() === 'ITAM' || asset_domain.toUpperCase() === 'EAM')
          ? asset_domain.toUpperCase()
          : null;

      let query = `
        SELECT c.*,
               comp.name as company_name, comp.code as company_code,
               s.name as site_name, s.code as site_code,
               cat.name as category_name,
               u.display_name as assigned_officer_name,
               p.policy_name
        FROM verification_campaigns c
        JOIN companies comp ON comp.id = c.company_id
        LEFT JOIN sites s ON s.id = c.site_id
        LEFT JOIN asset_categories cat ON cat.id = c.category_id
        LEFT JOIN users u ON u.id = c.assigned_officer_id
        LEFT JOIN verification_policies p ON p.id = c.policy_id
        WHERE 1=1
      `;
      const params: any[] = [];
      if (effectiveCompanyId !== null) {
        query += ' AND c.company_id = ?';
        params.push(effectiveCompanyId);
      }
      if (status) {
        query += ' AND c.status = ?';
        params.push(status);
      }
      if (normalizedDomain) {
        query += ` AND EXISTS (
          SELECT 1 FROM verification_campaign_assets vca
          JOIN assets va ON va.id = vca.asset_id
          WHERE vca.campaign_id = c.id AND COALESCE(va.asset_domain, 'ITAM') = ?
        )`;
        params.push(normalizedDomain);
      }
      query += ' ORDER BY c.id DESC';

      const campaigns = await activeDb.queryAll<any>(query, params);

      const campaignSiteMap = new Map<number, Array<{ id: number; code: string; name: string }>>();
      const campaignDomainStatsMap = new Map<number, { total: number; verified: number; discrepancies: number }>();
      if (campaigns.length > 0) {
        const campaignIds = campaigns.map((c) => Number(c.id)).filter((id) => Number.isInteger(id) && id > 0);
        if (campaignIds.length > 0) {
          const placeholders = campaignIds.map(() => '?').join(', ');
          const siteParams: any[] = [...campaignIds];
          const domainClause = normalizedDomain ? " AND COALESCE(a.asset_domain, 'ITAM') = ?" : '';
          if (normalizedDomain) siteParams.push(normalizedDomain);

          const scopedSiteRows = await activeDb.queryAll<any>(
            `SELECT DISTINCT vca.campaign_id, s.id as site_id, s.code as site_code, s.name as site_name
             FROM verification_campaign_assets vca
             JOIN assets a ON a.id = vca.asset_id
             JOIN sites s ON s.id = a.site_id
             WHERE vca.campaign_id IN (${placeholders})${domainClause}
             ORDER BY s.name ASC`,
            siteParams
          );
          for (const row of scopedSiteRows) {
            const cid = Number(row.campaign_id);
            const list = campaignSiteMap.get(cid) || [];
            list.push({ id: Number(row.site_id), code: row.site_code, name: row.site_name });
            campaignSiteMap.set(cid, list);
          }

          if (normalizedDomain) {
            const statsRows = await activeDb.queryAll<any>(
              `SELECT vca.campaign_id,
                      COUNT(*) as total_cnt,
                      SUM(CASE WHEN vca.status = 'VERIFIED' THEN 1 ELSE 0 END) as verified_cnt,
                      SUM(CASE WHEN vca.status = 'DISCREPANCY' THEN 1 ELSE 0 END) as disc_cnt
               FROM verification_campaign_assets vca
               JOIN assets a ON a.id = vca.asset_id
               WHERE vca.campaign_id IN (${placeholders})
                 AND COALESCE(a.asset_domain, 'ITAM') = ?
               GROUP BY vca.campaign_id`,
              [...campaignIds, normalizedDomain]
            );
            for (const sr of statsRows) {
              campaignDomainStatsMap.set(Number(sr.campaign_id), {
                total: Number(sr.total_cnt) || 0,
                verified: Number(sr.verified_cnt) || 0,
                discrepancies: Number(sr.disc_cnt) || 0,
              });
            }
          }
        }
      }

      // Enhance with live percentage and truthful domain-scoped & multi-site summary
      const enriched = campaigns.map((camp) => {
        const domainStats = campaignDomainStatsMap.get(Number(camp.id));
        const total = domainStats ? domainStats.total : (camp.total_assets || 0);
        const verified = domainStats ? domainStats.verified : (camp.verified_count || 0);
        const discrepanciesCount = domainStats ? domainStats.discrepancies : (camp.discrepancies_count || 0);
        const progressPct = total > 0 ? Math.round((verified / total) * 100) : 0;
        const scopedSites = campaignSiteMap.get(Number(camp.id)) || [];
        const scopeSummary = camp.site_name
          ? camp.site_name
          : scopedSites.length === 1
          ? scopedSites[0].name
          : scopedSites.length > 1
          ? `${scopedSites.length} Sites (${scopedSites.slice(0, 2).map((s) => s.code || s.name).join(', ')}${scopedSites.length > 2 ? ` +${scopedSites.length - 2}` : ''})`
          : 'All Company Sites';
        return {
          ...camp,
          total_assets: total,
          verified_count: verified,
          discrepancies_count: discrepanciesCount,
          progress_percentage: progressPct,
          scoped_sites: scopedSites,
          scoped_site_count: scopedSites.length,
          scope_summary: scopeSummary,
        };
      });

      res.json(enriched);
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Create Campaign & Auto-Populate Scoped Assets
  app.post('/api/verification/campaigns', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      assertPermissionInScope(currentUser, 'verification.campaigns.manage');
      const {
        title,
        description,
        company_id,
        scope_mode,
        site_id,
        site_ids,
        category_id,
        asset_domain,
        policy_id,
        start_date,
        due_date,
        assigned_officer_id,
      } = req.body;

      if (!title || !start_date || !due_date) {
        return res.status(400).json({ error: 'Title, start date, and due date are required' });
      }

      const targetCompany = resolveTenantCompanyId(currentUser, company_id, true)!;
      const normalizedScopeMode = ['ALL_SITES', 'SINGLE_SITE', 'MULTI_SITE'].includes(String(scope_mode || '').toUpperCase())
        ? String(scope_mode).toUpperCase()
        : site_id
        ? 'SINGLE_SITE'
        : Array.isArray(site_ids) && site_ids.length > 1
        ? 'MULTI_SITE'
        : Array.isArray(site_ids) && site_ids.length === 1
        ? 'SINGLE_SITE'
        : 'ALL_SITES';

      const normalizedDomain =
        typeof asset_domain === 'string' && ['ITAM', 'EAM'].includes(asset_domain.trim().toUpperCase())
          ? asset_domain.trim().toUpperCase()
          : null;

      let targetSiteIds: number[] = [];
      if (normalizedScopeMode === 'SINGLE_SITE') {
        const singleId = Number(site_id || (Array.isArray(site_ids) ? site_ids[0] : 0));
        if (!Number.isInteger(singleId) || singleId <= 0) {
          return res.status(400).json({ error: 'Please select a valid site for Single-Site campaign scope.' });
        }
        targetSiteIds = [singleId];
      } else if (normalizedScopeMode === 'MULTI_SITE') {
        if (!Array.isArray(site_ids) || site_ids.length === 0) {
          return res.status(400).json({ error: 'Please select at least one site for Multi-Site campaign scope.' });
        }
        targetSiteIds = Array.from(
          new Set(site_ids.map((id: any) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))
        );
        if (targetSiteIds.length === 0) {
          return res.status(400).json({ error: 'Invalid site selection for Multi-Site campaign scope.' });
        }
      }

      const resolvedSiteNames: string[] = [];
      for (const sid of targetSiteIds) {
        const site = await activeDb.queryOne<any>('SELECT company_id, name FROM sites WHERE id = ?', [sid]);
        if (!site) return res.status(400).json({ error: `Invalid site_id (${sid})` });
        assertTenantAccess(currentUser, site.company_id, 'site');
        if (Number(site.company_id) !== targetCompany) {
          return res.status(400).json({ error: 'Selected site does not belong to target company' });
        }
        resolvedSiteNames.push(site.name);
      }

      const persistedSiteId = targetSiteIds.length === 1 ? targetSiteIds[0] : null;

      const compRow = await activeDb.queryOne<{ code: string }>('SELECT code FROM companies WHERE id = ?', [targetCompany]);
      const compCode = compRow?.code || 'INA';
      const now = new Date().toISOString();
      const currentYear = new Date().getFullYear();

      const { campaignId, campaignNumber, totalAssets } = await activeDb.withTransaction(async (tx) => {
        // Monotonic sequence prevents UNIQUE constraint collisions if earlier campaigns are deleted
        const seqRow = await tx.queryOne<{ max_id: number }>('SELECT COALESCE(MAX(id), 0) as max_id FROM verification_campaigns');
        const nextSeq = Number(seqRow?.max_id || 0) + 1;
        const generatedCampaignNumber = `PVC-${compCode}-${currentYear}-${String(nextSeq).padStart(4, '0')}`;

        const createdId = await tx.executeInsert(`
          INSERT INTO verification_campaigns (
            campaign_number, title, description, company_id, site_id, category_id, policy_id,
            status, start_date, due_date, assigned_officer_id, total_assets, verified_count, discrepancies_count,
            created_at, created_by_user_id, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, 0, 0, 0, ?, ?, ?)
        `, [
          generatedCampaignNumber,
          title,
          description || null,
          targetCompany,
          persistedSiteId,
          category_id ? Number(category_id) : null,
          policy_id ? Number(policy_id) : null,
          start_date,
          due_date,
          assigned_officer_id ? Number(assigned_officer_id) : currentUser.id,
          now,
          currentUser.id,
          now,
        ]);

        if (!createdId) {
          throw new Error('Failed to create verification campaign');
        }

        let assetQuery = "SELECT id FROM assets WHERE status != 'DISPOSED' AND company_id = ?";
        const assetParams: any[] = [targetCompany];

        if (targetSiteIds.length === 1) {
          assetQuery += ' AND site_id = ?';
          assetParams.push(targetSiteIds[0]);
        } else if (targetSiteIds.length > 1) {
          assetQuery += ` AND site_id IN (${targetSiteIds.map(() => '?').join(', ')})`;
          assetParams.push(...targetSiteIds);
        }
        if (category_id) {
          assetQuery += ' AND category_id = ?';
          assetParams.push(Number(category_id));
        }
        if (normalizedDomain) {
          assetQuery += " AND COALESCE(asset_domain, 'ITAM') = ?";
          assetParams.push(normalizedDomain);
        }

        const scopedAssets = await tx.queryAll<{ id: number }>(assetQuery, assetParams);
        for (const asset of scopedAssets) {
          await tx.execute(
            `INSERT INTO verification_campaign_assets (campaign_id, asset_id, status, self_verification_status)
             VALUES (?, ?, 'PENDING', 'PENDING')`,
            [createdId, asset.id]
          );
        }

        await tx.execute('UPDATE verification_campaigns SET total_assets = ? WHERE id = ?', [scopedAssets.length, createdId]);

        const scopeAuditLabel =
          targetSiteIds.length === 0
            ? 'All Company Sites'
            : targetSiteIds.length === 1
            ? `Site: ${resolvedSiteNames[0]}`
            : `Selected Sites (${resolvedSiteNames.join(', ')})`;

        await appendAuditLog(tx, {
          companyId: targetCompany,
          siteId: persistedSiteId,
          targetType: 'CAMPAIGN',
          targetId: Number(createdId),
          eventType: 'VERIFICATION_CAMPAIGN_LAUNCHED',
          actorUserId: currentUser.id,
          occurredAt: now,
          reason: `Launched Physical Asset Verification Campaign ${generatedCampaignNumber}: ${title} [${scopeAuditLabel}${normalizedDomain ? ` · ${normalizedDomain}` : ''}] with ${scopedAssets.length} scoped assets.`,
        });

        return {
          campaignId: createdId,
          campaignNumber: generatedCampaignNumber,
          totalAssets: scopedAssets.length,
        };
      });

      res.status(201).json({
        success: true,
        id: campaignId,
        campaignNumber,
        totalAssets,
      });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Campaign Assets List
  app.get('/api/verification/campaigns/:id/assets', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      const campaignId = Number(req.params.id);
      const domainRaw = typeof req.query.asset_domain === 'string' ? req.query.asset_domain.trim().toUpperCase() : '';
      const normalizedDomain = domainRaw === 'ITAM' || domainRaw === 'EAM' ? domainRaw : null;
      const campaign = await activeDb.queryOne<any>('SELECT id, company_id FROM verification_campaigns WHERE id = ?', [campaignId]);
      if (!campaign) {
        return res.status(404).json({ error: 'Verification campaign not found' });
      }
      assertTenantAccess(currentUser, campaign.company_id, 'verification campaign', { siteId: campaign.site_id });

      const assets = await activeDb.queryAll<any>(`
        SELECT vca.*,
               a.asset_number, a.asset_tag, a.name as asset_name, a.serial_number, a.model, a.manufacturer,
               COALESCE(a.asset_domain, 'ITAM') as asset_domain,
               a.status as asset_operational_status, a.condition_code, a.acquisition_cost,
               s.name as expected_site_name,
               d.name as department_name,
               e.display_name as assigned_custodian_name, e.employee_number as employee_code,
               u.display_name as verified_by_name
        FROM verification_campaign_assets vca
        JOIN assets a ON a.id = vca.asset_id
        LEFT JOIN sites s ON s.id = a.site_id
        LEFT JOIN departments d ON d.id = a.department_id
        LEFT JOIN employees e ON e.id = a.assigned_employee_id
        LEFT JOIN users u ON u.id = vca.verified_by_user_id
        WHERE vca.campaign_id = ?
          ${normalizedDomain ? "AND COALESCE(a.asset_domain, 'ITAM') = ?" : ''}
        ORDER BY vca.status DESC, a.asset_number ASC
      `, normalizedDomain ? [campaignId, normalizedDomain] : [campaignId]);

      res.json(assets);
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Update Campaign Status (Pause / Resume / Reconcile / Close)
  app.post('/api/verification/campaigns/:id/status', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const campaignId = Number(req.params.id);
      const { status } = req.body;
      const currentUser = getUser(req)!;
      const campaign = await activeDb.queryOne<any>('SELECT id, company_id, scope_site_id, campaign_number, status FROM verification_campaigns WHERE id = ?', [campaignId]);
      if (!campaign) {
        return res.status(404).json({ error: 'Verification campaign not found' });
      }
      assertTenantAccess(currentUser, campaign.company_id, 'verification campaign', { siteId: campaign.site_id });
      assertPermissionInScope(currentUser, 'verification.campaigns.manage', {
        companyId: Number(campaign.company_id),
        siteId: campaign.scope_site_id ? Number(campaign.scope_site_id) : null,
      });

      const now = new Date().toISOString();

      if (!['DRAFT', 'ACTIVE', 'PAUSED', 'RECONCILING', 'CANCELLED'].includes(status)) {
        if (status === 'COMPLETED') {
          return res.status(400).json({
            error:
              'Direct completion via status update is disabled for CARO 2020 governance. Use POST /api/verification/campaigns/:id/signoff to complete Maker-Checker audit sign-off.',
          });
        }
        return res.status(400).json({ error: 'Invalid campaign status' });
      }

      await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          'UPDATE verification_campaigns SET status = ?, updated_at = ? WHERE id = ?',
          [status, now, campaignId]
        );

        await appendAuditLog(tx, {
          companyId: Number(campaign.company_id),
          siteId: campaign.scope_site_id ? Number(campaign.scope_site_id) : null,
          targetType: 'CAMPAIGN',
          targetId: campaignId,
          eventType: 'VERIFICATION_CAMPAIGN_STATUS_CHANGED',
          actorUserId: currentUser.id,
          occurredAt: now,
          reason: `Campaign ${campaign.campaign_number} status transitioned from ${campaign.status} to ${status}.`,
        });
      });

      res.json({ success: true, status });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });
}
