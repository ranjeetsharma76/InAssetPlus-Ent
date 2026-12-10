import { Express, Request, Response } from 'express';
import { getActiveDb } from '../database/providerRegistry.ts';
import { assertSafeWebsiteUrl, sanitizeSafeLogoUrl } from '../../shared/urlSafety.ts';
import {
  AuthenticatedUser,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../authHelpers.ts';
import {
  escapeCsv,
  parseCsv,
  sendExcelWorkbook,
  sendCsvFile,
} from '../utils/exportHelpers.ts';
import {
  assertPermissionInScope,
  hasPermissionInScope,
} from '../rbac/authorizationEngine.ts';

export function registerMasterDataRoutes(app: Express) {
  // ==========================================
  // 2. MASTER DATA ENDPOINTS (CRUD + IMPORT/EXPORT)
  // ==========================================

  // --- EMPLOYEES ---
  app.get('/api/master/employees', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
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

  // Helper for employees export data
  async function getEmployeesExportData(req: Request) {
    const activeDb = getActiveDb();
    const currentUser: AuthenticatedUser = (req as any).user;
    const effectiveCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);

    let query = `
      SELECT e.*, c.name as company_name, c.code as company_code,
             d.name as department_name, d.code as department_code,
             s.name as site_name, s.code as site_code,
             (SELECT COUNT(*) FROM assets a WHERE a.assigned_employee_id = e.id AND a.status != 'DISPOSED') as allocated_assets_count
      FROM employees e
      JOIN companies c ON c.id = e.company_id
      LEFT JOIN departments d ON d.id = e.department_id
      LEFT JOIN sites s ON s.id = e.site_id
      WHERE e.employment_status != 'LEFT'
    `;
    const params: any[] = [];
    if (effectiveCompanyId !== null) {
      query += ' AND e.company_id = ?';
      params.push(effectiveCompanyId);
    }
    query += ' ORDER BY e.id ASC';
    const employees = await activeDb.queryAll<any>(query, params);

    return employees.map((emp) => ({
      'Employee Number': emp.employee_number,
      'First Name': emp.first_name,
      'Last Name': emp.last_name || '',
      'Display Name': emp.display_name,
      'Job Title': emp.job_title || '',
      Email: emp.email || '',
      Phone: emp.phone || '',
      Company: `${emp.company_name} (${emp.company_code})`,
      Department: emp.department_name ? `${emp.department_name} (${emp.department_code})` : '',
      Site: emp.site_name ? `${emp.site_name} (${emp.site_code})` : '',
      'Allocated Assets': Number(emp.allocated_assets_count) || 0,
      'Employment Status': emp.employment_status,
      'Joined On': emp.joined_on || '',
    }));
  }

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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;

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
      const currentUser: AuthenticatedUser = (req as any).user;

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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;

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
      const currentUser: AuthenticatedUser = (req as any).user;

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
      const currentUser: AuthenticatedUser = (req as any).user;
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

  async function getSitesExportData(req: Request) {
    const activeDb = getActiveDb();
    const currentUser: AuthenticatedUser = (req as any).user;
    const effectiveCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);

    let query = `
      SELECT s.*, c.name as company_name, c.code as company_code
      FROM sites s JOIN companies c ON c.id = s.company_id
      WHERE s.is_active = 1
    `;
    const params: any[] = [];
    if (effectiveCompanyId !== null) {
      query += ' AND s.company_id = ?';
      params.push(effectiveCompanyId);
    }
    query += ' ORDER BY s.id ASC';

    const sites = await activeDb.queryAll<any>(query, params);

    return sites.map((s) => ({
      'Site Code': s.code,
      'Site Name': s.name,
      Company: `${s.company_name} (${s.company_code})`,
      'Address Line 1': s.address_line1 || '',
      City: s.city || '',
      'State / Region': s.state_region || '',
      'Country Code': s.country_code || '',
      'Postal Code': s.postal_code || '',
    }));
  }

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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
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

  app.put('/api/master/sites/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const siteId = Number(req.params.id);
      const currentUser: AuthenticatedUser = (req as any).user;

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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;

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
      const currentUser: AuthenticatedUser = (req as any).user;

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

  async function getCategoriesExportData() {
    const activeDb = getActiveDb();
    const categories = await activeDb.queryAll<any>(
      'SELECT * FROM asset_categories WHERE is_active = 1 ORDER BY id ASC'
    );
    return categories.map((c) => ({
      'Category Code': c.code,
      'Category Name': c.name,
      Description: c.description || '',
    }));
  }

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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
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

  async function getVendorsExportData() {
    const activeDb = getActiveDb();
    const vendors = await activeDb.queryAll<any>('SELECT * FROM vendors WHERE is_active = 1 ORDER BY id ASC');
    return vendors.map((v) => ({
      'Vendor Code': v.vendor_code,
      'Vendor Name': v.name,
      'Legal Name': v.legal_name || '',
      'Tax Registration (GST)': v.tax_registration_number || '',
      'Contact Person': v.contact_name || '',
      Email: v.email || '',
      Phone: v.phone || '',
      Address: v.address_text || '',
    }));
  }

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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;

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
      const currentUser: AuthenticatedUser = (req as any).user;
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

  // Restore Vendor
  app.post('/api/master/vendors/:id/restore', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const vendorId = Number(req.params.id);
      const currentUser: AuthenticatedUser = (req as any).user;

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
      const currentUser: AuthenticatedUser = (req as any).user;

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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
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

  async function getCompaniesExportData(req: Request) {
    const activeDb = getActiveDb();
    const currentUser: AuthenticatedUser = (req as any).user;
    const hasGlobalExport =
      Boolean(currentUser.authz?.isGlobalAdmin) ||
      Boolean(currentUser.authz?.globalPermissions.has('master.companies.export'));
    const authIds = Array.from(currentUser.authz?.authorizedCompanyIds || []);
    const companies = hasGlobalExport
      ? await activeDb.queryAll<any>('SELECT * FROM companies ORDER BY id ASC')
      : authIds.length > 0
      ? await activeDb.queryAll<any>(
          `SELECT * FROM companies WHERE id IN (${authIds.map(() => '?').join(',')}) ORDER BY id ASC`,
          authIds
        )
      : [];

    return companies.map((c) => ({
      'Company Code': c.code,
      'Company Name': c.name,
      'Legal Registered Name': c.legal_name || '',
      GSTIN: c.gstin || '',
      PAN: c.pan || '',
      TAN: c.tan || '',
      CIN: c.cin || '',
      City: c.city || '',
      'State / Region': c.state_region || '',
      Country: c.country_code || 'IND',
      'Base Currency': c.base_currency_code || 'INR',
      'Contact Person': c.contact_person || '',
      'Contact Email': c.contact_email || '',
      Status: c.is_active === 1 ? 'Active' : 'Archived',
    }));
  }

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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
      assertPermissionInScope(currentUser, 'master.companies.delete', { companyId: compId });

      const now = new Date().toISOString();
      await activeDb.execute('UPDATE companies SET is_active = 1, updated_at = ? WHERE id = ?', [now, compId]);
      res.json({ success: true, message: 'Legal entity restored to active status.' });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to restore legal entity');
    }
  });

  app.delete('/api/master/companies/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const compId = Number(req.params.id);
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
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
