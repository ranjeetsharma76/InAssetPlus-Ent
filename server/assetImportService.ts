import crypto from 'crypto';
import ExcelJS from 'exceljs';
import { assertTenantAccess, AuthenticatedUser, HttpError } from './authHelpers.ts';
import { calculateExpectedLifeEndDate } from './depreciationEngine.ts';
import { getActiveDb } from './database/providerRegistry.ts';
import { buildUpsertSql } from './database/dialectSql.ts';
import { IDatabaseProvider, ITransactionContext } from './database/types.ts';
import { assertPermissionInScope } from './rbac/authorizationEngine.ts';
import { formatScaled4, parseDecimalToScaled4 } from './services/enterpriseFinanceTaxService.ts';
import { appendAuditLog } from './services/auditLedgerService.ts';
import {
  classifyCategoryDomain,
  isCategoryAllowedInDomain,
} from '../shared/assetDomainPolicy.ts';

export interface ParsedSpreadsheetResult {
  headers: string[];
  rows: Record<string, any>[];
  fileFormat: 'CSV' | 'XLSX';
}

export function parseCsvMatrix(text: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;
  const cleanText = text.replace(/^\uFEFF/, '');

  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];
    const next = cleanText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        currentField += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentField += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentField.trim());
      currentField = '';
    } else if (ch === '\r' && next === '\n') {
      currentRow.push(currentField.trim());
      if (currentRow.some((cell) => cell.length > 0)) rows.push(currentRow);
      currentRow = [];
      currentField = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      currentRow.push(currentField.trim());
      if (currentRow.some((cell) => cell.length > 0)) rows.push(currentRow);
      currentRow = [];
      currentField = '';
    } else {
      currentField += ch;
    }
  }

  currentRow.push(currentField.trim());
  if (currentRow.some((cell) => cell.length > 0)) {
    rows.push(currentRow);
  }
  return rows;
}

const MAX_SPREADSHEET_BYTES = 10 * 1024 * 1024; // 10 MB compressed upload cap
const MAX_SPREADSHEET_UNCOMPRESSED_BYTES = 50 * 1024 * 1024; // 50 MB total decompressed XML cap
const MAX_SPREADSHEET_ZIP_ENTRIES = 500;
const MAX_SPREADSHEET_COMPRESSION_RATIO = 100;
const MAX_SPREADSHEET_ROWS = 25000;
const FORBIDDEN_ROW_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function validateOoxmlZipDecompressionLimits(buffer: Buffer): void {
  // Locate End of Central Directory (EOCD) signature 0x06054b50 near end of archive
  const minEocdOffset = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minEocdOffset; i--) {
    if (
      buffer[i] === 0x50 &&
      buffer[i + 1] === 0x4b &&
      buffer[i + 2] === 0x05 &&
      buffer[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new HttpError(400, 'Malformed .xlsx archive: missing ZIP end-of-central-directory record.');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0 || totalEntries > MAX_SPREADSHEET_ZIP_ENTRIES) {
    throw new HttpError(
      400,
      `Uploaded .xlsx archive entry count (${totalEntries}) is outside allowed bounds (1–${MAX_SPREADSHEET_ZIP_ENTRIES}).`
    );
  }
  if (centralDirOffset + centralDirSize > buffer.length) {
    throw new HttpError(400, 'Malformed .xlsx archive: ZIP central directory exceeds file bounds.');
  }

  let offset = centralDirOffset;
  let totalUncompressed = 0;
  let totalCompressed = 0;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new HttpError(400, 'Malformed .xlsx archive: corrupt ZIP central directory entry.');
    }
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);

    if (offset + 46 + nameLen > buffer.length) {
      throw new HttpError(400, 'Malformed .xlsx archive: truncated ZIP entry name.');
    }
    const entryName = buffer.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    const normalizedName = entryName.replace(/\\/g, '/');
    if (normalizedName.startsWith('/') || normalizedName.split('/').includes('..')) {
      throw new HttpError(400, 'Unsafe .xlsx archive rejected: ZIP entry contains path traversal.');
    }

    // Reject ZIP64 sentinel sizes (0xFFFFFFFF) or excessive decompressed XML payload
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff) {
      throw new HttpError(400, 'Uploaded .xlsx archive exceeds supported decompression limits.');
    }
    totalUncompressed += uncompressedSize;
    totalCompressed += compressedSize;
    if (totalUncompressed > MAX_SPREADSHEET_UNCOMPRESSED_BYTES) {
      throw new HttpError(
        400,
        'Uploaded .xlsx archive exceeds maximum decompressed XML size limit (50 MB).'
      );
    }

    offset += 46 + nameLen + extraLen + commentLen;
  }

  if (
    totalUncompressed > 5 * 1024 * 1024 &&
    totalCompressed > 0 &&
    totalUncompressed / totalCompressed > MAX_SPREADSHEET_COMPRESSION_RATIO
  ) {
    throw new HttpError(
      400,
      'Uploaded .xlsx archive rejected: abnormal compression ratio exceeds security limit.'
    );
  }
}

function sanitizeRowObject(rawRow: Record<string, any>): Record<string, any> {
  const clean: Record<string, any> = Object.create(null);
  for (const [k, v] of Object.entries(rawRow || {})) {
    const key = String(k);
    if (FORBIDDEN_ROW_KEYS.has(key)) continue;
    clean[key] = v;
  }
  return clean;
}

function extractExcelCellValue(rawVal: ExcelJS.CellValue): string | number | boolean {
  if (rawVal === null || rawVal === undefined) return '';
  if (typeof rawVal === 'string' || typeof rawVal === 'number' || typeof rawVal === 'boolean') {
    return rawVal;
  }
  if (rawVal instanceof Date) {
    return rawVal.toISOString().slice(0, 10);
  }
  if (typeof rawVal === 'object') {
    if ('error' in rawVal) return '';
    if ('richText' in rawVal && Array.isArray((rawVal as any).richText)) {
      return (rawVal as any).richText.map((part: any) => String(part?.text ?? '')).join('');
    }
    if ('formula' in rawVal || 'sharedFormula' in rawVal) {
      if ('result' in rawVal) {
        const res = (rawVal as any).result;
        if (res === null || res === undefined) return '';
        if (res instanceof Date) return res.toISOString().slice(0, 10);
        if (typeof res === 'object' && 'error' in res) return '';
        return typeof res === 'number' || typeof res === 'boolean' ? res : String(res);
      }
      // Formula cell without cached result: never emit "[object Object]"
      return '';
    }
    if ('result' in rawVal) {
      const res = (rawVal as any).result;
      if (res === null || res === undefined) return '';
      if (res instanceof Date) return res.toISOString().slice(0, 10);
      if (typeof res === 'object' && 'error' in res) return '';
      return typeof res === 'number' || typeof res === 'boolean' ? res : String(res);
    }
    if ('text' in rawVal) {
      const innerText = (rawVal as any).text;
      if (typeof innerText === 'string') {
        return innerText;
      }
      if (innerText && typeof innerText === 'object' && Array.isArray(innerText.richText)) {
        return innerText.richText.map((part: any) => String(part?.text ?? '')).join('');
      }
    }
    if ('hyperlink' in rawVal && typeof (rawVal as any).hyperlink === 'string') {
      return (rawVal as any).hyperlink;
    }
  }
  return String(rawVal);
}

