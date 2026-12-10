/**
 * Wave 3A.1 — Enterprise Appearance & Organization / Company Branding Routes
 *
 * Security & RBAC:
 *  - GET  /api/appearance/public                        (Public non-sensitive org defaults for Login view)
 *  - GET  /api/appearance/effective                     (Authenticated users; validates company scope via assertTenantAccess)
 *  - GET  /api/admin/appearance/organization            (RBAC: platform.settings.read | platform.settings.update)
 *  - PUT  /api/admin/appearance/organization            (RBAC: platform.settings.update — GLOBAL)
 *  - GET  /api/admin/appearance/company/:companyId      (RBAC: master.companies.read + tenant scope)
 *  - PUT  /api/admin/appearance/company/:companyId      (RBAC: master.companies.update + tenant scope)
 *
 * Prevents CSS injection via strict `#RRGGBB` hex validation (`validateSafeHexColor`) and
 * blocks unsafe URL schemes (`javascript:`, `data:`, `vbscript:`) on logo URLs.
 */

import { Express, Request, Response } from 'express';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
} from '../authHelpers.ts';
import { getActiveDb } from '../database/providerRegistry.ts';
import { assertPermissionInScope } from '../rbac/authorizationEngine.ts';
import {
  AppearanceMode,
  DEFAULT_APPEARANCE_MODE,
  DEFAULT_ENTERPRISE_PALETTE_ID,
  ENTERPRISE_PALETTES,
  EnterprisePaletteId,
  isValidAppearanceMode,
  isValidEnterprisePaletteId,
  normalizeAppearanceMode,
  normalizeEnterprisePaletteId,
  validateSafeHexColor,
} from '../../shared/enterpriseTheme.ts';

function validateSafeLogoUrl(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new HttpError(400, 'Logo URL must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 512) {
    throw new HttpError(400, 'Logo URL cannot exceed 512 characters.');
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('data:')
  ) {
    throw new HttpError(400, 'Unsafe logo URL scheme is not permitted.');
  }
  if (
    !trimmed.startsWith('https://') &&
    !trimmed.startsWith('http://') &&
    !trimmed.startsWith('/')
  ) {
    throw new HttpError(400, 'Logo URL must be an https://, http://, or application-relative (/) path.');
  }
  return trimmed;
}

export interface OrganizationAppearanceRecord {
  organizationName: string | null;
  defaultPalette: EnterprisePaletteId;
  defaultMode: AppearanceMode;
  allowUserThemeOverride: boolean;
  primaryColorOverride: string | null;
  accentColorOverride: string | null;
  logoUrl: string | null;
  updatedAt: string | null;
}

export interface CompanyBrandingRecord {
  companyId: number;
  companyCode: string;
  companyName: string;
  paletteId: EnterprisePaletteId | null;
  defaultMode: AppearanceMode | null;
  primaryColorOverride: string | null;
  accentColorOverride: string | null;
  logoUrl: string | null;
  timeZone: string | null;
  updatedAt: string | null;
}

function sanitizeStoredLogoUrl(raw: unknown): string | null {
  try {
    return validateSafeLogoUrl(raw);
  } catch {
    return null;
  }
}

