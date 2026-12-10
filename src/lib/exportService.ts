/**
 * InAsset — Centralized CSV Export Service
 * Single unified export utility for all application modules.
 * Ensures Microsoft Excel compatibility with UTF-8 BOM (\uFEFF), RFC 4180 escaping,
 * graceful empty dataset handling, robust template generation, and reliable browser-triggered downloads.
 */

export interface ExportColumn<T = any> {
  header?: string;
  label?: string;
  accessor?: (item: T) => any;
  getValue?: (item: T) => any;
}

export interface ExportOptions<T = any> {
  data: T[];
  filename: string;
  columns?: ExportColumn<T>[];
  format?: 'csv';
}

function getColumnHeader<T>(col: ExportColumn<T>): string {
  return col.header || col.label || '';
}

function getColumnValue<T>(col: ExportColumn<T>, item: T): any {
  if (col.accessor) return col.accessor(item);
  if (col.getValue) return col.getValue(item);
  return '';
}

const FORMULA_PREFIX_REGEX = /^[\t\r]|^[\s\u0000-\u001F]*[=+\-@]/;
const PURE_SIGNED_NUMBER_REGEX = /^-?\d+(\.\d+)?$/;

function neutralizeCsvFormula(str: string): string {
  if (FORMULA_PREFIX_REGEX.test(str) && !PURE_SIGNED_NUMBER_REGEX.test(str.trim())) {
    return `'${str}`;
  }
  return str;
}

/**
 * Escapes individual CSV cell value according to RFC 4180 with formula-injection protection
 */