export async function parseSpreadsheetInput(params: {
  csv_content?: string;
  file_base64?: string;
  rows?: Record<string, any>[];
  filename?: string;
}): Promise<ParsedSpreadsheetResult> {
  if (Array.isArray(params.rows) && params.rows.length > 0) {
    if (params.rows.length > MAX_SPREADSHEET_ROWS) {
      throw new HttpError(400, `Import exceeds maximum limit of ${MAX_SPREADSHEET_ROWS} rows per batch.`);
    }
    const sanitizedRows = params.rows.map(sanitizeRowObject);
    const headers = Object.keys(sanitizedRows[0] || {});
    const isXlsx = Boolean(params.filename && /\.xlsx?$/i.test(params.filename));
    return { headers, rows: sanitizedRows, fileFormat: isXlsx ? 'XLSX' : 'CSV' };
  }

  if (params.file_base64 && typeof params.file_base64 === 'string') {
    const base64Clean = params.file_base64.includes(',')
      ? params.file_base64.split(',').slice(1).join(',')
      : params.file_base64;
    const buffer = Buffer.from(base64Clean, 'base64');
    if (buffer.length === 0) {
      throw new HttpError(400, 'Uploaded Excel file is empty.');
    }
    if (buffer.length > MAX_SPREADSHEET_BYTES) {
      throw new HttpError(400, 'Uploaded spreadsheet exceeds maximum allowed size of 10 MB.');
    }
    // Validate OOXML XLSX ZIP header (PK\x03\x04); reject legacy binary .xls or arbitrary payloads
    const isZip =
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      buffer[2] === 0x03 &&
      buffer[3] === 0x04;
    const isLegacyOle =
      buffer.length >= 4 &&
      buffer[0] === 0xd0 &&
      buffer[1] === 0xcf &&
      buffer[2] === 0x11 &&
      buffer[3] === 0xe0;
    if (isLegacyOle) {
      throw new HttpError(
        400,
        'Legacy binary .xls files are not supported. Please save the workbook as .xlsx or .csv and re-upload.'
      );
    }
    if (!isZip) {
      throw new HttpError(400, 'Invalid Excel workbook signature. Please upload a valid .xlsx file.');
    }

    // Enforce ZIP central-directory decompression, entry-count, ratio & traversal limits before XML parse
    validateOoxmlZipDecompressionLimits(buffer);

    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(buffer as any);
    } catch {
      throw new HttpError(400, 'Uploaded .xlsx workbook could not be parsed. Ensure the file is a valid Excel workbook.');
    }

    const ws = wb.worksheets[0];
    if (!ws) {
      throw new HttpError(400, 'Uploaded Excel workbook has no worksheets');
    }

    const headerRow = ws.getRow(1);
    const colIndexToHeader = new Map<number, string>();
    const headers: string[] = [];
    headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      const h = String(extractExcelCellValue(cell.value)).trim();
      if (h && !FORBIDDEN_ROW_KEYS.has(h)) {
        colIndexToHeader.set(colNumber, h);
        headers.push(h);
      }
    });

    if (headers.length === 0) {
      throw new HttpError(400, 'Uploaded Excel workbook has an empty header row.');
    }

    const jsonRows: Record<string, any>[] = [];
    const totalRows = ws.rowCount;
    if (totalRows - 1 > MAX_SPREADSHEET_ROWS) {
      throw new HttpError(400, `Import exceeds maximum limit of ${MAX_SPREADSHEET_ROWS} rows per batch.`);
    }

    for (let r = 2; r <= totalRows; r++) {
      const row = ws.getRow(r);
      const obj: Record<string, any> = Object.create(null);
      let hasNonEmpty = false;
      for (const [colIdx, headerName] of colIndexToHeader.entries()) {
        const val = extractExcelCellValue(row.getCell(colIdx).value);
        if (val !== '') hasNonEmpty = true;
        obj[headerName] = val;
      }
      if (hasNonEmpty) {
        jsonRows.push(obj);
      }
    }

    return { headers, rows: jsonRows, fileFormat: 'XLSX' };
  }

  if (params.csv_content && typeof params.csv_content === 'string') {
    if (Buffer.byteLength(params.csv_content, 'utf8') > MAX_SPREADSHEET_BYTES) {
      throw new HttpError(400, 'Uploaded CSV exceeds maximum allowed size of 10 MB.');
    }
    const matrix = parseCsvMatrix(params.csv_content);
    if (matrix.length < 2) {
      throw new HttpError(400, 'CSV file must include a header row and at least one data row');
    }
    if (matrix.length - 1 > MAX_SPREADSHEET_ROWS) {
      throw new HttpError(400, `CSV import exceeds maximum limit of ${MAX_SPREADSHEET_ROWS} rows per batch.`);
    }
    const headers = matrix[0].filter((h) => !FORBIDDEN_ROW_KEYS.has(h));
    const rows = matrix.slice(1).map((vals) => {
      const obj: Record<string, any> = Object.create(null);
      matrix[0].forEach((h, idx) => {
        if (!FORBIDDEN_ROW_KEYS.has(h)) {
          obj[h] = vals[idx] ?? '';
        }
      });
      return obj;
    });
    return { headers, rows, fileFormat: 'CSV' };
  }

  throw new HttpError(400, 'No spreadsheet content or rows provided');
}

function normKey(key: string): string {
  return String(key || '')
    .toLowerCase()
    .replace(/[\s_\-\/().]+/g, '');
}

function pickField(row: Record<string, any>, aliases: string[]): { value: string; matchedKey: string } {
  const entries = Object.entries(row || {});
  for (const alias of aliases) {
    const normAlias = normKey(alias);
    const match = entries.find(([k]) => normKey(k) === normAlias);
    if (match && match[1] !== undefined && match[1] !== null && String(match[1]).trim() !== '') {
      return { value: String(match[1]).trim(), matchedKey: match[0] };
    }
  }
  return { value: '', matchedKey: '' };
}

export function normalizeSpreadsheetDate(raw: any): string | null {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;

  // Excel serial number (days since 1899-12-30)
  if (typeof raw === 'number' || /^\d{5}(\.\d+)?$/.test(String(raw).trim())) {
    const num = Number(raw);
    if (!isNaN(num) && num > 20000 && num < 80000) {
      const utcMs = Math.round((num - 25569) * 86400 * 1000);
      const d = new Date(utcMs);
      if (!isNaN(d.getTime())) {
        return d.toISOString().split('T')[0];
      }
    }
  }

  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const iso = s.slice(0, 10);
    const d = new Date(`${iso}T00:00:00Z`);
    return isNaN(d.getTime()) ? null : iso;
  }

  // DD/MM/YYYY or DD-MM-YYYY
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const dt = new Date(`${iso}T00:00:00Z`);
      if (!isNaN(dt.getTime()) && dt.getUTCMonth() + 1 === month && dt.getUTCDate() === day) {
        return iso;
      }
    }
  }

  const parsed = new Date(s);
  if (!isNaN(parsed.getTime())) {
    return parsed.toISOString().split('T')[0];
  }
  return null;
}

export function normalizeWorkingStatus(raw: string): {
  working_status: 'WORKING' | 'PARTIALLY_WORKING' | 'NOT_WORKING';
  condition_code: 'EXCELLENT' | 'GOOD' | 'FAIR' | 'POOR' | 'DAMAGED';
  suggested_status: 'IN_STOCK' | 'IN_USE' | 'IN_REPAIR';
  valid: boolean;
} {
  const clean = raw.trim().toUpperCase().replace(/[\s_-]+/g, '');
  if (!clean || clean === 'WORKING' || clean === 'GOOD' || clean === 'EXCELLENT' || clean === 'ACTIVE') {
    return { working_status: 'WORKING', condition_code: 'GOOD', suggested_status: 'IN_STOCK', valid: true };
  }
  if (clean === 'PARTIALLYWORKING' || clean === 'PARTIAL' || clean === 'FAIR') {
    return { working_status: 'PARTIALLY_WORKING', condition_code: 'FAIR', suggested_status: 'IN_STOCK', valid: true };
  }
  if (clean === 'NOTWORKING' || clean === 'BROKEN' || clean === 'DAMAGED' || clean === 'POOR' || clean === 'FAULTY') {
    return { working_status: 'NOT_WORKING', condition_code: 'POOR', suggested_status: 'IN_REPAIR', valid: true };
  }
  return { working_status: 'WORKING', condition_code: 'GOOD', suggested_status: 'IN_STOCK', valid: false };
}

export function normalizeAcquisitionType(raw: string): {
  capitalization_type: 'CAPITALIZED' | 'EXPENSED';
  ownership_type: 'OWNED' | 'LEASED' | 'RENTED';
} {
  const clean = raw.trim().toUpperCase().replace(/[\s_-]+/g, '');
  if (clean === 'EXPENSED' || clean === 'OPEX' || clean === 'REVENUE') {
    return { capitalization_type: 'EXPENSED', ownership_type: 'OWNED' };
  }
  if (clean === 'LEASED' || clean === 'LEASE' || clean === 'LEASEIN' || clean === 'FINANCELEASE') {
    return { capitalization_type: 'CAPITALIZED', ownership_type: 'LEASED' };
  }
  if (clean === 'OPERATIONALLEASE' || clean === 'OPERATINGLEASE' || clean === 'RENTED' || clean === 'LEASEOUT') {
    return { capitalization_type: 'CAPITALIZED', ownership_type: 'RENTED' };
  }
  return { capitalization_type: 'CAPITALIZED', ownership_type: 'OWNED' };
}

export function normalizeBarcodeOption(raw: string, hasTag: boolean, hasCustNo: boolean): 'ASSET_CODE' | 'CUSTOMER_ASSET_NO' | 'MANUAL' {
  const clean = raw.trim().toUpperCase().replace(/[\s_-]+/g, '');
  if (clean === 'CUSTOMERASSETNO' || clean === 'CUSTOMERASSETNUMBER' || clean === 'CUSTOMER') {
    return 'CUSTOMER_ASSET_NO';
  }
  if (clean === 'MANUAL' || clean === 'OTHER' || clean === 'CUSTOM') {
    return 'MANUAL';
  }
  if (clean === 'ASSETCODE' || clean === 'ASSETNUMBER' || clean === 'AUTO') {
    return 'ASSET_CODE';
  }
  if (hasTag) return 'MANUAL';
  if (hasCustNo) return 'CUSTOMER_ASSET_NO';
  return 'ASSET_CODE';
}

export interface EvaluatedImportRow {
  rowNumber: number;
  status: 'VALID_NEW' | 'DUPLICATE' | 'ERROR';
  reason: string;
  field: string;
  errors: { field: string; message: string }[];
  data: Record<string, any>;
  resolved?: {
    name: string;
    description: string | null;
    assetNumber: string | null;
    assetTag: string | null;
    customerAssetNumber: string | null;
    barcodeOption: 'ASSET_CODE' | 'CUSTOMER_ASSET_NO' | 'MANUAL';
    serialNumber: string | null;
    manufacturer: string | null;
    model: string | null;
    hostname: string | null;
    assetDomain: 'ITAM' | 'EAM';
    categoryId: number;
    categoryName: string;
    assetClassId: number | null;
    siteId: number;
    siteName: string;
    departmentId: number | null;
    assignedEmployeeId: number | null;
    acquisitionVendorId: number | null;
    poNumber: string | null;
    poDate: string | null;
    receivedDate: string | null;
    invoiceNumber: string | null;
    invoiceDate: string | null;
    acquisitionDate: string;
    inServiceDate: string;
    capitalizationDate: string;
    acquisitionCost: number;
    residualValue: number;
    usefulLifeMonths: number;
    bookMethod: 'SLM' | 'WDV';
    depreciationStartConvention: 'NEXT_MONTH' | 'FULL_MONTH' | 'HALF_MONTH' | 'DAILY_PRORATA' | 'PUT_TO_USE';
    isDepApplicable: boolean;
    openingAccumulatedDepreciation: number;
    openingBalanceAsOf: string | null;
    expectedLifeEndDate: string;
    taxOpeningWdv: number | null;
    capitalizationType: 'CAPITALIZED' | 'EXPENSED';
    ownershipType: 'OWNED' | 'LEASED' | 'RENTED';
    workingStatus: 'WORKING' | 'PARTIALLY_WORKING' | 'NOT_WORKING';
    conditionCode: 'EXCELLENT' | 'GOOD' | 'FAIR' | 'POOR' | 'DAMAGED';
    assetStatus: 'IN_STOCK' | 'IN_USE' | 'IN_REPAIR';
    warrantyEndDate: string | null;
    amcEndDate: string | null;
    locationText: string | null;
    mainLocationId: number | null;
    subLocationId: number | null;
    physicalLocationId: number | null;
    locationId: number | null;
    costCenterId: number | null;
    glAccountId: number | null;
    mainLocationName?: string | null;
    subLocationName?: string | null;
    physicalLocationName?: string | null;
    costCenterText?: string | null;
    glAccountText?: string | null;
    trackingMode: 'INDIVIDUAL' | 'BULK';
    quantity: number;
    capacityValue: string | null;
    capacityUnit: string | null;
    yearOfManufacture: number | null;
    notes: string | null;
  };
}

