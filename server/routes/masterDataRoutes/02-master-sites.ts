// Routes 02-master-sites of registerMasterDataRoutes (moved unchanged from masterDataRoutes.ts; audit A-14).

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

export function registerMasterDataPart2(app: Express) {
  app.put('/api/master/sites/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const siteId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;

      const existing = await activeDb.queryOne<any>('SELECT * FROM sites WHERE id = ?', [siteId]);
      if (!existing) return res.status(404).json({ error: 'Site not found' });
      assertTenantAccess(currentUser, existing.company_id, 'site');
      assertPermissionInScope(currentUser, 'master.sites.update', {
        companyId: Number(existing.company_id),
        siteId: Number(existing.id),
      });

      const { name, address_line1, city, state_region, country_code, postal_code } = req.body;
      const now = new Date().toISOString();
      await activeDb.execute(
        `UPDATE sites SET name = ?, address_line1 = ?, city = ?, state_region = ?, country_code = ?, postal_code = ?, updated_at = ?
         WHERE id = ?`,
        [
          name,
          address_line1 || null,
          city || null,
          state_region || null,
          country_code || 'IND',
          postal_code || null,
          now,
          siteId,
        ]
      );
      res.json({ success: true });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Site Dependencies Check
  app.get('/api/master/sites/:id/dependencies', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const siteId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      const site = await activeDb.queryOne<any>('SELECT * FROM sites WHERE id = ?', [siteId]);
      if (!site) return res.status(404).json({ error: 'Site not found' });
      assertTenantAccess(currentUser, site.company_id, 'site');

      const assetCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM assets WHERE site_id = ?', [siteId]))?.count || 0
      );
      const employeeCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM employees WHERE site_id = ?', [siteId]))?.count ||
          0
      );
      let movementCount = 0;
      try {
        movementCount = Number(
          (
            await activeDb.queryOne<any>(
              'SELECT COUNT(*) as count FROM asset_movement_history WHERE from_site_id = ? OR to_site_id = ?',
              [siteId, siteId]
            )
          )?.count || 0
        );
      } catch {}

      res.json({
        site,
        dependencies: {
          assets: assetCount,
          employees: employeeCount,
          movements: movementCount,
        },
        hasDependencies: assetCount + employeeCount + movementCount > 0,
        hasAssets: assetCount > 0,
      });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Restore Site
  app.post('/api/master/sites/:id/restore', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const siteId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;

      const existing = await activeDb.queryOne<{ id: number; company_id: number }>(
        'SELECT id, company_id FROM sites WHERE id = ?',
        [siteId]
      );
      if (!existing) return res.status(404).json({ error: 'Site not found' });
      assertTenantAccess(currentUser, Number(existing.company_id), 'site');
      assertPermissionInScope(currentUser, 'master.sites.delete', {
        companyId: Number(existing.company_id),
        requiresCompanyWide: true,
      });

      const now = new Date().toISOString();
      await activeDb.execute('UPDATE sites SET is_active = 1, updated_at = ? WHERE id = ?', [now, siteId]);
      res.json({ success: true, message: 'Site restored to active status.' });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to restore site');
    }
  });

  app.delete('/api/master/sites/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const siteId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;

      const existing = await activeDb.queryOne<{ id: number; company_id: number }>(
        'SELECT id, company_id FROM sites WHERE id = ?',
        [siteId]
      );
      if (!existing) return res.status(404).json({ error: 'Site not found' });
      assertTenantAccess(currentUser, Number(existing.company_id), 'site');
      assertPermissionInScope(currentUser, 'master.sites.delete', {
        companyId: Number(existing.company_id),
        requiresCompanyWide: true,
      });

      const mode = req.query.mode === 'force' ? 'force' : 'auto';
      const assetCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM assets WHERE site_id = ?', [siteId]))?.count || 0
      );

      if (assetCount > 0 && mode !== 'force') {
        await activeDb.execute('UPDATE sites SET is_active = 0, updated_at = ? WHERE id = ?', [
          new Date().toISOString(),
          siteId,
        ]);
        return res.json({
          success: true,
          action: 'DEACTIVATED',
          message: `Site is assigned to ${assetCount} asset(s). Successfully deactivated and archived.`,
        });
      }

      const sameCompanyFallback = await activeDb.queryOne<{ id: number }>(
        'SELECT id FROM sites WHERE id != ? AND company_id = ? AND is_active = 1 ORDER BY id ASC LIMIT 1',
        [siteId, Number(existing.company_id)]
      );

      if (assetCount > 0 && !sameCompanyFallback) {
        await activeDb.execute('UPDATE sites SET is_active = 0, updated_at = ? WHERE id = ?', [
          new Date().toISOString(),
          siteId,
        ]);
        return res.json({
          success: true,
          action: 'DEACTIVATED',
          message: `Site has ${assetCount} assigned asset(s) and no other active site exists in the same company. Deactivated to preserve tenant and asset location integrity.`,
        });
      }

      await activeDb.withTransaction(async (tx) => {
        const fallbackSite = await tx.queryOne<any>(
          'SELECT id FROM sites WHERE id != ? AND company_id = ? AND is_active = 1 ORDER BY id ASC LIMIT 1',
          [siteId, Number(existing.company_id)]
        );
        const fallbackId = fallbackSite ? fallbackSite.id : null;
        if (fallbackId !== null) {
          await tx.execute('UPDATE assets SET site_id = ? WHERE site_id = ?', [fallbackId, siteId]);
        }
        await tx.execute('UPDATE employees SET site_id = ? WHERE site_id = ?', [fallbackId, siteId]);
        try {
          await tx.execute('UPDATE asset_movement_history SET from_site_id = NULL WHERE from_site_id = ?', [siteId]);
          if (fallbackId !== null) {
            await tx.execute('UPDATE asset_movement_history SET to_site_id = ? WHERE to_site_id = ?', [fallbackId, siteId]);
          }
        } catch {}
        await tx.execute('DELETE FROM sites WHERE id = ?', [siteId]);
      });

      res.json({ success: true, action: 'DELETED', message: 'Site permanently removed.' });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to remove site');
    }
  });

  // --- CATEGORIES ---
  app.get('/api/master/categories', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const { include_archived } = req.query;
      const whereClause = include_archived === 'true' ? '' : 'WHERE c.is_active = 1';
      const categories = await activeDb.queryAll(
        `SELECT c.*, p.name as parent_category_name, p.code as parent_category_code
         FROM asset_categories c
         LEFT JOIN asset_categories p ON p.id = c.parent_category_id
         ${whereClause}
         ORDER BY c.id ASC`
      );
      res.json(categories);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load categories');
    }
  });

  // Export Categories as Excel Workbook (.xlsx)
  app.get(['/api/master/categories/export.xlsx', '/api/master/categories/export'], async (_req: Request, res: Response) => {
    try {
      const rows = await getCategoriesExportData();
      await sendExcelWorkbook(res, 'categories_master_register.xlsx', 'Categories', rows);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to export categories');
    }
  });

  // Export Categories as CSV
  app.get('/api/master/categories/export.csv', async (_req: Request, res: Response) => {
    try {
      const rows = await getCategoriesExportData();
      let csv = 'Category Code,Category Name,Description\n';
      for (const c of rows) {
        csv +=
          [escapeCsv(c['Category Code']), escapeCsv(c['Category Name']), escapeCsv(c['Description'])].join(',') + '\n';
      }
      sendCsvFile(res, 'categories_export.csv', csv);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to export categories CSV');
    }
  });

  app.post('/api/master/categories/import-csv', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'master.categories.manage', { requiresCompanyWide: true });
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
        code: headers.findIndex((h) => h === 'code' || h.includes('categorycode')),
        name: headers.findIndex((h) => h === 'name' || h.includes('categoryname')),
        description: headers.findIndex((h) => h.includes('desc')),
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
          const description = idx.description !== -1 ? row[idx.description]?.trim() || null : null;

          const existing = await tx.queryOne<{ id: number }>(
            'SELECT id FROM asset_categories WHERE code = ?',
            [code]
          );
          if (existing) {
            await tx.execute(
              'UPDATE asset_categories SET name = ?, description = ?, is_active = 1, updated_at = ? WHERE id = ?',
              [name, description, now, existing.id]
            );
            updatedCount++;
          } else {
            await tx.execute(
              `INSERT INTO asset_categories (code, name, description, is_active, created_at, updated_at)
               VALUES (?, ?, ?, 1, ?, ?)`,
              [code, name, description, now, now]
            );
            importedCount++;
          }
        }
        return { success: true, importedCount, updatedCount, errors: [] };
      });
      res.json(summary);
    } catch (err: any) {
      return handleRouteError(res, err, 'Category CSV import failed');
    }
  });

  app.post('/api/master/categories', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'master.categories.manage', { requiresCompanyWide: true });

      const { code, name, description, parent_category_id } = req.body;
      if (!code || !name) return res.status(400).json({ error: 'Category code and name are required' });

      const normalizedParentId =
        parent_category_id !== undefined && parent_category_id !== null && parent_category_id !== ''
          ? Number(parent_category_id)
          : null;

      if (normalizedParentId !== null) {
        if (!Number.isInteger(normalizedParentId) || normalizedParentId <= 0) {
          return res.status(400).json({ error: 'Invalid parent_category_id' });
        }
        const parentExists = await activeDb.queryOne('SELECT id FROM asset_categories WHERE id = ?', [
          normalizedParentId,
        ]);
        if (!parentExists) {
          return res.status(400).json({ error: 'Selected parent category does not exist' });
        }
      }

      const now = new Date().toISOString();
      const insertedId = await activeDb.executeInsert(
        `INSERT INTO asset_categories (parent_category_id, code, name, description, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`,
        [normalizedParentId, code.toUpperCase(), name, description || null, now, now]
      );

      res.status(201).json({ id: Number(insertedId), code });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to create category');
    }
  });

  app.put('/api/master/categories/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const catId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'master.categories.manage', { requiresCompanyWide: true });

      const { name, description, parent_category_id } = req.body;
      const normalizedParentId =
        parent_category_id !== undefined && parent_category_id !== null && parent_category_id !== ''
          ? Number(parent_category_id)
          : null;

      if (normalizedParentId !== null) {
        if (!Number.isInteger(normalizedParentId) || normalizedParentId <= 0) {
          return res.status(400).json({ error: 'Invalid parent_category_id' });
        }
        if (normalizedParentId === catId) {
          return res.status(400).json({ error: 'A category cannot be its own parent' });
        }
        const parentExists = await activeDb.queryOne('SELECT id FROM asset_categories WHERE id = ?', [
          normalizedParentId,
        ]);
        if (!parentExists) {
          return res.status(400).json({ error: 'Selected parent category does not exist' });
        }
      }

      const now = new Date().toISOString();
      await activeDb.execute(
        'UPDATE asset_categories SET parent_category_id = ?, name = ?, description = ?, updated_at = ? WHERE id = ?',
        [normalizedParentId, name, description || null, now, catId]
      );
      res.json({ success: true });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to update category');
    }
  });

  // Category Dependencies Check
  app.get('/api/master/categories/:id/dependencies', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const catId = Number(req.params.id);
      const category = await activeDb.queryOne<any>('SELECT * FROM asset_categories WHERE id = ?', [catId]);
      if (!category) return res.status(404).json({ error: 'Category not found' });

      const assetCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM assets WHERE category_id = ?', [catId]))?.count || 0
      );
      const catalogCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM asset_catalog_items WHERE category_id = ?', [catId]))
          ?.count || 0
      );

      res.json({
        category,
        dependencies: {
          assets: assetCount,
          catalog: catalogCount,
        },
        hasDependencies: assetCount + catalogCount > 0,
        hasAssets: assetCount > 0,
      });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to check category dependencies');
    }
  });

  // Restore Category
  app.post('/api/master/categories/:id/restore', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const catId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'master.categories.manage', { requiresCompanyWide: true });

      const now = new Date().toISOString();
      await activeDb.execute('UPDATE asset_categories SET is_active = 1, updated_at = ? WHERE id = ?', [now, catId]);
      res.json({ success: true, message: 'Category restored to active status.' });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to restore category');
    }
  });

  app.delete('/api/master/categories/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const catId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'master.categories.manage', { requiresCompanyWide: true });

      const mode = req.query.mode === 'force' ? 'force' : 'auto';
      const assetCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM assets WHERE category_id = ?', [catId]))?.count || 0
      );

      if (assetCount > 0 && mode !== 'force') {
        await activeDb.execute('UPDATE asset_categories SET is_active = 0, updated_at = ? WHERE id = ?', [
          new Date().toISOString(),
          catId,
        ]);
        return res.json({
          success: true,
          action: 'DEACTIVATED',
          message: `Category is assigned to ${assetCount} asset(s). Successfully deactivated and archived.`,
        });
      }

      await activeDb.withTransaction(async (tx) => {
        const fallbackCat = await tx.queryOne<any>(
          'SELECT id FROM asset_categories WHERE id != ? AND is_active = 1 ORDER BY id ASC LIMIT 1',
          [catId]
        );
        const fallbackId = fallbackCat ? fallbackCat.id : null;
        await tx.execute('UPDATE assets SET category_id = ? WHERE category_id = ?', [fallbackId, catId]);
        await tx.execute('UPDATE asset_catalog_items SET category_id = ? WHERE category_id = ?', [fallbackId, catId]);
        await tx.execute('DELETE FROM asset_categories WHERE id = ?', [catId]);
      });

      res.json({ success: true, action: 'DELETED', message: 'Category permanently removed.' });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to remove category');
    }
  });

  // --- VENDORS ---
  app.get('/api/master/vendors', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const { include_archived } = req.query;
      const whereClause = include_archived === 'true' ? '' : 'WHERE is_active = 1';
      const vendors = await activeDb.queryAll(`SELECT * FROM vendors ${whereClause} ORDER BY id ASC`);
      res.json(vendors);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load vendors');
    }
  });

  // Export Vendors as Excel Workbook (.xlsx)
  app.get(['/api/master/vendors/export.xlsx', '/api/master/vendors/export'], async (_req: Request, res: Response) => {
    try {
      const rows = await getVendorsExportData();
      await sendExcelWorkbook(res, 'vendors_master_register.xlsx', 'Vendors', rows);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to export vendors');
    }
  });

  // Export Vendors as CSV
  app.get('/api/master/vendors/export.csv', async (_req: Request, res: Response) => {
    try {
      const rows = await getVendorsExportData();
      let csv = 'Vendor Code,Vendor Name,Legal Name,Tax Registration (GST),Contact Person,Email,Phone,Address\n';
      for (const v of rows) {
        csv +=
          [
            escapeCsv(v['Vendor Code']),
            escapeCsv(v['Vendor Name']),
            escapeCsv(v['Legal Name']),
            escapeCsv(v['Tax Registration (GST)']),
            escapeCsv(v['Contact Person']),
            escapeCsv(v['Email']),
            escapeCsv(v['Phone']),
            escapeCsv(v['Address']),
          ].join(',') + '\n';
      }
      sendCsvFile(res, 'vendors_export.csv', csv);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to export vendors CSV');
    }
  });

  app.post('/api/master/vendors/import-csv', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'master.vendors.manage', { requiresCompanyWide: true });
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
        code: headers.findIndex((h) => h.includes('vendorcode') || h === 'code'),
        name: headers.findIndex((h) => h === 'name' || h.includes('vendorname')),
        legalName: headers.findIndex((h) => h.includes('legalname')),
        tax: headers.findIndex((h) => h.includes('tax') || h.includes('gst')),
        contact: headers.findIndex((h) => h.includes('contact')),
        email: headers.findIndex((h) => h.includes('email')),
        phone: headers.findIndex((h) => h.includes('phone')),
        address: headers.findIndex((h) => h.includes('address')),
      };
      if (idx.code === -1 || idx.name === -1) {
        return res.status(400).json({ error: 'CSV must contain vendor_code and name columns' });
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
          const tax = idx.tax !== -1 ? row[idx.tax]?.trim() || null : null;
          const contact = idx.contact !== -1 ? row[idx.contact]?.trim() || null : null;
          const email = idx.email !== -1 ? row[idx.email]?.trim() || null : null;
          const phone = idx.phone !== -1 ? row[idx.phone]?.trim() || null : null;
          const address = idx.address !== -1 ? row[idx.address]?.trim() || null : null;

          const existing = await tx.queryOne<{ id: number }>(
            'SELECT id FROM vendors WHERE vendor_code = ?',
            [code]
          );
          if (existing) {
            await tx.execute(
              `UPDATE vendors SET name = ?, legal_name = ?, tax_registration_number = ?, contact_name = ?, email = ?, phone = ?, address_text = ?, is_active = 1, updated_at = ?
               WHERE id = ?`,
              [name, legalName, tax, contact, email, phone, address, now, existing.id]
            );
            updatedCount++;
          } else {
            await tx.execute(
              `INSERT INTO vendors (scope_company_id, vendor_code, name, legal_name, tax_registration_number, contact_name, email, phone, address_text, is_active, created_at, updated_at)
               VALUES (null, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
              [code, name, legalName, tax, contact, email, phone, address, now, now]
            );
            importedCount++;
          }
        }
        return { success: true, importedCount, updatedCount, errors: [] };
      });
      res.json(summary);
    } catch (err: any) {
      return handleRouteError(res, err, 'Vendor CSV import failed');
    }
  });

  app.post('/api/master/vendors', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'master.vendors.manage', { requiresCompanyWide: true });

      const { vendor_code, name, legal_name, tax_registration_number, contact_name, email, phone, address_text } =
        req.body;
      if (!vendor_code || !name) return res.status(400).json({ error: 'Vendor code and name are required' });

      const now = new Date().toISOString();
      const insertedId = await activeDb.executeInsert(
        `INSERT INTO vendors (scope_company_id, vendor_code, name, legal_name, tax_registration_number, contact_name, email, phone, address_text, is_active, created_at, updated_at)
         VALUES (null, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [
          vendor_code.toUpperCase(),
          name,
          legal_name || null,
          tax_registration_number || null,
          contact_name || null,
          email || null,
          phone || null,
          address_text || null,
          now,
          now,
        ]
      );

      res.status(201).json({ id: Number(insertedId), vendorCode: vendor_code });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to create vendor');
    }
  });

  app.put('/api/master/vendors/:id', async (req: Request, res: Response) => {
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
          error: 'Forbidden: Global vendors can only be modified by a Global Administrator.',
        });
      }

      const { name, legal_name, tax_registration_number, contact_name, email, phone, address_text } = req.body;
      const now = new Date().toISOString();
      await activeDb.execute(
        `UPDATE vendors SET
           name = ?, legal_name = ?, tax_registration_number = ?, contact_name = ?, email = ?, phone = ?, address_text = ?, updated_at = ?
         WHERE id = ?`,
        [
          name,
          legal_name || null,
          tax_registration_number || null,
          contact_name || null,
          email || null,
          phone || null,
          address_text || null,
          now,
          vendorId,
        ]
      );

      res.json({ success: true });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to update vendor');
    }
  });

  // Vendor Dependencies Check
  app.get('/api/master/vendors/:id/dependencies', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const vendorId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      const vendor = await activeDb.queryOne<any>('SELECT * FROM vendors WHERE id = ?', [vendorId]);
      if (!vendor) return res.status(404).json({ error: 'Vendor not found' });
      if (vendor.scope_company_id !== null) {
        assertTenantAccess(currentUser, Number(vendor.scope_company_id), 'vendor');
      }

      const acqAssetCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM assets WHERE acquisition_vendor_id = ?', [vendorId]))
          ?.count || 0
      );
      const amcAssetCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM assets WHERE amc_vendor_id = ?', [vendorId]))
          ?.count || 0
      );
      const totalAssets = acqAssetCount + amcAssetCount;

      res.json({
        vendor,
        dependencies: {
          acquisition_assets: acqAssetCount,
          amc_assets: amcAssetCount,
          assets: totalAssets,
        },
        hasDependencies: totalAssets > 0,
        hasAssets: totalAssets > 0,
      });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to check vendor dependencies');
    }
  });
}