async function readOrganizationAppearance(): Promise<OrganizationAppearanceRecord> {
  const db = getActiveDb();
  const hasTable = await db.tableExists('organization_appearance_settings');
  if (!hasTable) {
    return {
      organizationName: null,
      defaultPalette: DEFAULT_ENTERPRISE_PALETTE_ID,
      defaultMode: DEFAULT_APPEARANCE_MODE,
      allowUserThemeOverride: true,
      primaryColorOverride: null,
      accentColorOverride: null,
      logoUrl: null,
      updatedAt: null,
    };
  }
  const row = await db.queryOne<any>(
    `SELECT organization_name, default_palette, default_mode, allow_user_theme_override,
            primary_color_override, accent_color_override, logo_url, updated_at
     FROM organization_appearance_settings WHERE id = 1`
  );
  if (!row) {
    return {
      organizationName: null,
      defaultPalette: DEFAULT_ENTERPRISE_PALETTE_ID,
      defaultMode: DEFAULT_APPEARANCE_MODE,
      allowUserThemeOverride: true,
      primaryColorOverride: null,
      accentColorOverride: null,
      logoUrl: null,
      updatedAt: null,
    };
  }
  return {
    organizationName: row.organization_name || null,
    defaultPalette: normalizeEnterprisePaletteId(row.default_palette, DEFAULT_ENTERPRISE_PALETTE_ID),
    defaultMode: normalizeAppearanceMode(row.default_mode, DEFAULT_APPEARANCE_MODE),
    allowUserThemeOverride: row.allow_user_theme_override !== 0,
    primaryColorOverride: row.primary_color_override || null,
    accentColorOverride: row.accent_color_override || null,
    logoUrl: sanitizeStoredLogoUrl(row.logo_url),
    updatedAt: row.updated_at || null,
  };
}

async function readCompanyBranding(companyId: number): Promise<CompanyBrandingRecord | null> {
  const db = getActiveDb();
  const company = await db.queryOne<{ id: number; code: string; name: string; logo_url: string | null }>(
    'SELECT id, code, name, logo_url FROM companies WHERE id = ?',
    [companyId]
  );
  if (!company) return null;

  const hasTable = await db.tableExists('company_branding_settings');
  const row = hasTable
    ? await db.queryOne<any>(
        `SELECT palette_id, default_mode, primary_color_override, accent_color_override, time_zone, updated_at
         FROM company_branding_settings WHERE company_id = ?`,
        [companyId]
      )
    : null;

  return {
    companyId: Number(company.id),
    companyCode: company.code,
    companyName: company.name,
    paletteId: row?.palette_id && isValidEnterprisePaletteId(row.palette_id) ? row.palette_id : null,
    defaultMode: row?.default_mode && isValidAppearanceMode(row.default_mode) ? row.default_mode : null,
    primaryColorOverride: row?.primary_color_override || null,
    accentColorOverride: row?.accent_color_override || null,
    logoUrl: sanitizeStoredLogoUrl(company.logo_url),
    timeZone: row?.time_zone || null,
    updatedAt: row?.updated_at || null,
  };
}