export function escapeCsvCell(val: any): string {
  if (val === null || val === undefined) return '';
  let str: string;
  if (typeof val === 'object') {
    if (val instanceof Date) {
      str = val.toISOString().split('T')[0];
    } else {
      try {
        str = Object.entries(val)
          .map(([k, v]) => `${k}: ${v}`)
          .join('; ');
      } catch {
        return '';
      }
    }
  } else {
    str = String(val);
  }
  str = neutralizeCsvFormula(str);
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Low-level browser download trigger using Blob URL
 */
export function triggerCsvDownload(filename: string, content: string): void {
  // Ensure filename ends with .csv
  let cleanFilename = filename.trim().replace(/[^a-zA-Z0-9_\-\.]/g, '_');
  if (!cleanFilename.toLowerCase().endsWith('.csv')) {
    cleanFilename = `${cleanFilename}.csv`;
  }

  // Prepend UTF-8 BOM if not already present
  const bom = '\uFEFF';
  const finalContent = content.startsWith(bom) ? content : bom + content;

  const blob = new Blob([finalContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = cleanFilename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Exports raw CSV content string with UTF-8 BOM
 */
export function exportCsvRaw(filename: string, content: string): void {
  triggerCsvDownload(filename, content);
}

/**
 * Helper to generate and download a CSV template with headers and optional sample rows
 */
export function downloadCsvTemplate(
  filename: string,
  headers: string[],
  sampleRows: (string | number)[][] = []
): void {
  const headerLine = headers.map(escapeCsvCell).join(',');
  const rowLines = sampleRows.map((row) => row.map(escapeCsvCell).join(','));
  const content = [headerLine, ...rowLines].join('\r\n');
  triggerCsvDownload(filename, content);
}

/**
 * Main Centralized CSV Export Function
 * Accepts either:
 * - { data, filename, columns }
 * - (filename, columns, data)
 * - (data, columns, filename)
 */
export function exportToCsv<T>(
  arg1: ExportOptions<T> | string | T[],
  arg2?: ExportColumn<T>[] | string,
  arg3?: T[] | string
): void {
  let data: T[] = [];
  let filename = 'InAsset_Export';
  let columns: ExportColumn<T>[] = [];

  // Parse signature variations
  if (typeof arg1 === 'object' && arg1 !== null && 'data' in arg1 && 'filename' in arg1) {
    // ExportOptions object
    const opts = arg1 as ExportOptions<T>;
    data = opts.data || [];
    filename = opts.filename;
    columns = opts.columns || [];
  } else if (typeof arg1 === 'string') {
    // (filename, columns, data)
    filename = arg1;
    columns = (arg2 as ExportColumn<T>[]) || [];
    data = (arg3 as T[]) || [];
  } else if (Array.isArray(arg1)) {
    // (data, columns, filename)
    data = arg1;
    columns = (arg2 as ExportColumn<T>[]) || [];
    filename = typeof arg3 === 'string' ? arg3 : 'InAsset_Export';
  }

  // Handle empty datasets gracefully
  if (!data || data.length === 0) {
    const emptyHeaders = columns.length > 0 ? columns.map((c) => escapeCsvCell(getColumnHeader(c))).join(',') : 'Notice';
    const emptyRow = columns.length > 0 ? columns.map((_, i) => (i === 0 ? 'No records found for active filters' : '')).join(',') : 'No records found';
    triggerCsvDownload(filename, `${emptyHeaders}\r\n${emptyRow}\r\n`);
    return;
  }

  // Auto-generate columns from data keys if none provided
  if (columns.length === 0 && data.length > 0) {
    const firstItem = data[0] as Record<string, any>;
    const keys = Object.keys(firstItem);
    columns = keys.map((key) => ({
      header: key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      accessor: (item: any) => item[key],
    }));
  }

  // Build CSV content with UTF-8 BOM
  const headerRow = columns.map((col) => escapeCsvCell(getColumnHeader(col))).join(',');
  const dataRows = data.map((row) =>
    columns.map((col) => escapeCsvCell(getColumnValue(col, row))).join(',')
  );

  const csvContent = [headerRow, ...dataRows].join('\r\n');
  triggerCsvDownload(filename, csvContent);
}

/**
 * Standardized Employee & Custodian Import Template Download
 */
export function downloadEmployeeImportTemplate(): void {
  const headers = [
    'employee_number',
    'first_name',
    'last_name',
    'display_name',
    'job_title',
    'email',
    'phone',
    'department_code',
    'site_code',
    'employment_status',
    'joined_on',
  ];

  const sampleRows = [
    [
      'EMP-1006',
      'Suresh',
      'Iyer',
      'Suresh Iyer',
      'Senior DevOps Engineer',
      'suresh.iyer@acme.corp',
      '+91 98765 43210',
      'IT-ENG',
      'BLR-HQ',
      'ACTIVE',
      '2025-01-15',
    ],
    [
      'EMP-1007',
      'Neha',
      'Sharma',
      'Neha Sharma',
      'Financial Analyst',
      'neha.sharma@acme.corp',
      '+91 98765 43211',
      'FIN-ACC',
      'MUM-HUB',
      'ACTIVE',
      '2025-02-01',
    ],
    [
      'EMP-1008',
      'Rahul',
      'Verma',
      'Rahul Verma',
      'CNC Machine Specialist',
      'rahul.verma@acme.corp',
      '+91 98765 43212',
      'OPS-FAC',
      'DEL-DC',
      'ACTIVE',
      '2025-03-01',
    ],
  ];

  downloadCsvTemplate('employee_import_template.csv', headers, sampleRows);
}

/**
 * Standardized Site & Facility Import Template Download
 */
export function downloadSiteImportTemplate(): void {
  const headers = ['code', 'name', 'address_line1', 'city', 'state_region', 'country_code', 'postal_code'];
  const sampleRows = [
    ['CHN-TECH', 'Chennai Technology Park', 'OMR IT Highway, Sholinganallur', 'Chennai', 'Tamil Nadu', 'IND', '600119'],
    ['PUN-PLT2', 'Pune Chakan Plant II', 'Plot B-14, MIDC Chakan Phase II', 'Pune', 'Maharashtra', 'IND', '410501'],
  ];
  downloadCsvTemplate('site_import_template.csv', headers, sampleRows);
}

/**
 * Standardized Asset Category Import Template Download
 */
export function downloadCategoryImportTemplate(): void {
  const headers = ['code', 'name', 'description'];
  const sampleRows = [
    ['TABLET', 'Tablets & Handheld Devices', 'Corporate iPads, Android tablets, and warehouse handheld scanners'],
    ['HVAC', 'HVAC & Climate Control', 'Industrial chillers, AHUs, and precision cooling units'],
  ];
  downloadCsvTemplate('category_import_template.csv', headers, sampleRows);
}

/**
 * Standardized Vendor & Supplier Import Template Download
 */
export function downloadVendorImportTemplate(): void {
  const headers = ['vendor_code', 'name', 'legal_name', 'tax_registration_number', 'contact_name', 'email', 'phone', 'address_text'];
  const sampleRows = [
    ['VND-HP', 'HP Enterprise India', 'Hewlett Packard Enterprise Pvt Ltd', '29AABCH1234F1Z1', 'Arjun Mehta', 'arjun.mehta@hpe.example', '+91 80 4112 9000', 'Electronic City Phase 1, Bengaluru'],
    ['VND-CISCO', 'Cisco Systems India', 'Cisco Systems India Pvt Ltd', '29AAACC1234D1Z5', 'Priya Nair', 'priya.nair@cisco.example', '+91 80 4426 0000', 'Outer Ring Road, Bengaluru'],
  ];
  downloadCsvTemplate('vendor_import_template.csv', headers, sampleRows);
}

/**
 * Standardized Legal Entity / Company Import Template Download
 */
export function downloadCompanyImportTemplate(): void {
  const headers = ['code', 'name', 'legal_name', 'base_currency_code', 'gstin', 'pan', 'tan', 'cin', 'city', 'state_region', 'country_code', 'contact_person', 'contact_email', 'industry'];
  const sampleRows = [
    ['INPUN', 'Inteva Pune Operations', 'Inteva Products Pune Automotive Pvt Ltd', 'INR', '27AABCI9603R1ZM', 'AABCI9603R', 'PNEN01234F', 'U29253PN2018FTC132456', 'Pune', 'Maharashtra', 'IND', 'Rajesh Kulkarni', 'finance.pune@intevaproducts.example', 'Automotive Manufacturing'],
  ];
  downloadCsvTemplate('company_import_template.csv', headers, sampleRows);
}

/**
 * Standardized Asset Import Template Download
 */
export function downloadAssetImportTemplate(): void {
  const headers = [
    'asset_tag',
    'name',
    'description',
    'category_code',
    'class_code',
    'manufacturer',
    'model',
    'serial_number',
    'hostname',
    'site_code',
    'department_code',
    'employee_number',
    'acquisition_cost',
    'acquisition_date',
    'book_method',
    'useful_life_months',
    'residual_value',
    'vendor_code',
    'purchase_order_number',
    'warranty_end_date',
    'amc_end_date',
    'location_text',
  ];

  const sampleRows = [
    [
      'TAG-LT-101',
      'Dell Latitude 7440 Ultrabook',
      'Corporate laptop with Intel Core i7 32GB',
      'LAPTOP',
      'CLS-IT-COMP',
      'Dell',
      'Latitude 7440',
      'SN-DELL-74401',
      'blr-eng-lt-101',
      'BLR-HQ',
      'IT-ENG',
      'EMP-1001',
      '85000.00',
      '2025-04-01',
      'SLM',
      '36',
      '4250.00',
      'VND-DELL',
      'PO-2025-0201',
      '2028-03-31',
      '',
      'Floor 4 Desk 412',
    ],
    [
      'TAG-SRV-102',
      'PowerEdge R660 Rack Server',
      'Virtualization database server 256GB RAM',
      'SERVER',
      'CLS-DC-INFRA',
      'Dell',
      'PowerEdge R660',
      'SN-SRV-6601',
      'del-dc-db-02',
      'DEL-DC',
      'IT-ENG',
      'EMP-1005',
      '225000.00',
      '2025-04-01',
      'WDV',
      '60',
      '11250.00',
      'VND-DELL',
      'PO-2025-0202',
      '2028-03-31',
      '2028-03-31',
      'Rack R-12 Room A',
    ],
  ];

  downloadCsvTemplate('asset_import_template.csv', headers, sampleRows);
}

export default exportToCsv;
