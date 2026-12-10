import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Building2,
  CheckCircle2,
  Eye,
  Globe,
  Palette,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { Company, User } from '../../types/inasset.ts';
import { fetchJson } from '../../lib/api.ts';
import { hasPermission } from '../../lib/rbacClient.ts';
import {
  AppearanceMode,
  DEFAULT_APPEARANCE_MODE,
  DEFAULT_ENTERPRISE_PALETTE_ID,
  EnterprisePaletteId,
  validateSafeHexColor,
} from '../../lib/theme.ts';
import { sanitizeSafeLogoUrl } from '../../../shared/urlSafety.ts';
import { useTheme } from '../theme/ThemeProvider.tsx';
import { EnterprisePalettePicker } from '../theme/ThemeSwitcher.tsx';
import { StatutoryRuleTrigger } from '../help/StatutoryRuleTrigger.tsx';
import { TenantBrandLogo } from '../ui/EnterprisePrimitives.tsx';

interface OrganizationAppearanceState {
  organizationName: string;
  defaultPalette: EnterprisePaletteId;
  defaultMode: AppearanceMode;
  allowUserThemeOverride: boolean;
  primaryColorOverride: string;
  accentColorOverride: string;
  logoUrl: string;
  updatedAt: string | null;
}

interface CompanyBrandingState {
  companyId: number;
  companyCode: string;
  companyName: string;
  paletteId: EnterprisePaletteId | null;
  defaultMode: AppearanceMode | null;
  primaryColorOverride: string;
  accentColorOverride: string;
  logoUrl: string;
  timeZone: string;
  updatedAt: string | null;
}

interface EnterpriseAppearanceBrandingPanelProps {
  currentUser: User;
  companies: Company[];
  selectedCompanyId: number | null;
  onRefreshMasterData?: () => Promise<void>;
}

const DEFAULT_ORG_STATE: OrganizationAppearanceState = {
  organizationName: '',
  defaultPalette: DEFAULT_ENTERPRISE_PALETTE_ID,
  defaultMode: DEFAULT_APPEARANCE_MODE,
  allowUserThemeOverride: true,
  primaryColorOverride: '',
  accentColorOverride: '',
  logoUrl: '',
  updatedAt: null,
};

function validateHexInput(value: string, label: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    validateSafeHexColor(trimmed);
    return null;
  } catch {
    return `${label} must be a valid #RRGGBB hex colour (e.g. #2563EB).`;
  }
}

export const EnterpriseAppearanceBrandingPanel: React.FC<
  EnterpriseAppearanceBrandingPanelProps