export function registerAppearanceRoutes(app: Express): void {
  // 1. Public non-sensitive organization defaults for Login view (zero secrets)
  app.get('/api/appearance/public', async (_req: Request, res: Response) => {
    try {
      const org = await readOrganizationAppearance();
      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        organizationName: org.organizationName,
        defaultPalette: org.defaultPalette,
        defaultMode: org.defaultMode,
        primaryColorOverride: org.primaryColorOverride,
        accentColorOverride: org.accentColorOverride,
        logoUrl: org.logoUrl,
      });
    } catch {
      return res.json({
        organizationName: null,
        defaultPalette: DEFAULT_ENTERPRISE_PALETTE_ID,
        defaultMode: DEFAULT_APPEARANCE_MODE,
        primaryColorOverride: null,
        accentColorOverride: null,
        logoUrl: null,
      });
    }
  });

  // 2. Effective appearance for authenticated user + authorized active company
  app.get('/api/appearance/effective', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const org = await readOrganizationAppearance();

      let companyBranding: CompanyBrandingRecord | null = null;
      const rawCompanyId = req.query.company_id;
      if (rawCompanyId !== undefined && String(rawCompanyId).trim() !== '' && String(rawCompanyId).toUpperCase() !== 'ALL') {
        const parsedId = Number(rawCompanyId);
        if (!Number.isInteger(parsedId) || parsedId <= 0) {
          throw new HttpError(400, 'Invalid company_id parameter.');
        }
        // Strictly enforce tenant isolation so a user cannot inspect another company's branding
        assertTenantAccess(currentUser, parsedId);
        companyBranding = await readCompanyBranding(parsedId);
      }

      const effectiveDefaultPalette = companyBranding?.paletteId || org.defaultPalette;
      const effectiveDefaultMode = companyBranding?.defaultMode || org.defaultMode;

      return res.json({
        organization: org,
        company: companyBranding,
        effectiveDefaults: {
          paletteId: effectiveDefaultPalette,
          mode: effectiveDefaultMode,
          primaryColorOverride: companyBranding?.primaryColorOverride || org.primaryColorOverride,
          accentColorOverride: companyBranding?.accentColorOverride || org.accentColorOverride,
          logoUrl: companyBranding?.logoUrl || org.logoUrl,
        },
        availablePalettes: ENTERPRISE_PALETTES.map((p) => ({
          id: p.id,
          name: p.name,
          description: p.description,
          primary: p.primary,
          accent: p.accent,
          sidebar: p.sidebar,
        })),
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // 3. Organization-wide appearance defaults (Admin RBAC: platform.settings.read / update)
  app.get('/api/admin/appearance/organization', async (_req: Request, res: Response) => {
    try {
      const org = await readOrganizationAppearance();
      return res.json(org);
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  app.put('/api/admin/appearance/organization', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const db = getActiveDb();
      const body = req.body || {};

      if (body.defaultPalette !== undefined && !isValidEnterprisePaletteId(body.defaultPalette)) {
        throw new HttpError(400, `Unsupported enterprise palette '${String(body.defaultPalette)}'.`);
      }
      if (body.defaultMode !== undefined && !isValidAppearanceMode(body.defaultMode)) {
        throw new HttpError(400, `Unsupported appearance mode '${String(body.defaultMode)}'. Must be light, dark, or system.`);
      }

      let primaryColorOverride: string | null = null;
      let accentColorOverride: string | null = null;
      try {
        primaryColorOverride = validateSafeHexColor(body.primaryColorOverride);
        accentColorOverride = validateSafeHexColor(body.accentColorOverride);
      } catch (hexErr: any) {
        throw new HttpError(400, hexErr?.message || 'Invalid hex colour value.');
      }

      const logoUrl = validateSafeLogoUrl(body.logoUrl);
      const organizationName =
        typeof body.organizationName === 'string' && body.organizationName.trim()
          ? body.organizationName.trim().slice(0, 140)
          : null;
      const defaultPalette = normalizeEnterprisePaletteId(body.defaultPalette, DEFAULT_ENTERPRISE_PALETTE_ID);
      const defaultMode = normalizeAppearanceMode(body.defaultMode, DEFAULT_APPEARANCE_MODE);
      const allowUserThemeOverride = body.allowUserThemeOverride === false ? 0 : 1;
      const nowIso = new Date().toISOString();

      const existing = await db.queryOne<{ id: number }>(
        'SELECT id FROM organization_appearance_settings WHERE id = 1'
      );
      if (existing) {
        await db.execute(
          `UPDATE organization_appearance_settings
           SET organization_name = ?, default_palette = ?, default_mode = ?,
               allow_user_theme_override = ?, primary_color_override = ?,
               accent_color_override = ?, logo_url = ?, updated_by_user_id = ?, updated_at = ?
           WHERE id = 1`,
          [
            organizationName,
            defaultPalette,
            defaultMode,
            allowUserThemeOverride,
            primaryColorOverride,
            accentColorOverride,
            logoUrl,
            currentUser.id,
            nowIso,
          ]
        );
      } else {
        await db.execute(
          `INSERT INTO organization_appearance_settings (
            id, organization_name, default_palette, default_mode, allow_user_theme_override,
            primary_color_override, accent_color_override, logo_url, updated_by_user_id, created_at, updated_at
          ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            organizationName,
            defaultPalette,
            defaultMode,
            allowUserThemeOverride,
            primaryColorOverride,
            accentColorOverride,
            logoUrl,
            currentUser.id,
            nowIso,
            nowIso,
          ]
        );
      }

      const updated = await readOrganizationAppearance();
      return res.json({ success: true, organization: updated });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // 4. Company-specific branding settings (Admin RBAC: master.companies.read / update)
  app.get('/api/admin/appearance/company/:companyId', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const companyId = Number(req.params.companyId);
      if (!Number.isInteger(companyId) || companyId <= 0) {
        throw new HttpError(400, 'Invalid companyId parameter.');
      }
      assertTenantAccess(currentUser, companyId);
      assertPermissionInScope(currentUser, 'master.companies.read', {
        companyId,
        allowSiteScopedWithinCompany: true,
      });
      const branding = await readCompanyBranding(companyId);
      if (!branding) {
        throw new HttpError(404, 'Company not found.');
      }
      return res.json(branding);
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  app.put('/api/admin/appearance/company/:companyId', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const companyId = Number(req.params.companyId);
      if (!Number.isInteger(companyId) || companyId <= 0) {
        throw new HttpError(400, 'Invalid companyId parameter.');
      }
      assertTenantAccess(currentUser, companyId);
      assertPermissionInScope(currentUser, 'master.companies.update', {
        companyId,
        requiresCompanyWide: true,
      });

      const db = getActiveDb();
      const company = await db.queryOne<{ id: number }>('SELECT id FROM companies WHERE id = ?', [companyId]);
      if (!company) {
        throw new HttpError(404, 'Company not found.');
      }

      const body = req.body || {};
      let paletteId: EnterprisePaletteId | null = null;
      if (body.paletteId !== undefined && body.paletteId !== null && body.paletteId !== '') {
        if (!isValidEnterprisePaletteId(body.paletteId)) {
          throw new HttpError(400, `Unsupported enterprise palette '${String(body.paletteId)}'.`);
        }
        paletteId = body.paletteId;
      }

      let defaultMode: AppearanceMode | null = null;
      if (body.defaultMode !== undefined && body.defaultMode !== null && body.defaultMode !== '') {
        if (!isValidAppearanceMode(body.defaultMode)) {
          throw new HttpError(400, `Unsupported appearance mode '${String(body.defaultMode)}'.`);
        }
        defaultMode = body.defaultMode;
      }

      let primaryColorOverride: string | null = null;
      let accentColorOverride: string | null = null;
      try {
        primaryColorOverride = validateSafeHexColor(body.primaryColorOverride);
        accentColorOverride = validateSafeHexColor(body.accentColorOverride);
      } catch (hexErr: any) {
        throw new HttpError(400, hexErr?.message || 'Invalid hex colour value.');
      }

      const logoUrl = body.logoUrl !== undefined ? validateSafeLogoUrl(body.logoUrl) : undefined;
      const timeZone =
        typeof body.timeZone === 'string' && body.timeZone.trim()
          ? body.timeZone.trim().slice(0, 80)
          : null;
      const nowIso = new Date().toISOString();

      await db.withTransaction(async (tx) => {
        if (logoUrl !== undefined) {
          await tx.execute('UPDATE companies SET logo_url = ?, updated_at = ? WHERE id = ?', [
            logoUrl,
            nowIso,
            companyId,
          ]);
        }

        const existing = await tx.queryOne<{ company_id: number }>(
          'SELECT company_id FROM company_branding_settings WHERE company_id = ?',
          [companyId]
        );
        if (existing) {
          await tx.execute(
            `UPDATE company_branding_settings
             SET palette_id = ?, default_mode = ?, primary_color_override = ?,
                 accent_color_override = ?, time_zone = ?, updated_by_user_id = ?, updated_at = ?
             WHERE company_id = ?`,
            [
              paletteId,
              defaultMode,
              primaryColorOverride,
              accentColorOverride,
              timeZone,
              currentUser.id,
              nowIso,
              companyId,
            ]
          );
        } else {
          await tx.execute(
            `INSERT INTO company_branding_settings (
              company_id, palette_id, default_mode, primary_color_override, accent_color_override,
              time_zone, updated_by_user_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              companyId,
              paletteId,
              defaultMode,
              primaryColorOverride,
              accentColorOverride,
              timeZone,
              currentUser.id,
              nowIso,
              nowIso,
            ]
          );
        }
      });

      const updated = await readCompanyBranding(companyId);
      return res.json({ success: true, company: updated });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });
}
