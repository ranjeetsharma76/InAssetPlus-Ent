// Routes 02-verification-execute of setupVerificationRoutes (moved unchanged from verificationRoutes.ts; audit A-14).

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

export function registerVerificationPart2(app: Express) {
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
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

      if (campaign_id) {
        const campaign = await activeDb.queryOne<any>('SELECT id, company_id FROM verification_campaigns WHERE id = ?', [Number(campaign_id)]);
        if (!campaign) {
          return res.status(404).json({ error: 'Verification campaign not found' });
        }
        assertTenantAccess(currentUser, campaign.company_id, 'verification campaign', { siteId: campaign.site_id });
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
        if (camp) assertTenantAccess(currentUser, camp.company_id, 'verification campaign', { siteId: camp.site_id });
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
      const discrepancies = await queryListPage<any>(activeDb, res, readListPage(req.query), {
        selectSql: query,
        params,
        orderBy: 'd.id DESC',
      });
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
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });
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
}
