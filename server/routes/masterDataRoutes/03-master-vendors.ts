// Routes 03-master-vendors of registerMasterDataRoutes (moved unchanged from masterDataRoutes.ts; audit A-14).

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

export function registerMasterDataPart3(app: Express) {
  // Restore Vendor
  app.post('/api/master/vendors/:id/restore', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const vendorId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;

      const existing = await activeDb.queryOne<{ id: number; scope_company_id: number | null }>(
        'SELECT id, scope_company_id FROM vendors WHERE id = ?',
        [vendorId]
      );
      if (!existing) return res.status(404).json({ error: 'Vendor not found' });
      if (existing.scope_company_id !== null) {
        assertTenantAccess(currentUser, Number(existing.scope_company_id), 'vendor');
        assertPermissionInScope(currentUser, 'master.vendors.manage', {
          companyId: Number(existing.scope_company_id),
          requiresCompanyWide: true,
        });
      } else if (!currentUser.authz?.isGlobalAdmin && !currentUser.authz?.globalPermissions.has('master.vendors.manage')) {
        return res.status(403).json({
          error: 'Forbidden: Global vendors can only be restored by a Global Administrator.',
        });
      }

      const now = new Date().toISOString();
      await activeDb.execute('UPDATE vendors SET is_active = 1, updated_at = ? WHERE id = ?', [now, vendorId]);
      res.json({ success: true, message: 'Vendor restored to active status.' });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to restore vendor');
    }
  });

  app.delete('/api/master/vendors/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const vendorId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;

      const existing = await activeDb.queryOne<{ id: number; scope_company_id: number | null }>(
        'SELECT id, scope_company_id FROM vendors WHERE id = ?',
        [vendorId]
      );
      if (!existing) return res.status(404).json({ error: 'Vendor not found' });
      if (existing.scope_company_id !== null) {
        assertTenantAccess(currentUser, Number(existing.scope_company_id), 'vendor');
        assertPermissionInScope(currentUser, 'master.vendors.manage', {
          companyId: Number(existing.scope_company_id),
          requiresCompanyWide: true,
        });
      } else if (!currentUser.authz?.isGlobalAdmin && !currentUser.authz?.globalPermissions.has('master.vendors.manage')) {
        return res.status(403).json({
          error: 'Forbidden: Global vendors can only be removed by a Global Administrator.',
        });
      }

      const mode = req.query.mode === 'force' ? 'force' : 'auto';
      const assetCount = Number(
        (
          await activeDb.queryOne<any>(
            'SELECT COUNT(*) as count FROM assets WHERE acquisition_vendor_id = ? OR amc_vendor_id = ?',
            [vendorId, vendorId]
          )
        )?.count || 0
      );

      if (assetCount > 0 && mode !== 'force') {
        await activeDb.execute('UPDATE vendors SET is_active = 0, updated_at = ? WHERE id = ?', [
          new Date().toISOString(),
          vendorId,
        ]);
        return res.json({
          success: true,
          action: 'DEACTIVATED',
          message: `Vendor is linked to ${assetCount} asset(s). Successfully deactivated and archived.`,
        });
      }

      await activeDb.withTransaction(async (tx) => {
        await tx.execute('UPDATE assets SET acquisition_vendor_id = NULL WHERE acquisition_vendor_id = ?', [vendorId]);
        await tx.execute('UPDATE assets SET amc_vendor_id = NULL WHERE amc_vendor_id = ?', [vendorId]);
        await tx.execute('DELETE FROM vendors WHERE id = ?', [vendorId]);
      });

      res.json({ success: true, action: 'DELETED', message: 'Vendor permanently removed.' });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to remove vendor');
    }
  });

  // --- LEGAL ENTITIES / COMPANIES ---
  app.get('/api/master/companies', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const { include_archived } = req.query;

      const hasGlobalCompaniesRead =
        Boolean(currentUser.authz?.isGlobalAdmin) ||
        Boolean(currentUser.authz?.globalPermissions.has('master.companies.read'));

      if (!hasGlobalCompaniesRead) {
        const authIds = Array.from(currentUser.authz?.authorizedCompanyIds || []);
        if (authIds.length === 0) {
          return res.json([]);
        }
        const ph = authIds.map(() => '?').join(',');
        const activeFilter = include_archived === 'true' ? '' : 'AND is_active = 1';
        const companies = await activeDb.queryAll(
          `SELECT * FROM companies WHERE id IN (${ph}) ${activeFilter} ORDER BY id ASC`,
          authIds
        );
        return res.json(companies);
      }

      const whereClause = include_archived === 'true' ? '' : 'WHERE is_active = 1';
      const companies = await activeDb.queryAll(`SELECT * FROM companies ${whereClause} ORDER BY id ASC`);
      res.json(companies);
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  app.get('/api/master/companies/:id/dependencies', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const compId = Number(req.params.id);
      assertTenantAccess(currentUser, compId, 'legal entity');

      const company = await activeDb.queryOne<any>('SELECT * FROM companies WHERE id = ?', [compId]);
      if (!company) return res.status(404).json({ error: 'Company not found' });

      const assetCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM assets WHERE company_id = ?', [compId]))?.count || 0
      );
      const employeeCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM employees WHERE company_id = ?', [compId]))
          ?.count || 0
      );
      const siteCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM sites WHERE company_id = ?', [compId]))?.count || 0
      );
      const departmentCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM departments WHERE company_id = ?', [compId]))
          ?.count || 0
      );
      const userCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM users WHERE company_id = ?', [compId]))?.count || 0
      );

      res.json({
        company,
        dependencies: {
          assets: assetCount,
          employees: employeeCount,
          sites: siteCount,
          departments: departmentCount,
          users: userCount,
        },
        hasDependencies: assetCount + employeeCount + siteCount + departmentCount + userCount > 0,
        hasAssets: assetCount > 0,
      });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Export Companies as Excel Workbook (.xlsx)
  app.get(['/api/master/companies/export.xlsx', '/api/master/companies/export'], async (req: Request, res: Response) => {
    try {
      const rows = await getCompaniesExportData(req);
      await sendExcelWorkbook(res, 'companies_master_register.xlsx', 'Companies', rows);
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Export Companies as CSV
  app.get('/api/master/companies/export.csv', async (req: Request, res: Response) => {
    try {
      const rows = await getCompaniesExportData(req);
      let csv =
        'Company Code,Company Name,Legal Registered Name,GSTIN,PAN,TAN,CIN,City,State / Region,Country,Base Currency,Contact Person,Contact Email,Status\n';
      for (const c of rows) {
        csv +=
          [
            escapeCsv(c['Company Code']),
            escapeCsv(c['Company Name']),
            escapeCsv(c['Legal Registered Name']),
            escapeCsv(c['GSTIN']),
            escapeCsv(c['PAN']),
            escapeCsv(c['TAN']),
            escapeCsv(c['CIN']),
            escapeCsv(c['City']),
            escapeCsv(c['State / Region']),
            escapeCsv(c['Country']),
            escapeCsv(c['Base Currency']),
            escapeCsv(c['Contact Person']),
            escapeCsv(c['Contact Email']),
            escapeCsv(c['Status']),
          ].join(',') + '\n';
      }
      sendCsvFile(res, 'companies_export.csv', csv);
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  app.post('/api/master/companies/import-csv', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'master.companies.import');
      const { csv_content } = req.body;
      if (!csv_content || typeof csv_content !== 'string') {
        return res.status(400).json({ error: 'Missing csv_content string' });
      }
      const parsed = parseCsv(csv_content);
      if (parsed.length < 2) {
        return res.status(400).json({ error: 'CSV file must have a header row and at least one data row' });
      }
      const headers = parsed[0].map((h) => h.toLowerCase().replace(/[\s_-]+/g, ''));
      const idx = {
        code: headers.findIndex((h) => h === 'code' || h.includes('companycode')),
        name: headers.findIndex((h) => h === 'name' || h.includes('companyname') || h.includes('operatingname')),
        legalName: headers.findIndex((h) => h.includes('legal')),
        currency: headers.findIndex((h) => h.includes('currency')),
        gstin: headers.findIndex((h) => h.includes('gstin')),
        pan: headers.findIndex((h) => h === 'pan'),
        tan: headers.findIndex((h) => h === 'tan'),
        cin: headers.findIndex((h) => h === 'cin'),
        city: headers.findIndex((h) => h.includes('city')),
        region: headers.findIndex((h) => h.includes('state') || h.includes('region')),
        country: headers.findIndex((h) => h.includes('country')),
        contactPerson: headers.findIndex((h) => h.includes('contactperson')),
        contactEmail: headers.findIndex((h) => h.includes('contactemail') || h === 'email'),
        industry: headers.findIndex((h) => h.includes('industry')),
      };
      if (idx.code === -1 || idx.name === -1) {
        return res.status(400).json({ error: 'CSV must contain code and name columns' });
      }

      const now = new Date().toISOString();
      const summary = await activeDb.withTransaction(async (tx) => {
        let importedCount = 0;
        let updatedCount = 0;
        for (let i = 1; i < parsed.length; i++) {
          const row = parsed[i];
          const code = row[idx.code]?.trim().toUpperCase();
          const name = row[idx.name]?.trim();
          if (!code || !name) continue;
          const legalName = idx.legalName !== -1 ? row[idx.legalName]?.trim() || null : null;
          const currency = idx.currency !== -1 ? row[idx.currency]?.trim().toUpperCase() || 'INR' : 'INR';
          const gstin = idx.gstin !== -1 ? row[idx.gstin]?.trim().toUpperCase() || null : null;
          const pan = idx.pan !== -1 ? row[idx.pan]?.trim().toUpperCase() || null : null;
          const tan = idx.tan !== -1 ? row[idx.tan]?.trim().toUpperCase() || null : null;
          const cin = idx.cin !== -1 ? row[idx.cin]?.trim().toUpperCase() || null : null;
          const city = idx.city !== -1 ? row[idx.city]?.trim() || null : null;
          const region = idx.region !== -1 ? row[idx.region]?.trim() || null : null;
          const country = idx.country !== -1 ? row[idx.country]?.trim().toUpperCase() || 'IND' : 'IND';
          const contactPerson = idx.contactPerson !== -1 ? row[idx.contactPerson]?.trim() || null : null;
          const contactEmail = idx.contactEmail !== -1 ? row[idx.contactEmail]?.trim() || null : null;
          const industry = idx.industry !== -1 ? row[idx.industry]?.trim() || null : null;

          const existing = await tx.queryOne<{ id: number }>('SELECT id FROM companies WHERE code = ?', [code]);
          if (existing) {
            await tx.execute(
              `UPDATE companies SET
                 name = ?, legal_name = ?, base_currency_code = ?, gstin = ?, pan = ?, tan = ?, cin = ?,
                 city = ?, state_region = ?, country_code = ?, contact_person = ?, contact_email = ?, industry = ?,
                 is_active = 1, updated_at = ?
               WHERE id = ?`,
              [
                name,
                legalName,
                currency,
                gstin,
                pan,
                tan,
                cin,
                city,
                region,
                country,
                contactPerson,
                contactEmail,
                industry,
                now,
                existing.id,
              ]
            );
            updatedCount++;
          } else {
            const compId = await tx.executeInsert(
              `INSERT INTO companies (
                 code, name, legal_name, base_currency_code, gstin, pan, tan, cin,
                 city, state_region, country_code, contact_person, contact_email, industry,
                 fiscal_year_start_month, is_active, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 4, 1, ?, ?)`,
              [
                code,
                name,
                legalName,
                currency,
                gstin,
                pan,
                tan,
                cin,
                city,
                region,
                country,
                contactPerson,
                contactEmail,
                industry,
                now,
                now,
              ]
            );
            await tx.execute(
              `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
               VALUES (?, 'CORPORATE', 'Corporate Statutory Book', 'STATUTORY', ?, 4, 1, 1, ?, ?)`,
              [compId, currency, now, now]
            );
            importedCount++;
          }
        }
        return { success: true, importedCount, updatedCount, errors: [] };
      });
      res.json(summary);
    } catch (err: any) {
      return handleRouteError(res, err, 'Company CSV import failed');
    }
  });

  app.post('/api/master/companies', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'master.companies.create');

      const {
        code,
        name,
        legal_name,
        base_currency_code = 'INR',
        logo_url,
        gstin,
        pan,
        tan,
        cin,
        address_line1,
        address_line2,
        city,
        state_region,
        postal_code,
        country_code = 'IND',
        contact_person,
        contact_email,
        contact_phone,
        website,
        fiscal_year_start_month = 4,
        industry,
        tax_regime = '115BAA',
        effective_tax_rate = 0.2517,
      } = req.body;

      if (!code || !name) return res.status(400).json({ error: 'Company code and name are required' });

      let safeWebsite: string | null = null;
      try {
        safeWebsite = assertSafeWebsiteUrl(website, 'Company website URL');
      } catch (urlErr: any) {
        return res.status(400).json({ error: urlErr.message });
      }
      let safeLogoUrl: string | null = null;
      if (logo_url !== undefined && logo_url !== null && String(logo_url).trim() !== '') {
        safeLogoUrl = sanitizeSafeLogoUrl(logo_url);
        if (!safeLogoUrl) {
          return res.status(400).json({ error: 'Company logo URL must be a safe http(s) URL, relative path, or raster image data URI.' });
        }
      }

      const ALLOWED_TAX_REGIMES = new Set(['115BAA', '115BAB', 'NORMAL_25', 'NORMAL_30']);
      const normalizedTaxRegime = ALLOWED_TAX_REGIMES.has(String(tax_regime || '').toUpperCase())
        ? String(tax_regime).toUpperCase()
        : '115BAA';
      const parsedEffTaxRate = Math.min(0.6, Math.max(0, Number(effective_tax_rate ?? 0.2517) || 0.2517));

      const now = new Date().toISOString();
      const normalizedCode = code.toUpperCase().trim();
      const compId = await activeDb.withTransaction(async (tx) => {
        const insertedId = await tx.executeInsert(
          `INSERT INTO companies (
             code, name, legal_name, base_currency_code, logo_url,
             gstin, pan, tan, cin, address_line1, address_line2,
             city, state_region, postal_code, country_code,
             contact_person, contact_email, contact_phone, website,
             fiscal_year_start_month, industry, tax_regime, effective_tax_rate,
             is_active, created_at, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          [
            normalizedCode,
            name.trim(),
            legal_name?.trim() || null,
            base_currency_code,
            safeLogoUrl,
            gstin?.trim()?.toUpperCase() || null,
            pan?.trim()?.toUpperCase() || null,
            tan?.trim()?.toUpperCase() || null,
            cin?.trim()?.toUpperCase() || null,
            address_line1?.trim() || null,
            address_line2?.trim() || null,
            city?.trim() || null,
            state_region?.trim() || null,
            postal_code?.trim() || null,
            country_code || 'IND',
            contact_person?.trim() || null,
            contact_email?.trim() || null,
            contact_phone?.trim() || null,
            safeWebsite,
            Number(fiscal_year_start_month) || 4,
            industry?.trim() || null,
            normalizedTaxRegime,
            parsedEffTaxRate,
            now,
            now,
          ]
        );

        // Bootstrap primary corporate financial book for the new company
        await tx.execute(
          `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
           VALUES (?, 'CORPORATE', 'Corporate Statutory Book', 'STATUTORY', ?, ?, 1, 1, ?, ?)`,
          [insertedId, base_currency_code, Number(fiscal_year_start_month) || 4, now, now]
        );

        // Bootstrap sequence for new company
        await tx.execute(
          `INSERT INTO asset_number_sequences (company_id, sequence_name, last_value, updated_at)
           VALUES (?, 'ASSET', 0, ?)`,
          [insertedId, now]
        );

        return Number(insertedId);
      });

      res.status(201).json({ id: compId, code: normalizedCode });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to create legal entity');
    }
  });

  app.put('/api/master/companies/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const compId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'master.companies.update', { companyId: compId, requiresCompanyWide: true });

      const {
        name,
        legal_name,
        base_currency_code,
        logo_url,
        gstin,
        pan,
        tan,
        cin,
        address_line1,
        address_line2,
        city,
        state_region,
        postal_code,
        country_code,
        contact_person,
        contact_email,
        contact_phone,
        website,
        fiscal_year_start_month,
        industry,
        tax_regime,
        effective_tax_rate,
        is_active,
      } = req.body;

      let safeWebsite: string | null = null;
      try {
        safeWebsite = assertSafeWebsiteUrl(website, 'Company website URL');
      } catch (urlErr: any) {
        return res.status(400).json({ error: urlErr.message });
      }
      let safeLogoUrl: string | null = null;
      if (logo_url !== undefined && logo_url !== null && String(logo_url).trim() !== '') {
        safeLogoUrl = sanitizeSafeLogoUrl(logo_url);
        if (!safeLogoUrl) {
          return res.status(400).json({ error: 'Company logo URL must be a safe http(s) URL, relative path, or raster image data URI.' });
        }
      }

      const ALLOWED_TAX_REGIMES = new Set(['115BAA', '115BAB', 'NORMAL_25', 'NORMAL_30']);
      const normalizedTaxRegime =
        tax_regime !== undefined && ALLOWED_TAX_REGIMES.has(String(tax_regime).toUpperCase())
          ? String(tax_regime).toUpperCase()
          : null;
      const parsedEffTaxRate =
        effective_tax_rate !== undefined && effective_tax_rate !== null && String(effective_tax_rate).trim() !== ''
          ? Math.min(0.6, Math.max(0, Number(effective_tax_rate) || 0.2517))
          : null;

      const now = new Date().toISOString();
      await activeDb.execute(
        `UPDATE companies
         SET name = ?,
             legal_name = ?,
             base_currency_code = COALESCE(?, base_currency_code),
             logo_url = ?,
             gstin = ?,
             pan = ?,
             tan = ?,
             cin = ?,
             address_line1 = ?,
             address_line2 = ?,
             city = ?,
             state_region = ?,
             postal_code = ?,
             country_code = COALESCE(?, country_code),
             contact_person = ?,
             contact_email = ?,
             contact_phone = ?,
             website = ?,
             fiscal_year_start_month = COALESCE(?, fiscal_year_start_month),
             industry = ?,
             tax_regime = COALESCE(?, tax_regime),
             effective_tax_rate = COALESCE(?, effective_tax_rate),
             is_active = COALESCE(?, is_active),
             updated_at = ?
         WHERE id = ?`,
        [
          name,
          legal_name || null,
          base_currency_code || null,
          safeLogoUrl,
          gstin?.trim()?.toUpperCase() || null,
          pan?.trim()?.toUpperCase() || null,
          tan?.trim()?.toUpperCase() || null,
          cin?.trim()?.toUpperCase() || null,
          address_line1?.trim() || null,
          address_line2?.trim() || null,
          city?.trim() || null,
          state_region?.trim() || null,
          postal_code?.trim() || null,
          country_code || null,
          contact_person?.trim() || null,
          contact_email?.trim() || null,
          contact_phone?.trim() || null,
          safeWebsite,
          fiscal_year_start_month !== undefined ? Number(fiscal_year_start_month) : null,
          industry?.trim() || null,
          normalizedTaxRegime,
          parsedEffTaxRate,
          is_active !== undefined ? Number(is_active) : null,
          now,
          compId,
        ]
      );
      res.json({ success: true });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to update legal entity');
    }
  });

  app.post('/api/master/companies/:id/restore', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const compId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'master.companies.delete', { companyId: compId });

      const now = new Date().toISOString();
      await activeDb.execute('UPDATE companies SET is_active = 1, updated_at = ? WHERE id = ?', [now, compId]);
      res.json({ success: true, message: 'Legal entity restored to active status.' });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to restore legal entity');
    }
  });
}
