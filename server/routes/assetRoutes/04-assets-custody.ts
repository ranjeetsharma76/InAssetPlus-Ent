// Routes 04-assets-custody of registerAssetRoutes (moved unchanged from assetRoutes.ts; audit A-14).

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
import { withIdempotency } from '../../utils/idempotency.ts';
import {
  classifyCategoryDomain,
  isCategoryAllowedInDomain,
  normalizeAssetDomain,
} from '../../../shared/assetDomainPolicy.ts';
import {
  getAssetsExportData,
} from './helpers.ts';

export function registerAssetPart4(app: Express) {
  // Custody operations: Issue, Transfer, Return (Group C)
  app.post('/api/assets/:id/custody', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const assetId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'assets.custody.manage');

      const { event_type, to_employee_id, effective_at, return_condition, notes, acknowledged } = req.body;
      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }

      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

      return await withIdempotency(req, res, `custody:${assetId}`, currentUser.id, async () => {
        const normalizedEventType = String(event_type || '').trim().toUpperCase();
        if (!['ISSUE', 'TRANSFER', 'RETURN', 'ACKNOWLEDGE'].includes(normalizedEventType)) {
          return {
            status: 400,
            body: { error: 'Invalid custody event_type. Expected ISSUE, TRANSFER, RETURN, or ACKNOWLEDGE.' },
          };
        }
        if (['DISPOSED', 'WRITTEN_OFF', 'RETIRED', 'TRANSFERRED_OUT'].includes(String(asset.status || '').toUpperCase())) {
          return {
            status: 409,
            body: {
              error: `Custody operation ${normalizedEventType} is prohibited for asset ${asset.asset_number} in ${asset.status} status.`,
            },
          };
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

        return { status: 200, body: { success: true } };
      });
    } catch (err: any) {
      return handleRouteError(res, err, 'Custody operation failed');
    }
  });
}
