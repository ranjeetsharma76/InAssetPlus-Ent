import { Express, Request, Response } from 'express';
import { getActiveDb } from './database/providerRegistry.ts';
import { dateDiffDays } from './database/dialectSql.ts';
import { ITransactionContext } from './database/types.ts';
import {
  AuthenticatedUser,
  assertTenantAccess,
  handleRouteError,
  hasAnyAppAccess,
  resolveTenantCompanyId,
} from './authHelpers.ts';
import {
  parseSpreadsheetInput,
  evaluateAssetImportRows,
} from './assetImportService.ts';
import {
  escapeCsv,
  sendCsvFile,
  sendExcelWorkbook,
} from './utils/exportHelpers.ts';
import { roundToMinor } from './depreciationEngine.ts';
import { loadValuationContextForAssetsAsync, resolveAssetValuationAsOf } from './valuationService.ts';
import {
  assertPermissionInScope,
  hasPermissionInScope,
} from './rbac/authorizationEngine.ts';
import { isGlobalAdmin } from './authHelpers.ts';
import {
  closeVerificationCampaignWithSignoff,
  executeBatchVerificationScans,
  listFoundUnrecordedAssets,
  recordFoundUnrecordedAsset,
  resolveFoundUnrecordedAsset,
} from './services/procurementContractVerificationService.ts';
import { appendAuditLog } from './services/auditLedgerService.ts';
import { isCategoryAllowedInDomain } from '../shared/assetDomainPolicy.ts';

