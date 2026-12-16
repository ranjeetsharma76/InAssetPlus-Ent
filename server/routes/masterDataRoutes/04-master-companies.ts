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
} from '../../rbac/authorizationEngine.ts';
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

      const targetCompany = await activeDb.queryOne<any>('SELECT id, is_active FROM companies WHERE id = ?', [compId]);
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
        await activeDb.execute('UPDATE companies SET is_active = 0, updated_at = ? WHERE id = ?', [
          new Date().toISOString(),
          compId,
        ]);
        return res.json({
          success: true,
          action: 'DEACTIVATED',
          message: `Entity has ${auditCount} immutable audit ledger record(s). Soft-deactivated and archived to preserve tamper-evident audit chain integrity.`,
        });
      }

      if (assetCount > 0 && mode !== 'force') {
        await activeDb.execute('UPDATE companies SET is_active = 0, updated_at = ? WHERE id = ?', [
          new Date().toISOString(),
          compId,
        ]);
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

        // 6. Delete employees, departments, sites (audit_logs is strictly immutable — checked above)
        await safeExec('DELETE FROM employees WHERE company_id = ?', compId);
        await safeExec('DELETE FROM departments WHERE company_id = ?', compId);
        await safeExec('DELETE FROM sites WHERE company_id = ?', compId);
        await safeExec('UPDATE vendors SET scope_company_id = NULL WHERE scope_company_id = ?', compId);
        await safeExec('UPDATE asset_classes SET scope_company_id = NULL WHERE scope_company_id = ?', compId);

        // 7. Delete company
        await tx.execute('DELETE FROM companies WHERE id = ?', [compId]);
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
