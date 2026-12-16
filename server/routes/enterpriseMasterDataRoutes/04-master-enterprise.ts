// Routes 04-master-enterprise of registerEnterpriseMasterDataRoutes (moved unchanged from enterpriseMasterDataRoutes.ts; audit A-14).

/**
 * AssetPlus Enterprise Edition — Wave 6A Enterprise Master Data Routes
 *
 * Exposes normalized CRUD, dependency-aware deactivation, restore, bulk CSV import/export,
 * financial period lifecycle, and safe legacy reference normalization + exception reports.
 *
 * Security:
 *  - Every route is registered in `server/rbac/routeAuthorizationRegistry.ts` (deny-by-default).
 *  - Strict tenant isolation via `resolveTenantCompanyId`, `assertTenantAccess`, and site ownership checks.
 *  - 100% parameterized SQL compatible with both SQLite and Microsoft SQL Server.
 */

import { Express, Request, Response } from 'express';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../../authHelpers.ts';
import { getActiveDb } from '../../database/providerRegistry.ts';
import { SqlParam } from '../../database/types.ts';
import { assertSiteBelongsToCompany } from '../../rbac/authorizationEngine.ts';
import {
  assertEffectiveDateOrder,
  assertNoHierarchyCycle,
  checkMasterDependencies,
  escapeCsvField,
  generateFinancialPeriodsForFy,
  normalizeCode,
  normalizeOptionalDate,
  normalizeRequiredText,
  parseCsvLines,
  recordMasterAudit,
  runLegacyMasterReferenceMigration,
} from '../../services/enterpriseMasterDataService.ts';
import { assertReferenceInCompany, assertVendorInScope } from '../../security/referenceIntegrity.ts';
import {
  isUniqueConstraintError,
} from './helpers.ts';

export function registerEnterpriseMasterDataPart4(app: Express) {
  // =========================================================================
  // 9. BULK CSV EXPORT & IMPORT FOR ENTERPRISE MASTERS
  // =========================================================================
  app.get('/api/master/enterprise/:entity/export.csv', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const entity = String(req.params.entity || '').toLowerCase();
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const params: SqlParam[] = [];

      let headers: string[] = [];
      let rows: any[] = [];

      if (entity === 'cost-centers') {
        headers = ['company_id', 'site_id', 'code', 'name', 'description', 'effective_from', 'effective_to', 'is_active'];
        rows = await db.queryAll<any>(
          `SELECT company_id, site_id, code, name, description, effective_from, effective_to, is_active FROM cost_centers ${scopedCompanyId !== null ? 'WHERE company_id = ?' : ''} ORDER BY code ASC`,
          scopedCompanyId !== null ? [scopedCompanyId] : params
        );
      } else if (entity === 'profit-centers') {
        headers = ['company_id', 'code', 'name', 'description', 'effective_from', 'effective_to', 'is_active'];
        rows = await db.queryAll<any>(
          `SELECT company_id, code, name, description, effective_from, effective_to, is_active FROM profit_centers ${scopedCompanyId !== null ? 'WHERE company_id = ?' : ''} ORDER BY code ASC`,
          scopedCompanyId !== null ? [scopedCompanyId] : params
        );
      } else if (entity === 'locations') {
        headers = ['company_id', 'site_id', 'location_type', 'code', 'name', 'description', 'effective_from', 'effective_to', 'is_active'];
        rows = await db.queryAll<any>(
          `SELECT company_id, site_id, location_type, code, name, description, effective_from, effective_to, is_active FROM locations ${scopedCompanyId !== null ? 'WHERE company_id = ?' : ''} ORDER BY code ASC`,
          scopedCompanyId !== null ? [scopedCompanyId] : params
        );
      } else if (entity === 'gl-accounts') {
        headers = ['company_id', 'account_code', 'account_name', 'account_type', 'currency_code', 'is_postable', 'is_active'];
        rows = await db.queryAll<any>(
          `SELECT company_id, account_code, account_name, account_type, currency_code, is_postable, is_active FROM gl_accounts ${scopedCompanyId !== null ? 'WHERE company_id = ?' : ''} ORDER BY account_code ASC`,
          scopedCompanyId !== null ? [scopedCompanyId] : params
        );
      } else {
        throw new HttpError(400, `Unsupported export entity "${entity}".`);
      }

      const csvLines = [
        headers.join(','),
        ...rows.map((r) => headers.map((h) => escapeCsvField(r[h])).join(',')),
      ];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="assetplus-${entity}.csv"`);
      res.send(csvLines.join('\n'));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export enterprise master CSV');
    }
  });

  app.post('/api/master/enterprise/:entity/import-csv', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const entity = String(req.params.entity || '').toLowerCase();
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const csvText = String(req.body?.csv || '');
      const parsedRows = parseCsvLines(csvText);
      if (parsedRows.length === 0) {
        throw new HttpError(400, 'CSV payload contains no data rows.');
      }

      const now = new Date().toISOString();
      let inserted = 0;
      const errors: Array<{ row: number; error: string }> = [];

      await db.withTransaction(async (tx) => {
        for (let i = 0; i < parsedRows.length; i++) {
          const row = parsedRows[i];
          const rowNum = i + 2;
          try {
            if (entity === 'cost-centers') {
              const code = normalizeCode(row.code);
              const name = normalizeRequiredText(row.name, 'name');
              const dup = await tx.queryOne<{ id: number }>(
                'SELECT id FROM cost_centers WHERE company_id = ? AND code = ?',
                [companyId, code]
              );
              if (dup) throw new Error(`Duplicate cost centre code "${code}"`);
              await tx.execute(
                `INSERT INTO cost_centers (company_id, code, name, description, is_active, created_at, updated_at)
                 VALUES (?, ?, ?, ?, 1, ?, ?)`,
                [companyId, code, name, row.description || null, now, now]
              );
              inserted++;
            } else if (entity === 'profit-centers') {
              const code = normalizeCode(row.code);
              const name = normalizeRequiredText(row.name, 'name');
              const dup = await tx.queryOne<{ id: number }>(
                'SELECT id FROM profit_centers WHERE company_id = ? AND code = ?',
                [companyId, code]
              );
              if (dup) throw new Error(`Duplicate profit centre code "${code}"`);
              await tx.execute(
                `INSERT INTO profit_centers (company_id, code, name, description, is_active, created_at, updated_at)
                 VALUES (?, ?, ?, ?, 1, ?, ?)`,
                [companyId, code, name, row.description || null, now, now]
              );
              inserted++;
            } else if (entity === 'gl-accounts') {
              const accountCode = normalizeCode(row.account_code, 'account_code');
              const accountName = normalizeRequiredText(row.account_name, 'account_name');
              const accountType = String(row.account_type || 'ASSET').toUpperCase();
              const dup = await tx.queryOne<{ id: number }>(
                'SELECT id FROM gl_accounts WHERE company_id = ? AND account_code = ?',
                [companyId, accountCode]
              );
              if (dup) throw new Error(`Duplicate GL account code "${accountCode}"`);
              await tx.execute(
                `INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, currency_code, is_postable, is_active, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)`,
                [companyId, accountCode, accountName, accountType, row.currency_code || null, now, now]
              );
              inserted++;
            } else {
              throw new Error(`Unsupported bulk import entity "${entity}"`);
            }
          } catch (rowErr: any) {
            errors.push({ row: rowNum, error: rowErr?.message || 'Row validation failed' });
          }
        }
      });

      res.status(201).json({ entity, companyId, totalRows: parsedRows.length, inserted, errors });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to import enterprise master CSV');
    }
  });
}