export function setupVerificationRoutes(app: Express) {
  // Helper for current authenticated user
  const getUser = (req: Request): AuthenticatedUser | null => {
    return (req as any).user || null;
  };

  const ALLOWED_VERIFICATION_TYPES = new Set([
    'QR_SCAN',
    'BARCODE_SCAN',
    'MANUAL_AUDIT',
    'RFID_SCAN',
    'GPS_CHECK',
    'EMPLOYEE_SELF_DECLARATION',
  ]);
  const ALLOWED_CONDITIONS = new Set(['EXCELLENT', 'GOOD', 'FAIR', 'POOR', 'DAMAGED']);
  const ALLOWED_RESOLUTION_TYPES = new Set([
    'RECONCILED_RECORD_UPDATED',
    'FOUND_AND_CONFIRMED',
    'REPAIR_INITIATED',
    'DISPOSAL_WRITEOFF',
    'FALSE_ALARM',
  ]);

  async function recalculateCampaignCounts(tx: ITransactionContext, campaignId: number, nowIso: string) {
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

  const requireAuthMiddleware = (req: Request, res: Response, next: any) => {
    const user = (req as any).user;
    if (!user) {
      if ((req as any).maintenanceBlocked) {
        return res.status(403).json({ error: 'Emergency Maintenance Lockout is active. Non-administrator access is temporarily restricted.' });
      }
      return res.status(401).json({ error: 'Authentication required. Please log in.' });
    }
    next();
  };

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
      assertTenantAccess(currentUser, campaign.company_id, 'verification campaign');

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
      assertTenantAccess(currentUser, campaign.company_id, 'verification campaign');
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

  // ========================================================
  // 4. VERIFICATION EXECUTION (Mobile QR Scan & Audit Console)
  // ========================================================
  app.post('/api/verification/execute', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      assertPermissionInScope(currentUser, 'verification.execute');

      const {
        asset_id,
        campaign_id,
        verification_type = 'QR_SCAN',
        location_id,
        location_matches = true,
        custodian_matches = true,
        condition_verified = 'GOOD',
        is_damaged = false,
        remarks,
        photo_url,
      } = req.body;

      if (!asset_id) {
        return res.status(400).json({ error: 'Asset ID is required' });
      }
      if (!ALLOWED_VERIFICATION_TYPES.has(String(verification_type))) {
        return res.status(400).json({ error: 'Invalid verification_type value' });
      }
      if (!ALLOWED_CONDITIONS.has(String(condition_verified))) {
        return res.status(400).json({ error: 'Invalid condition_verified value' });
      }

      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [Number(asset_id)]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found in register' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset');

      if (campaign_id) {
        const campaign = await activeDb.queryOne<any>('SELECT id, company_id FROM verification_campaigns WHERE id = ?', [Number(campaign_id)]);
        if (!campaign) {
          return res.status(404).json({ error: 'Verification campaign not found' });
        }
        assertTenantAccess(currentUser, campaign.company_id, 'verification campaign');
        if (Number(campaign.company_id) !== Number(asset.company_id)) {
          return res.status(400).json({ error: 'Campaign and asset belong to different legal entities' });
        }
        const campaignDomains = await activeDb.queryAll<{ asset_domain: string }>(
          `SELECT DISTINCT COALESCE(a.asset_domain, 'ITAM') AS asset_domain
           FROM verification_campaign_assets vca
           JOIN assets a ON a.id = vca.asset_id
           WHERE vca.campaign_id = ?`,
          [Number(campaign_id)]
        );
        if (campaignDomains.length === 1) {
          const campaignDomain = String(campaignDomains[0].asset_domain || 'ITAM').toUpperCase();
          const assetDomain = String(asset.asset_domain || 'ITAM').toUpperCase();
          if (campaignDomain !== assetDomain) {
            return res.status(400).json({
              error: `Cross-domain verification blocked: Campaign targets ${campaignDomain} assets, cannot verify ${assetDomain} asset ${asset.asset_number}.`,
            });
          }
        }
      }

      const now = new Date().toISOString();
      let outcome: 'MATCHED' | 'DISCREPANCY' = 'MATCHED';
      const discrepancies: string[] = [];

      if (!location_matches) {
        outcome = 'DISCREPANCY';
        discrepancies.push('LOCATION_MISMATCH');
      }
      if (!custodian_matches) {
        outcome = 'DISCREPANCY';
        discrepancies.push('CUSTODIAN_MISMATCH');
      }
      if (is_damaged || condition_verified === 'DAMAGED' || condition_verified === 'POOR') {
        outcome = 'DISCREPANCY';
        discrepancies.push('CONDITION_MISMATCH');
      }

      await activeDb.withTransaction(async (tx) => {
        // Record Physical Verification Entry
        await tx.execute(`
          INSERT INTO physical_verifications (
            asset_id, campaign_id, verification_type, verifier_user_id, verified_at,
            location_id, location_verified, custodian_verified, condition_verified, is_damaged,
            outcome, photo_url, remarks, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          asset.id,
          campaign_id ? Number(campaign_id) : null,
          verification_type,
          currentUser.id,
          now,
          location_id ? Number(location_id) : asset.site_id,
          location_matches ? 1 : 0,
          custodian_matches ? 1 : 0,
          condition_verified,
          is_damaged ? 1 : 0,
          outcome,
          photo_url || null,
          remarks || null,
          now,
        ]);

        // If tied to campaign, update campaign asset status & recalculate counters atomically
        if (campaign_id) {
          const campStatus = outcome === 'MATCHED' ? 'VERIFIED' : 'DISCREPANCY';
          await tx.execute(`
            UPDATE verification_campaign_assets
            SET status = ?, verified_at = ?, verified_by_user_id = ?, notes = ?
            WHERE campaign_id = ? AND asset_id = ?
          `, [campStatus, now, currentUser.id, remarks || null, Number(campaign_id), asset.id]);

          await recalculateCampaignCounts(tx, Number(campaign_id), now);
        }

        // Generate or update Discrepancies if found (deduplicated per asset + type)
        if (outcome === 'DISCREPANCY') {
          for (const discType of discrepancies) {
            let desc = `Discrepancy observed during ${verification_type} verification`;
            let expected = '';
            let found = '';

            if (discType === 'LOCATION_MISMATCH') {
              desc = `Physical asset location does not match register site.`;
              expected = `Site ID: ${asset.site_id}`;
              found = `Observed at Location: ${location_id || 'Off-site'}`;
            } else if (discType === 'CUSTODIAN_MISMATCH') {
              desc = `Asset found in possession of different custodian than registered.`;
              expected = `Registered Custodian ID: ${asset.assigned_employee_id || 'In Stock'}`;
              found = `Observed unassigned or with non-registered user`;
            } else if (discType === 'CONDITION_MISMATCH') {
              desc = `Physical condition marked as ${condition_verified} (Registered condition: ${asset.condition_code})`;
              expected = asset.condition_code;
              found = condition_verified;
            }

            const existingOpen = await tx.queryOne<{ id: number }>(`
              SELECT id FROM verification_discrepancies
              WHERE asset_id = ? AND discrepancy_type = ? AND status IN ('OPEN', 'INVESTIGATING')
                AND COALESCE(campaign_id, 0) = COALESCE(?, 0)
              ORDER BY id DESC
              LIMIT 1
            `, [asset.id, discType, campaign_id ? Number(campaign_id) : null]);

            if (existingOpen) {
              await tx.execute(`
                UPDATE verification_discrepancies
                SET description = ?, expected_value = ?, found_value = ?, assigned_to_user_id = ?
                WHERE id = ?
              `, [desc, expected, found, currentUser.id, existingOpen.id]);
            } else {
              const discSeqRow = await tx.queryOne<{ max_id: number }>('SELECT COALESCE(MAX(id), 0) as max_id FROM verification_discrepancies');
              const discSeq = Number(discSeqRow?.max_id || 0) + 1;
              const discNumber = `DISC-${String(discSeq).padStart(6, '0')}`;
              await tx.execute(`
                INSERT INTO verification_discrepancies (
                  asset_id, campaign_id, discrepancy_number, discrepancy_type, severity,
                  description, expected_value, found_value, status, assigned_to_user_id,
                  created_at, created_by_user_id
                ) VALUES (?, ?, ?, ?, 'MAJOR', ?, ?, ?, 'OPEN', ?, ?, ?)
              `, [
                asset.id,
                campaign_id ? Number(campaign_id) : null,
                discNumber,
                discType,
                desc,
                expected,
                found,
                currentUser.id,
                now,
                currentUser.id,
              ]);
            }
          }
        }

        // Audit Log
        await appendAuditLog(tx, {
          companyId: Number(asset.company_id),
          siteId: asset.site_id ? Number(asset.site_id) : null,
          targetType: 'ASSET',
          targetId: Number(asset.id),
          eventType: 'PHYSICAL_VERIFICATION_RECORDED',
          actorUserId: currentUser.id,
          occurredAt: now,
          reason: `Physical verification [${verification_type}] executed by ${currentUser.display_name}. Outcome: ${outcome}. Condition: ${condition_verified}.`,
        });
      });

      res.status(201).json({
        success: true,
        outcome,
        discrepancies,
        assetNumber: asset.asset_number,
        timestamp: now,
      });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to execute verification');
    }
  });

  // ========================================================
  // 5. DISCREPANCIES MANAGEMENT
  // ========================================================
  // Discrepancies List
  app.get('/api/verification/discrepancies', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      const { status, campaign_id, company_id, asset_domain } = req.query;
      const effectiveCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
      const normalizedDomain =
        typeof asset_domain === 'string' && (asset_domain.toUpperCase() === 'ITAM' || asset_domain.toUpperCase() === 'EAM')
          ? asset_domain.toUpperCase()
          : null;

      if (campaign_id) {
        const camp = await activeDb.queryOne<any>('SELECT company_id FROM verification_campaigns WHERE id = ?', [Number(campaign_id)]);
        if (camp) assertTenantAccess(currentUser, camp.company_id, 'verification campaign');
      }

      let query = `
        SELECT d.*,
               a.asset_number, a.asset_tag, a.name as asset_name, a.serial_number,
               COALESCE(a.asset_domain, 'ITAM') as asset_domain,
               s.name as site_name,
               u.display_name as assigned_to_name,
               c.campaign_number
        FROM verification_discrepancies d
        JOIN assets a ON a.id = d.asset_id
        LEFT JOIN sites s ON s.id = a.site_id
        LEFT JOIN users u ON u.id = d.assigned_to_user_id
        LEFT JOIN verification_campaigns c ON c.id = d.campaign_id
        WHERE 1=1
      `;
      const params: any[] = [];
      if (effectiveCompanyId !== null) {
        query += ' AND a.company_id = ?';
        params.push(effectiveCompanyId);
      }
      if (normalizedDomain) {
        query += " AND COALESCE(a.asset_domain, 'ITAM') = ?";
        params.push(normalizedDomain);
      }
      if (status) {
        query += ' AND d.status = ?';
        params.push(status);
      }
      if (campaign_id) {
        query += ' AND d.campaign_id = ?';
        params.push(Number(campaign_id));
      }
      query += ' ORDER BY d.id DESC';

      const discrepancies = await activeDb.queryAll<any>(query, params);
      res.json(discrepancies);
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Resolve Discrepancy
  app.put('/api/verification/discrepancies/:id/resolve', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const discId = Number(req.params.id);
      const currentUser = getUser(req)!;
      const { resolution_type, resolution_notes, update_asset = false, new_site_id, new_custodian_id } = req.body;
      if (!resolution_type || !ALLOWED_RESOLUTION_TYPES.has(String(resolution_type))) {
        return res.status(400).json({ error: 'Valid resolution_type is required.' });
      }
      const now = new Date().toISOString();

      const disc = await activeDb.queryOne<any>(`
        SELECT d.*, a.company_id as asset_company_id, a.site_id as asset_site_id, c.company_id as campaign_company_id
        FROM verification_discrepancies d
        LEFT JOIN assets a ON a.id = d.asset_id
        LEFT JOIN verification_campaigns c ON c.id = d.campaign_id
        WHERE d.id = ?
      `, [discId]);
      if (!disc) return res.status(404).json({ error: 'Discrepancy record not found' });

      const resourceCompanyId = disc.asset_company_id ?? disc.campaign_company_id;
      assertTenantAccess(currentUser, resourceCompanyId, 'discrepancy');
      assertPermissionInScope(currentUser, 'verification.discrepancies.resolve', {
        companyId: resourceCompanyId ? Number(resourceCompanyId) : null,
        siteId: disc.asset_site_id ? Number(disc.asset_site_id) : null,
      });

      if (update_asset && disc.asset_id) {
        if (new_site_id) {
          const site = await activeDb.queryOne<any>('SELECT company_id FROM sites WHERE id = ?', [Number(new_site_id)]);
          if (!site || Number(site.company_id) !== Number(resourceCompanyId)) {
            return res.status(400).json({ error: 'Selected site does not belong to the asset legal entity.' });
          }
        }
        if (new_custodian_id) {
          const emp = await activeDb.queryOne<any>('SELECT company_id FROM employees WHERE id = ?', [Number(new_custodian_id)]);
          if (!emp || Number(emp.company_id) !== Number(resourceCompanyId)) {
            return res.status(400).json({ error: 'Selected custodian does not belong to the asset legal entity.' });
          }
        }
      }

      await activeDb.withTransaction(async (tx) => {
        await tx.execute(`
          UPDATE verification_discrepancies
          SET status = 'RESOLVED', resolution_type = ?, resolution_notes = ?, resolved_at = ?, resolved_by_user_id = ?
          WHERE id = ?
        `, [resolution_type, resolution_notes || null, now, currentUser.id, discId]);

        if (update_asset && disc.asset_id) {
          if (new_site_id) {
            await tx.execute('UPDATE assets SET site_id = ?, updated_at = ? WHERE id = ?', [Number(new_site_id), now, disc.asset_id]);
          }
          if (new_custodian_id !== undefined) {
            await tx.execute(
              'UPDATE assets SET assigned_employee_id = ?, updated_at = ? WHERE id = ?',
              [new_custodian_id ? Number(new_custodian_id) : null, now, disc.asset_id]
            );
          }
        }

        // Only flip campaign asset to VERIFIED if no other open discrepancies remain on this asset
        if (disc.campaign_id && disc.asset_id) {
          const remainingRow = await tx.queryOne<{ count: number }>(
            `SELECT COUNT(*) as count FROM verification_discrepancies
             WHERE campaign_id = ? AND asset_id = ? AND status IN ('OPEN', 'INVESTIGATING')`,
            [disc.campaign_id, disc.asset_id]
          );
          const remainingOpen = Number(remainingRow?.count ?? 0);

          if (remainingOpen === 0) {
            await tx.execute(
              "UPDATE verification_campaign_assets SET status = 'VERIFIED', verified_at = COALESCE(verified_at, ?), verified_by_user_id = COALESCE(verified_by_user_id, ?) WHERE campaign_id = ? AND asset_id = ?",
              [now, currentUser.id, disc.campaign_id, disc.asset_id]
            );
          }

          await recalculateCampaignCounts(tx, Number(disc.campaign_id), now);
        }

        await appendAuditLog(tx, {
          companyId: resourceCompanyId ? Number(resourceCompanyId) : null,
          siteId: disc.asset_site_id ? Number(disc.asset_site_id) : null,
          targetType: 'DISCREPANCY',
          targetId: discId,
          eventType: 'VERIFICATION_DISCREPANCY_RESOLVED',
          actorUserId: currentUser.id,
          occurredAt: now,
          reason: `Discrepancy ${disc.discrepancy_number} resolved as ${resolution_type}. ${resolution_notes || ''}`.trim(),
        });
      });

      res.json({ success: true, message: 'Discrepancy marked as resolved.' });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // ========================================================
  // 6. EMPLOYEE SELF-VERIFICATION (My Assets)
  // ========================================================
  app.get('/api/verification/my-assets', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      const empId = currentUser.employee_id;

      let assets: any[] = [];
      if (empId) {
        const isGlobal = isGlobalAdmin(currentUser);
        const scopedCid = isGlobal ? null : resolveTenantCompanyId(currentUser, req.query.company_id, false);
        const companyFilter = scopedCid !== null ? ' AND a.company_id = ?' : '';
        const params: any[] = scopedCid !== null ? [empId, scopedCid] : [empId];

        if (isGlobal || scopedCid !== null) {
          assets = await activeDb.queryAll<any>(`
            SELECT a.*,
                   cat.name as category_name,
                   s.name as site_name,
                   d.name as department_name,
                   lv.id as last_ver_id,
                   lv.verified_at as last_ver_at,
                   lv.condition_verified as last_ver_condition,
                   lv.verification_type as last_ver_type,
                   lv.outcome as last_ver_outcome,
                   lv.remarks as last_ver_remarks,
                   (
                     SELECT COUNT(*)
                     FROM verification_discrepancies vd
                     WHERE vd.asset_id = a.id AND vd.status = 'OPEN'
                   ) as open_discrepancies_count
            FROM assets a
            JOIN asset_categories cat ON cat.id = a.category_id
            LEFT JOIN sites s ON s.id = a.site_id
            LEFT JOIN departments d ON d.id = a.department_id
            LEFT JOIN (
              SELECT pv.asset_id, pv.id, pv.verified_at, pv.condition_verified,
                     pv.verification_type, pv.outcome, pv.remarks,
                     ROW_NUMBER() OVER (PARTITION BY pv.asset_id ORDER BY pv.verified_at DESC, pv.id DESC) AS rn
              FROM physical_verifications pv
            ) lv ON lv.asset_id = a.id AND lv.rn = 1
            WHERE a.assigned_employee_id = ? AND a.status != 'DISPOSED'${companyFilter}
            ORDER BY a.asset_number ASC
          `, params);
        }
      }

      const parsed = assets.map((a) => {
        const {
          last_ver_id,
          last_ver_at,
          last_ver_condition,
          last_ver_type,
          last_ver_outcome,
          last_ver_remarks,
          ...rest
        } = a;
        const lastVerification = last_ver_id
          ? {
              id: last_ver_id,
              verified_at: last_ver_at,
              condition: last_ver_condition,
              type: last_ver_type,
              outcome: last_ver_outcome,
              remarks: last_ver_remarks,
            }
          : null;
        return {
          ...rest,
          last_verification: lastVerification,
        };
      });

      res.json({
        employee_id: empId,
        assets: parsed,
      });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Dedicated Employee Self-Service: My Assigned Assets (strictly scoped to authenticated user's employee_id)
  async function loadMyAssignedAssetsPayload(currentUser: AuthenticatedUser) {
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

  app.get('/api/portal/my-assets', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const currentUser = getUser(req)!;
      res.json(await loadMyAssignedAssetsPayload(currentUser));
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load your assigned assets');
    }
  });

  app.post('/api/portal/my-assets/:assetId/acknowledge', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = getUser(req)!;
      const assetId = Number(req.params.assetId);
      if (!assetId || Number.isNaN(assetId)) {
        return res.status(400).json({ error: 'Valid asset ID is required.' });
      }
      if (!currentUser.employee_id) {
        return res.status(400).json({ error: 'Your user account is not linked to an employee profile.' });
      }

      const asset = await activeDb.queryOne<any>(
        'SELECT id, company_id, asset_number, assigned_employee_id, condition_code, status FROM assets WHERE id = ?',
        [assetId]
      );
      if (!asset || asset.status === 'DISPOSED') {
        return res.status(404).json({ error: 'Assigned asset not found.' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset');
      if (Number(asset.assigned_employee_id) !== Number(currentUser.employee_id)) {
        return res.status(403).json({ error: 'You can only acknowledge assets currently assigned to you.' });
      }

      const now = new Date().toISOString();
      await activeDb.withTransaction(async (tx) => {
        const latestEvent = await tx.queryOne<{ id: number; acknowledged_at: string | null }>(
          `SELECT id, acknowledged_at FROM asset_custody_events
           WHERE asset_id = ? AND to_employee_id = ?
           ORDER BY effective_at DESC, id DESC
           LIMIT 1`,
          [asset.id, currentUser.employee_id]
        );

        if (latestEvent) {
          await tx.execute(
            `UPDATE asset_custody_events
             SET acknowledged_by_employee_id = ?, acknowledged_at = ?
             WHERE id = ?`,
            [currentUser.employee_id, now, latestEvent.id]
          );
        } else {
          await tx.execute(
            `INSERT INTO asset_custody_events (
              company_id, asset_id, event_type, from_employee_id, to_employee_id,
              effective_at, return_condition, notes, actor_user_id,
              acknowledged_by_employee_id, acknowledged_at, created_at
            ) VALUES (?, ?, 'ACKNOWLEDGMENT', NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              asset.company_id,
              asset.id,
              currentUser.employee_id,
              now,
              asset.condition_code || 'GOOD',
              'Digital receipt acknowledgment submitted via Employee Self-Service portal.',
              currentUser.id,
              currentUser.employee_id,
              now,
              now,
            ]
          );
        }

        await appendAuditLog(tx, {
          companyId: Number(asset.company_id),
          siteId: asset.site_id ? Number(asset.site_id) : null,
          targetType: 'ASSET',
          targetId: Number(asset.id),
          eventType: 'CUSTODY_ACKNOWLEDGED',
          actorUserId: currentUser.id,
          occurredAt: now,
          reason: `Custodian ${currentUser.display_name} acknowledged physical receipt of ${asset.asset_number}.`,
        });
      });

      res.json({ success: true, assetId: asset.id, acknowledgedAt: now });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to acknowledge asset receipt');
    }
  });

  app.get('/api/portal/my-assets/clearance.csv', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const currentUser = getUser(req)!;
      const payload = await loadMyAssignedAssetsPayload(currentUser);
      const empCode = payload.employee?.employee_number || currentUser.username || 'ME';
      const headers = [
        'Employee Code',
        'Custodian Name',
        'Asset Number',
        'Asset Tag',
        'Asset Name',
        'Category',
        'Domain',
        'Manufacturer',
        'Model',
        'Serial Number',
        'Hostname',
        'Facility / Site',
        'Handover Date',
        'Receipt Acknowledged',
        'Condition',
        'Warranty End',
        'AMC End',
        'Verification Status',
        'Last Verified',
        'Open Issues',
      ];
      const rows = payload.assets.map((a: any) =>
        [
          escapeCsv(payload.employee?.employee_number || ''),
          escapeCsv(payload.employee?.display_name || ''),
          escapeCsv(a.asset_number),
          escapeCsv(a.asset_tag || ''),
          escapeCsv(a.name),
          escapeCsv(a.category_name || ''),
          escapeCsv(a.asset_domain || 'ITAM'),
          escapeCsv(a.manufacturer || ''),
          escapeCsv(a.model || ''),
          escapeCsv(a.serial_number || ''),
          escapeCsv(a.hostname || ''),
          escapeCsv(a.site_name || ''),
          escapeCsv(a.handover_date ? String(a.handover_date).slice(0, 10) : ''),
          escapeCsv(a.acknowledged_at ? String(a.acknowledged_at).slice(0, 10) : 'Pending'),
          escapeCsv(a.condition_code || ''),
          escapeCsv(a.warranty_end_date || ''),
          escapeCsv(a.amc_end_date || ''),
          escapeCsv(a.verification_state),
          escapeCsv(a.last_verification?.verified_at ? String(a.last_verification.verified_at).slice(0, 10) : ''),
          escapeCsv(a.open_discrepancies_count),
        ].join(',')
      );
      const csv = [headers.join(','), ...rows].join('\n');
      return sendCsvFile(res, `My_Assigned_Assets_${empCode}_${new Date().toISOString().slice(0, 10)}.csv`, csv);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to export personal clearance sheet');
    }
  });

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

      assertTenantAccess(currentUser, asset.company_id, 'asset');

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

  // ========================================================
  // 7. VERIFICATION REPORTS & COMPLIANCE METRICS (SERVER-SIDE AGGREGATION)
  // ========================================================
  async function computeVerificationReport(req: Request) {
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
      assertTenantAccess(currentUser, asset.company_id, 'asset');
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
      assertTenantAccess(currentUser, existing.company_id, 'found asset');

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
      assertTenantAccess(currentUser, campaign.company_id, 'verification campaign');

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
      assertTenantAccess(currentUser, campaign.company_id, 'verification campaign');

      const result = await closeVerificationCampaignWithSignoff(activeDb, {
        companyId: Number(campaign.company_id),
        campaignId,
        signoffNotes: req.body.signoff_notes ?? null,
        allowVarianceSignoff: Boolean(req.body.allow_variance_signoff),
        actorUserId: currentUser.id,
        overrideMakerChecker: Boolean(req.body.override_maker_checker),
        overrideReason: req.body.override_reason ?? null,
      });
      res.json(result);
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
