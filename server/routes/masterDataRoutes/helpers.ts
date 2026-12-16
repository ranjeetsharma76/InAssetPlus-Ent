// Shared helpers for registerMasterDataRoutes (moved unchanged from masterDataRoutes.ts; audit A-14).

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

// Helper for employees export data
export async function getEmployeesExportData(req: Request) {
  const activeDb = getActiveDb();
  const currentUser: AuthenticatedUser = req.user!;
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

export async function getSitesExportData(req: Request) {
  const activeDb = getActiveDb();
  const currentUser: AuthenticatedUser = req.user!;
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

export async function getCategoriesExportData() {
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

export async function getVendorsExportData() {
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

export async function getCompaniesExportData(req: Request) {
  const activeDb = getActiveDb();
  const currentUser: AuthenticatedUser = req.user!;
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
