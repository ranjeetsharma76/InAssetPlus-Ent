import { Express, Request, Response } from 'express';
import { getActiveDb } from '../database/providerRegistry.ts';
import {
  AuthenticatedUser,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../authHelpers.ts';
import {
  escapeCsv,
  sendExcelWorkbook,
  sendCsvFile,
} from '../utils/exportHelpers.ts';
import { assertPermissionInScope } from '../rbac/authorizationEngine.ts';
import {
  isCategoryAllowedInDomain,
  resolveCatalogItemDomain,
} from '../../shared/assetDomainPolicy.ts';

export function registerCatalogRoutes(app: Express) {
  // ==========================================
  // 3.5 ASSET CATALOG ENDPOINTS
  // ==========================================

  // List standard catalog items with live stock counts
  app.get('/api/catalog', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const { company_id, category_id, search, asset_domain } = req.query;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
      const activeDb = getActiveDb();
      const domainFilterRaw = typeof asset_domain === 'string' ? asset_domain.trim().toUpperCase() : '';
      const domainFilter = domainFilterRaw === 'ITAM' || domainFilterRaw === 'EAM' ? domainFilterRaw : null;

      let query = `
        SELECT c.*,
               cat.name as category_name,
               cat.code as category_code,
               cls.name as asset_class_name,
               cls.code as asset_class_code,
               v.name as preferred_vendor_name
        FROM asset_catalog_items c
        LEFT JOIN asset_categories cat ON cat.id = c.category_id
        LEFT JOIN asset_classes cls ON cls.id = c.asset_class_id
        LEFT JOIN vendors v ON v.id = c.preferred_vendor_id
        WHERE c.is_active = 1
      `;
      const params: any[] = [];
      if (scopedCompanyId !== null) {
        query += ' AND c.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (category_id) {
        query += ' AND c.category_id = ?';
        params.push(Number(category_id));
      }
      if (search && typeof search === 'string' && search.trim()) {
        query += ' AND (c.name LIKE ? OR c.model LIKE ? OR c.manufacturer LIKE ? OR c.catalog_code LIKE ?)';
        const s = `%${search.trim()}%`;
        params.push(s, s, s, s);
      }
      query += ' ORDER BY c.id ASC';

      const rowsRaw = await activeDb.queryAll<any>(query, params);
      const rows = rowsRaw
        .map((item) => ({
          ...item,
          asset_domain: resolveCatalogItemDomain(item),
        }))
        .filter((item) => !domainFilter || item.asset_domain === domainFilter);

      const catalogWithStock = await Promise.all(
        rows.map(async (item) => {
          let specs = {};
          try {
            if (item.specifications_json) specs = JSON.parse(item.specifications_json);
          } catch {
            // ignore malformed JSON
          }

          let stockSql = `
            SELECT
              COUNT(CASE WHEN status = 'IN_STOCK' THEN 1 END) as in_stock,
              COUNT(CASE WHEN status != 'DISPOSED' THEN 1 END) as total_fleet
            FROM assets
            WHERE (LOWER(model) = LOWER(?) OR LOWER(name) LIKE LOWER(?))
              AND COALESCE(asset_domain, 'ITAM') = ?
          `;
          const stockParams: any[] = [item.model, `%${String(item.name || '').split(' ')[0]}%`, item.asset_domain];
          if (scopedCompanyId !== null) {
            stockSql += ' AND company_id = ?';
            stockParams.push(scopedCompanyId);
          } else if (item.company_id) {
            stockSql += ' AND company_id = ?';
            stockParams.push(item.company_id);
          }

          const stockRow = await activeDb.queryOne<{ in_stock: number; total_fleet: number }>(
            stockSql,
            stockParams
          );

          return {
            ...item,
            specifications: specs,
            available_stock_count: Number(stockRow?.in_stock) || 0,
            total_fleet_count: Number(stockRow?.total_fleet) || 0,
          };
        })
      );

      res.json({ items: catalogWithStock });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch catalog');
    }
  });

  async function getCatalogExportData(req: Request) {
    const currentUser: AuthenticatedUser = (req as any).user;
    const { company_id, category_id, search, asset_domain } = req.query;
    const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
    const activeDb = getActiveDb();
    const domainFilterRaw = typeof asset_domain === 'string' ? asset_domain.trim().toUpperCase() : '';
    const domainFilter = domainFilterRaw === 'ITAM' || domainFilterRaw === 'EAM' ? domainFilterRaw : null;

    let query = `
      SELECT c.*,
             cat.name as category_name,
             cat.code as category_code,
             cls.name as asset_class_name,
             cls.code as asset_class_code,
             v.name as preferred_vendor_name
      FROM asset_catalog_items c
      LEFT JOIN asset_categories cat ON cat.id = c.category_id
      LEFT JOIN asset_classes cls ON cls.id = c.asset_class_id
      LEFT JOIN vendors v ON v.id = c.preferred_vendor_id
      WHERE c.is_active = 1
    `;
    const params: any[] = [];
    if (scopedCompanyId !== null) {
      query += ' AND c.company_id = ?';
      params.push(scopedCompanyId);
    }
    if (category_id) {
      query += ' AND c.category_id = ?';
      params.push(Number(category_id));
    }
    if (search && typeof search === 'string' && search.trim()) {
      query += ' AND (c.name LIKE ? OR c.model LIKE ? OR c.manufacturer LIKE ? OR c.catalog_code LIKE ?)';
      const s = `%${search.trim()}%`;
      params.push(s, s, s, s);
    }
    query += ' ORDER BY c.id ASC';

    const rowsRaw = await activeDb.queryAll<any>(query, params);
    const rows = rowsRaw
      .map((item) => ({
        ...item,
        asset_domain: resolveCatalogItemDomain(item),
      }))
      .filter((item) => !domainFilter || item.asset_domain === domainFilter);

    return Promise.all(
      rows.map(async (item) => {
        let specText = '';
        if (item.specifications_json) {
          try {
            const parsed = JSON.parse(item.specifications_json);
            if (typeof parsed === 'object' && parsed !== null) {
              specText = Object.entries(parsed)
                .map(([k, v]) => `${k}: ${v}`)
                .join('; ');
            } else {
              specText = String(item.specifications_json);
            }
          } catch {
            specText = String(item.specifications_json);
          }
        }

        let stockSql = `
          SELECT
            COUNT(CASE WHEN status = 'IN_STOCK' THEN 1 END) as in_stock,
            COUNT(CASE WHEN status != 'DISPOSED' THEN 1 END) as total_fleet
          FROM assets
          WHERE (LOWER(model) = LOWER(?) OR LOWER(name) LIKE LOWER(?))
            AND COALESCE(asset_domain, 'ITAM') = ?
        `;
        const stockParams: any[] = [item.model, `%${String(item.name || '').split(' ')[0]}%`, item.asset_domain];
        if (scopedCompanyId !== null) {
          stockSql += ' AND company_id = ?';
          stockParams.push(scopedCompanyId);
        } else if (item.company_id) {
          stockSql += ' AND company_id = ?';
          stockParams.push(item.company_id);
        }

        const stockRow = await activeDb.queryOne<{ in_stock: number; total_fleet: number }>(
          stockSql,
          stockParams
        );

        return {
          'Catalog Code': item.catalog_code,
          'Item Name': item.name,
          'Category': item.category_name || '',
          'Asset Class': item.asset_class_name || '',
          'Manufacturer': item.manufacturer || '',
          'Model': item.model || '',
          'Benchmark Cost': Number(item.benchmark_cost) || 0,
          'Currency': item.currency_code || 'INR',
          'Standard Useful Life (Months)': Number(item.standard_useful_life_months) || 36,
          'Available In-Stock': Number(stockRow?.in_stock) || 0,
          'Total Fleet Count': Number(stockRow?.total_fleet) || 0,
          'Preferred Vendor': item.preferred_vendor_name || 'Standard Procurement',
          'Specifications': specText,
          'Notes': item.notes || '',
        };
      })
    );
  }

  // Export Catalog as Excel (.xlsx)
  app.get(['/api/catalog/export.xlsx', '/api/catalog/export'], async (req: Request, res: Response) => {
    try {
      const rows = await getCatalogExportData(req);
      await sendExcelWorkbook(res, 'Asset_Catalog_Standards.xlsx', 'Catalog', rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export catalog');
    }
  });

  // Export Catalog as CSV
  app.get('/api/catalog/export.csv', async (req: Request, res: Response) => {
    try {
      const rows = await getCatalogExportData(req);
      if (rows.length === 0) {
        return sendCsvFile(
          res,
          'Asset_Catalog_Standards.csv',
          'Catalog Code,Item Name,Category,Manufacturer,Model,Benchmark Cost,Currency,Available In-Stock,Total Fleet Count\n'
        );
      }
      const headers = Object.keys(rows[0]);
      let csv = headers.join(',') + '\n';
      for (const r of rows) {
        csv += headers.map((h) => escapeCsv((r as any)[h])).join(',') + '\n';
      }
      sendCsvFile(res, 'Asset_Catalog_Standards.csv', csv);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export catalog CSV');
    }
  });

  // Create standard catalog item
  app.post('/api/catalog', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;

      const {
        company_id,
        catalog_code,
        name,
        manufacturer,
        model,
        category_id,
        asset_class_id,
        asset_domain,
        specifications,
        benchmark_cost = 0,
        currency_code = 'INR',
        standard_useful_life_months = 36,
        preferred_vendor_id,
        notes,
      } = req.body;

      const targetCompanyId = resolveTenantCompanyId(currentUser, company_id, true)!;
      assertPermissionInScope(currentUser, 'catalog.create', {
        companyId: targetCompanyId,
        requiresCompanyWide: true,
      });

      if (!catalog_code || !name || !manufacturer || !model) {
        return res.status(400).json({ error: 'Catalog code, name, manufacturer, and model are required.' });
      }

      const activeDb = getActiveDb();
      const requestedDomainRaw = typeof asset_domain === 'string' ? asset_domain.trim().toUpperCase() : '';
      if (category_id && (requestedDomainRaw === 'ITAM' || requestedDomainRaw === 'EAM')) {
        const catRow = await activeDb.queryOne<{ id: number; code: string; name: string }>(
          'SELECT id, code, name FROM asset_categories WHERE id = ?',
          [Number(category_id)]
        );
        if (catRow && !isCategoryAllowedInDomain(catRow, requestedDomainRaw)) {
          return res.status(400).json({
            error: `Category '${catRow.name}' cannot be added to ${requestedDomainRaw} catalog.`,
          });
        }
      }
      const existing = await activeDb.queryOne<{ id: number }>(
        'SELECT id FROM asset_catalog_items WHERE catalog_code = ?',
        [catalog_code]
      );
      if (existing) {
        return res.status(400).json({ error: `Catalog model ${catalog_code} already exists.` });
      }

      const now = new Date().toISOString();
      const specsJson = typeof specifications === 'object' ? JSON.stringify(specifications) : (specifications || null);

      const insertedId = await activeDb.executeInsert(
        `INSERT INTO asset_catalog_items (
          company_id, catalog_code, name, manufacturer, model, category_id, asset_class_id,
          specifications_json, benchmark_cost, currency_code, standard_useful_life_months,
          preferred_vendor_id, notes, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [
          targetCompanyId,
          catalog_code,
          name,
          manufacturer,
          model,
          category_id ? Number(category_id) : null,
          asset_class_id ? Number(asset_class_id) : null,
          specsJson,
          Number(benchmark_cost) || 0,
          currency_code,
          Number(standard_useful_life_months) || 36,
          preferred_vendor_id ? Number(preferred_vendor_id) : null,
          notes || null,
          now,
          now,
        ]
      );

      res.status(201).json({ id: Number(insertedId), catalog_code });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create catalog item');
    }
  });

  // Update catalog item
  app.put('/api/catalog/:id', async (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      const currentUser: AuthenticatedUser = (req as any).user;

      const activeDb = getActiveDb();
      const existing = await activeDb.queryOne<any>('SELECT * FROM asset_catalog_items WHERE id = ?', [id]);
      if (!existing) return res.status(404).json({ error: 'Catalog item not found' });
      assertTenantAccess(currentUser, existing.company_id, 'catalog item');
      assertPermissionInScope(currentUser, 'catalog.update', {
        companyId: Number(existing.company_id),
        requiresCompanyWide: true,
      });

      const {
        name = existing.name,
        manufacturer = existing.manufacturer,
        model = existing.model,
        category_id = existing.category_id,
        asset_class_id = existing.asset_class_id,
        specifications,
        benchmark_cost = existing.benchmark_cost,
        currency_code = existing.currency_code,
        standard_useful_life_months = existing.standard_useful_life_months,
        preferred_vendor_id = existing.preferred_vendor_id,
        notes = existing.notes,
      } = req.body;

      const now = new Date().toISOString();
      const specsJson =
        specifications !== undefined
          ? typeof specifications === 'object'
            ? JSON.stringify(specifications)
            : specifications
          : existing.specifications_json;

      await activeDb.execute(
        `UPDATE asset_catalog_items SET
          name = ?, manufacturer = ?, model = ?, category_id = ?, asset_class_id = ?,
          specifications_json = ?, benchmark_cost = ?, currency_code = ?, standard_useful_life_months = ?,
          preferred_vendor_id = ?, notes = ?, updated_at = ?
        WHERE id = ?`,
        [
          name,
          manufacturer,
          model,
          category_id ? Number(category_id) : null,
          asset_class_id ? Number(asset_class_id) : null,
          specsJson,
          Number(benchmark_cost) || 0,
          currency_code,
          Number(standard_useful_life_months) || 36,
          preferred_vendor_id ? Number(preferred_vendor_id) : null,
          notes || null,
          now,
          id,
        ]
      );

      res.json({ success: true });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update catalog item');
    }
  });

  // Delete catalog item (soft-deactivate)
  app.delete('/api/catalog/:id', async (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      const currentUser: AuthenticatedUser = (req as any).user;

      const activeDb = getActiveDb();
      const existing = await activeDb.queryOne<{ company_id: number }>(
        'SELECT company_id FROM asset_catalog_items WHERE id = ?',
        [id]
      );
      if (!existing) return res.status(404).json({ error: 'Catalog item not found' });
      assertTenantAccess(currentUser, existing.company_id, 'catalog item');
      assertPermissionInScope(currentUser, 'catalog.delete', {
        companyId: Number(existing.company_id),
        requiresCompanyWide: true,
      });

      await activeDb.execute('UPDATE asset_catalog_items SET is_active = 0, updated_at = ? WHERE id = ?', [
        new Date().toISOString(),
        id,
      ]);
      res.json({ success: true });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete catalog item');
    }
  });
}