export interface EvaluateImportOptions {
  autoCreateLocations?: boolean;
  assetDomain?: 'ITAM' | 'EAM';
}

export async function evaluateAssetImportRows(
  targetCompanyId: number,
  rawRows: Record<string, any>[],
  dbCtx?: ITransactionContext | IDatabaseProvider,
  options: EvaluateImportOptions = {}
) {
  const activeDb = dbCtx ?? getActiveDb();
  const categories = await activeDb.queryAll<any>('SELECT id, parent_category_id, code, name FROM asset_categories WHERE is_active = 1');
  const classes = await activeDb.queryAll<any>('SELECT id, code, name FROM asset_classes WHERE is_active = 1');
  const mappings = await activeDb.queryAll<any>('SELECT category_id, asset_class_id, is_default FROM category_accounting_class_mappings');
  const sites = await activeDb.queryAll<any>('SELECT id, code, name FROM sites WHERE company_id = ? AND is_active = 1', [targetCompanyId]);
  const depts = await activeDb.queryAll<any>('SELECT id, code, name FROM departments WHERE company_id = ? AND is_active = 1', [targetCompanyId]);
  const employees = await activeDb.queryAll<any>('SELECT id, employee_number, first_name, last_name, display_name, email FROM employees WHERE company_id = ?', [targetCompanyId]);
  const vendors = await activeDb.queryAll<any>('SELECT id, vendor_code, name, legal_name FROM vendors WHERE is_active = 1');

  // Wave 6A / 6H normalized enterprise masters (safe lookup)
  const locations = await activeDb
    .queryAll<any>(
      'SELECT id, site_id, parent_location_id, location_type, code, name FROM locations WHERE company_id = ? AND is_active = 1',
      [targetCompanyId]
    )
    .catch(() => [] as any[]);
  const costCenters = await activeDb
    .queryAll<any>(
      'SELECT id, code, name FROM cost_centers WHERE company_id = ? AND is_active = 1',
      [targetCompanyId]
    )
    .catch(() => [] as any[]);
  const glAccounts = await activeDb
    .queryAll<any>(
      'SELECT id, account_code, account_name, is_postable FROM gl_accounts WHERE company_id = ? AND is_active = 1',
      [targetCompanyId]
    )
    .catch(() => [] as any[]);

  const existingAssets = await activeDb.queryAll<any>(
    `SELECT id, asset_number, asset_tag, customer_asset_number, serial_number, manufacturer, name
     FROM assets
     WHERE company_id = ?`,
    [targetCompanyId]
  );

  const existingNumbers = new Map<string, any>();
  const existingTags = new Map<string, any>();
  const existingCustomerNos = new Map<string, any>();
  const existingSerials = new Map<string, any>();

  for (const a of existingAssets) {
    if (a.asset_number) existingNumbers.set(String(a.asset_number).trim().toUpperCase(), a);
    if (a.asset_tag) existingTags.set(String(a.asset_tag).trim().toUpperCase(), a);
    if (a.customer_asset_number) existingCustomerNos.set(String(a.customer_asset_number).trim().toUpperCase(), a);
    if (a.serial_number && a.manufacturer) {
      existingSerials.set(`${String(a.manufacturer).trim().toUpperCase()}:::${String(a.serial_number).trim().toUpperCase()}`, a);
    }
  }

  const fileNumbers = new Set<string>();
  const fileTags = new Set<string>();
  const fileCustomerNos = new Set<string>();
  const fileSerials = new Set<string>();

  const evaluatedRows: EvaluatedImportRow[] = [];
  let validNewCount = 0;
  let duplicateCount = 0;
  let errorCount = 0;

  const currentYear = new Date().getFullYear();

  rawRows.forEach((row, idx) => {
    const rowNumber = idx + 1;
    const errors: { field: string; message: string }[] = [];

    const name = pickField(row, ['AssetName', 'Asset Name', 'name', 'Title']).value;
    const description = pickField(row, ['Description', 'desc']).value || null;
    const assetNumber = pickField(row, ['AssetNumber', 'Asset Number', 'asset_number']).value || null;
    const barcodeNo = pickField(row, ['BarcodeNo', 'Barcode No', 'asset_tag', 'AssetTag', 'Asset Tag', 'Tag']).value || null;
    const custAssetNo = pickField(row, ['CustomerAssetNo', 'Customer Asset No', 'customer_asset_number']).value || null;
    const barcodeOptionRaw = pickField(row, ['BarcodeOption', 'Barcode Option', 'barcode_option']).value;
    const serialNumber = pickField(row, ['SerialNumber', 'Serial Number', 'serial_number', 'SN']).value || null;
    const manufacturer = pickField(row, ['Manufacturer', 'manufacturer', 'Make', 'Mfg']).value || null;
    const model = pickField(row, ['ModelNumber', 'Model Number', 'Model', 'model']).value || null;
    const hostname = pickField(row, ['Hostname', 'hostname']).value || null;

    const l1CatVal = pickField(row, ['Level1Category', 'Level 1 Category', 'Category', 'category_code', 'CategoryCode']).value;
    const l2CatVal = pickField(row, ['Level2Category', 'Level 2 Category', 'SubCategory', 'Sub Category']).value;
    const classVal = pickField(row, ['AssetClass', 'class_code', 'Class']).value;
    const rowDomainRaw = pickField(row, ['AssetDomain', 'Asset Domain', 'asset_domain', 'Domain']).value;

    const siteVal = pickField(row, ['Branch', 'Site', 'site_code', 'SiteCode', 'BranchName']).value;
    const mainLoc = pickField(row, ['Main Location', 'MainLocation']).value;
    const subLoc = pickField(row, ['Sub Location', 'SubLocation']).value;
    const phyLoc = pickField(row, ['Phy Location', 'PhyLocation', 'location_text', 'LocationText', 'Location']).value;
    const combinedLocation = [mainLoc, subLoc, phyLoc].filter(Boolean).join(' > ') || null;

    const deptVal = pickField(row, ['DepartmentName', 'Department Name', 'Department', 'department_code', 'Dept']).value;
    const costCenterNote = pickField(row, ['Cost CenterName', 'CostCenterName', 'CostCenter', 'Cost Center', 'cost_center_code']).value;
    const glAccountVal = pickField(row, ['GL Account', 'GLAccount', 'gl_account_code', 'GLCode']).value;
    const sellerVal = pickField(row, ['Seller', 'Vendor', 'vendor_code', 'VendorCode', 'Supplier']).value;
    const poNumber = pickField(row, ['PONumber', 'PO Number', 'purchase_order_number', 'PO']).value || null;
    const poDateRaw = pickField(row, ['PODate', 'PO Date', 'po_date']).value;
    const receivedDateRaw = pickField(row, ['ReceivedDate', 'Received Date', 'received_date']).value;
    const billNo = pickField(row, ['BillNo', 'Bill No', 'InvoiceNo', 'invoice_number']).value || null;
    const billDateRaw = pickField(row, ['BillDate', 'Bill Date', 'InvoiceDate', 'invoice_date']).value;

    const priceField = pickField(row, ['PurchasedPrice', 'Purchased Price', 'AcquisitionCost', 'acquisition_cost', 'Cost', 'Price']);
    const purchasedDateRaw = pickField(row, ['PurchasedDate', 'Purchased Date', 'acquisition_date', 'AcqDate', 'Date']).value;
    const capDateRaw = pickField(row, ['CapitalizationDate', 'Capitalization Date', 'capitalization_date']).value;
    const putToUseRaw = pickField(row, ['DatePutToUse', 'Date Put To Use', 'in_service_date']).value;
    const warrantyRaw = pickField(row, ['WarrantyDate', 'Warranty Date', 'warranty_end_date']).value;
    const amcRaw = pickField(row, ['AMCDate', 'amc_end_date', 'AMC End Date']).value;

    const salvageRaw = pickField(row, ['SalvageValue', 'Salvage Value', 'residual_value', 'Residual']).value;
    const lifeField = pickField(row, ['LifeSpan', 'Life Span', 'useful_life_months', 'LifeMonths', 'UsefulLife']);
    const methodRaw = pickField(row, ['BookMethod', 'book_method', 'Method']).value;
    const isDepRaw = pickField(row, ['IsDepApplicable', 'Is Dep Applicable', 'is_dep_applicable', 'DepApplicable']).value;
    const openingAccDepRaw = pickField(row, ['AccumulatedDepreciation', 'Accumulated Depreciation', 'opening_accumulated_depreciation', 'OpeningAccumulatedDepreciation', 'AccDep']).value;
    const openingBalAsOfRaw = pickField(row, ['OpeningBalanceAsOf', 'Opening Balance As Of', 'OpeningBalanceDate', 'opening_balance_as_of']).value;
    const expectedLifeEndRaw = pickField(row, ['Expected life end date', 'ExpectedLifeEndDate', 'expected_life_end_date']).value;
    const taxOpeningWdvRaw = pickField(row, ['TaxOpeningWDV', 'Tax Opening WDV', 'tax_opening_wdv', 'OpeningTaxWDV']).value;
    const depConventionRaw = pickField(row, ['DepreciationStartConvention', 'DepStartConvention', 'depreciation_start_convention']).value;

    const workingStatusRaw = pickField(row, ['WorkingStatus', 'Working Status', 'working_status', 'Condition']).value;
    const acqTypeRaw = pickField(row, ['AcquisitionType', 'Acquisition Type', 'capitalization_type']).value;

    const qtyRaw = pickField(row, ['Quantity', 'quantity', 'Qty']).value;
    const capacityRaw = pickField(row, ['Capacity', 'capacity', 'capacity_value']).value;
    const yomRaw = pickField(row, ['YearOfManufacture', 'Year Of Manufacture', 'year_of_manufacture']).value;
    const proposalNo = pickField(row, ['ProposalNumber', 'Proposal Number']).value;

    const empIdVal = pickField(row, ['EmployeeId', 'Employee Id', 'employee_number', 'Custodian']).value;
    const empEmailVal = pickField(row, ['Email', 'EmployeeEmail']).value;
    const empFirstVal = pickField(row, ['FirstName', 'First Name']).value;
    const empLastVal = pickField(row, ['LastName', 'Last Name']).value;

    // 1. Mandatory fields
    if (!name) {
      errors.push({ field: 'AssetName', message: 'Missing AssetName' });
    }

    const costNum = priceField.value ? Number(String(priceField.value).replace(/,/g, '')) : 0;
    if (priceField.value === '' || isNaN(costNum) || costNum < 0) {
      errors.push({ field: 'PurchasedPrice', message: `Invalid PurchasedPrice '${priceField.value || ''}'` });
    }

    // 2. Category resolution (Level 1 -> Level 2)
    let resolvedCat: any = null;
    if (!l1CatVal) {
      if (categories.length > 0) {
        resolvedCat = categories[0];
      } else {
        errors.push({ field: 'Level1Category', message: 'Missing Level1Category' });
      }
    } else {
      const s1 = l1CatVal.toLowerCase();
      const l1Match = categories.find(
        (c) => (c.code.toLowerCase() === s1 || c.name.toLowerCase() === s1) && !c.parent_category_id
      ) || categories.find((c) => c.code.toLowerCase() === s1 || c.name.toLowerCase() === s1);
      if (!l1Match) {
        errors.push({ field: 'Level1Category', message: `Unknown Level1Category '${l1CatVal}'` });
      } else if (l2CatVal) {
        const s2 = l2CatVal.toLowerCase();
        const l2Match = categories.find(
          (c) => c.parent_category_id === l1Match.id && (c.code.toLowerCase() === s2 || c.name.toLowerCase() === s2)
        );
        if (!l2Match) {
          errors.push({
            field: 'Level2Category',
            message: `Level2Category '${l2CatVal}' does not belong to '${l1Match.name}'`,
          });
        } else {
          resolvedCat = l2Match;
        }
      } else {
        resolvedCat = l1Match;
      }
    }

    // 3. Site / Branch resolution
    let resolvedSite: any = null;
    if (!siteVal) {
      if (sites.length > 0) {
        resolvedSite = sites[0];
      } else {
        errors.push({ field: 'Branch', message: 'No active site/branch configured for company' });
      }
    } else {
      const ss = siteVal.toLowerCase();
      resolvedSite = sites.find((x) => x.code.toLowerCase() === ss || x.name.toLowerCase() === ss);
      if (!resolvedSite) {
        errors.push({ field: 'Branch', message: `Unknown Branch/Site '${siteVal}' for target company` });
      }
    }

    // 4. Department & Seller & Employee resolution
    let resolvedDeptId: number | null = null;
    if (deptVal) {
      const sd = deptVal.toLowerCase();
      const dMatch = depts.find((d) => d.code.toLowerCase() === sd || d.name.toLowerCase() === sd);
      if (!dMatch) {
        errors.push({ field: 'DepartmentName', message: `Unknown Department '${deptVal}' for target company` });
      } else {
        resolvedDeptId = dMatch.id;
      }
    }

    let resolvedVendorId: number | null = null;
    if (sellerVal) {
      const sv = sellerVal.toLowerCase();
      const vMatch = vendors.find(
        (v) =>
          v.vendor_code.toLowerCase() === sv ||
          v.name.toLowerCase() === sv ||
          (v.legal_name && v.legal_name.toLowerCase() === sv)
      );
      if (!vMatch) {
        errors.push({ field: 'Seller', message: `Unknown Vendor/Seller '${sellerVal}'` });
      } else {
        resolvedVendorId = vMatch.id;
      }
    }

    let resolvedEmployeeId: number | null = null;
    if (empIdVal || empEmailVal || empFirstVal) {
      const empMatch = employees.find((e) => {
        if (empIdVal && e.employee_number.toLowerCase() === empIdVal.toLowerCase()) return true;
        if (empEmailVal && e.email && e.email.toLowerCase() === empEmailVal.toLowerCase()) return true;
        if (empFirstVal) {
          const full = `${empFirstVal} ${empLastVal}`.trim().toLowerCase();
          if (e.display_name.toLowerCase() === full) return true;
        }
        return false;
      });
      if (!empMatch) {
        errors.push({
          field: 'EmployeeId',
          message: `Employee '${empIdVal || empEmailVal || `${empFirstVal} ${empLastVal}`.trim()}' not found in target company`,
        });
      } else {
        resolvedEmployeeId = empMatch.id;
      }
    }

    // 5. Dates & numeric validation
    const todayIso = new Date().toISOString().split('T')[0];
    const acqDate = normalizeSpreadsheetDate(purchasedDateRaw) || (purchasedDateRaw ? null : todayIso);
    if (!acqDate) {
      errors.push({ field: 'PurchasedDate', message: `Invalid PurchasedDate '${purchasedDateRaw}'` });
    }
    const capDate = capDateRaw ? normalizeSpreadsheetDate(capDateRaw) : acqDate;
    if (capDateRaw && !capDate) {
      errors.push({ field: 'CapitalizationDate', message: `Invalid CapitalizationDate '${capDateRaw}'` });
    }
    const inServiceDate = putToUseRaw ? normalizeSpreadsheetDate(putToUseRaw) : capDate;
    if (putToUseRaw && !inServiceDate) {
      errors.push({ field: 'DatePutToUse', message: `Invalid DatePutToUse '${putToUseRaw}'` });
    }
    const poDate = poDateRaw ? normalizeSpreadsheetDate(poDateRaw) : null;
    if (poDateRaw && !poDate) {
      errors.push({ field: 'PODate', message: `Invalid PODate '${poDateRaw}'` });
    }
    const receivedDate = receivedDateRaw ? normalizeSpreadsheetDate(receivedDateRaw) : null;
    if (receivedDateRaw && !receivedDate) {
      errors.push({ field: 'ReceivedDate', message: `Invalid ReceivedDate '${receivedDateRaw}'` });
    }
    const billDate = billDateRaw ? normalizeSpreadsheetDate(billDateRaw) : null;
    if (billDateRaw && !billDate) {
      errors.push({ field: 'BillDate', message: `Invalid BillDate '${billDateRaw}'` });
    }
    const warrantyEndDate = warrantyRaw ? normalizeSpreadsheetDate(warrantyRaw) : null;
    if (warrantyRaw && !warrantyEndDate) {
      errors.push({ field: 'WarrantyDate', message: `Invalid WarrantyDate '${warrantyRaw}'` });
    }
    const amcEndDate = amcRaw ? normalizeSpreadsheetDate(amcRaw) : null;
    if (amcRaw && !amcEndDate) {
      errors.push({ field: 'AMCDate', message: `Invalid AMCDate '${amcRaw}'` });
    }

    const wsNorm = normalizeWorkingStatus(workingStatusRaw);
    if (workingStatusRaw && !wsNorm.valid) {
      errors.push({
        field: 'WorkingStatus',
        message: `Invalid WorkingStatus '${workingStatusRaw}' (expected Working, Partially Working, or Not Working)`,
      });
    }

    const qtyNum = qtyRaw ? Number(qtyRaw) : 1;
    if (isNaN(qtyNum) || !Number.isInteger(qtyNum) || qtyNum < 1) {
      errors.push({ field: 'Quantity', message: `Invalid Quantity '${qtyRaw}'` });
    } else if (qtyNum > 1 && serialNumber) {
      errors.push({ field: 'Quantity', message: 'Quantity > 1 is not permitted when a SerialNumber is specified' });
    }

    let yomNum: number | null = null;
    if (yomRaw) {
      yomNum = Number(yomRaw);
      if (!Number.isInteger(yomNum) || yomNum < 1950 || yomNum > currentYear + 1) {
        errors.push({ field: 'YearOfManufacture', message: `Invalid YearOfManufacture '${yomRaw}'` });
      }
    }

    // Parse LifeSpan (months; if header doesn't contain 'month' and value <= 15, convert years -> months)
    let lifeMonths = 36;
    if (lifeField.value) {
      const parsedLife = Number(lifeField.value);
      if (isNaN(parsedLife) || parsedLife <= 0) {
        errors.push({ field: 'LifeSpan', message: `Invalid LifeSpan '${lifeField.value}'` });
      } else if (!lifeField.matchedKey.toLowerCase().includes('month') && parsedLife <= 15) {
        lifeMonths = Math.round(parsedLife * 12);
      } else {
        lifeMonths = Math.round(parsedLife);
      }
    }

    const salvageNum = salvageRaw ? Number(String(salvageRaw).replace(/,/g, '')) : Math.round(costNum * 0.05);
    if (isNaN(salvageNum) || salvageNum < 0) {
      errors.push({ field: 'SalvageValue', message: `Invalid SalvageValue '${salvageRaw}'` });
    }

    const acqNormPreview = normalizeAcquisitionType(acqTypeRaw);
    let isDepApplicable = acqNormPreview.capitalization_type !== 'EXPENSED';
    if (isDepRaw) {
      const cleanDep = isDepRaw.trim().toUpperCase();
      if (['NO', 'N', '0', 'FALSE', 'DISABLED'].includes(cleanDep)) {
        isDepApplicable = false;
      } else if (['YES', 'Y', '1', 'TRUE', 'ENABLED'].includes(cleanDep)) {
        isDepApplicable = acqNormPreview.capitalization_type !== 'EXPENSED';
      } else {
        errors.push({ field: 'IsDepApplicable', message: `Invalid IsDepApplicable '${isDepRaw}' (use Yes or No)` });
      }
    }

    const depreciableBase = Math.max(0, costNum - (isNaN(salvageNum) ? 0 : salvageNum));
    const openingAccDepNum = openingAccDepRaw ? Number(String(openingAccDepRaw).replace(/,/g, '')) : 0;
    if (openingAccDepRaw && (isNaN(openingAccDepNum) || openingAccDepNum < 0)) {
      errors.push({ field: 'AccumulatedDepreciation', message: `Invalid AccumulatedDepreciation '${openingAccDepRaw}'` });
    } else if (openingAccDepNum > depreciableBase + 0.01) {
      errors.push({
        field: 'AccumulatedDepreciation',
        message: `AccumulatedDepreciation (${openingAccDepNum}) exceeds depreciable amount (${depreciableBase.toFixed(2)})`,
      });
    }

    let openingBalanceAsOf: string | null = openingBalAsOfRaw ? normalizeSpreadsheetDate(openingBalAsOfRaw) : null;
    if (openingBalAsOfRaw && !openingBalanceAsOf) {
      errors.push({ field: 'OpeningBalanceAsOf', message: `Invalid OpeningBalanceAsOf '${openingBalAsOfRaw}'` });
    }
    if (openingAccDepNum > 0 && !openingBalanceAsOf) {
      const todayParts = todayIso.split('-').map(Number);
      const fyCutoffYear = todayParts[1] >= 4 ? todayParts[0] : todayParts[0] - 1;
      const lastFyEnd = `${fyCutoffYear}-03-31`;
      if ((inServiceDate || capDate || acqDate || '') <= lastFyEnd) {
        openingBalanceAsOf = lastFyEnd;
      } else {
        const prevMonthEnd = new Date(Date.UTC(todayParts[0], todayParts[1] - 1, 0)).toISOString().split('T')[0];
        openingBalanceAsOf = prevMonthEnd;
      }
    }

    let expectedLifeEndDate = expectedLifeEndRaw ? normalizeSpreadsheetDate(expectedLifeEndRaw) : null;
    if (expectedLifeEndRaw && !expectedLifeEndDate) {
      errors.push({ field: 'Expected life end date', message: `Invalid Expected life end date '${expectedLifeEndRaw}'` });
    }
    if (!expectedLifeEndDate) {
      expectedLifeEndDate = calculateExpectedLifeEndDate(inServiceDate || capDate || acqDate || todayIso, lifeMonths);
    }

    let taxOpeningWdvNum: number | null = null;
    if (taxOpeningWdvRaw) {
      const parsedTax = Number(String(taxOpeningWdvRaw).replace(/,/g, ''));
      if (isNaN(parsedTax) || parsedTax < 0) {
        errors.push({ field: 'TaxOpeningWDV', message: `Invalid TaxOpeningWDV '${taxOpeningWdvRaw}'` });
      } else {
        taxOpeningWdvNum = parsedTax;
      }
    }

    const validConventions = ['NEXT_MONTH', 'FULL_MONTH', 'HALF_MONTH', 'DAILY_PRORATA', 'PUT_TO_USE'] as const;
    const convClean = depConventionRaw.trim().toUpperCase();
    const depConvention: (typeof validConventions)[number] = (validConventions as readonly string[]).includes(convClean)
      ? (convClean as any)
      : putToUseRaw
      ? 'PUT_TO_USE'
      : 'NEXT_MONTH';

    // Parse Capacity value + unit (e.g. "16 GB" or "250 kVA")
    let capacityValue: string | null = null;
    let capacityUnit: string | null = null;
    if (capacityRaw) {
      const capMatch = capacityRaw.match(/^([\d.,]+)\s*(.*)$/);
      if (capMatch) {
        capacityValue = capMatch[1];
        capacityUnit = capMatch[2]?.trim() || null;
      } else {
        capacityValue = capacityRaw;
      }
    }

    // 5b. Wave 6H — Stage-2 Field Resolution & Validation (All 18 Backlog Fields Supported)
    const barcodeOpt = normalizeBarcodeOption(barcodeOptionRaw, Boolean(barcodeNo), Boolean(custAssetNo));
    if (barcodeOpt === 'CUSTOMER_ASSET_NO' && !custAssetNo) {
      errors.push({
        field: 'BarcodeOption',
        message: "BarcodeOption 'CUSTOMER_ASSET_NO' requires a non-empty CustomerAssetNo value",
      });
    }
    if (poDate && receivedDate && poDate > receivedDate) {
      errors.push({
        field: 'PODate',
        message: `PODate (${poDate}) cannot be later than ReceivedDate (${receivedDate})`,
      });
    }
    if (poDate && acqDate && !receivedDate && poDate > acqDate) {
      errors.push({
        field: 'PODate',
        message: `PODate (${poDate}) cannot be later than PurchasedDate (${acqDate})`,
      });
    }

    // Structured Location Hierarchy (MainLocation -> SubLocation -> PhyLocation) scoped to (company, site)
    let resolvedMainLocId: number | null = null;
    let resolvedSubLocId: number | null = null;
    let resolvedPhyLocId: number | null = null;
    let resolvedLeafLocationId: number | null = null;

    if (resolvedSite && (mainLoc || subLoc || phyLoc)) {
      const siteLocs = locations.filter((l) => Number(l.site_id) === Number(resolvedSite.id));
      const findLoc = (val: string, parentId: number | null) => {
        const needle = val.trim().toLowerCase();
        return (
          siteLocs.find(
            (l) =>
              (parentId === null ? true : Number(l.parent_location_id) === parentId) &&
              (String(l.code || '').toLowerCase() === needle || String(l.name || '').toLowerCase() === needle)
          ) ||
          siteLocs.find(
            (l) => String(l.code || '').toLowerCase() === needle || String(l.name || '').toLowerCase() === needle
          )
        );
      };

      if (mainLoc) {
        const mMatch = findLoc(mainLoc, null);
        if (mMatch) {
          resolvedMainLocId = Number(mMatch.id);
          resolvedLeafLocationId = resolvedMainLocId;
        } else if (!options.autoCreateLocations) {
          errors.push({
            field: 'MainLocation',
            message: `Unknown MainLocation '${mainLoc}' in site '${resolvedSite.name}' (enable auto-create locations or pre-create in Enterprise Masters)`,
          });
        }
      }
      if (subLoc) {
        const sMatch = findLoc(subLoc, resolvedMainLocId);
        if (sMatch) {
          resolvedSubLocId = Number(sMatch.id);
          resolvedLeafLocationId = resolvedSubLocId;
        } else if (!options.autoCreateLocations) {
          errors.push({
            field: 'SubLocation',
            message: `Unknown SubLocation '${subLoc}' in site '${resolvedSite.name}'`,
          });
        }
      }
      if (phyLoc) {
        const pMatch = findLoc(phyLoc, resolvedSubLocId ?? resolvedMainLocId);
        if (pMatch) {
          resolvedPhyLocId = Number(pMatch.id);
          resolvedLeafLocationId = resolvedPhyLocId;
        } else if (!options.autoCreateLocations && (mainLoc || subLoc)) {
          errors.push({
            field: 'PhyLocation',
            message: `Unknown PhyLocation '${phyLoc}' in site '${resolvedSite.name}'`,
          });
        }
      }
    }

    // CostCenter resolution against company-scoped cost_centers master
    let resolvedCostCenterId: number | null = null;
    if (costCenterNote) {
      const needle = costCenterNote.toLowerCase();
      const ccMatch = costCenters.find(
        (cc) => String(cc.code || '').toLowerCase() === needle || String(cc.name || '').toLowerCase() === needle
      );
      if (!ccMatch) {
        errors.push({
          field: 'CostCenter',
          message: `Unknown CostCenter '${costCenterNote}' for target company`,
        });
      } else {
        resolvedCostCenterId = Number(ccMatch.id);
      }
    }

    // GLAccount resolution against company-scoped postable gl_accounts master
    let resolvedGlAccountId: number | null = null;
    if (glAccountVal) {
      const needle = glAccountVal.toLowerCase();
      const glMatch = glAccounts.find(
        (g) => String(g.account_code || '').toLowerCase() === needle || String(g.account_name || '').toLowerCase() === needle
      );
      if (!glMatch) {
        errors.push({
          field: 'GLAccount',
          message: `Unknown GLAccount '${glAccountVal}' for target company`,
        });
      } else if (Number(glMatch.is_postable) === 0) {
        errors.push({
          field: 'GLAccount',
          message: `GLAccount '${glAccountVal}' is a non-postable summary account`,
        });
      } else {
        resolvedGlAccountId = Number(glMatch.id);
      }
    }

    // 6. Duplicate detection (DB + intra-file, including CustomerAssetNo and derived Barcode tag)
    const derivedFinalTag =
      barcodeOpt === 'CUSTOMER_ASSET_NO' ? custAssetNo : barcodeNo || null;
    const normNum = assetNumber ? assetNumber.toUpperCase() : '';
    const normTag = derivedFinalTag ? derivedFinalTag.toUpperCase() : '';
    const normCustNo = custAssetNo ? custAssetNo.toUpperCase() : '';
    const normSerialKey = serialNumber && manufacturer ? `${manufacturer.toUpperCase()}:::${serialNumber.toUpperCase()}` : '';

    let isDuplicate = false;
    let dupReason = '';
    let dupField = '';

    if (normNum && existingNumbers.has(normNum)) {
      isDuplicate = true;
      dupField = 'AssetNumber';
      dupReason = `Asset Number '${assetNumber}' already exists (${existingNumbers.get(normNum).name})`;
    } else if (normCustNo && existingCustomerNos.has(normCustNo)) {
      isDuplicate = true;
      dupField = 'CustomerAssetNo';
      dupReason = `CustomerAssetNo '${custAssetNo}' already exists on '${existingCustomerNos.get(normCustNo).asset_number}'`;
    } else if (normTag && existingTags.has(normTag)) {
      isDuplicate = true;
      dupField = 'BarcodeNo';
      dupReason = `Barcode / Asset Tag '${derivedFinalTag}' already exists on '${existingTags.get(normTag).asset_number}'`;
    } else if (normSerialKey && existingSerials.has(normSerialKey)) {
      isDuplicate = true;
      dupField = 'SerialNumber';
      dupReason = `Serial '${serialNumber}' (${manufacturer}) already exists on '${existingSerials.get(normSerialKey).asset_number}'`;
    } else if (normNum && fileNumbers.has(normNum)) {
      isDuplicate = true;
      dupField = 'AssetNumber';
      dupReason = `Duplicate Asset Number '${assetNumber}' within uploaded file`;
    } else if (normCustNo && fileCustomerNos.has(normCustNo)) {
      isDuplicate = true;
      dupField = 'CustomerAssetNo';
      dupReason = `Duplicate CustomerAssetNo '${custAssetNo}' within uploaded file`;
    } else if (normTag && fileTags.has(normTag)) {
      isDuplicate = true;
      dupField = 'BarcodeNo';
      dupReason = `Duplicate BarcodeNo '${derivedFinalTag}' within uploaded file`;
    } else if (normSerialKey && fileSerials.has(normSerialKey)) {
      isDuplicate = true;
      dupField = 'SerialNumber';
      dupReason = `Duplicate SerialNumber '${serialNumber}' (${manufacturer}) within uploaded file`;
    }

    if (normNum) fileNumbers.add(normNum);
    if (normCustNo) fileCustomerNos.add(normCustNo);
    if (normTag) fileTags.add(normTag);
    if (normSerialKey) fileSerials.add(normSerialKey);

    const explicitRowDom = rowDomainRaw ? rowDomainRaw.trim().toUpperCase() : '';
    const resolvedDomain: 'ITAM' | 'EAM' =
      options.assetDomain === 'ITAM' || options.assetDomain === 'EAM'
        ? options.assetDomain
        : explicitRowDom === 'EAM'
        ? 'EAM'
        : explicitRowDom === 'ITAM'
        ? 'ITAM'
        : resolvedCat && classifyCategoryDomain(resolvedCat) === 'EAM'
        ? 'EAM'
        : 'ITAM';

    if (explicitRowDom && (explicitRowDom === 'ITAM' || explicitRowDom === 'EAM') && options.assetDomain && explicitRowDom !== options.assetDomain) {
      errors.push({
        field: 'AssetDomain',
        message: `Row specifies domain '${explicitRowDom}' which conflicts with active ${options.assetDomain} import scope`,
      });
    }
    if (resolvedCat && !isCategoryAllowedInDomain(resolvedCat, resolvedDomain)) {
      errors.push({
        field: 'Level1Category',
        message: `Category '${resolvedCat.name}' belongs to ${classifyCategoryDomain(resolvedCat)} and is not permitted in ${resolvedDomain} import`,
      });
    }

    if (errors.length > 0) {
      errorCount++;
      evaluatedRows.push({
        rowNumber,
        status: 'ERROR',
        reason: errors.map((e) => e.message).join('; '),
        field: errors[0].field,
        errors,
        data: row,
      });
      return;
    }

    if (isDuplicate) {
      duplicateCount++;
      evaluatedRows.push({
        rowNumber,
        status: 'DUPLICATE',
        reason: dupReason,
        field: dupField,
        errors: [{ field: dupField, message: dupReason }],
        data: row,
      });
      return;
    }

    // Class resolution: explicit class -> default mapping for category
    let resolvedClassId: number | null = null;
    if (classVal) {
      const sc = classVal.toLowerCase();
      const cMatch = classes.find((c) => c.code.toLowerCase() === sc || c.name.toLowerCase() === sc);
      resolvedClassId = cMatch?.id || null;
    }
    if (!resolvedClassId && resolvedCat) {
      const mapMatch = mappings.find((m) => m.category_id === resolvedCat.id && m.is_default === 1);
      resolvedClassId = mapMatch?.asset_class_id || null;
    }

    const acqNorm = normalizeAcquisitionType(acqTypeRaw);
    const assetStatus: 'IN_STOCK' | 'IN_USE' | 'IN_REPAIR' =
      wsNorm.working_status === 'NOT_WORKING'
        ? 'IN_REPAIR'
        : resolvedEmployeeId
        ? 'IN_USE'
        : 'IN_STOCK';

    const notesParts: string[] = [];
    if (proposalNo) notesParts.push(`Proposal: ${proposalNo}`);
    const extraNotes = notesParts.length > 0 ? notesParts.join(' | ') : null;

    validNewCount++;
    evaluatedRows.push({
      rowNumber,
      status: 'VALID_NEW',
      reason: 'Ready for registration',
      field: '',
      errors: [],
      data: row,
      resolved: {
        name,
        description,
        assetNumber,
        assetTag: derivedFinalTag,
        customerAssetNumber: custAssetNo,
        barcodeOption: barcodeOpt,
        serialNumber,
        manufacturer,
        model,
        hostname,
        assetDomain: resolvedDomain,
        categoryId: resolvedCat.id,
        categoryName: resolvedCat.name,
        assetClassId: resolvedClassId,
        siteId: resolvedSite.id,
        siteName: resolvedSite.name,
        departmentId: resolvedDeptId,
        assignedEmployeeId: resolvedEmployeeId,
        acquisitionVendorId: resolvedVendorId,
        poNumber,
        poDate,
        receivedDate,
        invoiceNumber: billNo,
        invoiceDate: billDate,
        acquisitionDate: acqDate!,
        inServiceDate: inServiceDate || capDate || acqDate!,
        capitalizationDate: capDate || acqDate!,
        acquisitionCost: costNum,
        residualValue: salvageNum,
        usefulLifeMonths: lifeMonths,
        bookMethod: String(methodRaw).toUpperCase() === 'WDV' ? 'WDV' : 'SLM',
        depreciationStartConvention: depConvention,
        isDepApplicable,
        openingAccumulatedDepreciation: isDepApplicable ? openingAccDepNum : 0,
        openingBalanceAsOf,
        expectedLifeEndDate: expectedLifeEndDate!,
        taxOpeningWdv: taxOpeningWdvNum,
        capitalizationType: acqNorm.capitalization_type,
        ownershipType: acqNorm.ownership_type,
        workingStatus: wsNorm.working_status,
        conditionCode: wsNorm.condition_code,
        assetStatus,
        warrantyEndDate,
        amcEndDate,
        locationText: combinedLocation,
        mainLocationId: resolvedMainLocId,
        subLocationId: resolvedSubLocId,
        physicalLocationId: resolvedPhyLocId,
        locationId: resolvedLeafLocationId,
        mainLocationName: mainLoc || null,
        subLocationName: subLoc || null,
        physicalLocationName: phyLoc || null,
        costCenterId: resolvedCostCenterId,
        glAccountId: resolvedGlAccountId,
        costCenterText: costCenterNote || null,
        glAccountText: glAccountVal || null,
        trackingMode: qtyNum > 1 ? 'BULK' : 'INDIVIDUAL',
        quantity: qtyNum,
        capacityValue,
        capacityUnit,
        yearOfManufacture: yomNum,
        notes: extraNotes,
      },
    });
  });

  return {
    summary: {
      totalRows: rawRows.length,
      validNewCount,
      duplicateCount,
      errorCount,
    },
    previewRows: evaluatedRows,
  };
}

