import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { fetchJson } from '../../lib/api.ts';
import {
  AppearanceMode,
  BrandingColorOverrides,
  CompanyBrandingDefaults,
  DEFAULT_APPEARANCE_MODE,
  DEFAULT_ENTERPRISE_PALETTE_ID,
  ENTERPRISE_PALETTES,
  ENTERPRISE_PALETTE_MAP,
  EnterprisePaletteDefinition,
  EnterprisePaletteId,
  OrganizationAppearanceDefaults,
  ResolvedAppearanceMode,
  applyEnterpriseThemeToDocument,
  getEnterpriseChartPalette,
  isValidAppearanceMode,
  isValidEnterprisePaletteId,
  normalizeAppearanceMode,
  normalizeEnterprisePaletteId,
  persistEnterpriseAppearancePreference,
  readLocalGlobalUiPrefs,
  readStoredAnonymousAppearance,
  resolveAppearanceMode,
} from '../../lib/theme.ts';

export interface EnterpriseThemeContextValue {
  /** Effective active palette ID applied to the document */
  paletteId: EnterprisePaletteId;
  /** Active palette definition object */
  palette: EnterprisePaletteDefinition;
  /** Effective active appearance mode ('light' | 'dark' | 'system') */
  mode: AppearanceMode;
  /** Resolved mode actually applied ('light' | 'dark') */
  resolvedMode: ResolvedAppearanceMode;
  /** Whether the user is inheriting organization/company defaults */
  usingOrganizationDefault: boolean;
  /** Whether the organization allows personal user theme overrides */
  allowUserThemeOverride: boolean;
  /** Organization-level appearance defaults */
  organizationDefaults: OrganizationAppearanceDefaults;
  /** Active company branding (when a specific company is selected) */
  companyBranding: CompanyBrandingDefaults | null;
  /** Accessible multi-series chart colour array for current palette + light/dark mode */
  chartPalette: readonly string[];
  /** All 8 supported enterprise palettes */
  availablePalettes: readonly EnterprisePaletteDefinition[];
  /** Update user's personal palette (instant live apply + persistence) */
  setPalette: (paletteId: EnterprisePaletteId) => Promise<void>;
  /** Update user's personal Light / Dark / System mode (instant live apply + persistence) */
  setMode: (mode: AppearanceMode) => Promise<void>;
  /** Save both palette and mode together */
  savePersonalAppearance: (paletteId: EnterprisePaletteId, mode: AppearanceMode) => Promise<void>;
  /** Clear personal override and revert to organization / active company defaults */
  resetToOrganizationDefaults: () => Promise<void>;
  /** Preview a palette/mode/overrides locally (e.g., Installation Wizard or Admin Branding preview) */
  previewAppearance: (
    paletteId: EnterprisePaletteId,
    mode: AppearanceMode,
    overrides?: BrandingColorOverrides | null
  ) => void;
  /** Synchronize theme context for the authenticated user and active company */
  syncForSession: (userId: number | null, companyId?: number | null) => Promise<void>;
  /** Refresh public non-sensitive organization defaults for Login view */
  syncPublicDefaults: () => Promise<void>;
}

const DEFAULT_ORG_DEFAULTS: OrganizationAppearanceDefaults = {
  organizationName: null,
  defaultPalette: DEFAULT_ENTERPRISE_PALETTE_ID,
  defaultMode: DEFAULT_APPEARANCE_MODE,
  allowUserThemeOverride: true,
  primaryColorOverride: null,
  accentColorOverride: null,
  logoUrl: null,
};

