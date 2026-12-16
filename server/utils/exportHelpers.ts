/**
 * Shared CSV Parsing, CSV Export & Excel Workbook (.xlsx) Helpers
 * Powered by ExcelJS (replaces vulnerable SheetJS/xlsx@0.18.5 — DEF-04).
 */

import { Request, Response } from 'express';
import ExcelJS from 'exceljs';
import { getActiveDb } from '../database/providerRegistry.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import { resolveRequestClientIp } from '../auth/sessionService.ts';

const FORMULA_PREFIX_REGEX = /^[\t\r]|^[\s\u0000-\u001F]*[=+\-@]/;
const PURE_SIGNED_NUMBER_REGEX = /^-?\d+(\.\d+)?$/;

export function escapeCsv(value: any): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  // Neutralize spreadsheet formula injection including leading-whitespace payloads (preserve pure signed numbers)
  if (FORMULA_PREFIX_REGEX.test(str) && !PURE_SIGNED_NUMBER_REGEX.test(str.trim())) {
    str = `'${str}`;
  }
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function sanitizeExcelCellValue(value: unknown): string | number | boolean {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : '';
  }
  if (typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  const str = String(value);
  if (FORMULA_PREFIX_REGEX.test(str) && !PURE_SIGNED_NUMBER_REGEX.test(str.trim())) {
    return `'${str}`;
  }
  return str;
}

export function sanitizeWorksheetName(name: string): string {
  const cleaned = String(name || 'Sheet1')
    .replace(/[\\/*?:[\]]/g, '_')
    .trim()
    .slice(0, 31);
  return cleaned || 'Sheet1';
}

export function parseCsv(csvText: string): string[][] {
  const cleanText = String(csvText || '').replace(/^\uFEFF/, '');
  const lines: string[][] = [];
  let row: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < cleanText.length; i++) {
    const char = cleanText[i];
    const nextChar = cleanText[i + 1];

    if (inQuotes) {
      if (char === '"' && nextChar === '"') {
        current += '"';
        i++;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        current += char;
      }
    } else {
      if (char === '"') {
        inQuotes = true;
      } else if (char === ',') {
        row.push(current.trim());
        current = '';
      } else if (char === '\n' || char === '\r') {
        if (char === '\r' && nextChar === '\n') {
          i++;
        }
        row.push(current.trim());
        if (row.length > 0 && row.some((c) => c !== '')) {
          lines.push(row);
        }
        row = [];
        current = '';
      } else {
        current += char;
      }
    }
  }
  if (current.length > 0 || row.length > 0) {
    row.push(current.trim());
    if (row.some((c) => c !== '')) {
      lines.push(row);
    }
  }
  return lines;
}

function sanitizeDownloadFilename(filename: string, fallback: string): string {
  const cleaned = String(filename || fallback)
    .replace(/[\r\n"\\/]/g, '_')
    .replace(/[^\x20-\x7E]/g, '_')
    .trim();
  return cleaned || fallback;
}

export function appendAutoSizedExcelSheet(
  workbook: ExcelJS.Workbook,
  sheetName: string,
  rows: Record<string, any>[],
  emptyNotice = 'No records found'
): void {
  const data = rows.length > 0 ? rows : [{ Status: emptyNotice }];
  const keys = Object.keys(data[0] || { Status: emptyNotice });
  const baseName = sanitizeWorksheetName(sheetName);
  let uniqueName = baseName;
  let suffix = 2;
  while (workbook.getWorksheet(uniqueName)) {
    const tag = `_${suffix++}`;
    uniqueName = `${baseName.slice(0, Math.max(1, 31 - tag.length))}${tag}`;
  }
  const worksheet = workbook.addWorksheet(uniqueName);

  worksheet.columns = keys.map((key) => {
    let maxLen = key.length;
    for (const row of data) {
      const val = row[key];
      const valStr = val !== null && val !== undefined ? String(val) : '';
      if (valStr.length > maxLen) {
        maxLen = Math.min(60, valStr.length);
      }
    }
    return {
      header: key,
      key,
      width: Math.max(12, maxLen + 3),
    };
  });

  for (const row of data) {
    const cleanRow: Record<string, string | number | boolean> = {};
    for (const key of keys) {
      cleanRow[key] = sanitizeExcelCellValue(row[key]);
    }
    worksheet.addRow(cleanRow);
  }
}

export async function buildExcelWorkbookBuffer(
  sheetName: string,
  rows: Record<string, any>[]
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'AssetPlus Enterprise Edition';
  workbook.created = new Date();
  appendAutoSizedExcelSheet(workbook, sheetName, rows);
  const raw = await workbook.xlsx.writeBuffer();
  return Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
}

/**
 * Records an immutable DATA_EXPORTED audit ledger event when an authenticated user exports data.
 * Best-effort so standalone unit checks without an initialized DB never break.
 */
export async function recordDataExportAuditEvent(
  req: Request | undefined,
  details: {
    format: 'XLSX' | 'CSV' | 'JSON';
    filename: string;
    rowCount?: number | null;
  }
): Promise<void> {
  try {
    if (!req?.user?.id) return;
    const lowerName = String(details.filename || '').toLowerCase();
    const lowerPath = String(req.path || '').toLowerCase();
    if (lowerName.includes('template') || lowerPath.includes('template.csv')) return;

    const db = getActiveDb();
    const queryCompId = Number(req.query?.company_id || req.header('x-assetplus-company-id'));
    const companyId =
      req.user.company_id != null
        ? Number(req.user.company_id)
        : Number.isFinite(queryCompId) && queryCompId > 0
        ? queryCompId
        : null;

    await appendAuditLog(db, {
      companyId,
      siteId: null,
      targetType: 'DATA_EXPORT',
      targetId: Number(req.user.id),
      eventType: 'DATA_EXPORTED',
      actorUserId: Number(req.user.id),
      afterJson: {
        format: details.format,
        filename: details.filename,
        path: req.originalUrl || req.path || '',
        rowCount: details.rowCount ?? null,
        actorUsername: req.user.username,
        actorRole: req.user.role_code,
        ipAddress: resolveRequestClientIp(req),
      },
      reason: `Exported ${details.format} file ${details.filename}${
        details.rowCount != null ? ` (${details.rowCount} rows)` : ''
      }`,
    });
  } catch {
    // Never block or fail a file download if audit ledger is not bootstrapped in an isolated unit test
  }
}

export async function sendExcelWorkbook(
  res: Response,
  filename: string,
  sheetName: string,
  rows: Record<string, any>[]
): Promise<void> {
  const buffer = await buildExcelWorkbookBuffer(sheetName, rows);
  const safeFilename = sanitizeDownloadFilename(filename, 'export.xlsx');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
  await recordDataExportAuditEvent((res as any).req as Request | undefined, {
    format: 'XLSX',
    filename: safeFilename,
    rowCount: rows.length,
  });
  res.send(buffer);
}

export function sendCsvFile(res: Response, filename: string, csvContent: string) {
  const safeFilename = sanitizeDownloadFilename(filename, 'export.csv');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
  const rowCount = Math.max(
    0,
    String(csvContent || '')
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0).length - 1
  );
  recordDataExportAuditEvent((res as any).req as Request | undefined, {
    format: 'CSV',
    filename: safeFilename,
    rowCount,
  })
    .catch(() => {})
    .finally(() => {
      if (!res.headersSent) {
        res.send('\uFEFF' + csvContent);
      }
    });
}
