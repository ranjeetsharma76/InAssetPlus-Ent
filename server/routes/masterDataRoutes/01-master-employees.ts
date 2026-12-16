// Routes 01-master-employees of registerMasterDataRoutes (moved unchanged from masterDataRoutes.ts; audit A-14).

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

export function registerMasterDataPart1(app: Express) {
  // ==========================================
  // 2. MASTER DATA ENDPOINTS (CRUD + IMPORT/EXPORT)
  // ==========================================

  // --- EMPLOYEES ---
  app.get('/api/master/employees', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const { company_id, include_archived } = req.query;
      const effectiveCompanyId = resolveTenantCompanyId(currentUser, company_id, false);

      const conditions: string[] = [];
      const params: any[] = [];

      if (include_archived !== 'true') {
        conditions.push("e.employment_status != 'LEFT'");
      }
      if (effectiveCompanyId !== null) {
        conditions.push('e.company_id = ?');
        params.push(effectiveCompanyId);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const query = `
        SELECT e.*, c.name as company_name, c.code as company_code,
               d.name as department_name, d.code as department_code,
               s.name as site_name, s.code as site_code,
               (SELECT COUNT(*) FROM assets a WHERE a.assigned_employee_id = e.id AND a.status != 'DISPOSED') as allocated_assets_count
        FROM employees e
        JOIN companies c ON c.id = e.company_id
        LEFT JOIN departments d ON d.id = e.department_id
        LEFT JOIN sites s ON s.id = e.site_id
        ${whereClause}
        ORDER BY e.id DESC
      `;
      const employees = await activeDb.queryAll(query, params);
      res.json(employees);
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Download Employee CSV Template
  app.get('/api/master/employees/template.csv', (_req: Request, res: Response) => {
    const template = `employee_number,first_name,last_name,display_name,job_title,email,phone,department_code,site_code,employment_status,joined_on
  EMP-1006,Suresh,Iyer,Suresh Iyer,Senior DevOps Engineer,suresh.iyer@acme.corp,+91 98765 43210,IT-ENG,BLR-HQ,ACTIVE,2025-01-15
  EMP-1007,Neha,Sharma,Neha Sharma,Financial Analyst,neha.sharma@acme.corp,+91 98765 43211,FIN-ACC,MUM-HUB,ACTIVE,2025-02-01
  EMP-1008,Rahul,Verma,Rahul Verma,CNC Machine Specialist,rahul.verma@acme.corp,+91 98765 43212,OPS-FAC,DEL-DC,ACTIVE,2025-03-01`;

    sendCsvFile(res, 'employee_import_template.csv', template);
  });

  // Export Employees as Excel Workbook (.xlsx)
  app.get(['/api/master/employees/export.xlsx', '/api/master/employees/export'], async (req: Request, res: Response) => {
    try {
      const rows = await getEmployeesExportData(req);
      await sendExcelWorkbook(res, 'employees_master_register.xlsx', 'Employees', rows);
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Export Employees as CSV
  app.get('/api/master/employees/export.csv', async (req: Request, res: Response) => {
    try {
      const rows = await getEmployeesExportData(req);
      let csv =
        'Employee Number,First Name,Last Name,Display Name,Job Title,Email,Phone,Company,Department,Site,Allocated Assets,Status,Joined On\n';
      for (const emp of rows) {
        csv +=
          [
            escapeCsv(emp['Employee Number']),
            escapeCsv(emp['First Name']),
            escapeCsv(emp['Last Name']),
            escapeCsv(emp['Display Name']),
            escapeCsv(emp['Job Title']),
            escapeCsv(emp['Email']),
            escapeCsv(emp['Phone']),
            escapeCsv(emp['Company']),
            escapeCsv(emp['Department']),
            escapeCsv(emp['Site']),
            escapeCsv(emp['Allocated Assets']),
            escapeCsv(emp['Employment Status']),
            escapeCsv(emp['Joined On']),
          ].join(',') + '\n';
      }
      sendCsvFile(res, 'employees_export.csv', csv);
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Import Employees via CSV
  app.post('/api/master/employees/import-csv', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const { company_id, csv_content } = req.body;
      const targetCompanyId = resolveTenantCompanyId(currentUser, company_id, true)!;
      assertPermissionInScope(currentUser, 'master.employees.import', {
        companyId: targetCompanyId,
        requiresCompanyWide: true,
      });
      if (!csv_content || typeof csv_content !== 'string') {
        return res.status(400).json({ error: 'Missing csv_content string' });
      }

      const parsed = parseCsv(csv_content);
      if (parsed.length < 2) {
        return res.status(400).json({ error: 'CSV file must have a header row and at least one data row' });
      }

      const headers = parsed[0].map((h) => h.toLowerCase().replace(/[\s_-]+/g, ''));
      const colIndex = {
        empNum: headers.findIndex((h) => h.includes('employeenumber') || h.includes('empnum') || h.includes('emp#')),
        firstName: headers.findIndex((h) => h.includes('firstname')),
        lastName: headers.findIndex((h) => h.includes('lastname')),
        displayName: headers.findIndex((h) => h.includes('displayname') || h.includes('name')),
        jobTitle: headers.findIndex(
          (h) => h.includes('jobtitle') || h.includes('title') || h.includes('role') || h.includes('designation')
        ),
        email: headers.findIndex((h) => h.includes('email')),
        phone: headers.findIndex((h) => h.includes('phone') || h.includes('mobile')),
        deptCode: headers.findIndex((h) => h.includes('department') || h.includes('dept')),
        siteCode: headers.findIndex((h) => h.includes('site') || h.includes('location')),
        status: headers.findIndex((h) => h.includes('status')),
        joinedOn: headers.findIndex((h) => h.includes('joined') || h.includes('hiredate') || h.includes('startdate')),
      };

      if (colIndex.empNum === -1 || (colIndex.firstName === -1 && colIndex.displayName === -1)) {
        return res.status(400).json({
          error: 'CSV must contain at least employee_number and first_name or display_name columns',
        });
      }

      // Pre-load departments and sites for mapping
      const depts = await activeDb.queryAll<any>('SELECT id, code, name FROM departments WHERE company_id = ?', [
        targetCompanyId,
      ]);
      const sites = await activeDb.queryAll<any>('SELECT id, code, name FROM sites WHERE company_id = ?', [
        targetCompanyId,
      ]);

      const findDeptId = (str: string | undefined): number | null => {
        if (!str) return null;
        const match = depts.find(
          (d) => d.code.toLowerCase() === str.toLowerCase() || d.name.toLowerCase() === str.toLowerCase()
        );
        return match ? match.id : null;
      };

      const findSiteId = (str: string | undefined): number | null => {
        if (!str) return null;
        const match = sites.find(
          (s) => s.code.toLowerCase() === str.toLowerCase() || s.name.toLowerCase() === str.toLowerCase()
        );
        return match ? match.id : null;
      };

      const now = new Date().toISOString();

      const summary = await activeDb.withTransaction(async (tx) => {
        let importedCount = 0;
        let updatedCount = 0;
        const errors: string[] = [];

        for (let i = 1; i < parsed.length; i++) {
          const row = parsed[i];
          const empNum = row[colIndex.empNum]?.trim();
          if (!empNum) continue;

          const firstName = colIndex.firstName !== -1 ? row[colIndex.firstName]?.trim() : '';
          const lastName = colIndex.lastName !== -1 ? row[colIndex.lastName]?.trim() : '';
          let displayName = colIndex.displayName !== -1 ? row[colIndex.displayName]?.trim() : '';
          if (!displayName) {
            displayName = `${firstName} ${lastName}`.trim() || empNum;
          }
          const jobTitle = colIndex.jobTitle !== -1 ? row[colIndex.jobTitle]?.trim() || 'Employee' : 'Employee';

          const email = colIndex.email !== -1 ? row[colIndex.email]?.trim() || null : null;
          const phone = colIndex.phone !== -1 ? row[colIndex.phone]?.trim() || null : null;
          const deptCode = colIndex.deptCode !== -1 ? row[colIndex.deptCode]?.trim() : '';
          const siteCode = colIndex.siteCode !== -1 ? row[colIndex.siteCode]?.trim() : '';
          const deptId = findDeptId(deptCode) || (depts[0]?.id ?? null);
          const siteId = findSiteId(siteCode) || (sites[0]?.id ?? null);
          const statusRaw = colIndex.status !== -1 ? row[colIndex.status]?.trim().toUpperCase() : 'ACTIVE';
          const status = statusRaw === 'INACTIVE' || statusRaw === 'LEFT' ? statusRaw : 'ACTIVE';
          const joinedOn =
            colIndex.joinedOn !== -1 ? row[colIndex.joinedOn]?.trim() || now.split('T')[0] : now.split('T')[0];

          const existing = await tx.queryOne<{ id: number }>(
            'SELECT id FROM employees WHERE company_id = ? AND employee_number = ?',
            [targetCompanyId, empNum]
          );

          if (existing) {
            await tx.execute(
              `UPDATE employees SET
                 first_name = ?, last_name = ?, display_name = ?, job_title = ?, email = ?, phone = ?,
                 department_id = ?, site_id = ?, employment_status = ?, joined_on = ?, updated_at = ?
               WHERE id = ?`,
              [
                firstName || displayName,
                lastName || null,
                displayName,
                jobTitle,
                email,
                phone,
                deptId,
                siteId,
                status,
                joinedOn,
                now,
                existing.id,
              ]
            );
            updatedCount++;
          } else {
            await tx.execute(
              `INSERT INTO employees (
                 company_id, employee_number, first_name, last_name, display_name, job_title, email, phone,
                 department_id, site_id, employment_status, joined_on, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                targetCompanyId,
                empNum,
                firstName || displayName,
                lastName || null,
                displayName,
                jobTitle,
                email,
                phone,
                deptId,
                siteId,
                status,
                joinedOn,
                now,
                now,
              ]
            );
            importedCount++;
          }
        }

        return { success: true, importedCount, updatedCount, errors };
      });

      res.json(summary);
    } catch (err: any) {
      return handleRouteError(res, err, 'Employee CSV import failed');
    }
  });

  // Create Employee
  app.post('/api/master/employees', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;

      const {
        company_id,
        employee_number,
        first_name,
        last_name,
        display_name,
        job_title = 'Employee',
        email,
        phone,
        department_id,
        site_id,
        employment_status = 'ACTIVE',
        joined_on,
      } = req.body;

      const targetCompanyId = resolveTenantCompanyId(currentUser, company_id, true)!;
      assertPermissionInScope(currentUser, 'master.employees.create', {
        companyId: targetCompanyId,
        requiresCompanyWide: true,
      });

      // A-05: linked records must belong to the same legal entity
      await assertReferenceInCompany(activeDb, 'departments', department_id, Number(targetCompanyId), 'department');
      await assertReferenceInCompany(activeDb, 'sites', site_id, Number(targetCompanyId), 'site');
      if (!employee_number || !first_name) {
        return res.status(400).json({ error: 'Employee number and first name are required' });
      }

      const existing = await activeDb.queryOne(
        'SELECT id FROM employees WHERE company_id = ? AND employee_number = ?',
        [targetCompanyId, employee_number]
      );
      if (existing) {
        return res.status(400).json({ error: `Employee number ${employee_number} already exists in this company` });
      }

      const now = new Date().toISOString();
      const dName = display_name || `${first_name} ${last_name || ''}`.trim();

      const insertedId = await activeDb.executeInsert(
        `INSERT INTO employees (
           company_id, employee_number, first_name, last_name, display_name, job_title, email, phone,
           department_id, site_id, employment_status, joined_on, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          targetCompanyId,
          employee_number,
          first_name,
          last_name || null,
          dName,
          job_title,
          email || null,
          phone || null,
          department_id ? Number(department_id) : null,
          site_id ? Number(site_id) : null,
          employment_status,
          joined_on || now.split('T')[0],
          now,
          now,
        ]
      );

      res.status(201).json({ id: Number(insertedId), employeeNumber: employee_number });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Update Employee
  app.put('/api/master/employees/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const empId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;

      const existing = await activeDb.queryOne<any>('SELECT * FROM employees WHERE id = ?', [empId]);
      if (!existing) return res.status(404).json({ error: 'Employee not found' });
      assertTenantAccess(currentUser, existing.company_id, 'employee');
      assertPermissionInScope(currentUser, 'master.employees.update', {
        companyId: Number(existing.company_id),
        requiresCompanyWide: true,
      });

      const {
        first_name = existing.first_name,
        last_name = existing.last_name,
        display_name = existing.display_name,
        job_title = existing.job_title || 'Employee',
        email = existing.email,
        phone = existing.phone,
        department_id = existing.department_id,
        site_id = existing.site_id,
        employment_status = existing.employment_status,
        joined_on = existing.joined_on,
      } = req.body;

      // A-05: linked records must belong to the same legal entity
      if (req.body?.department_id !== undefined) await assertReferenceInCompany(activeDb, 'departments', department_id, Number(existing.company_id), 'department');
      if (req.body?.site_id !== undefined) await assertReferenceInCompany(activeDb, 'sites', site_id, Number(existing.company_id), 'site');
      const now = new Date().toISOString();
      await activeDb.execute(
        `UPDATE employees SET
           first_name = ?, last_name = ?, display_name = ?, job_title = ?, email = ?, phone = ?,
           department_id = ?, site_id = ?, employment_status = ?, joined_on = ?, updated_at = ?
         WHERE id = ?`,
        [
          first_name,
          last_name,
          display_name,
          job_title,
          email,
          phone,
          department_id,
          site_id,
          employment_status,
          joined_on,
          now,
          empId,
        ]
      );

      res.json({ success: true });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Employee Dependencies Check
  app.get('/api/master/employees/:id/dependencies', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const empId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      const employee = await activeDb.queryOne<any>('SELECT * FROM employees WHERE id = ?', [empId]);
      if (!employee) return res.status(404).json({ error: 'Employee not found' });
      assertTenantAccess(currentUser, employee.company_id, 'employee');

      const assetCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM assets WHERE assigned_employee_id = ?', [empId]))
          ?.count || 0
      );
      const custodyCount = Number(
        (
          await activeDb.queryOne<any>(
            'SELECT COUNT(*) as count FROM asset_custody_events WHERE from_employee_id = ? OR to_employee_id = ?',
            [empId, empId]
          )
        )?.count || 0
      );
      const userCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM users WHERE employee_id = ?', [empId]))?.count || 0
      );

      res.json({
        employee,
        dependencies: {
          assets: assetCount,
          custody_events: custodyCount,
          users: userCount,
        },
        hasDependencies: assetCount + custodyCount + userCount > 0,
        hasAssets: assetCount > 0,
      });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Restore Employee
  app.post('/api/master/employees/:id/restore', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const empId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;

      const existing = await activeDb.queryOne<{ id: number; company_id: number }>(
        'SELECT id, company_id FROM employees WHERE id = ?',
        [empId]
      );
      if (!existing) return res.status(404).json({ error: 'Employee not found' });
      assertTenantAccess(currentUser, Number(existing.company_id), 'employee');
      assertPermissionInScope(currentUser, 'master.employees.delete', {
        companyId: Number(existing.company_id),
        requiresCompanyWide: true,
      });

      const now = new Date().toISOString();
      await activeDb.execute(
        "UPDATE employees SET employment_status = 'ACTIVE', left_on = NULL, updated_at = ? WHERE id = ?",
        [now, empId]
      );
      res.json({ success: true, message: 'Employee restored to active status.' });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to restore employee');
    }
  });

  // Delete / Deactivate Employee
  app.delete('/api/master/employees/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const empId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;

      const existing = await activeDb.queryOne<{ id: number; company_id: number }>(
        'SELECT id, company_id FROM employees WHERE id = ?',
        [empId]
      );
      if (!existing) return res.status(404).json({ error: 'Employee not found' });
      assertTenantAccess(currentUser, Number(existing.company_id), 'employee');
      assertPermissionInScope(currentUser, 'master.employees.delete', {
        companyId: Number(existing.company_id),
        requiresCompanyWide: true,
      });

      const mode = req.query.mode === 'force' ? 'force' : 'auto';
      const assetCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM assets WHERE assigned_employee_id = ?', [empId]))
          ?.count || 0
      );
      const custodyCount = Number(
        (
          await activeDb.queryOne<any>(
            'SELECT COUNT(*) as count FROM asset_custody_events WHERE from_employee_id = ? OR to_employee_id = ?',
            [empId, empId]
          )
        )?.count || 0
      );
      const now = new Date().toISOString();

      if (mode !== 'force' && (assetCount > 0 || custodyCount > 0)) {
        // Soft deactivation to preserve historical audit & custody trail
        await activeDb.execute(
          "UPDATE employees SET employment_status = 'LEFT', left_on = ?, updated_at = ? WHERE id = ?",
          [now.split('T')[0], now, empId]
        );
        return res.json({
          success: true,
          action: 'DEACTIVATED',
          message: `Employee has ${assetCount} assigned asset(s) and ${custodyCount} custody record(s). Marked employment status as LEFT to preserve audit trail.`,
        });
      }

      // Force delete or no dependencies: unassign active assets, clean links, then delete record
      await activeDb.withTransaction(async (tx) => {
        await tx.execute('UPDATE assets SET assigned_employee_id = NULL WHERE assigned_employee_id = ?', [empId]);
        try {
          await tx.execute('UPDATE asset_custody_events SET from_employee_id = NULL WHERE from_employee_id = ?', [
            empId,
          ]);
          await tx.execute('UPDATE asset_custody_events SET to_employee_id = NULL WHERE to_employee_id = ?', [empId]);
        } catch {}
        try {
          await tx.execute('UPDATE users SET employee_id = NULL WHERE employee_id = ?', [empId]);
        } catch {}
        await tx.execute('DELETE FROM employees WHERE id = ?', [empId]);
      });

      res.json({ success: true, action: 'DELETED', message: 'Employee removed successfully.' });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to remove employee');
    }
  });

  // --- SITES ---
  app.get('/api/master/sites', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const { company_id, include_archived } = req.query;
      const effectiveCompanyId = resolveTenantCompanyId(currentUser, company_id, false);

      const conditions: string[] = [];
      const params: any[] = [];

      if (include_archived !== 'true') {
        conditions.push('s.is_active = 1');
      }
      if (effectiveCompanyId !== null) {
        conditions.push('s.company_id = ?');
        params.push(effectiveCompanyId);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const query = `
        SELECT s.*, c.name as company_name, c.code as company_code
        FROM sites s
        JOIN companies c ON c.id = s.company_id
        ${whereClause}
        ORDER BY s.id ASC
      `;
      const sites = await activeDb.queryAll(query, params);
      res.json(sites);
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Export Sites as Excel Workbook (.xlsx)
  app.get(['/api/master/sites/export.xlsx', '/api/master/sites/export'], async (req: Request, res: Response) => {
    try {
      const rows = await getSitesExportData(req);
      await sendExcelWorkbook(res, 'sites_master_register.xlsx', 'Sites', rows);
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  // Export Sites as CSV
  app.get('/api/master/sites/export.csv', async (req: Request, res: Response) => {
    try {
      const rows = await getSitesExportData(req);
      let csv = 'Site Code,Site Name,Company,Address Line 1,City,State / Region,Country Code,Postal Code\n';
      for (const s of rows) {
        csv +=
          [
            escapeCsv(s['Site Code']),
            escapeCsv(s['Site Name']),
            escapeCsv(s['Company']),
            escapeCsv(s['Address Line 1']),
            escapeCsv(s['City']),
            escapeCsv(s['State / Region']),
            escapeCsv(s['Country Code']),
            escapeCsv(s['Postal Code']),
          ].join(',') + '\n';
      }
      sendCsvFile(res, 'sites_export.csv', csv);
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });

  app.post('/api/master/sites/import-csv', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const { company_id, csv_content } = req.body;
      const targetCompanyId = resolveTenantCompanyId(currentUser, company_id, true)!;
      assertPermissionInScope(currentUser, 'master.sites.import', {
        companyId: targetCompanyId,
        requiresCompanyWide: true,
      });
      if (!csv_content || typeof csv_content !== 'string') {
        return res.status(400).json({ error: 'Missing csv_content string' });
      }
      const parsed = parseCsv(csv_content);
      if (parsed.length < 2) {
        return res.status(400).json({ error: 'CSV file must have a header row and at least one data row' });
      }
      const headers = parsed[0].map((h) => h.toLowerCase().replace(/[\s_-]+/g, ''));
      const idx = {
        code: headers.findIndex((h) => h === 'code' || h.includes('sitecode')),
        name: headers.findIndex((h) => h === 'name' || h.includes('sitename') || h.includes('facilityname')),
        address: headers.findIndex((h) => h.includes('address')),
        city: headers.findIndex((h) => h.includes('city')),
        region: headers.findIndex((h) => h.includes('state') || h.includes('region')),
        country: headers.findIndex((h) => h.includes('country')),
        postal: headers.findIndex((h) => h.includes('postal') || h.includes('zip') || h.includes('pin')),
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
          const address = idx.address !== -1 ? row[idx.address]?.trim() || null : null;
          const city = idx.city !== -1 ? row[idx.city]?.trim() || null : null;
          const region = idx.region !== -1 ? row[idx.region]?.trim() || null : null;
          const country = idx.country !== -1 ? row[idx.country]?.trim().toUpperCase() || 'IND' : 'IND';
          const postal = idx.postal !== -1 ? row[idx.postal]?.trim() || null : null;

          const existing = await tx.queryOne<{ id: number }>(
            'SELECT id FROM sites WHERE company_id = ? AND code = ?',
            [targetCompanyId, code]
          );
          if (existing) {
            await tx.execute(
              `UPDATE sites SET name = ?, address_line1 = ?, city = ?, state_region = ?, country_code = ?, postal_code = ?, is_active = 1, updated_at = ?
               WHERE id = ?`,
              [name, address, city, region, country, postal, now, existing.id]
            );
            updatedCount++;
          } else {
            await tx.execute(
              `INSERT INTO sites (company_id, code, name, address_line1, city, state_region, country_code, postal_code, is_active, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
              [targetCompanyId, code, name, address, city, region, country, postal, now, now]
            );
            importedCount++;
          }
        }
        return { success: true, importedCount, updatedCount, errors: [] };
      });
      res.json(summary);
    } catch (err: any) {
      return handleRouteError(res, err, 'Site CSV import failed');
    }
  });

  app.post('/api/master/sites', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const { company_id, code, name, address_line1, city, state_region, country_code = 'IND', postal_code } = req.body;
      const targetCompanyId = resolveTenantCompanyId(currentUser, company_id, true)!;
      assertPermissionInScope(currentUser, 'master.sites.create', {
        companyId: targetCompanyId,
        requiresCompanyWide: true,
      });
      if (!code || !name) return res.status(400).json({ error: 'Site code and name are required' });

      const now = new Date().toISOString();
      const insertedId = await activeDb.executeInsert(
        `INSERT INTO sites (company_id, code, name, address_line1, city, state_region, country_code, postal_code, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [
          targetCompanyId,
          code.toUpperCase(),
          name,
          address_line1 || null,
          city || null,
          state_region || null,
          country_code,
          postal_code || null,
          now,
          now,
        ]
      );

      res.status(201).json({ id: Number(insertedId), code });
    } catch (err: any) {
      return handleRouteError(res, err);
    }
  });
}