const ThemeContext = createContext<EnterpriseThemeContextValue | null>(null);

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const initialAnon = useMemo(() => readStoredAnonymousAppearance(), []);

  const [activeUserId, setActiveUserId] = useState<number | null>(null);
  const [organizationDefaults, setOrganizationDefaults] =
    useState<OrganizationAppearanceDefaults>(DEFAULT_ORG_DEFAULTS);
  const [companyBranding, setCompanyBranding] = useState<CompanyBrandingDefaults | null>(null);
  const [personalPalette, setPersonalPalette] = useState<EnterprisePaletteId | null>(initialAnon.paletteId);
  const [personalMode, setPersonalMode] = useState<AppearanceMode | null>(initialAnon.mode);
  const [usingOrganizationDefault, setUsingOrganizationDefault] = useState<boolean>(false);
  const [systemTick, setSystemTick] = useState(0);
  const syncSeqRef = useRef(0);

  // Compute effective palette, mode, and optional brand colour overrides
  const orgEffectivePalette: EnterprisePaletteId =
    companyBranding?.paletteId || organizationDefaults.defaultPalette || DEFAULT_ENTERPRISE_PALETTE_ID;
  const orgEffectiveMode: AppearanceMode =
    companyBranding?.defaultMode || organizationDefaults.defaultMode || DEFAULT_APPEARANCE_MODE;

  const allowUserOverride = organizationDefaults.allowUserThemeOverride !== false;
  const effectivePaletteId: EnterprisePaletteId =
    allowUserOverride && !usingOrganizationDefault && personalPalette
      ? personalPalette
      : orgEffectivePalette;
  const effectiveMode: AppearanceMode =
    allowUserOverride && !usingOrganizationDefault && personalMode
      ? personalMode
      : orgEffectiveMode;

  const effectiveOverrides: BrandingColorOverrides | null = useMemo(() => {
    // Only apply org/company custom primary/accent hex overrides when inheriting org defaults
    // or when user has not explicitly picked a different personal palette.
    const matchesOrgPalette = effectivePaletteId === orgEffectivePalette;
    if (!matchesOrgPalette) return null;
    const primaryColorOverride =
      companyBranding?.primaryColorOverride || organizationDefaults.primaryColorOverride || null;
    const accentColorOverride =
      companyBranding?.accentColorOverride || organizationDefaults.accentColorOverride || null;
    if (!primaryColorOverride && !accentColorOverride) return null;
    return { primaryColorOverride, accentColorOverride };
  }, [effectivePaletteId, orgEffectivePalette, companyBranding, organizationDefaults]);

  const resolvedMode: ResolvedAppearanceMode = useMemo(() => {
    void systemTick;
    return resolveAppearanceMode(effectiveMode);
  }, [effectiveMode, systemTick]);

  // Apply CSS variables & dark class to document root synchronously on any change
  useEffect(() => {
    applyEnterpriseThemeToDocument(
      effectivePaletteId,
      effectiveMode,
      effectiveOverrides,
      true
    );
  }, [effectivePaletteId, effectiveMode, effectiveOverrides, systemTick]);

  // Listen to OS prefers-color-scheme changes when mode === 'system'
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setSystemTick((t) => t + 1);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const syncPublicDefaults = useCallback(async () => {
    const seq = ++syncSeqRef.current;
    try {
      const pub = await fetchJson<{
        organizationName?: string | null;
        defaultPalette?: string;
        defaultMode?: string;
        primaryColorOverride?: string | null;
        accentColorOverride?: string | null;
        logoUrl?: string | null;
      }>('/api/appearance/public');
      if (seq !== syncSeqRef.current) return;
      setOrganizationDefaults({
        organizationName: pub?.organizationName || null,
        defaultPalette: normalizeEnterprisePaletteId(pub?.defaultPalette, DEFAULT_ENTERPRISE_PALETTE_ID),
        defaultMode: normalizeAppearanceMode(pub?.defaultMode, DEFAULT_APPEARANCE_MODE),
        allowUserThemeOverride: true,
        primaryColorOverride: pub?.primaryColorOverride || null,
        accentColorOverride: pub?.accentColorOverride || null,
        logoUrl: pub?.logoUrl || null,
      });
      setCompanyBranding(null);
    } catch {
      // Non-fatal: keep defaults
    }
  }, []);

  const syncForSession = useCallback(async (userId: number | null, companyId?: number | null) => {
    const seq = ++syncSeqRef.current;
    setActiveUserId(userId);

    if (!userId) {
      setCompanyBranding(null);
      const anon = readStoredAnonymousAppearance();
      setPersonalPalette(anon.paletteId);
      setPersonalMode(anon.mode);
      setUsingOrganizationDefault(false);
      return;
    }

    // Immediate local cache hydration for the exact userId (zero cross-user leakage!)
    const localPrefs = readLocalGlobalUiPrefs(userId);
    if (localPrefs.appearance_use_org_default === true) {
      setUsingOrganizationDefault(true);
      setPersonalPalette(null);
      setPersonalMode(null);
    } else if (
      isValidEnterprisePaletteId(localPrefs.appearance_palette) ||
      isValidAppearanceMode(localPrefs.appearance_mode) ||
      localPrefs.theme === 'dark' ||
      localPrefs.theme === 'light'
    ) {
      setUsingOrganizationDefault(false);
      setPersonalPalette(
        isValidEnterprisePaletteId(localPrefs.appearance_palette)
          ? localPrefs.appearance_palette
          : null
      );
      setPersonalMode(
        isValidAppearanceMode(localPrefs.appearance_mode)
          ? localPrefs.appearance_mode
          : localPrefs.theme === 'dark' || localPrefs.theme === 'light'
          ? localPrefs.theme
          : null
      );
    } else {
      setUsingOrganizationDefault(true);
      setPersonalPalette(null);
      setPersonalMode(null);
    }

    // Fetch authoritative server organization/company appearance & user preferences in parallel
    try {
      const qs = companyId && Number.isInteger(companyId) && companyId > 0 ? `?company_id=${companyId}` : '';
      const [effectiveRes, prefsRes] = await Promise.all([
        fetchJson<{
          organization?: OrganizationAppearanceDefaults;
          company?: CompanyBrandingDefaults | null;
        }>(`/api/appearance/effective${qs}`).catch(() => null),
        fetchJson<{ preferences?: Record<string, any> }>('/api/user/preferences').catch(() => null),
      ]);

      if (seq !== syncSeqRef.current) return;

      if (effectiveRes?.organization) {
        setOrganizationDefaults({
          organizationName: effectiveRes.organization.organizationName || null,
          defaultPalette: normalizeEnterprisePaletteId(
            effectiveRes.organization.defaultPalette,
            DEFAULT_ENTERPRISE_PALETTE_ID
          ),
          defaultMode: normalizeAppearanceMode(
            effectiveRes.organization.defaultMode,
            DEFAULT_APPEARANCE_MODE
          ),
          allowUserThemeOverride: effectiveRes.organization.allowUserThemeOverride !== false,
          primaryColorOverride: effectiveRes.organization.primaryColorOverride || null,
          accentColorOverride: effectiveRes.organization.accentColorOverride || null,
          logoUrl: effectiveRes.organization.logoUrl || null,
        });
      }
      setCompanyBranding(effectiveRes?.company || null);

      const serverGlobal = prefsRes?.preferences?.global_ui;
      if (serverGlobal && typeof serverGlobal === 'object') {
        if (serverGlobal.appearance_use_org_default === true) {
          setUsingOrganizationDefault(true);
          setPersonalPalette(null);
          setPersonalMode(null);
        } else {
          const srvPalette = isValidEnterprisePaletteId(serverGlobal.appearance_palette)
            ? serverGlobal.appearance_palette
            : null;
          const srvMode = isValidAppearanceMode(serverGlobal.appearance_mode)
            ? serverGlobal.appearance_mode
            : serverGlobal.theme === 'dark' || serverGlobal.theme === 'light'
            ? (serverGlobal.theme as AppearanceMode)
            : null;
          if (srvPalette || srvMode) {
            setUsingOrganizationDefault(false);
            setPersonalPalette(srvPalette);
            setPersonalMode(srvMode);
          } else {
            setUsingOrganizationDefault(true);
            setPersonalPalette(null);
            setPersonalMode(null);
          }
        }
      }
    } catch {
      // Preserve local/default state gracefully
    }
  }, []);

  const setPalette = useCallback(
    async (nextPalette: EnterprisePaletteId) => {
      const safePalette = normalizeEnterprisePaletteId(nextPalette, DEFAULT_ENTERPRISE_PALETTE_ID);
      const nextMode = effectiveMode;
      setUsingOrganizationDefault(false);
      setPersonalPalette(safePalette);
      setPersonalMode(nextMode);
      await persistEnterpriseAppearancePreference({
        paletteId: safePalette,
        mode: nextMode,
        useOrganizationDefault: false,
        userId: activeUserId,
      });
    },
    [activeUserId, effectiveMode]
  );

  const setMode = useCallback(
    async (nextMode: AppearanceMode) => {
      const safeMode = normalizeAppearanceMode(nextMode, DEFAULT_APPEARANCE_MODE);
      const nextPalette = effectivePaletteId;
      setUsingOrganizationDefault(false);
      setPersonalPalette(nextPalette);
      setPersonalMode(safeMode);
      await persistEnterpriseAppearancePreference({
        paletteId: nextPalette,
        mode: safeMode,
        useOrganizationDefault: false,
        userId: activeUserId,
      });
    },
    [activeUserId, effectivePaletteId]
  );

  const savePersonalAppearance = useCallback(
    async (nextPalette: EnterprisePaletteId, nextMode: AppearanceMode) => {
      const safePalette = normalizeEnterprisePaletteId(nextPalette, DEFAULT_ENTERPRISE_PALETTE_ID);
      const safeMode = normalizeAppearanceMode(nextMode, DEFAULT_APPEARANCE_MODE);
      setUsingOrganizationDefault(false);
      setPersonalPalette(safePalette);
      setPersonalMode(safeMode);
      await persistEnterpriseAppearancePreference({
        paletteId: safePalette,
        mode: safeMode,
        useOrganizationDefault: false,
        userId: activeUserId,
      });
    },
    [activeUserId]
  );

  const resetToOrganizationDefaults = useCallback(async () => {
    setUsingOrganizationDefault(true);
    setPersonalPalette(null);
    setPersonalMode(null);
    await persistEnterpriseAppearancePreference({
      paletteId: null,
      mode: null,
      useOrganizationDefault: true,
      userId: activeUserId,
    });
  }, [activeUserId]);

  const previewAppearance = useCallback(
    (
      nextPalette: EnterprisePaletteId,
      nextMode: AppearanceMode,
      overrides?: BrandingColorOverrides | null
    ) => {
      applyEnterpriseThemeToDocument(nextPalette, nextMode, overrides, false);
    },
    []
  );

  const value = useMemo<EnterpriseThemeContextValue>(
    () => ({
      paletteId: effectivePaletteId,
      palette: ENTERPRISE_PALETTE_MAP[effectivePaletteId] || ENTERPRISE_PALETTE_MAP[DEFAULT_ENTERPRISE_PALETTE_ID],
      mode: effectiveMode,
      resolvedMode,
      usingOrganizationDefault,
      allowUserThemeOverride: allowUserOverride,
      organizationDefaults,
      companyBranding,
      chartPalette: getEnterpriseChartPalette(effectivePaletteId, resolvedMode),
      availablePalettes: ENTERPRISE_PALETTES,
      setPalette,
      setMode,
      savePersonalAppearance,
      resetToOrganizationDefaults,
      previewAppearance,
      syncForSession,
      syncPublicDefaults,
    }),
    [
      effectivePaletteId,
      effectiveMode,
      resolvedMode,
      usingOrganizationDefault,
      allowUserOverride,
      organizationDefaults,
      companyBranding,
      setPalette,
      setMode,
      savePersonalAppearance,
      resetToOrganizationDefaults,
      previewAppearance,
      syncForSession,
      syncPublicDefaults,
    ]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
};

export function useTheme(): EnterpriseThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme() must be called inside <ThemeProvider>.');
  }
  return ctx;
}
