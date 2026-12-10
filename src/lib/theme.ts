import { fetchJson } from './api.ts';
import {
  AppearanceMode,
  BrandingColorOverrides,
  DEFAULT_APPEARANCE_MODE,
  DEFAULT_ENTERPRISE_PALETTE_ID,
  ENTERPRISE_PALETTES,
  ENTERPRISE_PALETTE_MAP,
  EnterprisePaletteDefinition,
  EnterprisePaletteId,
  ResolvedAppearanceMode,
  buildThemeCssVariables,
  computeContrastRatio,
  computeRelativeLuminance,
  getEnterpriseChartPalette,
  isValidAppearanceMode,
  isValidEnterprisePaletteId,
  normalizeAppearanceMode,
  normalizeEnterprisePaletteId,
  pickAccessibleForeground,
  validateSafeHexColor,
} from '../../shared/enterpriseTheme.ts';

export {
  DEFAULT_APPEARANCE_MODE,
  DEFAULT_ENTERPRISE_PALETTE_ID,
  ENTERPRISE_PALETTES,
  ENTERPRISE_PALETTE_MAP,
  buildThemeCssVariables,
  computeContrastRatio,
  computeRelativeLuminance,
  getEnterpriseChartPalette,
  isValidAppearanceMode,
  isValidEnterprisePaletteId,
  normalizeAppearanceMode,
  normalizeEnterprisePaletteId,
  pickAccessibleForeground,
  validateSafeHexColor,
};
export type {
  AppearanceMode,
  BrandingColorOverrides,
  EnterprisePaletteDefinition,
  EnterprisePaletteId,
  ResolvedAppearanceMode,
};

/** Backward-compatible alias retained for existing callers */
export type ThemeMode = ResolvedAppearanceMode;

export const THEME_STORAGE_KEY = 'inasset_theme';
export const APPEARANCE_V2_STORAGE_KEY = 'inasset_appearance_v2';

export interface UserAppearancePreference {
  paletteId?: EnterprisePaletteId | null;
  mode?: AppearanceMode | null;
  useOrganizationDefault?: boolean;
}

export interface OrganizationAppearanceDefaults {
  organizationName: string | null;
  defaultPalette: EnterprisePaletteId;
  defaultMode: AppearanceMode;
  allowUserThemeOverride: boolean;
  primaryColorOverride: string | null;
  accentColorOverride: string | null;
  logoUrl: string | null;
}

export interface CompanyBrandingDefaults {
  companyId: number;
  companyCode: string;
  companyName: string;
  paletteId: EnterprisePaletteId | null;
  defaultMode: AppearanceMode | null;
  primaryColorOverride: string | null;
  accentColorOverride: string | null;
  logoUrl: string | null;
  timeZone: string | null;
}

export function getUserPrefsStorageKey(userId?: number | null): string {
  return userId ? `inasset_pref_user_${userId}` : 'inasset_pref_user_anon';
}

export function normalizeTheme(value: unknown): ResolvedAppearanceMode {
  return value === 'dark' ? 'dark' : 'light';
}

export function getSystemPreferredMode(): ResolvedAppearanceMode {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'light';
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function resolveAppearanceMode(mode: AppearanceMode): ResolvedAppearanceMode {
  if (mode === 'system') return getSystemPreferredMode();
  return mode === 'dark' ? 'dark' : 'light';
}

export function readStoredAnonymousAppearance(): {
  paletteId: EnterprisePaletteId;
  mode: AppearanceMode;
} {
  if (typeof window === 'undefined') {
    return {
      paletteId: DEFAULT_ENTERPRISE_PALETTE_ID,
      mode: DEFAULT_APPEARANCE_MODE,
    };
  }
  try {
    const rawV2 = localStorage.getItem(APPEARANCE_V2_STORAGE_KEY);
    if (rawV2) {
      const parsed = JSON.parse(rawV2);
      return {
        paletteId: normalizeEnterprisePaletteId(parsed?.paletteId, DEFAULT_ENTERPRISE_PALETTE_ID),
        mode: normalizeAppearanceMode(parsed?.mode, DEFAULT_APPEARANCE_MODE),
      };
    }
    const legacy = localStorage.getItem(THEME_STORAGE_KEY);
    return {
      paletteId: DEFAULT_ENTERPRISE_PALETTE_ID,
      mode: legacy === 'dark' ? 'dark' : 'light',
    };
  } catch {
    return {
      paletteId: DEFAULT_ENTERPRISE_PALETTE_ID,
      mode: DEFAULT_APPEARANCE_MODE,
    };
  }
}

export function writeStoredAnonymousAppearance(
  paletteId: EnterprisePaletteId,
  mode: AppearanceMode
): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(
      APPEARANCE_V2_STORAGE_KEY,
      JSON.stringify({ paletteId, mode })
    );
    localStorage.setItem(THEME_STORAGE_KEY, resolveAppearanceMode(mode));
  } catch {}
}

