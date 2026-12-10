/**
 * AssetPlus Enterprise Edition — Wave 6C Fixed Asset Lifecycle & Wave 6H Import Batch Governance Routes
 *
 * All routes are explicitly registered in `server/rbac/routeAuthorizationRegistry.ts`
 * and enforce strict tenant/company scope checks and maker-checker separation.
 */

import { Express, Request, Response } from 'express';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../authHelpers.ts';
import { getActiveDb } from '../database/providerRegistry.ts';
import { SqlParam } from '../database/types.ts';
import { assertPermissionInScope } from '../rbac/authorizationEngine.ts';
import { escapeCsvField } from '../services/enterpriseMasterDataService.ts';
import {
  acknowledgeCustodyEvent,
  createRetirementRequest,
  createTransferRequest,
  dispatchTransferRequest,
  listTransferRequests,
  mergeAssets,
  receiveTransferRequest,
  reviewRetirementRequest,
  reviewTransferRequest,
  splitAssetByValue,
  splitAssetQuantity,
  updateAssetComponentLink,
} from '../services/assetLifecycleService.ts';

export function registerAssetLifecycleRoutes(app: Express): void {
  // =========================================================================
  // 1. CONTROLLED INTRA-COMPANY & INTER-COMPANY TRANSFERS
  // =========================================================================
  app.get('/api/lifecycle/transfers', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const statusFilter = req.query.status ? String(req.query.status) : null;
      const domainRaw = typeof req.query.asset_domain === 'string' ? req.query.asset_domain.toUpperCase() : '';
      const assetDomain = domainRaw === 'ITAM' || domainRaw === 'EAM' ? domainRaw : null;
      const rows = await listTransferRequests(db, scopedCompanyId, statusFilter, assetDomain);
      res.json(rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch asset transfer requests');
    }
  });

  app.post('/api/lifecycle/transfers', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const assetId = Number(req.body?.asset_id);
      if (!Number.isInteger(assetId) || assetId <= 0) {
        throw new HttpError(400, 'Valid asset_id is required.');
      }
      const asset = await db.queryOne<{ company_id: number }>('SELECT company_id FROM assets WHERE id = ?', [assetId]);
      if (!asset) throw new HttpError(404, 'Asset not found.');

      const fromCompanyId = Number(asset.company_id);
      assertTenantAccess(user, fromCompanyId, 'asset');
      assertPermissionInScope(user, 'assets.transfer.create', { companyId: fromCompanyId });

      const toCompanyId = req.body?.to_company_id ? Number(req.body.to_company_id) : fromCompanyId;
      if (toCompanyId !== fromCompanyId) {
        assertTenantAccess(user, toCompanyId, 'destination company');
        assertPermissionInScope(user, 'assets.transfer.create', { companyId: toCompanyId });
      }

      const toSiteId = Number(req.body?.to_site_id);
      if (!Number.isInteger(toSiteId) || toSiteId <= 0) {
        throw new HttpError(400, 'Valid to_site_id is required.');
      }

      const created = await createTransferRequest(db, {
        assetId,
        toCompanyId,
        toSiteId,
        toLocationId: req.body?.to_location_id ? Number(req.body.to_location_id) : null,
        toLocationText: req.body?.to_location_text || null,
        toDepartmentId: req.body?.to_department_id ? Number(req.body.to_department_id) : null,
        toCostCenterId: req.body?.to_cost_center_id ? Number(req.body.to_cost_center_id) : null,
        toEmployeeId: req.body?.to_employee_id ? Number(req.body.to_employee_id) : null,
        transferQuantity: req.body?.transfer_quantity !== undefined ? Number(req.body.transfer_quantity) : undefined,
        effectiveDate: String(req.body?.effective_date || new Date().toISOString().slice(0, 10)),
        reason: String(req.body?.reason || ''),
        actorUserId: user.id,
      });
      res.status(201).json(created);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create asset transfer request');
    }
  });

  app.post('/api/lifecycle/transfers/:id/review', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const transferId = Number(req.params.id);
      const existing = await db.queryOne<any>('SELECT * FROM asset_transfer_requests WHERE id = ?', [transferId]);
      if (!existing) throw new HttpError(404, 'Transfer request not found.');
      assertTenantAccess(user, Number(existing.from_company_id), 'transfer');
      assertPermissionInScope(user, 'assets.transfer.approve', { companyId: Number(existing.from_company_id) });
      if (Number(existing.to_company_id) !== Number(existing.from_company_id)) {
        assertTenantAccess(user, Number(existing.to_company_id), 'destination company');
      }

      const decision = String(req.body?.decision || 'APPROVE').toUpperCase() === 'REJECT' ? 'REJECT' : 'APPROVE';
      const updated = await reviewTransferRequest(db, {
        transferId,
        decision,
        approverUserId: user.id,
        rejectionReason: req.body?.rejection_reason || null,
      });
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to review transfer request');
    }
  });

  app.post('/api/lifecycle/transfers/:id/dispatch', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const transferId = Number(req.params.id);
      const existing = await db.queryOne<any>('SELECT * FROM asset_transfer_requests WHERE id = ?', [transferId]);
      if (!existing) throw new HttpError(404, 'Transfer request not found.');
      assertTenantAccess(user, Number(existing.from_company_id), 'transfer');
      assertPermissionInScope(user, 'assets.transfer.create', {
        companyId: Number(existing.from_company_id),
        siteId: existing.from_site_id ? Number(existing.from_site_id) : null,
        allowSiteScopedWithinCompany: !existing.from_site_id,
      });

      const updated = await dispatchTransferRequest(db, {
        transferId,
        gatepassNumber: req.body?.gatepass_number || null,
        dispatchNotes: req.body?.dispatch_notes || null,
        actorUserId: user.id,
      });
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to dispatch transfer request');
    }
  });

  app.post('/api/lifecycle/transfers/:id/receive', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const transferId = Number(req.params.id);
      const existing = await db.queryOne<any>('SELECT * FROM asset_transfer_requests WHERE id = ?', [transferId]);
      if (!existing) throw new HttpError(404, 'Transfer request not found.');
      assertTenantAccess(user, Number(existing.to_company_id), 'destination company');
      assertPermissionInScope(user, 'assets.transfer.create', {
        companyId: Number(existing.to_company_id),
        siteId: existing.to_site_id ? Number(existing.to_site_id) : null,
        allowSiteScopedWithinCompany: !existing.to_site_id,
      });

      const result = await receiveTransferRequest(db, {
        transferId,
        receivingCondition: req.body?.receiving_condition || null,
        receivingNotes: req.body?.receiving_notes || null,
        actorUserId: user.id,
      });
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to receive asset transfer');
    }
  });

  // =========================================================================
  // 2. CUSTODY CHAIN & DIGITAL HANDOVER ACKNOWLEDGEMENT
  // =========================================================================
  app.get('/api/lifecycle/custody-chain', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = `
        SELECT ce.*, a.asset_number, a.name AS asset_name,
               fe.display_name AS from_employee_name, te.display_name AS to_employee_name,
               ae.display_name AS acknowledged_by_name, u.display_name AS actor_name
        FROM asset_custody_events ce
        JOIN assets a ON a.id = ce.asset_id
        LEFT JOIN employees fe ON fe.id = ce.from_employee_id
        LEFT JOIN employees te ON te.id = ce.to_employee_id
        LEFT JOIN employees ae ON ae.id = ce.acknowledged_by_employee_id
        LEFT JOIN users u ON u.id = ce.actor_user_id
        WHERE 1=1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND ce.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (req.query.asset_id) {
        sql += ' AND ce.asset_id = ?';
        params.push(Number(req.query.asset_id));
      }
      if (req.query.employee_id) {
        const eid = Number(req.query.employee_id);
        sql += ' AND (ce.from_employee_id = ? OR ce.to_employee_id = ?)';
        params.push(eid, eid);
      }
      if (String(req.query.pending_only || '') === 'true') {
        sql += ' AND ce.acknowledged_at IS NULL';
      }
      sql += ' ORDER BY ce.id DESC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch custody chain');
    }
  });

  app.post('/api/lifecycle/custody/:eventId/acknowledge', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const eventId = Number(req.params.eventId);
      if (!Number.isInteger(eventId) || eventId <= 0) {
        throw new HttpError(400, 'Invalid custody event ID.');
      }
      const existing = await db.queryOne<{ id: number; company_id: number; asset_id: number }>(
        'SELECT id, company_id, asset_id FROM asset_custody_events WHERE id = ?',
        [eventId]
      );
      if (!existing) throw new HttpError(404, 'Custody event not found.');
      const assetRow = await db.queryOne<{ site_id: number | null }>(
        'SELECT site_id FROM assets WHERE id = ?',
        [existing.asset_id]
      );
      const authoritativeCompanyId = Number(existing.company_id);
      assertTenantAccess(user, authoritativeCompanyId, 'custody event');
      assertPermissionInScope(user, 'assets.assign', {
        companyId: authoritativeCompanyId,
        siteId: assetRow?.site_id ?? null,
        allowSiteScopedWithinCompany: !assetRow?.site_id,
      });

      const updated = await acknowledgeCustodyEvent(db, {
        eventId,
        companyId: authoritativeCompanyId,
        employeeId: req.body?.employee_id ? Number(req.body.employee_id) : null,
        actorUserId: user.id,
        notes: req.body?.notes || null,
      });
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to acknowledge custody event');
    }
  });

  // =========================================================================
  // 3. SPLIT, MERGE, COMPONENTIZATION & QUANTITY LEDGER
  // =========================================================================
  app.get('/api/lifecycle/restructures', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const domainRaw = typeof req.query.asset_domain === 'string' ? req.query.asset_domain.toUpperCase() : '';
      const assetDomain = domainRaw === 'ITAM' || domainRaw === 'EAM' ? domainRaw : null;
      let sql = `
        SELECT r.*, a.asset_number AS primary_asset_number, a.name AS primary_asset_name,
               COALESCE(a.asset_domain, 'ITAM') AS asset_domain,
               u.display_name AS actor_name
        FROM asset_lifecycle_restructures r
        JOIN assets a ON a.id = r.primary_asset_id
        LEFT JOIN users u ON u.id = r.actor_user_id
        WHERE 1=1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND r.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (assetDomain) {
        sql += " AND COALESCE(a.asset_domain, 'ITAM') = ?";
        params.push(assetDomain);
      }
      sql += ' ORDER BY r.id DESC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch lifecycle restructures');
    }
  });

  app.post('/api/lifecycle/split-quantity', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const result = await splitAssetQuantity(db, {
        companyId,
        assetId: Number(req.body?.asset_id),
        splitLots: Array.isArray(req.body?.split_lots) ? req.body.split_lots : [],
        effectiveDate: String(req.body?.effective_date || new Date().toISOString().slice(0, 10)),
        reason: String(req.body?.reason || ''),
        actorUserId: user.id,
      });
      res.status(201).json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to split bulk asset quantity');
    }
  });

  app.post('/api/lifecycle/split-value', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const result = await splitAssetByValue(db, {
        companyId,
        assetId: Number(req.body?.asset_id),
        components: Array.isArray(req.body?.components) ? req.body.components : [],
        linkAsChildComponents: Boolean(req.body?.link_as_child_components),
        effectiveDate: String(req.body?.effective_date || new Date().toISOString().slice(0, 10)),
        reason: String(req.body?.reason || ''),
        actorUserId: user.id,
      });
      res.status(201).json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to split asset by value');
    }
  });

  app.post('/api/lifecycle/merge', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const result = await mergeAssets(db, {
        companyId,
        survivingAssetId: Number(req.body?.surviving_asset_id),
        sourceAssetIds: Array.isArray(req.body?.source_asset_ids) ? req.body.source_asset_ids.map(Number) : [],
        effectiveDate: String(req.body?.effective_date || new Date().toISOString().slice(0, 10)),
        reason: String(req.body?.reason || ''),
        actorUserId: user.id,
      });
      res.status(201).json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to merge assets');
    }
  });

  app.post('/api/lifecycle/components', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const action =
        String(req.body?.action || 'ATTACH_COMPONENT').toUpperCase() === 'DETACH_COMPONENT'
          ? 'DETACH_COMPONENT'
          : 'ATTACH_COMPONENT';
      const result = await updateAssetComponentLink(db, {
        companyId,
        action,
        childAssetId: Number(req.body?.child_asset_id),
        parentAssetId: req.body?.parent_asset_id ? Number(req.body.parent_asset_id) : null,
        effectiveDate: String(req.body?.effective_date || new Date().toISOString().slice(0, 10)),
        reason: String(req.body?.reason || ''),
        actorUserId: user.id,
      });
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update asset component relationship');
    }
  });

  app.get('/api/lifecycle/quantity-movements/:assetId', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const assetId = Number(req.params.assetId);
      const asset = await db.queryOne<{ company_id: number }>('SELECT company_id FROM assets WHERE id = ?', [assetId]);
      if (!asset) throw new HttpError(404, 'Asset not found.');
      assertTenantAccess(user, Number(asset.company_id), 'asset');

      const rows = await db.queryAll<any>(
        `SELECT qm.*, ra.asset_number AS related_asset_number, u.display_name AS actor_name
         FROM asset_quantity_movements qm
         LEFT JOIN assets ra ON ra.id = qm.related_asset_id
         LEFT JOIN users u ON u.id = qm.actor_user_id
         WHERE qm.asset_id = ?
         ORDER BY qm.id DESC`,
        [assetId]
      );
      res.json(rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch asset quantity movements');
    }
  });

  // =========================================================================
  // 4. PRE-DISPOSAL RETIREMENT & BUYBACK APPROVAL REQUESTS
  // =========================================================================
  app.get('/api/lifecycle/retirements', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const domainRaw = typeof req.query.asset_domain === 'string' ? req.query.asset_domain.toUpperCase() : '';
      const assetDomain = domainRaw === 'ITAM' || domainRaw === 'EAM' ? domainRaw : null;
      let sql = `
        SELECT rr.*, a.asset_number, a.name AS asset_name, a.status AS asset_status,
               COALESCE(a.asset_domain, 'ITAM') AS asset_domain,
               ru.display_name AS requested_by_name, au.display_name AS approved_by_name
        FROM asset_retirement_requests rr
        JOIN assets a ON a.id = rr.asset_id
        LEFT JOIN users ru ON ru.id = rr.requested_by_user_id
        LEFT JOIN users au ON au.id = rr.approved_by_user_id
        WHERE 1=1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND rr.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (assetDomain) {
        sql += " AND COALESCE(a.asset_domain, 'ITAM') = ?";
        params.push(assetDomain);
      }
      if (req.query.status) {
        sql += ' AND rr.status = ?';
        params.push(String(req.query.status).toUpperCase());
      }
      sql += ' ORDER BY rr.id DESC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch retirement requests');
    }
  });

  app.post('/api/lifecycle/retirements', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const created = await createRetirementRequest(db, {
        companyId,
        assetId: Number(req.body?.asset_id),
        retirementType: req.body?.retirement_type,
        proposedDisposalDate: String(req.body?.proposed_disposal_date || new Date().toISOString().slice(0, 10)),
        estimatedProceeds: req.body?.estimated_proceeds ?? '0.00',
        buyerOrRecipient: req.body?.buyer_or_recipient || null,
        committeeDocRef: req.body?.committee_doc_ref || null,
        reason: String(req.body?.reason || ''),
        actorUserId: user.id,
      });
      res.status(201).json(created);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create retirement request');
    }
  });

  app.post('/api/lifecycle/retirements/:id/review', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const requestId = Number(req.params.id);
      if (!Number.isInteger(requestId) || requestId <= 0) {
        throw new HttpError(400, 'Invalid retirement request ID.');
      }
      const existing = await db.queryOne<{ id: number; company_id: number; asset_id: number }>(
        'SELECT id, company_id, asset_id FROM asset_retirement_requests WHERE id = ?',
        [requestId]
      );
      if (!existing) throw new HttpError(404, 'Retirement request not found.');
      const authoritativeCompanyId = Number(existing.company_id);
      assertTenantAccess(user, authoritativeCompanyId, 'retirement request');
      assertPermissionInScope(user, 'assets.dispose.approve', {
        companyId: authoritativeCompanyId,
        requiresCompanyWide: true,
      });

      const decision = String(req.body?.decision || 'APPROVE').toUpperCase() === 'REJECT' ? 'REJECT' : 'APPROVE';
      const updated = await reviewRetirementRequest(db, {
        requestId,
        companyId: authoritativeCompanyId,
        decision,
        approverUserId: user.id,
        rejectionReason: req.body?.rejection_reason || null,
      });
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to review retirement request');
    }
  });

  // =========================================================================
  // 5. WAVE 6H — BULK IMPORT BATCH GOVERNANCE HISTORY & EXCEPTION DOWNLOAD
  // =========================================================================
  app.get('/api/assets/import-batches', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = `
        SELECT b.*, c.code AS company_code, c.name AS company_name, u.display_name AS actor_name
        FROM asset_import_batches b
        JOIN companies c ON c.id = b.company_id
        LEFT JOIN users u ON u.id = b.actor_user_id
        WHERE 1=1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND b.company_id = ?';
        params.push(scopedCompanyId);
      }
      sql += ' ORDER BY b.id DESC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch import batch history');
    }
  });

  app.get('/api/assets/import-batches/:id', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const batchId = Number(req.params.id);
      const batch = await db.queryOne<any>('SELECT * FROM asset_import_batches WHERE id = ?', [batchId]);
      if (!batch) throw new HttpError(404, 'Import batch not found.');
      assertTenantAccess(user, Number(batch.company_id), 'import batch');
      const rows = await db.queryAll<any>(
        'SELECT * FROM asset_import_batch_rows WHERE batch_id = ? ORDER BY row_number ASC',
        [batchId]
      );
      res.json({ batch, rows });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch import batch details');
    }
  });

  app.get('/api/assets/import-batches/:id/exceptions.csv', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const batchId = Number(req.params.id);
      const batch = await db.queryOne<any>('SELECT * FROM asset_import_batches WHERE id = ?', [batchId]);
      if (!batch) throw new HttpError(404, 'Import batch not found.');
      assertTenantAccess(user, Number(batch.company_id), 'import batch');

      const rows = await db.queryAll<any>(
        `SELECT row_number, status, asset_number, field, reason, created_at
         FROM asset_import_batch_rows
         WHERE batch_id = ? AND status IN ('DUPLICATE', 'ERROR')
         ORDER BY row_number ASC`,
        [batchId]
      );

      const header = ['RowNumber', 'Status', 'AssetNumber', 'Field', 'Reason', 'RecordedAt'];
      const lines = [
        header.join(','),
        ...rows.map((r) =>
          [r.row_number, r.status, r.asset_number || '', r.field || '', r.reason || '', r.created_at]
            .map(escapeCsvField)
            .join(',')
        ),
      ];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${batch.batch_number}_exceptions.csv"`);
      res.send(lines.join('\n'));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export batch exceptions CSV');
    }
  });
}