async function ensureHierarchicalLocationId(
  tx: ITransactionContext,
  companyId: number,
  siteId: number,
  mainName: string | null | undefined,
  subName: string | null | undefined,
  phyName: string | null | undefined,
  now: string
): Promise<number | null> {
  const levels: Array<{ name: string; type: string }> = [];
  if (mainName) levels.push({ name: mainName.trim(), type: 'BUILDING' });
  if (subName) levels.push({ name: subName.trim(), type: 'FLOOR' });
  if (phyName) levels.push({ name: phyName.trim(), type: 'PHYSICAL' });
  if (levels.length === 0) return null;

  let parentId: number | null = null;
  for (const lvl of levels) {
    const existing: { id: number } | undefined = await tx.queryOne<{ id: number }>(
      `SELECT id FROM locations
       WHERE company_id = ? AND site_id = ? AND LOWER(name) = LOWER(?)
         AND ((? IS NULL AND parent_location_id IS NULL) OR parent_location_id = ?)`,
      [companyId, siteId, lvl.name, parentId, parentId]
    );
    if (existing) {
      parentId = Number(existing.id);
    } else {
      const codeBase = lvl.name
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 24) || 'LOC';
      const uniqueCode = `${codeBase}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      parentId = Number(
        await tx.executeInsert(
          `INSERT INTO locations (
             company_id, site_id, parent_location_id, location_type, code, name, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          [companyId, siteId, parentId, lvl.type, uniqueCode, lvl.name, now, now]
        )
      );
    }
  }
  return parentId;
}