export function getInitialTheme(userId?: number | null): ResolvedAppearanceMode {
  if (typeof window === 'undefined') return 'light';
  try {
    if (userId) {
      const rawUserPrefs = localStorage.getItem(getUserPrefsStorageKey(userId));
      if (rawUserPrefs) {
        const parsed = JSON.parse(rawUserPrefs);
        if (isValidAppearanceMode(parsed?.appearance_mode)) {
          return resolveAppearanceMode(parsed.appearance_mode);
        }
        if (parsed?.theme === 'dark' || parsed?.theme === 'light') {
          return parsed.theme;
        }
      }
    }
    return resolveAppearanceMode(readStoredAnonymousAppearance().mode);
  } catch {
    return 'light';
  }
}

export function applyEnterpriseThemeToDocument(
  paletteId: EnterprisePaletteId,
  mode: AppearanceMode,
  overrides?: BrandingColorOverrides | null,
  persistAnonymousCache = true
): ResolvedAppearanceMode {
  const safePalette = normalizeEnterprisePaletteId(paletteId, DEFAULT_ENTERPRISE_PALETTE_ID);
  const safeMode = normalizeAppearanceMode(mode, DEFAULT_APPEARANCE_MODE);
  const resolved = resolveAppearanceMode(safeMode);
  const vars = buildThemeCssVariables(safePalette, resolved, overrides);

  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.classList.toggle('dark', resolved === 'dark');
    root.setAttribute('data-ap-palette', safePalette);
    root.setAttribute('data-ap-mode', safeMode);
    for (const [cssVar, val] of Object.entries(vars)) {
      root.style.setProperty(cssVar, val);
    }
  }

  if (persistAnonymousCache) {
    writeStoredAnonymousAppearance(safePalette, safeMode);
  }
  return resolved;
}

/** Backward-compatible helper retained for legacy callers */
export function applyTheme(theme: ResolvedAppearanceMode): void {
  const current = readStoredAnonymousAppearance();
  applyEnterpriseThemeToDocument(current.paletteId, theme, null, true);
}

export function readLocalGlobalUiPrefs(userId?: number | null): Record<string, any> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(getUserPrefsStorageKey(userId));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {}
  return {};
}

export function writeLocalGlobalUiPrefs(prefs: Record<string, any>, userId?: number | null): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(getUserPrefsStorageKey(userId), JSON.stringify(prefs));
    const mode = isValidAppearanceMode(prefs.appearance_mode)
      ? prefs.appearance_mode
      : prefs.theme === 'dark' || prefs.theme === 'light'
      ? prefs.theme
      : null;
    if (mode) {
      localStorage.setItem(THEME_STORAGE_KEY, resolveAppearanceMode(mode));
    }
  } catch {}
}

export async function persistEnterpriseAppearancePreference(params: {
  paletteId: EnterprisePaletteId | null;
  mode: AppearanceMode | null;
  useOrganizationDefault: boolean;
  userId?: number | null;
}): Promise<void> {
  const local = readLocalGlobalUiPrefs(params.userId);
  const patch: Record<string, any> = params.useOrganizationDefault
    ? {
        ...local,
        appearance_use_org_default: true,
        appearance_palette: null,
        appearance_mode: null,
      }
    : {
        ...local,
        appearance_use_org_default: false,
        appearance_palette: params.paletteId,
        appearance_mode: params.mode,
        theme: params.mode ? resolveAppearanceMode(params.mode) : local.theme,
      };
  writeLocalGlobalUiPrefs(patch, params.userId);

  if (!params.userId) return;

  try {
    const existing = await fetchJson<{ preferences?: Record<string, any> }>('/api/user/preferences');
    const serverGlobalUi =
      existing?.preferences?.global_ui && typeof existing.preferences.global_ui === 'object'
        ? existing.preferences.global_ui
        : {};
    const merged = { ...serverGlobalUi, ...patch };
    writeLocalGlobalUiPrefs(merged, params.userId);

    await fetchJson('/api/user/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        preference_key: 'global_ui',
        preference_value: merged,
      }),
    });
  } catch (err) {
    console.warn('Appearance preference saved locally; backend sync deferred', err);
  }
}

export async function persistThemePreference(
  theme: ResolvedAppearanceMode,
  userId?: number | null
): Promise<void> {
  const current = readStoredAnonymousAppearance();
  applyEnterpriseThemeToDocument(current.paletteId, theme, null, true);
  await persistEnterpriseAppearancePreference({
    paletteId: current.paletteId,
    mode: theme,
    useOrganizationDefault: false,
    userId,
  });
}
