/**
 * Report Governance Routes (Phase 3)
 * Dedicated modular router separating formal governance deliverables from raw extracts:
 *   - Sign-Off Certificates (Employee Asset Clearance & Statutory Physical Verification)
 *   - Audit Evidence Packs (Preview, Multi-Sheet .xlsx Workbook, SHA-256 JSON Manifest)
 *   - Scheduled Reports & Delivery Definitions (CRUD, Run Now, Run History, Direct Download)
 */

import { Express, Request, Response } from 'express';
import { getActiveDb } from '../database/providerRegistry.ts';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  hasAnyAppAccess,
  isGlobalAdmin,
  resolveTenantCompanyId,
} from '../authHelpers.ts';
import { assertPermissionInScope } from '../rbac/authorizationEngine.ts';
import { recordDataExportAuditEvent } from '../utils/exportHelpers.ts';
import {
  ALLOWED_REPORT_KEYS,
  SCHEDULED_REPORT_CATALOG,
  ScheduledOutputFormat,
  ScheduledReportCategory,
  ScheduleFrequency,
  ReportDomainScope,
  buildAuditEvidencePack,
  buildAuditEvidenceWorkbookBuffer,
  buildEmployeeClearanceCertificate,
  buildScheduledReportOutput,
  buildStatutoryVerificationCertificate,
  computeNextRunAt,
  executeScheduledReport,
} from '../services/reportGovernanceService.ts';

const ALLOWED_CATEGORIES = new Set<ScheduledReportCategory>([
  'RAW_EXTRACT',
  'EXECUTIVE_REPORT',
  'SIGN_OFF_PACK',
  'AUDIT_EVIDENCE_PACK',
]);
const ALLOWED_FORMATS = new Set<ScheduledOutputFormat>(['CSV', 'XLSX', 'JSON_MANIFEST']);
const ALLOWED_DOMAINS = new Set<ReportDomainScope>(['ALL', 'ITAM', 'EAM']);
const ALLOWED_FREQUENCIES = new Set<ScheduleFrequency>(['DAILY', 'WEEKLY', 'MONTHLY']);
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sanitizeDownloadFilename(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 140) || 'report_export.xlsx';
}

function assertNotViewer(user: AuthenticatedUser) {
  assertPermissionInScope(user, 'reports.schedules.manage', { allowSiteScopedWithinCompany: true });
}

function resolveGovernanceDomainScope(
  user: AuthenticatedUser,
  requestedRaw: unknown
): ReportDomainScope {
  const reqNorm =
    typeof requestedRaw === 'string' && (requestedRaw.toUpperCase() === 'ITAM' || requestedRaw.toUpperCase() === 'EAM')
      ? (requestedRaw.toUpperCase() as 'ITAM' | 'EAM')
      : 'ALL';

  const isUnrestricted =
    isGlobalAdmin(user) || hasAnyAppAccess(user, ['admin', 'finance']);
  if (isUnrestricted) {
    return reqNorm;
  }

  const hasItam = hasAnyAppAccess(user, ['itam']);
  const hasEam = hasAnyAppAccess(user, ['eam']);

  if (reqNorm === 'ITAM') {
    if (!hasItam) {
      throw new HttpError(403, 'Forbidden: ITAM governance report access requires ITAM or Finance entitlement.');
    }
    return 'ITAM';
  }
  if (reqNorm === 'EAM') {
    if (!hasEam) {
      throw new HttpError(403, 'Forbidden: EAM governance report access requires EAM or Finance entitlement.');
    }
    return 'EAM';
  }

  // Unfiltered ('ALL'): constrain single-domain users to their authorized domain so unauthorized ITAM/EAM data is never disclosed
  if (hasItam && hasEam) return 'ALL';
  if (hasItam) return 'ITAM';
  if (hasEam) return 'EAM';

  throw new HttpError(403, 'Forbidden: Your account is not entitled to governance reports.');
}