export async function executeValidatedAssetImport(
  currentUser: AuthenticatedUser,
  targetCompanyId: number,
  rawRows: Record<string, any>[],
  options: {
    filename?: string;
    fileFormat?: 'CSV' | 'XLSX';
    fileSha256?: string;
    skipInvalidOrDuplicates?: boolean;
    autoCreateLocations?: boolean;
    openingBalanceStatus?: 'APPROVED' | 'DRAFT';
    assetDomain?: 'ITAM' | 'EAM';
  } = {},
  provider?: IDatabaseProvider
) {
  assertPermissionInScope(currentUser, 'assets.import', { companyId: targetCompanyId });
  assertTenantAccess(currentUser, targetCompanyId, 'company');

  const activeDb = provider ?? getActiveDb();
  const company = await activeDb.queryOne<{ code: string }>('SELECT code FROM companies WHERE id = ?', [targetCompanyId]);
  if (!company) {
    throw new HttpError(404, 'Target company not found');
  }

  const evaluation = await evaluateAssetImportRows(targetCompanyId, rawRows, activeDb, {
    autoCreateLocations: options.autoCreateLocations,
    assetDomain: options.assetDomain,
  });
  const validRows = evaluation.previewRows.filter((r) => r.status === 'VALID_NEW' && r.resolved);
  const duplicateRows = evaluation.previewRows.filter((r) => r.status === 'DUPLICATE');
  const errorRows = evaluation.previewRows.filter((r) => r.status === 'ERROR');

  // Reject execution without mutating DB when invalid rows block strict import or when zero valid rows exist
  if ((!options.skipInvalidOrDuplicates && errorRows.length > 0) || validRows.length === 0) {
    return {
      success: false,
      batchId: null as number | null,
      batchNumber: null as string | null,
      fileSha256: null as string | null,
      importedCount: 0,
      duplicateCount: duplicateRows.length,
      errorCount: errorRows.length,
      assetNumbers: [] as string[],
      errors: errorRows.map((e) => `Row ${e.rowNumber} [${e.field}]: ${e.reason}`),
      skippedRows: duplicateRows.map((d) => ({
        row: d.rowNumber,
        name: d.data.AssetName || d.data.name || '',
        tag: d.data.BarcodeNo || d.data.asset_tag || '',
        serial: d.data.SerialNumber || d.data.serial_number || '',
        reason: d.reason,
      })),
      errorRows: errorRows.map((e) => ({
        rowNumber: e.rowNumber,
        field: e.field,
        reason: e.reason,
        name: e.data.AssetName || e.data.name || '',
      })),
    };
  }

  const now = new Date().toISOString();
  const batchNumber = `IMP-${now.slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const fileSha256 =
    options.fileSha256 ||
    crypto.createHash('sha256').update(JSON.stringify(rawRows)).digest('hex');

  const primaryBookRow = await activeDb.queryOne<{ id: number }>(
    `SELECT id FROM financial_books
     WHERE company_id = ? AND is_active = 1
     ORDER BY is_primary DESC, id ASC`,
    [targetCompanyId]
  );
  const targetBookId = primaryBookRow ? Number(primaryBookRow.id) : 1;
  const assetNumbers: string[] = [];
  let batchId = 0;

  const insertAssetSql = `
    INSERT INTO assets (
      company_id, asset_domain, asset_number, asset_tag, customer_asset_number, barcode_option,
      name, description, category_id, asset_class_id,
      serial_number, manufacturer, model, hostname, site_id, location_id, department_id,
      cost_center_id, gl_account_id, legacy_cost_center_text, legacy_gl_account_text,
      assigned_employee_id, acquisition_vendor_id, purchase_order_number,
      po_date, received_date, invoice_number, invoice_date,
      acquisition_date, acquisition_cost, currency_code,
      capitalization_type, ownership_type, status, condition_code,
      warranty_start_date, warranty_end_date, amc_start_date, amc_end_date,
      operational_useful_life_months, current_location_text,
      tracking_mode, quantity, capacity_value, capacity_unit, year_of_manufacture,
      import_batch_id, notes,
      created_at, created_by_user_id, updated_at, updated_by_user_id
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, 'INR',
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?,
      ?, ?, ?, ?
    )
  `;

  const insertProfileSql = `
    INSERT INTO asset_financial_profiles (
      company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
      capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
      book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
      effective_from, change_reason,
      original_acquisition_cost, opening_accumulated_depreciation, opening_net_book_value,
      opening_balance_effective_date, historical_capitalization_date,
      is_dep_applicable, expected_life_end_date, tax_opening_wdv,
      opening_balance_doc_ref, opening_balance_status,
      opening_balance_approved_by_user_id, opening_balance_approved_at,
      created_by_user_id, created_at, approved_by_user_id, approved_at
    ) VALUES (
      ?, ?, ?, 1, ?, ?,
      ?, ?, 'INR', ?, ?,
      ?, ?, ?, ?, 'PER_PERIOD',
      ?, ?,
      ?, ?, ?,
      ?, ?,
      ?, ?, ?,
      ?, ?,
      ?, ?,
      ?, ?, ?, ?
    )
  `;

  const insertCustodySql = `
    INSERT INTO asset_custody_events (
      company_id, asset_id, event_type, from_employee_id, to_employee_id,
      effective_at, return_condition, notes, actor_user_id, acknowledged_by_employee_id, acknowledged_at, created_at
    ) VALUES (?, ?, 'ISSUE', NULL, ?, ?, ?, 'Custody assigned during bulk import', ?, ?, ?, ?)
  `;

  const importAuditReason = `Bulk spreadsheet import ${batchNumber} (${options.filename || 'bulk_import'})`;
  const obStatusMode = options.openingBalanceStatus || 'APPROVED';

  await activeDb.withTransaction(async (tx) => {
    // Stage-2 #18: Persist batch header inside atomic transaction
    batchId = Number(
      await tx.executeInsert(
        `INSERT INTO asset_import_batches (
           batch_number, company_id, filename, file_format, file_sha256,
           total_rows, valid_count, imported_count, duplicate_count, error_count,
           status, options_json, actor_user_id, created_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?, ?, ?, ?)`,
        [
          batchNumber,
          targetCompanyId,
          options.filename || 'bulk_import',
          options.fileFormat || 'CSV',
          fileSha256,
          rawRows.length,
          validRows.length,
          validRows.length,
          duplicateRows.length,
          errorRows.length,
          JSON.stringify({
            autoCreateLocations: Boolean(options.autoCreateLocations),
            skipInvalidOrDuplicates: Boolean(options.skipInvalidOrDuplicates),
            openingBalanceStatus: obStatusMode,
          }),
          currentUser.id,
          now,
          now,
        ]
      )
    );

    const seqRow = await tx.queryOne<{ last_value: number }>(
      "SELECT last_value FROM asset_number_sequences WHERE company_id = ? AND sequence_name = 'ASSET'",
      [targetCompanyId]
    );
    let currentSeq = seqRow ? Number(seqRow.last_value) : 0;

    for (const row of validRows) {
      const r = row.resolved!;
      currentSeq++;
      const assetNumber = r.assetNumber || `INA-${company.code}-${String(currentSeq).padStart(6, '0')}`;
      const finalTag =
        r.barcodeOption === 'CUSTOMER_ASSET_NO'
          ? r.customerAssetNumber
          : r.assetTag || (r.barcodeOption === 'ASSET_CODE' ? assetNumber : null);

      let finalLocationId = r.locationId;
      if (!finalLocationId && options.autoCreateLocations && (r.mainLocationName || r.subLocationName || r.physicalLocationName)) {
        finalLocationId = await ensureHierarchicalLocationId(
          tx,
          targetCompanyId,
          r.siteId,
          r.mainLocationName,
          r.subLocationName,
          r.physicalLocationName,
          now
        );
      }

      const newAssetId = await tx.executeInsert(insertAssetSql, [
        targetCompanyId,
        r.assetDomain,
        assetNumber,
        finalTag,
        r.customerAssetNumber,
        r.barcodeOption,
        r.name,
        r.description,
        r.categoryId,
        r.assetClassId,
        r.serialNumber,
        r.manufacturer,
        r.model,
        r.hostname,
        r.siteId,
        finalLocationId,
        r.departmentId,
        r.costCenterId,
        r.glAccountId,
        r.costCenterText ?? null,
        r.glAccountText ?? null,
        r.assignedEmployeeId,
        r.acquisitionVendorId,
        r.poNumber,
        r.poDate,
        r.receivedDate,
        r.invoiceNumber,
        r.invoiceDate,
        r.acquisitionDate,
        r.acquisitionCost.toFixed(2),
        r.capitalizationType,
        r.ownershipType,
        r.assetStatus,
        r.conditionCode,
        r.acquisitionDate,
        r.warrantyEndDate,
        r.amcEndDate ? r.acquisitionDate : null,
        r.amcEndDate,
        r.usefulLifeMonths,
        r.locationText,
        r.trackingMode,
        r.quantity,
        r.capacityValue,
        r.capacityUnit,
        r.yearOfManufacture,
        batchId,
        r.notes || `Imported via Finance/Bulk Asset Import (${batchNumber})`,
        now,
        currentUser.id,
        now,
        currentUser.id,
      ]);

      if (!newAssetId) {
        throw new Error(`Failed to insert asset ${assetNumber}`);
      }

      const costScaled = parseDecimalToScaled4(r.acquisitionCost);
      const openAccScaled = parseDecimalToScaled4(r.openingAccumulatedDepreciation);
      const hasOpeningBalance = openAccScaled > 0n || Boolean(r.openingBalanceAsOf);
      const openNbvScaled = costScaled - openAccScaled;

      await tx.execute(insertProfileSql, [
        targetCompanyId,
        newAssetId,
        targetBookId,
        r.capitalizationDate,
        r.inServiceDate,
        r.capitalizationType,
        r.acquisitionCost.toFixed(2),
        r.residualValue.toFixed(2),
        r.usefulLifeMonths,
        r.bookMethod,
        r.bookMethod === 'WDV' ? '0.40' : null,
        r.bookMethod === 'WDV' ? 'NOMINAL_ANNUAL_DIV_12' : null,
        r.depreciationStartConvention,
        `${r.capitalizationDate.slice(0, 7)}-01`,
        `Bulk spreadsheet import (${batchNumber})`,
        r.acquisitionCost.toFixed(2),
        hasOpeningBalance ? formatScaled4(openAccScaled, 2) : '0.00',
        hasOpeningBalance ? formatScaled4(openNbvScaled, 2) : null,
        r.openingBalanceAsOf,
        r.capitalizationDate,
        r.isDepApplicable ? 1 : 0,
        r.expectedLifeEndDate,
        r.taxOpeningWdv !== null ? r.taxOpeningWdv.toFixed(2) : null,
        hasOpeningBalance ? batchNumber : null,
        hasOpeningBalance ? obStatusMode : 'NONE',
        hasOpeningBalance && obStatusMode === 'APPROVED' ? currentUser.id : null,
        hasOpeningBalance && obStatusMode === 'APPROVED' ? now : null,
        currentUser.id,
        now,
        currentUser.id,
        now,
      ]);

      // Stage-2 #10: Record initial bulk quantity movement when Quantity > 1
      if (r.quantity > 1) {
        await tx.execute(
          `INSERT INTO asset_quantity_movements (
             company_id, asset_id, movement_type, quantity_delta, balance_after,
             reference_code, effective_date, notes, actor_user_id, created_at
           ) VALUES (?, ?, 'INITIAL_RECEIPT', ?, ?, ?, ?, ?, ?, ?)`,
          [
            targetCompanyId,
            newAssetId,
            r.quantity,
            r.quantity,
            batchNumber,
            r.receivedDate || r.acquisitionDate,
            `Initial bulk import of ${r.quantity} units`,
            currentUser.id,
            now,
          ]
        );
      }

      if (r.assignedEmployeeId) {
        await tx.execute(insertCustodySql, [
          targetCompanyId,
          newAssetId,
          r.assignedEmployeeId,
          r.inServiceDate || r.acquisitionDate,
          r.conditionCode,
          currentUser.id,
          r.assignedEmployeeId,
          now,
          now,
        ]);
      }

      await appendAuditLog(tx, {
        companyId: targetCompanyId,
        siteId: r.siteId ? Number(r.siteId) : null,
        targetType: 'ASSET',
        targetId: Number(newAssetId),
        eventType: 'ASSET_REGISTERED',
        actorUserId: currentUser.id,
        occurredAt: now,
        reason: importAuditReason,
      });

      await tx.execute(
        `INSERT INTO asset_import_batch_rows (
           batch_id, row_number, status, asset_id, asset_number, field, reason, raw_data_json, created_at
         ) VALUES (?, ?, 'IMPORTED', ?, ?, NULL, 'Registered', ?, ?)`,
        [batchId, row.rowNumber, newAssetId, assetNumber, JSON.stringify(row.data), now]
      );

      assetNumbers.push(assetNumber);
    }

    for (const dup of duplicateRows) {
      await tx.execute(
        `INSERT INTO asset_import_batch_rows (
           batch_id, row_number, status, asset_id, asset_number, field, reason, raw_data_json, created_at
         ) VALUES (?, ?, 'DUPLICATE', NULL, NULL, ?, ?, ?, ?)`,
        [batchId, dup.rowNumber, dup.field || null, dup.reason || null, JSON.stringify(dup.data), now]
      );
    }
    for (const err of errorRows) {
      await tx.execute(
        `INSERT INTO asset_import_batch_rows (
           batch_id, row_number, status, asset_id, asset_number, field, reason, raw_data_json, created_at
         ) VALUES (?, ?, 'ERROR', NULL, NULL, ?, ?, ?, ?)`,
        [batchId, err.rowNumber, err.field || null, err.reason || null, JSON.stringify(err.data), now]
      );
    }

    const seqUpsert = buildUpsertSql(tx.dialect, {
      table: 'asset_number_sequences',
      columns: ['company_id', 'sequence_name', 'last_value', 'updated_at'],
      conflictColumns: ['company_id', 'sequence_name'],
      updateColumns: ['last_value', 'updated_at'],
    });
    await tx.execute(
      seqUpsert.sql,
      seqUpsert.buildParams({
        company_id: targetCompanyId,
        sequence_name: 'ASSET',
        last_value: currentSeq,
        updated_at: now,
      })
    );
  });

  return {
    success: true,
    batchId,
    batchNumber,
    fileSha256,
    totalRows: rawRows.length,
    importedCount: validRows.length,
    duplicateCount: duplicateRows.length,
    errorCount: errorRows.length,
    assetNumbers,
    errors: errorRows.map((e) => `Row ${e.rowNumber} [${e.field}]: ${e.reason}`),
    errorRows: errorRows.map((e) => ({
      rowNumber: e.rowNumber,
      field: e.field,
      reason: e.reason,
      name: e.data.AssetName || e.data.name || '',
    })),
    skippedRows: duplicateRows.map((d) => ({
      row: d.rowNumber,
      name: d.data.AssetName || d.data.name || '',
      tag: d.data.BarcodeNo || d.data.asset_tag || '',
      serial: d.data.SerialNumber || d.data.serial_number || '',
      reason: d.reason,
    })),
  };
}

export async function generateFinanceAssetTemplateWorkbook(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Finance_Asset_Master');
  const columns = [
    'AssetName', 'Description', 'AssetNumber', 'BarcodeOption', 'BarcodeNo', 'CustomerAssetNo',
    'Level1Category', 'Level2Category', 'AssetClass', 'Manufacturer', 'ModelNumber', 'SerialNumber',
    'Hostname', 'Branch', 'MainLocation', 'SubLocation', 'PhyLocation', 'DepartmentName',
    'CostCenter', 'GLAccount', 'Seller', 'PONumber', 'PODate', 'ReceivedDate', 'BillNo', 'BillDate',
    'PurchasedDate', 'CapitalizationDate', 'DatePutToUse', 'PurchasedPrice', 'SalvageValue',
    'LifeSpan', 'BookMethod', 'DepreciationStartConvention', 'IsDepApplicable',
    'AccumulatedDepreciation', 'OpeningBalanceAsOf', 'TaxOpeningWDV', 'ExpectedLifeEndDate',
    'AcquisitionType', 'WorkingStatus', 'Quantity', 'Capacity', 'YearOfManufacture',
    'WarrantyDate', 'AMCDate', 'EmployeeId', 'ProposalNumber',
  ];
  ws.addRow(columns);
  ws.getRow(1).font = { bold: true };
  ws.addRow([
    'CNC Turning Center', 'Precision 5-axis lathe', '', 'CUSTOMER_ASSET_NO', '', 'ERP-FA-10045',
    'MACHINERY', '', 'CLS-PLANT-MACH', 'Siemens', 'SINUMERIK-840D', 'SN-CNC-9001',
    '', 'PUN-01', 'Plant Building A', 'Shop Floor 1', 'Bay 4', 'MFG',
    'CC-MFG-01', '150100', 'VND-SIEMENS', 'PO-2025-880', '2025-03-01', '2025-03-20', 'INV-9981', '2025-03-22',
    '2025-03-25', '2025-04-01', '2025-04-01', '1250000.00', '62500.00',
    '120', 'SLM', 'PUT_TO_USE', 'Yes',
    '150000.00', '2026-03-31', '1062500.00', '2035-03-31',
    'Capitalized', 'Working', '1', '45 kW', '2025',
    '2028-03-31', '2027-03-31', '', 'CAPEX-2025-11',
  ]);
  ws.addRow([
    'Ergonomic Task Chairs (Bulk Lot)', 'Conference seating lot', '', 'ASSET_CODE', '', '',
    'FURNITURE', '', 'CLS-OFFICE-EQ', 'Herman Miller', 'Sayl', '',
    '', 'PUN-01', 'Admin Building', 'Floor 2', 'Conf Room B', 'ADMIN',
    'CC-ADM-01', '150200', 'VND-HM', 'PO-2025-881', '2025-04-05', '2025-04-12', 'INV-9992', '2025-04-12',
    '2025-04-12', '2025-04-15', '2025-04-15', '180000.00', '9000.00',
    '120', 'SLM', 'NEXT_MONTH', 'Yes',
    '0.00', '', '', '',
    'Capitalized', 'Working', '12', '120 kg', '2025',
    '2030-04-15', '', '', 'CAPEX-2025-12',
  ]);
  const arrBuf = await wb.xlsx.writeBuffer();
  return Buffer.from(arrBuf);
}

