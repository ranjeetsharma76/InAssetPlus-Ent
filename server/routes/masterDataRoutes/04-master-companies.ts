// Routes 04-master-companies of registerMasterDataRoutes (moved unchanged from masterDataRoutes.ts; audit A-14).

import { Express, Request, Response } from 'express';
import { getActiveDb } from '../../database/providerRegistry.ts';
import { assertSafeWebsiteUrl, sanitizeSafeLogoUrl } from '../../../shared/urlSafety.ts';
import {
  AuthenticatedUser,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../../authHelpers.ts';
import {
  escapeCsv,
  parseCsv,
  sendExcelWorkbook,
  sendCsvFile,
} from '../../utils/exportHelpers.ts';
import {
  assertPermissionInScope,
  hasPermissionInScope,
  recordRbacAuditEvent,
} from '../../rbac/authorizationEngine.ts';
import {
  getMfaFactor,
  isMfaEnabled,
  verifySecondFactor,
} from '../../auth/mfaService.ts';
import { verifyPasswordAsync } from '../../middleware/authMiddleware.ts';
import { resolveRequestClientIp } from '../../auth/sessionService.ts';
import { appendAuditLog } from '../../services/auditLedgerService.ts';
import { assertReferenceInCompany, assertVendorInScope } from '../../security/referenceIntegrity.ts';
import {
  getEmployeesExportData,
  getSitesExportData,
  getCategoriesExportData,
  getVendorsExportData,
  getCompaniesExportData,
} from './helpers.ts';

export function registerMasterDataPart4(app: Express) {
  app.delete('/api/master/companies/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const compId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'master.companies.delete', { companyId: compId });

      const targetCompany = await activeDb.queryOne<any>(
        'SELECT id, code, name, is_active FROM companies WHERE id = ?',
        [compId]
      );
      if (!targetCompany) {
        return res.status(404).json({ error: 'Legal entity not found' });
      }

      const otherActiveCount = Number(
        (
          await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM companies WHERE is_active = 1 AND id != ?', [
            compId,
          ])
        )?.count || 0
      );
      if (targetCompany.is_active === 1 && otherActiveCount === 0) {
        return res.status(400).json({
          error: 'Cannot delete or deactivate the only remaining active legal entity.',
        });
      }

      // Step-up authentication check required before removing or deactivating a Legal Entity
      const clientIp = resolveRequestClientIp(req);
      const actorRow = await activeDb.queryOne<any>(
        'SELECT id, auth_provider, password_hash FROM users WHERE id = ?',
        [currentUser.id]
      );
      const factor = await getMfaFactor(activeDb, currentUser.id);
      const mfaEnabled = isMfaEnabled(factor);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const rawStepUpCode = String(body.step_up_code ?? req.header('x-stepup-code') ?? '').trim();
      const rawStepUpPassword = String(body.step_up_password ?? req.header('x-stepup-password') ?? '');
      const rawStepUpConfirm = String(
        body.step_up_confirm_code ?? req.header('x-stepup-confirm') ?? ''
      ).trim();

      const isActorLocalAccount =
        actorRow &&
        ['LOCAL', 'LOCAL_AUTH'].includes(String(actorRow.auth_provider || 'LOCAL').toUpperCase());

      let verifiedStepUpMethod: 'TOTP' | 'RECOVERY' | 'PASSWORD' | 'ENTITY_CODE';
      if (mfaEnabled) {
        if (!rawStepUpCode) {
          return res.status(403).json({
            error: 'Two-step verification code required before removing a legal entity.',
            code: 'STEP_UP_MFA_REQUIRED',
            stepUpMethod: 'TOTP',
          });
        }
        const matchedKind = await verifySecondFactor(activeDb, currentUser.id, rawStepUpCode);
        if (!matchedKind) {
          await recordRbacAuditEvent(activeDb, {
            eventType: 'STEP_UP_MFA_FAILED',
            actorUserId: currentUser.id,
            companyId: null,
            permissionCode: 'master.companies.delete',
            decision: 'DENY',
            ipAddress: clientIp,
            metadata: { targetCompanyId: compId, companyCode: targetCompany.code },
            reason: `Failed 2FA step-up while attempting to remove legal entity ${targetCompany.code}`,
          });
          return res.status(403).json({
            error: 'Invalid or already-used authenticator or recovery code.',
            code: 'STEP_UP_MFA_INVALID',
            stepUpMethod: 'TOTP',
          });
        }
        verifiedStepUpMethod = matchedKind === 'recovery' ? 'RECOVERY' : 'TOTP';
      } else if (isActorLocalAccount && actorRow.password_hash) {
        if (!rawStepUpPassword) {
          return res.status(403).json({
            error: 'Password re-authentication required before removing a legal entity.',
            code: 'STEP_UP_PASSWORD_REQUIRED',
            stepUpMethod: 'PASSWORD',
          });
        }
        const pwValid = await verifyPasswordAsync(rawStepUpPassword, actorRow.password_hash);
        if (!pwValid) {
          await recordRbacAuditEvent(activeDb, {
            eventType: 'STEP_UP_PASSWORD_FAILED',
            actorUserId: currentUser.id,
            companyId: null,
            permissionCode: 'master.companies.delete',
            decision: 'DENY',
            ipAddress: clientIp,
            metadata: { targetCompanyId: compId, companyCode: targetCompany.code },
            reason: `Failed password step-up while attempting to remove legal entity ${targetCompany.code}`,
          });
          return res.status(403).json({
            error: 'Incorrect password confirmation.',
            code: 'STEP_UP_PASSWORD_INVALID',
            stepUpMethod: 'PASSWORD',
          });
        }
        verifiedStepUpMethod = 'PASSWORD';
      } else {
        if (
          !rawStepUpConfirm ||
          rawStepUpConfirm.toUpperCase() !== String(targetCompany.code || '').toUpperCase()
        ) {
          return res.status(403).json({
            error: `Enter legal entity code (${targetCompany.code}) to confirm removal.`,
            code: 'STEP_UP_CONFIRM_REQUIRED',
            stepUpMethod: 'ENTITY_CODE',
          });
        }
        verifiedStepUpMethod = 'ENTITY_CODE';
      }

      const mode = req.query.mode === 'force' ? 'force' : 'auto';

      // Check linked assets and immutable audit ledger records
      const assetCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM assets WHERE company_id = ?', [compId]))?.count || 0
      );
      const auditCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM audit_logs WHERE company_id = ?', [compId]))?.count ||
          0
      );

      if (auditCount > 0) {
        const nowIso = new Date().toISOString();
        await activeDb.execute('UPDATE companies SET is_active = 0, updated_at = ? WHERE id = ?', [
          nowIso,
          compId,
        ]);
        await appendAuditLog(activeDb, {
          companyId: compId,
          targetType: 'COMPANY',
          targetId: compId,
          eventType: 'COMPANY_DEACTIVATED',
          actorUserId: currentUser.id,
          occurredAt: nowIso,
          afterJson: {
            companyCode: targetCompany.code,
            companyName: targetCompany.name,
            stepUpMethod: verifiedStepUpMethod,
            ipAddress: clientIp,
          },
          reason: `Legal entity ${targetCompany.code} deactivated after step-up ${verifiedStepUpMethod} verification`,
          forceCheckpoint: true,
        });
        return res.json({
          success: true,
          action: 'DEACTIVATED',
          message: `Entity has ${auditCount} immutable audit ledger record(s). Soft-deactivated and archived to preserve tamper-evident audit chain integrity.`,
        });
      }

      if (assetCount > 0 && mode !== 'force') {
        const nowIso = new Date().toISOString();
        await activeDb.execute('UPDATE companies SET is_active = 0, updated_at = ? WHERE id = ?', [
          nowIso,
          compId,
        ]);
        await appendAuditLog(activeDb, {
          companyId: compId,
          targetType: 'COMPANY',
          targetId: compId,
          eventType: 'COMPANY_DEACTIVATED',
          actorUserId: currentUser.id,
          occurredAt: nowIso,
          afterJson: {
            companyCode: targetCompany.code,
            companyName: targetCompany.name,
            stepUpMethod: verifiedStepUpMethod,
            ipAddress: clientIp,
          },
          reason: `Legal entity ${targetCompany.code} deactivated after step-up ${verifiedStepUpMethod} verification`,
          forceCheckpoint: true,
        });
        return res.json({
          success: true,
          action: 'DEACTIVATED',
          message: `Entity contains ${assetCount} registered assets. Successfully deactivated and archived to preserve audit compliance.`,
        });
      }

      // If force mode or no assets exist, perform clean FK-ordered cascade removal
      await activeDb.withTransaction(async (tx) => {
        const safeExec = async (sql: string, ...params: any[]) => {
          try {
            await tx.execute(sql, params);
          } catch {
            // Ignore if optional/legacy table is absent
          }
        };

        const fallbackCompany = await tx.queryOne<any>(
          'SELECT id FROM companies WHERE id != ? AND is_active = 1 ORDER BY id ASC LIMIT 1',
          [compId]
        );
        const fallbackId = fallbackCompany ? fallbackCompany.id : null;

        // 1. Reassign users pointing to this company
        await safeExec('UPDATE users SET company_id = ? WHERE company_id = ?', fallbackId, compId);

        // 2. Delete verification records tied to company assets or campaigns
        await safeExec(
          'DELETE FROM verification_campaign_assets WHERE campaign_id IN (SELECT id FROM verification_campaigns WHERE company_id = ?) OR asset_id IN (SELECT id FROM assets WHERE company_id = ?)',
          compId,
          compId
        );
        await safeExec(
          'DELETE FROM physical_verifications WHERE campaign_id IN (SELECT id FROM verification_campaigns WHERE company_id = ?) OR asset_id IN (SELECT id FROM assets WHERE company_id = ?)',
          compId,
          compId
        );
        await safeExec(
          'DELETE FROM verification_discrepancies WHERE campaign_id IN (SELECT id FROM verification_campaigns WHERE company_id = ?) OR asset_id IN (SELECT id FROM assets WHERE company_id = ?)',
          compId,
          compId
        );
        await safeExec('DELETE FROM verification_campaigns WHERE company_id = ?', compId);
        await safeExec('DELETE FROM verification_policies WHERE company_id = ?', compId);

        // 3. Delete asset sub-records
        await safeExec(
          'DELETE FROM transfer_notification_logs WHERE company_id = ? OR asset_id IN (SELECT id FROM assets WHERE company_id = ?)',
          compId,
          compId
        );
        await safeExec(
          'DELETE FROM employee_buyback_applications WHERE company_id = ? OR asset_id IN (SELECT id FROM assets WHERE company_id = ?)',
          compId,
          compId
        );
        await safeExec(
          'DELETE FROM asset_documents WHERE company_id = ? OR asset_id IN (SELECT id FROM assets WHERE company_id = ?)',
          compId,
          compId
        );
        await safeExec(
          'DELETE FROM asset_custody_events WHERE company_id = ? OR asset_id IN (SELECT id FROM assets WHERE company_id = ?)',
          compId,
          compId
        );
        await safeExec(
          'DELETE FROM asset_movement_history WHERE company_id = ? OR asset_id IN (SELECT id FROM assets WHERE company_id = ?)',
          compId,
          compId
        );
        await safeExec(
          'DELETE FROM asset_disposals WHERE company_id = ? OR asset_id IN (SELECT id FROM assets WHERE company_id = ?)',
          compId,
          compId
        );
        await safeExec(
          'DELETE FROM asset_financial_profiles WHERE company_id = ? OR asset_id IN (SELECT id FROM assets WHERE company_id = ?)',
          compId,
          compId
        );
        await safeExec('DELETE FROM alert_snoozes WHERE asset_id IN (SELECT id FROM assets WHERE company_id = ?)', compId);
        await safeExec(
          'DELETE FROM asset_alert_snoozes WHERE asset_id IN (SELECT id FROM assets WHERE company_id = ?)',
          compId
        );
        await safeExec('DELETE FROM alert_audit_logs WHERE company_id = ?', compId);
        await safeExec('DELETE FROM lifecycle_alerts WHERE company_id = ?', compId);
        await safeExec('DELETE FROM alert_records WHERE company_id = ?', compId);
        await safeExec('DELETE FROM alert_evaluation_runs WHERE company_id = ?', compId);
        await safeExec('DELETE FROM scheduled_report_runs WHERE company_id = ?', compId);
        await safeExec('DELETE FROM scheduled_reports WHERE company_id = ?', compId);
        await safeExec(
          'DELETE FROM depreciation_schedules WHERE asset_id IN (SELECT id FROM assets WHERE company_id = ?)',
          compId
        );
        await safeExec(
          'DELETE FROM journal_entries WHERE asset_id IN (SELECT id FROM assets WHERE company_id = ?)',
          compId
        );

        // 4. Delete financial close / posting records & books
        await safeExec(
          'DELETE FROM financial_close_events WHERE close_id IN (SELECT id FROM financial_year_closes WHERE company_id = ?)',
          compId
        );
        await safeExec(
          'DELETE FROM financial_close_snapshots WHERE company_id = ? OR close_id IN (SELECT id FROM financial_year_closes WHERE company_id = ?)',
          compId,
          compId
        );
        await safeExec(
          'DELETE FROM financial_adjustments WHERE company_id = ? OR close_id IN (SELECT id FROM financial_year_closes WHERE company_id = ?)',
          compId,
          compId
        );
        await safeExec(
          'DELETE FROM posting_batch_lines WHERE company_id = ? OR close_id IN (SELECT id FROM financial_year_closes WHERE company_id = ?)',
          compId,
          compId
        );
        await safeExec('DELETE FROM posting_batches WHERE company_id = ?', compId);
        await safeExec('DELETE FROM financial_year_closes WHERE company_id = ?', compId);
        await safeExec('DELETE FROM financial_books WHERE company_id = ?', compId);

        // 5. Delete assets, catalog, policies, tax mappings, custom fields & sequences
        await safeExec('DELETE FROM asset_catalog_items WHERE company_id = ?', compId);
        await safeExec('DELETE FROM assets WHERE company_id = ?', compId);
        await safeExec('DELETE FROM buyback_policies WHERE company_id = ?', compId);
        await safeExec('DELETE FROM tax_block_mappings WHERE company_id = ?', compId);
        await safeExec('DELETE FROM asset_custom_field_definitions WHERE company_id = ?', compId);
        await safeExec('DELETE FROM asset_number_sequences WHERE company_id = ?', compId);

        // 5b. Delete post-baseline Wave 6, ITAM, EAM, Procurement, Budgeting, Notification & Branding child rows
        for (const tbl of [
          'automation_job_runs',
          'automation_job_schedules',
          'integration_delivery_attempts',
          'integration_outbox_events',
          'in_app_notifications',
          'notification_rules',
          'integration_endpoints',
          'budget_revisions',
          'budget_commitments',
          'capex_plan_allocations',
          'capex_plans',
          'verification_found_assets',
          'contract_sla_logs',
          'asset_warranty_claims',
          'procurement_receipts',
          'amc_contracts',
          'eam_spare_part_movements',
          'eam_spare_parts',
          'eam_work_order_tasks',
          'eam_work_orders',
          'eam_pm_schedules',
          'eam_meters',
          'itam_sam_reclamation_policies',
          'itam_software_installations',
          'itam_software_pools',
          'itam_cmdb_relationships',
          'itam_discovery_snapshots',
          'itam_discovery_runs',
          'itam_hardware_profiles',
          'asset_retirement_requests',
          'asset_lifecycle_restructures',
          'asset_transfer_requests',
          'asset_quantity_movements',
          'asset_import_batch_rows',
          'asset_import_batches',
          'asset_financial_gl_entries',
          'asset_financial_transactions',
          'asset_disposal_gl_entries',
          'asset_disposal_book_entries',
          'asset_cwip_costs',
          'asset_cwip_projects',
          'income_tax_block_wdv_ledger',
          'master_data_migration_exceptions',
          'income_tax_rate_rules',
          'financial_periods',
          'financial_calendars',
          'asset_class_accounting_profiles',
          'company_gl_mappings',
          'gl_accounts',
          'stockrooms',
          'locations',
          'cost_centers',
          'profit_centers',
          'company_branding_settings',
          'rbac_workflow_delegations',
          'rbac_delegation_rules',
          'rbac_user_role_assignments',
        ]) {
          await safeExec(`DELETE FROM ${tbl} WHERE company_id = ?`, compId);
        }
        await safeExec(
          'DELETE FROM asset_transfer_requests WHERE from_company_id = ? OR to_company_id = ?',
          compId,
          compId
        );
        for (const scopedTbl of [
          'asset_models',
          'asset_brands',
          'manufacturers',
          'asset_classifications',
          'units_of_measurement',
          'vendors',
          'asset_classes',
        ]) {
          await safeExec(
            `UPDATE ${scopedTbl} SET scope_company_id = NULL WHERE scope_company_id = ?`,
            compId
          );
        }
        await safeExec('UPDATE rbac_audit_events SET company_id = NULL WHERE company_id = ?', compId);

        // 6. Delete employees, departments, sites (audit_logs is strictly immutable — checked above)
        await safeExec('DELETE FROM employees WHERE company_id = ?', compId);
        await safeExec('DELETE FROM departments WHERE company_id = ?', compId);
        await safeExec('DELETE FROM sites WHERE company_id = ?', compId);

        // 7. Delete company
        await tx.execute('DELETE FROM companies WHERE id = ?', [compId]);
      });

      await appendAuditLog(activeDb, {
        companyId: null,
        targetType: 'COMPANY',
        targetId: compId,
        eventType: 'COMPANY_DELETED',
        actorUserId: currentUser.id,
        afterJson: {
          deletedCompanyId: compId,
          companyCode: targetCompany.code,
          companyName: targetCompany.name,
          stepUpMethod: verifiedStepUpMethod,
          ipAddress: clientIp,
        },
        reason: `Legal entity ${targetCompany.code} (${targetCompany.name}) permanently deleted after step-up ${verifiedStepUpMethod} verification`,
        forceCheckpoint: true,
      });
      await recordRbacAuditEvent(activeDb, {
        eventType: 'COMPANY_DELETED_STEP_UP',
        actorUserId: currentUser.id,
        companyId: null,
        permissionCode: 'master.companies.delete',
        decision: 'ALLOW',
        ipAddress: clientIp,
        metadata: { deletedCompanyId: compId, code: targetCompany.code, stepUpMethod: verifiedStepUpMethod },
        reason: `Step-up ${verifiedStepUpMethod} passed for legal entity ${targetCompany.code}`,
      });

      res.json({
        success: true,
        action: 'DELETED',
        message: 'Legal entity and its master records have been permanently removed.',
      });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to remove legal entity');
    }
  });

  // Departments, Classes & Currencies
  app.get('/api/master/departments', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const { company_id } = req.query;
      const effectiveCompanyId = resolveTenantCompanyId(currentUser, company_id, false);

      let query = 'SELECT * FROM departments WHERE is_active = 1';
      const params: any[] = [];
      if (effectiveCompanyId !== null) {
        query += ' AND company_id = ?';
        params.push(effectiveCompanyId);
      }
      const depts = await activeDb.queryAll(query, params);
      res.json(depts);
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  app.get('/api/master/classes', async (_req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const classes = await activeDb.queryAll('SELECT * FROM asset_classes WHERE is_active = 1');
      res.json(classes);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load asset classes');
    }
  });

  app.get('/api/master/currencies', async (_req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currencies = await activeDb.queryAll('SELECT * FROM currency_codes WHERE is_active = 1');
      res.json(currencies);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load currencies');
    }
  });

  // Category-to-Accounting-Class Mappings
  app.get('/api/master/category-class-mappings', async (_req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const rows = await activeDb.queryAll(
        `SELECT m.id, m.category_id, m.asset_class_id, m.is_default,
                c.name as category_name, cl.name as class_name, cl.code as class_code
         FROM category_accounting_class_mappings m
         JOIN asset_categories c ON c.id = m.category_id
         JOIN asset_classes cl ON cl.id = m.asset_class_id`
      );
      res.json(rows);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load category-class mappings');
    }
  });

  // Custom Field Definitions
  app.get('/api/master/custom-fields', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
      if (scopedCompanyId !== null) {
        const rows = await activeDb.queryAll(
          'SELECT * FROM asset_custom_field_definitions WHERE is_active = 1 AND (company_id IS NULL OR company_id = ?) ORDER BY display_order ASC',
          [scopedCompanyId]
        );
        return res.json(rows);
      }
      const rows = await activeDb.queryAll(
        'SELECT * FROM asset_custom_field_definitions WHERE is_active = 1 ORDER BY display_order ASC'
      );
      res.json(rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch custom fields');
    }
  });
}