function parseAndValidateRecipients(raw: unknown): string[] {
  let list: string[] = [];
  if (Array.isArray(raw)) {
    list = raw.map((x) => String(x || '').trim()).filter(Boolean);
  } else if (typeof raw === 'string') {
    list = raw
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const unique = Array.from(new Set(list)).slice(0, 25);
  for (const email of unique) {
    if (email.length > 160 || !EMAIL_REGEX.test(email)) {
      throw new HttpError(400, `Invalid recipient email address: ${email}`);
    }
  }
  return unique;
}

function hydrateScheduleRow(row: any) {
  let recipients: string[] = [];
  try {
    const parsed = JSON.parse(row.recipients_json || '[]');
    if (Array.isArray(parsed)) recipients = parsed;
  } catch {
    recipients = [];
  }
  return {
    id: row.id,
    company_id: row.company_id,
    company_name: row.company_name || '',
    company_code: row.company_code || '',
    name: row.name,
    report_category: row.report_category,
    report_key: row.report_key,
    output_format: row.output_format,
    asset_domain: row.asset_domain,
    frequency: row.frequency,
    day_of_week: row.day_of_week,
    day_of_month: row.day_of_month,
    time_of_day: row.time_of_day,
    recipients,
    is_enabled: Boolean(row.is_enabled),
    last_run_at: row.last_run_at,
    last_run_status: row.last_run_status,
    next_run_at: row.next_run_at,
    created_by_name: row.created_by_name || '',
    total_runs: Number(row.total_runs || 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function registerReportGovernanceRoutes(app: Express) {
  // ============================================================================
  // 1. FORMAL SIGN-OFF CERTIFICATES
  // ============================================================================

  // Employee Asset Clearance & Handover Certificate
  app.get('/api/reports/signoff/clearance/:employeeId', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const empId = Number(req.params.employeeId);
      if (!Number.isInteger(empId) || empId <= 0) {
        return res.status(400).json({ error: 'Invalid employee ID' });
      }

      const empRow = await activeDb.queryOne<any>('SELECT id, company_id FROM employees WHERE id = ?', [empId]);
      if (!empRow) {
        return res.status(404).json({ error: 'Employee not found' });
      }
      assertTenantAccess(currentUser, empRow.company_id);

      const asOf = typeof req.query.as_of_date === 'string' ? req.query.as_of_date : undefined;
      const domain = resolveGovernanceDomainScope(currentUser, req.query.asset_domain);
      const cert = await buildEmployeeClearanceCertificate(empId, asOf, domain);
      if (!cert) {
        return res.status(404).json({ error: 'Employee clearance data unavailable' });
      }
      res.json(cert);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to build employee clearance certificate');
    }
  });

  // Statutory Physical Verification Certificate
  app.get('/api/reports/signoff/verification-certificate', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
      const asOf = typeof req.query.as_of_date === 'string' ? req.query.as_of_date : undefined;
      const domain = resolveGovernanceDomainScope(currentUser, req.query.asset_domain);
      const cert = await buildStatutoryVerificationCertificate(scopedCompanyId, asOf, domain);
      res.json(cert);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to build statutory verification certificate');
    }
  });

  // ============================================================================
  // 2. CONSOLIDATED AUDIT EVIDENCE PACKS
  // ============================================================================

  // Live Preview & Schedule Integrity Overview
  app.get('/api/reports/audit-pack/preview', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
      const asOf = typeof req.query.as_of_date === 'string' ? req.query.as_of_date : undefined;
      const domain = resolveGovernanceDomainScope(currentUser, req.query.asset_domain);
      const pack = await buildAuditEvidencePack(
        scopedCompanyId,
        asOf,
        domain,
        currentUser.display_name || currentUser.username
      );
      res.json(pack.manifest);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to generate audit evidence pack preview');
    }
  });

  // Consolidated Multi-Sheet Audit Evidence Workbook (.xlsx)
  app.get('/api/reports/audit-pack/export.xlsx', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
      const asOf = typeof req.query.as_of_date === 'string' ? req.query.as_of_date : undefined;
      const domain = resolveGovernanceDomainScope(currentUser, req.query.asset_domain);
      const built = await buildAuditEvidenceWorkbookBuffer(
        scopedCompanyId,
        asOf,
        domain,
        currentUser.display_name || currentUser.username
      );
      const safeName = sanitizeDownloadFilename(built.filename);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      res.setHeader('X-Audit-Pack-SHA256', built.manifest.packSha256);
      await recordDataExportAuditEvent(req, {
        format: 'XLSX',
        filename: safeName,
        rowCount: null,
      });
      res.send(built.buffer);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export audit evidence workbook');
    }
  });

  // Tamper-Evident Audit Evidence Manifest (.json)
  app.get('/api/reports/audit-pack/manifest.json', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
      const asOf = typeof req.query.as_of_date === 'string' ? req.query.as_of_date : undefined;
      const domain = resolveGovernanceDomainScope(currentUser, req.query.asset_domain);
      const pack = await buildAuditEvidencePack(
        scopedCompanyId,
        asOf,
        domain,
        currentUser.display_name || currentUser.username
      );
      const safeName = sanitizeDownloadFilename(`${pack.manifest.packId}_Integrity_Manifest.json`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      res.setHeader('X-Audit-Pack-SHA256', pack.manifest.packSha256);
      await recordDataExportAuditEvent(req, {
        format: 'JSON',
        filename: safeName,
        rowCount: null,
      });
      res.send(JSON.stringify(pack.manifest, null, 2));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export audit manifest');
    }
  });

  // ============================================================================
  // 3. SCHEDULED REPORTS & DELIVERY DEFINITIONS
  // ============================================================================

  // List Scheduled Reports + Catalog Metadata
  app.get('/api/reports/schedules', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
      const where: string[] = ['1=1'];
      const params: any[] = [];
      if (scopedCompanyId !== null) {
        where.push('sr.company_id = ?');
        params.push(scopedCompanyId);
      }
      if (req.query.asset_domain === 'ITAM' || req.query.asset_domain === 'EAM') {
        where.push("(sr.asset_domain = ? OR sr.asset_domain = 'ALL')");
        params.push(req.query.asset_domain);
      }

      const rows = await activeDb.queryAll<any>(
        `
          SELECT sr.*,
                 c.name as company_name, c.code as company_code,
                 u.display_name as created_by_name,
                 (SELECT COUNT(*) FROM scheduled_report_runs r WHERE r.schedule_id = sr.id) as total_runs
          FROM scheduled_reports sr
          JOIN companies c ON c.id = sr.company_id
          LEFT JOIN users u ON u.id = sr.created_by_user_id
          WHERE ${where.join(' AND ')}
          ORDER BY sr.is_enabled DESC, sr.updated_at DESC
        `,
        params
      );

      res.json({
        schedules: rows.map(hydrateScheduleRow),
        catalog: SCHEDULED_REPORT_CATALOG,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch scheduled reports');
    }
  });

  // Create Scheduled Report Definition
  app.post('/api/reports/schedules', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      assertNotViewer(currentUser);

      const {
        company_id,
        name,
        report_category,
        report_key,
        output_format = 'XLSX',
        asset_domain = 'ALL',
        frequency = 'WEEKLY',
        day_of_week = 1,
        day_of_month = 1,
        time_of_day = '08:00',
        recipients = [],
        is_enabled = true,
      } = req.body || {};

      const resolvedCompanyId =
        resolveTenantCompanyId(currentUser, company_id, true) ?? currentUser.company_id;
      if (!resolvedCompanyId) {
        throw new HttpError(400, 'Please select a legal entity before creating a scheduled report.');
      }

      const cleanName = typeof name === 'string' ? name.trim() : '';
      if (cleanName.length < 3 || cleanName.length > 120) {
        throw new HttpError(400, 'Schedule name must be between 3 and 120 characters.');
      }
      if (!ALLOWED_CATEGORIES.has(report_category)) {
        throw new HttpError(400, 'Invalid report category.');
      }
      if (!ALLOWED_REPORT_KEYS.includes(report_key)) {
        throw new HttpError(400, 'Invalid report definition key.');
      }
      if (!ALLOWED_FORMATS.has(output_format)) {
        throw new HttpError(400, 'Invalid output format.');
      }
      if (!ALLOWED_DOMAINS.has(asset_domain)) {
        throw new HttpError(400, 'Invalid asset domain scope.');
      }
      if (!ALLOWED_FREQUENCIES.has(frequency)) {
        throw new HttpError(400, 'Invalid schedule frequency.');
      }
      const cleanTime = typeof time_of_day === 'string' && /^\d{2}:\d{2}$/.test(time_of_day.trim())
        ? time_of_day.trim()
        : '08:00';
      const safeDow = Math.min(6, Math.max(0, Number(day_of_week) || 1));
      const safeDom = Math.min(28, Math.max(1, Number(day_of_month) || 1));
      const validRecipients = parseAndValidateRecipients(recipients);
      const enabledInt = is_enabled ? 1 : 0;

      const nowIso = new Date().toISOString();
      const nextRunAt = enabledInt
        ? computeNextRunAt(frequency, safeDow, safeDom, cleanTime, new Date())
        : null;

      const insertedId = await activeDb.executeInsert(
        `
          INSERT INTO scheduled_reports (
            company_id, name, report_category, report_key, output_format, asset_domain,
            frequency, day_of_week, day_of_month, time_of_day, recipients_json, filters_json,
            is_enabled, next_run_at, created_by_user_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?)
        `,
        [
          resolvedCompanyId,
          cleanName,
          report_category,
          report_key,
          output_format,
          asset_domain,
          frequency,
          safeDow,
          safeDom,
          cleanTime,
          JSON.stringify(validRecipients),
          enabledInt,
          nextRunAt,
          currentUser.id,
          nowIso,
          nowIso,
        ]
      );

      const created = await activeDb.queryOne<any>(
        `
          SELECT sr.*, c.name as company_name, c.code as company_code, u.display_name as created_by_name, 0 as total_runs
          FROM scheduled_reports sr
          JOIN companies c ON c.id = sr.company_id
          LEFT JOIN users u ON u.id = sr.created_by_user_id
          WHERE sr.id = ?
        `,
        [insertedId]
      );

      res.status(201).json({ schedule: hydrateScheduleRow(created) });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create scheduled report');
    }
  });

  // Update Scheduled Report Definition
  app.put('/api/reports/schedules/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      assertNotViewer(currentUser);

      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'Invalid schedule ID' });
      }
      const existing = await activeDb.queryOne<any>('SELECT * FROM scheduled_reports WHERE id = ?', [id]);
      if (!existing) {
        return res.status(404).json({ error: 'Scheduled report not found' });
      }
      assertTenantAccess(currentUser, existing.company_id);

      const body = req.body || {};
      const cleanName =
        body.name !== undefined ? String(body.name || '').trim() : existing.name;
      if (cleanName.length < 3 || cleanName.length > 120) {
        throw new HttpError(400, 'Schedule name must be between 3 and 120 characters.');
      }

      const nextCategory = body.report_category ?? existing.report_category;
      const nextKey = body.report_key ?? existing.report_key;
      const nextFormat = body.output_format ?? existing.output_format;
      const nextDomain = body.asset_domain ?? existing.asset_domain;
      const nextFreq = body.frequency ?? existing.frequency;

      if (!ALLOWED_CATEGORIES.has(nextCategory)) throw new HttpError(400, 'Invalid report category.');
      if (!ALLOWED_REPORT_KEYS.includes(nextKey)) throw new HttpError(400, 'Invalid report definition key.');
      if (!ALLOWED_FORMATS.has(nextFormat)) throw new HttpError(400, 'Invalid output format.');
      if (!ALLOWED_DOMAINS.has(nextDomain)) throw new HttpError(400, 'Invalid asset domain scope.');
      if (!ALLOWED_FREQUENCIES.has(nextFreq)) throw new HttpError(400, 'Invalid schedule frequency.');

      const safeDow =
        body.day_of_week !== undefined ? Math.min(6, Math.max(0, Number(body.day_of_week) || 1)) : existing.day_of_week;
      const safeDom =
        body.day_of_month !== undefined ? Math.min(28, Math.max(1, Number(body.day_of_month) || 1)) : existing.day_of_month;
      const cleanTime =
        body.time_of_day !== undefined && /^\d{2}:\d{2}$/.test(String(body.time_of_day).trim())
          ? String(body.time_of_day).trim()
          : existing.time_of_day;
      const validRecipients =
        body.recipients !== undefined
          ? parseAndValidateRecipients(body.recipients)
          : JSON.parse(existing.recipients_json || '[]');
      const enabledInt = body.is_enabled !== undefined ? (body.is_enabled ? 1 : 0) : existing.is_enabled;

      const nowIso = new Date().toISOString();
      const nextRunAt = enabledInt
        ? computeNextRunAt(nextFreq, safeDow, safeDom, cleanTime, new Date())
        : null;

      await activeDb.execute(
        `
        UPDATE scheduled_reports
        SET name = ?, report_category = ?, report_key = ?, output_format = ?, asset_domain = ?,
            frequency = ?, day_of_week = ?, day_of_month = ?, time_of_day = ?,
            recipients_json = ?, is_enabled = ?, next_run_at = ?, updated_at = ?
        WHERE id = ?
        `,
        [
          cleanName,
          nextCategory,
          nextKey,
          nextFormat,
          nextDomain,
          nextFreq,
          safeDow,
          safeDom,
          cleanTime,
          JSON.stringify(validRecipients),
          enabledInt,
          nextRunAt,
          nowIso,
          id,
        ]
      );

      const updated = await activeDb.queryOne<any>(
        `
          SELECT sr.*, c.name as company_name, c.code as company_code, u.display_name as created_by_name,
                 (SELECT COUNT(*) FROM scheduled_report_runs r WHERE r.schedule_id = sr.id) as total_runs
          FROM scheduled_reports sr
          JOIN companies c ON c.id = sr.company_id
          LEFT JOIN users u ON u.id = sr.created_by_user_id
          WHERE sr.id = ?
        `,
        [id]
      );

      res.json({ schedule: hydrateScheduleRow(updated) });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update scheduled report');
    }
  });

  // Delete Scheduled Report Definition
  app.delete('/api/reports/schedules/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      assertNotViewer(currentUser);

      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'Invalid schedule ID' });
      }
      const existing = await activeDb.queryOne<any>('SELECT id, company_id FROM scheduled_reports WHERE id = ?', [id]);
      if (!existing) {
        return res.status(404).json({ error: 'Scheduled report not found' });
      }
      assertTenantAccess(currentUser, existing.company_id);

      await activeDb.withTransaction(async (tx) => {
        await tx.execute('DELETE FROM scheduled_report_runs WHERE schedule_id = ?', [id]);
        await tx.execute('DELETE FROM scheduled_reports WHERE id = ?', [id]);
      });
      res.json({ success: true, deletedId: id });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete scheduled report');
    }
  });

  // Trigger Manual Execution ("Run Now")
  app.post('/api/reports/schedules/:id/run', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      assertNotViewer(currentUser);

      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'Invalid schedule ID' });
      }
      const existing = await activeDb.queryOne<any>('SELECT id, company_id FROM scheduled_reports WHERE id = ?', [id]);
      if (!existing) {
        return res.status(404).json({ error: 'Scheduled report not found' });
      }
      assertTenantAccess(currentUser, existing.company_id);

      const run = await executeScheduledReport(
        id,
        'MANUAL',
        currentUser.id,
        currentUser.display_name || currentUser.username
      );
      const updatedSchedule = await activeDb.queryOne<any>(
        `
          SELECT sr.*, c.name as company_name, c.code as company_code, u.display_name as created_by_name,
                 (SELECT COUNT(*) FROM scheduled_report_runs r WHERE r.schedule_id = sr.id) as total_runs
          FROM scheduled_reports sr
          JOIN companies c ON c.id = sr.company_id
          LEFT JOIN users u ON u.id = sr.created_by_user_id
          WHERE sr.id = ?
        `,
        [id]
      );

      res.json({
        run,
        schedule: updatedSchedule ? hydrateScheduleRow(updatedSchedule) : null,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to execute scheduled report');
    }
  });

  // Run History for a Scheduled Report
  app.get('/api/reports/schedules/:id/runs', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'Invalid schedule ID' });
      }
      const existing = await activeDb.queryOne<any>('SELECT id, company_id FROM scheduled_reports WHERE id = ?', [id]);
      if (!existing) {
        return res.status(404).json({ error: 'Scheduled report not found' });
      }
      assertTenantAccess(currentUser, existing.company_id);

      const runs = await activeDb.queryAll<any>(
        `
          SELECT r.*, u.display_name as triggered_by_name
          FROM scheduled_report_runs r
          LEFT JOIN users u ON u.id = r.triggered_by_user_id
          WHERE r.schedule_id = ?
          ORDER BY r.created_at DESC
          LIMIT 30
        `,
        [id]
      );

      res.json({ runs });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load scheduled report run history');
    }
  });

  // Direct Artifact Download Matching Schedule Definition
  app.get('/api/reports/schedules/:id/download', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'Invalid schedule ID' });
      }
      const existing = await activeDb.queryOne<any>('SELECT * FROM scheduled_reports WHERE id = ?', [id]);
      if (!existing) {
        return res.status(404).json({ error: 'Scheduled report not found' });
      }
      assertTenantAccess(currentUser, existing.company_id);

      const effectiveDomain = resolveGovernanceDomainScope(currentUser, existing.asset_domain);
      const asOf = typeof req.query.as_of_date === 'string' ? req.query.as_of_date : undefined;
      const built = await buildScheduledReportOutput(
        {
          id: existing.id,
          company_id: existing.company_id,
          name: existing.name,
          report_key: existing.report_key,
          output_format: existing.output_format,
          asset_domain: effectiveDomain,
        },
        asOf,
        currentUser.display_name || currentUser.username
      );
      const safeName = sanitizeDownloadFilename(built.filename);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', built.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      res.setHeader('X-Report-SHA256', built.sha256);
      res.send(built.buffer);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to download scheduled report output');
    }
  });
}