> = ({ currentUser, companies, selectedCompanyId, onRefreshMasterData }) => {
  const { syncForSession, previewAppearance } = useTheme();

  const canReadOrg =
    hasPermission(currentUser, 'platform.settings.read') ||
    hasPermission(currentUser, 'platform.settings.update');
  const canUpdateOrg = hasPermission(currentUser, 'platform.settings.update');

  const [orgForm, setOrgForm] = useState<OrganizationAppearanceState>(DEFAULT_ORG_STATE);
  const [orgLoading, setOrgLoading] = useState(false);
  const [orgSaving, setOrgSaving] = useState(false);
  const [orgError, setOrgError] = useState<string | null>(null);
  const [orgSuccess, setOrgSuccess] = useState<string | null>(null);

  const [targetCompanyId, setTargetCompanyId] = useState<number | null>(() => {
    if (selectedCompanyId && companies.some((c) => c.id === selectedCompanyId)) {
      return selectedCompanyId;
    }
    return companies[0]?.id ?? null;
  });

  const canReadCompany = targetCompanyId
    ? hasPermission(currentUser, 'master.companies.read', targetCompanyId) ||
      hasPermission(currentUser, 'master.companies.update', targetCompanyId)
    : false;
  const canUpdateCompany = targetCompanyId
    ? hasPermission(currentUser, 'master.companies.update', targetCompanyId)
    : false;

  const [compForm, setCompForm] = useState<CompanyBrandingState | null>(null);
  const [compLoading, setCompLoading] = useState(false);
  const [compSaving, setCompSaving] = useState(false);
  const [compError, setCompError] = useState<string | null>(null);
  const [compSuccess, setCompSuccess] = useState<string | null>(null);
  const orgLogoInputRef = useRef<HTMLInputElement | null>(null);
  const compLogoInputRef = useRef<HTMLInputElement | null>(null);

  const readRasterLogoFile = (
    file: File | undefined,
    onDone: (dataUrl: string) => void,
    onErr: (msg: string) => void
  ) => {
    if (!file) return;
    const ALLOWED = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
    if (!ALLOWED.has(file.type.toLowerCase())) {
      onErr('Unsupported image type. Use PNG, JPEG, WebP, or GIF (SVG is blocked for security).');
      return;
    }
    if (file.size > 1.4 * 1024 * 1024) {
      onErr('Logo file size must be less than 1.4MB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') onDone(reader.result);
    };
    reader.readAsDataURL(file);
  };

  useEffect(() => {
    if (!targetCompanyId && companies.length > 0) {
      setTargetCompanyId(selectedCompanyId || companies[0].id);
    } else if (targetCompanyId && !companies.some((c) => c.id === targetCompanyId)) {
      setTargetCompanyId(companies[0]?.id ?? null);
    }
  }, [companies, selectedCompanyId, targetCompanyId]);

  const loadOrganizationSettings = useCallback(async () => {
    if (!canReadOrg) return;
    setOrgLoading(true);
    setOrgError(null);
    try {
      const data = await fetchJson<any>('/api/admin/appearance/organization', {
        skipCompanyHeader: true,
      });
      setOrgForm({
        organizationName: data?.organizationName || '',
        defaultPalette: data?.defaultPalette || DEFAULT_ENTERPRISE_PALETTE_ID,
        defaultMode: data?.defaultMode || DEFAULT_APPEARANCE_MODE,
        allowUserThemeOverride: data?.allowUserThemeOverride !== false,
        primaryColorOverride: data?.primaryColorOverride || '',
        accentColorOverride: data?.accentColorOverride || '',
        logoUrl: data?.logoUrl || '',
        updatedAt: data?.updatedAt || null,
      });
    } catch (err: any) {
      setOrgError(err?.message || 'Unable to load organization appearance settings.');
    } finally {
      setOrgLoading(false);
    }
  }, [canReadOrg]);

  const loadCompanyBranding = useCallback(async (companyId: number) => {
    setCompLoading(true);
    setCompError(null);
    setCompSuccess(null);
    try {
      const data = await fetchJson<any>(`/api/admin/appearance/company/${companyId}`);
      setCompForm({
        companyId: data.companyId,
        companyCode: data.companyCode,
        companyName: data.companyName,
        paletteId: data.paletteId || null,
        defaultMode: data.defaultMode || null,
        primaryColorOverride: data.primaryColorOverride || '',
        accentColorOverride: data.accentColorOverride || '',
        logoUrl: data.logoUrl || '',
        timeZone: data.timeZone || '',
        updatedAt: data.updatedAt || null,
      });
    } catch (err: any) {
      setCompError(err?.message || 'Unable to load company branding settings.');
      setCompForm(null);
    } finally {
      setCompLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOrganizationSettings();
  }, [loadOrganizationSettings]);

  useEffect(() => {
    if (targetCompanyId && canReadCompany) {
      void loadCompanyBranding(targetCompanyId);
    } else {
      setCompForm(null);
    }
  }, [targetCompanyId, canReadCompany, loadCompanyBranding]);

  const handleSaveOrg = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canUpdateOrg) return;
    const primaryErr = validateHexInput(orgForm.primaryColorOverride, 'Primary colour override');
    const accentErr = validateHexInput(orgForm.accentColorOverride, 'Accent colour override');
    if (primaryErr || accentErr) {
      setOrgError(primaryErr || accentErr);
      return;
    }
    if (orgForm.logoUrl.trim() && !sanitizeSafeLogoUrl(orgForm.logoUrl.trim())) {
      setOrgError('Organization Logo URL must be a valid local path (/...), http(s) URL, or PNG/JPEG/WebP/GIF image.');
      return;
    }

    setOrgSaving(true);
    setOrgError(null);
    setOrgSuccess(null);
    try {
      const res = await fetchJson<{ success: boolean; organization: any }>(
        '/api/admin/appearance/organization',
        {
          method: 'PUT',
          skipCompanyHeader: true,
          body: JSON.stringify({
            organizationName: orgForm.organizationName.trim() || null,
            defaultPalette: orgForm.defaultPalette,
            defaultMode: orgForm.defaultMode,
            allowUserThemeOverride: orgForm.allowUserThemeOverride,
            primaryColorOverride: orgForm.primaryColorOverride.trim() || null,
            accentColorOverride: orgForm.accentColorOverride.trim() || null,
            logoUrl: orgForm.logoUrl.trim() || null,
          }),
        }
      );
      if (res?.organization) {
        setOrgForm({
          organizationName: res.organization.organizationName || '',
          defaultPalette: res.organization.defaultPalette || DEFAULT_ENTERPRISE_PALETTE_ID,
          defaultMode: res.organization.defaultMode || DEFAULT_APPEARANCE_MODE,
          allowUserThemeOverride: res.organization.allowUserThemeOverride !== false,
          primaryColorOverride: res.organization.primaryColorOverride || '',
          accentColorOverride: res.organization.accentColorOverride || '',
          logoUrl: res.organization.logoUrl || '',
          updatedAt: res.organization.updatedAt || null,
        });
      }
      await syncForSession(currentUser.id, selectedCompanyId);
      setOrgSuccess('Organization default appearance saved and synchronized.');
    } catch (err: any) {
      setOrgError(err?.message || 'Failed to save organization appearance defaults.');
    } finally {
      setOrgSaving(false);
    }
  };

  const handlePreviewOrg = () => {
    const primaryErr = validateHexInput(orgForm.primaryColorOverride, 'Primary colour override');
    const accentErr = validateHexInput(orgForm.accentColorOverride, 'Accent colour override');
    if (primaryErr || accentErr) {
      setOrgError(primaryErr || accentErr);
      return;
    }
    if (orgForm.logoUrl.trim() && !sanitizeSafeLogoUrl(orgForm.logoUrl.trim())) {
      setOrgError('Organization Logo URL must be a valid local path (/...), http(s) URL, or PNG/JPEG/WebP/GIF image.');
      return;
    }
    setOrgError(null);
    previewAppearance(orgForm.defaultPalette, orgForm.defaultMode, {
      primaryColorOverride: orgForm.primaryColorOverride.trim() || null,
      accentColorOverride: orgForm.accentColorOverride.trim() || null,
    });
  };

  const handleSaveCompany = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetCompanyId || !compForm || !canUpdateCompany) return;
    const primaryErr = validateHexInput(compForm.primaryColorOverride, 'Company primary colour');
    const accentErr = validateHexInput(compForm.accentColorOverride, 'Company accent colour');
    if (primaryErr || accentErr) {
      setCompError(primaryErr || accentErr);
      return;
    }
    if (compForm.logoUrl.trim() && !sanitizeSafeLogoUrl(compForm.logoUrl.trim())) {
      setCompError('Company Logo URL must be a valid local path (/...), http(s) URL, or PNG/JPEG/WebP/GIF image.');
      return;
    }

    setCompSaving(true);
    setCompError(null);
    setCompSuccess(null);
    try {
      const res = await fetchJson<{ success: boolean; company: any }>(
        `/api/admin/appearance/company/${targetCompanyId}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            paletteId: compForm.paletteId || null,
            defaultMode: compForm.defaultMode || null,
            primaryColorOverride: compForm.primaryColorOverride.trim() || null,
            accentColorOverride: compForm.accentColorOverride.trim() || null,
            logoUrl: compForm.logoUrl.trim() || null,
            timeZone: compForm.timeZone.trim() || null,
          }),
        }
      );
      if (res?.company) {
        setCompForm({
          companyId: res.company.companyId,
          companyCode: res.company.companyCode,
          companyName: res.company.companyName,
          paletteId: res.company.paletteId || null,
          defaultMode: res.company.defaultMode || null,
          primaryColorOverride: res.company.primaryColorOverride || '',
          accentColorOverride: res.company.accentColorOverride || '',
          logoUrl: res.company.logoUrl || '',
          timeZone: res.company.timeZone || '',
          updatedAt: res.company.updatedAt || null,
        });
      }
      await syncForSession(currentUser.id, selectedCompanyId);
      if (onRefreshMasterData) {
        await onRefreshMasterData();
      }
      setCompSuccess(`Branding updated for ${compForm.companyName}.`);
    } catch (err: any) {
      setCompError(err?.message || 'Failed to save company branding.');
    } finally {
      setCompSaving(false);
    }
  };

  const handlePreviewCompany = () => {
    if (!compForm) return;
    const primaryErr = validateHexInput(compForm.primaryColorOverride, 'Company primary colour');
    const accentErr = validateHexInput(compForm.accentColorOverride, 'Company accent colour');
    if (primaryErr || accentErr) {
      setCompError(primaryErr || accentErr);
      return;
    }
    if (compForm.logoUrl.trim() && !sanitizeSafeLogoUrl(compForm.logoUrl.trim())) {
      setCompError('Company Logo URL must be a valid local path (/...), http(s) URL, or PNG/JPEG/WebP/GIF image.');
      return;
    }
    setCompError(null);
    previewAppearance(
      compForm.paletteId || orgForm.defaultPalette,
      compForm.defaultMode || orgForm.defaultMode,
      {
        primaryColorOverride: compForm.primaryColorOverride.trim() || orgForm.primaryColorOverride.trim() || null,
        accentColorOverride: compForm.accentColorOverride.trim() || orgForm.accentColorOverride.trim() || null,
      }
    );
  };

  if (!canReadOrg && !canReadCompany) {
    return (
      <div className="max-w-3xl mx-auto rounded-xl border ap-surface p-6 text-sm">
        <div className="flex items-start gap-3">
          <ShieldCheck className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
          <div>
            <h2 className="font-semibold text-base">Appearance Administration Restricted</h2>
            <p className="text-xs ap-text-muted mt-1">
              You do not have `platform.settings.read` or `master.companies.read` permissions to view organization or company branding settings. You can still manage your personal appearance from the top header switcher or My Preferences.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-6xl mx-auto">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Palette className="w-5 h-5 ap-text-primary" />
            <h1 className="text-xl font-bold tracking-tight">Enterprise Appearance & Branding</h1>
          </div>
          <p className="text-xs ap-text-muted mt-1">
            Configure organization-wide default palettes, Light/Dark/System mode policies, and per-company branding overrides with WCAG AA contrast safety.
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap self-start">
          <StatutoryRuleTrigger
            category="ALL"
            initialTab="platform"
            initialPlatformArea="BRANDING_APPEARANCE"
            label="Branding & Logo Guide"
            ruleBookRef="Org vs Company Precedence"
            pageTitleHint="Organization & Company Branding Hierarchy"
          />
          <button
            type="button"
            onClick={() => {
              void syncForSession(currentUser.id, selectedCompanyId);
              void loadOrganizationSettings();
              if (targetCompanyId && canReadCompany) {
                void loadCompanyBranding(targetCompanyId);
              }
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh Settings</span>
          </button>
        </div>
      </div>

      {/* Section 1: Organization-Wide Default Appearance */}
      {canReadOrg && (
        <form onSubmit={handleSaveOrg} autoComplete="off" className="rounded-xl border ap-surface shadow-xs overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg ap-badge-primary border flex items-center justify-center">
                <Globe className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-bold">Organization Default Appearance</h2>
                <p className="text-[11px] ap-text-muted">
                  Applies to sign-in screens and all users inheriting organization defaults (`platform.settings.update`).
                </p>
              </div>
            </div>
            {orgForm.updatedAt && (
              <span className="text-[11px] font-mono ap-text-muted">
                Updated: {new Date(orgForm.updatedAt).toLocaleString()}
              </span>
            )}
          </div>

          <div className="p-5 space-y-5">
            {orgError && (
              <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{orgError}</span>
              </div>
            )}
            {orgSuccess && (
              <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{orgSuccess}</span>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold mb-1.5">Organization Display Name</label>
                <input
                  type="text"
                  value={orgForm.organizationName}
                  disabled={!canUpdateOrg || orgLoading}
                  onChange={(e) => setOrgForm((s) => ({ ...s, organizationName: e.target.value }))}
                  placeholder="e.g. Apex Enterprise Group"
                  maxLength={140}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs disabled:opacity-60"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1.5">Organization Logo (Sign-in &amp; Default Header)</label>
                <div className="flex items-center gap-2">
                  <div className="w-9 h-9 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-900 p-1 flex items-center justify-center shrink-0">
                    {orgForm.logoUrl ? (
                      <img src={orgForm.logoUrl} alt="Org Logo" className="w-full h-full object-contain" />
                    ) : (
                      <Globe className="w-4 h-4 text-slate-400" />
                    )}
                  </div>
                  <input
                    type="text"
                    value={orgForm.logoUrl}
                    disabled={!canUpdateOrg || orgLoading}
                    onChange={(e) => setOrgForm((s) => ({ ...s, logoUrl: e.target.value }))}
                    placeholder="/org-logo-white.png or https://..."
                    className="flex-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs disabled:opacity-60"
                  />
                  <input
                    type="file"
                    ref={orgLogoInputRef}
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      readRasterLogoFile(
                        f,
                        (url) => {
                          setOrgError(null);
                          setOrgForm((s) => ({ ...s, logoUrl: url }));
                        },
                        (msg) => setOrgError(msg)
                      );
                    }}
                  />
                  {canUpdateOrg && (
                    <button
                      type="button"
                      onClick={() => orgLogoInputRef.current?.click()}
                      className="px-2.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0 inline-flex items-center gap-1"
                      title="Upload PNG/JPEG/WebP/GIF logo (<1.4MB)"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>Upload</span>
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className={canUpdateOrg ? '' : 'opacity-75 pointer-events-none'}>
              <EnterprisePalettePicker
                selectedPaletteId={orgForm.defaultPalette}
                selectedMode={orgForm.defaultMode}
                onSelectPalette={(paletteId) =>
                  setOrgForm((s) => ({ ...s, defaultPalette: paletteId }))
                }
                onSelectMode={(mode) => setOrgForm((s) => ({ ...s, defaultMode: mode }))}
              />
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-slate-200 dark:border-slate-800">
              <div>
                <label className="block text-xs font-semibold mb-1.5">
                  Optional Brand Primary Colour Override (`#RRGGBB`)
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={orgForm.primaryColorOverride}
                    disabled={!canUpdateOrg || orgLoading}
                    onChange={(e) =>
                      setOrgForm((s) => ({ ...s, primaryColorOverride: e.target.value }))
                    }
                    placeholder="Leave blank to use palette default"
                    className="flex-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono disabled:opacity-60"
                  />
                  <span
                    className="w-8 h-8 rounded-lg border border-slate-300 dark:border-slate-700 shrink-0"
                    style={{
                      backgroundColor:
                        /^#[0-9a-fA-F]{6}$/.test(orgForm.primaryColorOverride.trim())
                          ? orgForm.primaryColorOverride.trim()
                          : 'transparent',
                    }}
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1.5">
                  Optional Brand Accent Colour Override (`#RRGGBB`)
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={orgForm.accentColorOverride}
                    disabled={!canUpdateOrg || orgLoading}
                    onChange={(e) =>
                      setOrgForm((s) => ({ ...s, accentColorOverride: e.target.value }))
                    }
                    placeholder="Leave blank to use palette default"
                    className="flex-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono disabled:opacity-60"
                  />
                  <span
                    className="w-8 h-8 rounded-lg border border-slate-300 dark:border-slate-700 shrink-0"
                    style={{
                      backgroundColor:
                        /^#[0-9a-fA-F]{6}$/.test(orgForm.accentColorOverride.trim())
                          ? orgForm.accentColorOverride.trim()
                          : 'transparent',
                    }}
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between p-3 rounded-lg border border-slate-200 dark:border-slate-800 ap-surface-subtle">
              <div>
                <div className="text-xs font-semibold">Allow Personal User Theme Overrides</div>
                <div className="text-[11px] ap-text-muted">
                  When disabled, all users inherit organization and active company appearance defaults.
                </div>
              </div>
              <input
                type="checkbox"
                checked={orgForm.allowUserThemeOverride}
                disabled={!canUpdateOrg || orgLoading}
                onChange={(e) =>
                  setOrgForm((s) => ({ ...s, allowUserThemeOverride: e.target.checked }))
                }
                className="w-4 h-4 accent-[var(--ap-primary)] cursor-pointer"
              />
            </div>
          </div>

          <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 ap-surface-subtle">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handlePreviewOrg}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
              >
                <Eye className="w-3.5 h-3.5" />
                <span>Live Preview</span>
              </button>
              <button
                type="button"
                onClick={() => void syncForSession(currentUser.id, selectedCompanyId)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium ap-text-muted hover:text-slate-900 dark:hover:text-white transition cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Revert Preview</span>
              </button>
            </div>
            {canUpdateOrg && (
              <button
                type="submit"
                disabled={orgSaving || orgLoading}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold ap-btn-primary shadow-xs transition cursor-pointer disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{orgSaving ? 'Saving...' : 'Save Organization Appearance'}</span>
              </button>
            )}
          </div>
        </form>
      )}

      {/* Section 2: Company-Specific Branding Overrides */}
      {companies.length > 0 && (
        <form onSubmit={handleSaveCompany} autoComplete="off" className="rounded-xl border ap-surface shadow-xs overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg ap-badge-primary border flex items-center justify-center">
                <Building2 className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-bold">Company-Specific Branding</h2>
                <p className="text-[11px] ap-text-muted">
                  Override palette, appearance mode, logo, or time zone per authorized legal entity (`master.companies.update`).
                </p>
              </div>
            </div>

            <select
              value={targetCompanyId || ''}
              onChange={(e) => setTargetCompanyId(Number(e.target.value) || null)}
              className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold"
              aria-label="Select Company for Branding"
            >
              {companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.code} — {c.name}
                </option>
              ))}
            </select>
          </div>

          <div className="p-5 space-y-5">
            {compError && (
              <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{compError}</span>
              </div>
            )}
            {compSuccess && (
              <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{compSuccess}</span>
              </div>
            )}

            {compLoading || !compForm ? (
              <div className="text-xs ap-text-muted py-4">
                {canReadCompany
                  ? 'Loading company branding settings...'
                  : 'You do not have permission to inspect branding for this company.'}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-semibold mb-1.5">
                      Company Logo (Synced with Master Data &rarr; Legal Entities)
                    </label>
                    <div className="flex items-center gap-2">
                      <div className="w-9 h-9 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-1 flex items-center justify-center shrink-0 overflow-hidden">
                        {compForm.logoUrl ? (
                          <TenantBrandLogo
                            src={compForm.logoUrl}
                            alt={compForm.companyName}
                            surface="light"
                            className="w-full h-full"
                            imgClassName="w-full h-full object-contain"
                          />
                        ) : (
                          <Building2 className="w-4 h-4 text-slate-400" />
                        )}
                      </div>
                      <input
                        type="text"
                        value={compForm.logoUrl}
                        disabled={!canUpdateCompany}
                        onChange={(e) =>
                          setCompForm((s) => (s ? { ...s, logoUrl: e.target.value } : s))
                        }
                        placeholder="Leave blank to inherit Organization logo"
                        className="flex-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs disabled:opacity-60"
                      />
                      <input
                        type="file"
                        ref={compLogoInputRef}
                        accept="image/png,image/jpeg,image/webp,image/gif"
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          readRasterLogoFile(
                            f,
                            (url) => {
                              setCompError(null);
                              setCompForm((s) => (s ? { ...s, logoUrl: url } : s));
                            },
                            (msg) => setCompError(msg)
                          );
                        }}
                      />
                      {canUpdateCompany && (
                        <>
                          <button
                            type="button"
                            onClick={() => compLogoInputRef.current?.click()}
                            className="px-2.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0 inline-flex items-center gap-1"
                            title="Upload PNG/JPEG/WebP/GIF logo (<1.4MB)"
                          >
                            <Upload className="w-3.5 h-3.5" />
                            <span>Upload</span>
                          </button>
                          {compForm.logoUrl && (
                            <button
                              type="button"
                              onClick={() => setCompForm((s) => (s ? { ...s, logoUrl: '' } : s))}
                              className="px-2 py-2 text-rose-600 dark:text-rose-400 text-xs font-semibold hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg cursor-pointer shrink-0"
                            >
                              Clear
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold mb-1.5">Company Time Zone</label>
                    <input
                      type="text"
                      value={compForm.timeZone}
                      disabled={!canUpdateCompany}
                      onChange={(e) =>
                        setCompForm((s) => (s ? { ...s, timeZone: e.target.value } : s))
                      }
                      placeholder="e.g. Asia/Kolkata, UTC, America/New_York"
                      maxLength={80}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs disabled:opacity-60"
                    />
                  </div>
                </div>

                <div className={canUpdateCompany ? '' : 'opacity-75 pointer-events-none'}>
                  <EnterprisePalettePicker
                    selectedPaletteId={compForm.paletteId}
                    selectedMode={compForm.defaultMode}
                    allowInheritOption={true}
                    onClearInherit={() =>
                      setCompForm((s) => (s ? { ...s, paletteId: null, defaultMode: null } : s))
                    }
                    onSelectPalette={(paletteId) =>
                      setCompForm((s) => (s ? { ...s, paletteId } : s))
                    }
                    onSelectMode={(defaultMode) =>
                      setCompForm((s) => (s ? { ...s, defaultMode } : s))
                    }
                  />
                  {!compForm.paletteId && !compForm.defaultMode && (
                    <p className="text-[11px] ap-text-muted mt-2">
                      Currently inheriting Organization Default palette and mode. Select any palette or mode above to override specifically for {compForm.companyName}.
                    </p>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-slate-200 dark:border-slate-800">
                  <div>
                    <label className="block text-xs font-semibold mb-1.5">
                      Company Primary Colour Override (`#RRGGBB`)
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={compForm.primaryColorOverride}
                        disabled={!canUpdateCompany}
                        onChange={(e) =>
                          setCompForm((s) =>
                            s ? { ...s, primaryColorOverride: e.target.value } : s
                          )
                        }
                        placeholder="Inherit organization primary"
                        className="flex-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono disabled:opacity-60"
                      />
                      <span
                        className="w-8 h-8 rounded-lg border border-slate-300 dark:border-slate-700 shrink-0"
                        style={{
                          backgroundColor:
                            /^#[0-9a-fA-F]{6}$/.test(compForm.primaryColorOverride.trim())
                              ? compForm.primaryColorOverride.trim()
                              : 'transparent',
                        }}
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold mb-1.5">
                      Company Accent Colour Override (`#RRGGBB`)
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={compForm.accentColorOverride}
                        disabled={!canUpdateCompany}
                        onChange={(e) =>
                          setCompForm((s) =>
                            s ? { ...s, accentColorOverride: e.target.value } : s
                          )
                        }
                        placeholder="Inherit organization accent"
                        className="flex-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono disabled:opacity-60"
                      />
                      <span
                        className="w-8 h-8 rounded-lg border border-slate-300 dark:border-slate-700 shrink-0"
                        style={{
                          backgroundColor:
                            /^#[0-9a-fA-F]{6}$/.test(compForm.accentColorOverride.trim())
                              ? compForm.accentColorOverride.trim()
                              : 'transparent',
                        }}
                      />
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>

          {compForm && (
            <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 ap-surface-subtle">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handlePreviewCompany}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
                >
                  <Eye className="w-3.5 h-3.5" />
                  <span>Preview Company Theme</span>
                </button>
                <button
                  type="button"
                  onClick={() => void syncForSession(currentUser.id, selectedCompanyId)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium ap-text-muted hover:text-slate-900 dark:hover:text-white transition cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Revert Preview</span>
                </button>
              </div>
              {canUpdateCompany && (
                <button
                  type="submit"
                  disabled={compSaving}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold ap-btn-primary shadow-xs transition cursor-pointer disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{compSaving ? 'Saving...' : 'Save Company Branding'}</span>
                </button>
              )}
            </div>
          )}
        </form>
      )}
    </div>
  );
};
