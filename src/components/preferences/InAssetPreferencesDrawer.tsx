import React, { useState, useEffect, useRef } from 'react';
import { InAssetWorkspace, User } from '../../types/inasset.ts';
import { fetchJson } from '../../lib/api.ts';
import {
  AppearanceMode,
  EnterprisePaletteId,
  ThemeMode,
  getUserPrefsStorageKey,
  resolveAppearanceMode,
} from '../../lib/theme.ts';
import { HUB_APP_MAP, getUserAllowedApps } from '../../lib/hubApps.ts';
import { useTheme } from '../theme/ThemeProvider.tsx';
import { EnterprisePalettePicker } from '../theme/ThemeSwitcher.tsx';
import {
  X,
  Sliders,
  Layout,
  Table,
  RotateCcw,
  Save,
  Monitor,
  CheckCircle2,
  Palette,
} from 'lucide-react';

export interface UserPreferencesData {
  theme: ThemeMode;
  sidebarCollapsed: boolean;
  defaultLandingWorkspace?: InAssetWorkspace;
  gridDensity: 'compact' | 'comfortable';
  defaultPageSize: number;
  highlightOverdue: boolean;
  dateFormat: 'YYYY-MM-DD' | 'DD/MM/YYYY';
  numberFormat: 'IN' | 'INTL';
}

const DEFAULT_PREFS: UserPreferencesData = {
  theme: 'light',
  sidebarCollapsed: false,
  defaultLandingWorkspace: 'hub',
  gridDensity: 'comfortable',
  defaultPageSize: 25,
  highlightOverdue: true,
  dateFormat: 'YYYY-MM-DD',
  numberFormat: 'IN',
};

interface InAssetPreferencesDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  currentUser: User | null;
  currentTheme?: ThemeMode;
  onThemePreview?: (theme: ThemeMode) => void;
  onPreferencesChange?: (prefs: UserPreferencesData) => void;
  onResetGridPreferences?: () => void;
}

export const InAssetPreferencesDrawer: React.FC<InAssetPreferencesDrawerProps> = ({
  isOpen,
  onClose,
  currentUser,
  currentTheme = 'light',
  onThemePreview,
  onPreferencesChange,
  onResetGridPreferences,
}) => {
  const {
    paletteId,
    mode,
    usingOrganizationDefault,
    allowUserThemeOverride,
    organizationDefaults,
    savePersonalAppearance,
    resetToOrganizationDefaults,
    previewAppearance,
    syncForSession,
  } = useTheme();

  const [prefs, setPrefs] = useState<UserPreferencesData>({ ...DEFAULT_PREFS, theme: currentTheme });
  const [draftPalette, setDraftPalette] = useState<EnterprisePaletteId>(paletteId);
  const [draftMode, setDraftMode] = useState<AppearanceMode>(mode);
  const [draftUseOrgDefault, setDraftUseOrgDefault] = useState<boolean>(usingOrganizationDefault);
  const [saving, setSaving] = useState(false);
  const [savedSuccess, setSavedSuccess] = useState(false);
  const userEditedAppearanceRef = useRef(false);

  // Load preferences from backend / user-specific localStorage only when drawer opens or user changes
  useEffect(() => {
    if (!isOpen) return;

    let cancelled = false;
    userEditedAppearanceRef.current = false;
    setDraftPalette(paletteId);
    setDraftMode(mode);
    setDraftUseOrgDefault(usingOrganizationDefault);

    const loadPrefs = async () => {
      const userKey = getUserPrefsStorageKey(currentUser?.id);
      let local: Partial<UserPreferencesData> = {};
      try {
        const item = localStorage.getItem(userKey);
        if (item) local = JSON.parse(item);
      } catch {}

      try {
        const res = await fetchJson<{ preferences: Record<string, any> }>('/api/user/preferences');
        if (cancelled) return;
        if (res && res.preferences && res.preferences.global_ui) {
          setPrefs((prev) => ({
            ...DEFAULT_PREFS,
            ...local,
            ...res.preferences.global_ui,
            theme: userEditedAppearanceRef.current ? prev.theme : resolveAppearanceMode(mode),
          }));
          return;
        }
      } catch {
        // Fallback to local
      }

      if (cancelled) return;
      setPrefs((prev) => ({
        ...DEFAULT_PREFS,
        ...local,
        theme: userEditedAppearanceRef.current ? prev.theme : resolveAppearanceMode(mode),
      }));
    };

    void loadPrefs();

    return () => {
      cancelled = true;
    };
  }, [isOpen, currentUser?.id, paletteId, mode, usingOrganizationDefault]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (userEditedAppearanceRef.current) {
          void syncForSession(currentUser?.id ?? null);
        }
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, currentUser?.id, onClose, syncForSession]);

  if (!isOpen) return null;

  const handleDraftPalette = (nextPalette: EnterprisePaletteId) => {
    userEditedAppearanceRef.current = true;
    setDraftUseOrgDefault(false);
    setDraftPalette(nextPalette);
    previewAppearance(nextPalette, draftMode, null);
  };

  const handleDraftMode = (nextMode: AppearanceMode) => {
    userEditedAppearanceRef.current = true;
    setDraftUseOrgDefault(false);
    setDraftMode(nextMode);
    const resolved = resolveAppearanceMode(nextMode);
    setPrefs((p) => ({ ...p, theme: resolved }));
    previewAppearance(draftPalette, nextMode, null);
    if (onThemePreview) {
      onThemePreview(resolved);
    }
  };

  const handleResetAppearanceToOrgDefault = () => {
    userEditedAppearanceRef.current = true;
    setDraftUseOrgDefault(true);
    setDraftPalette(organizationDefaults.defaultPalette);
    setDraftMode(organizationDefaults.defaultMode);
    const resolved = resolveAppearanceMode(organizationDefaults.defaultMode);
    setPrefs((p) => ({ ...p, theme: resolved }));
    previewAppearance(
      organizationDefaults.defaultPalette,
      organizationDefaults.defaultMode,
      {
        primaryColorOverride: organizationDefaults.primaryColorOverride,
        accentColorOverride: organizationDefaults.accentColorOverride,
      }
    );
    if (onThemePreview) {
      onThemePreview(resolved);
    }
  };

  const handleCancel = () => {
    if (userEditedAppearanceRef.current) {
      void syncForSession(currentUser?.id ?? null);
    }
    onClose();
  };

  const handleSave = async () => {
    setSaving(true);
    const userKey = getUserPrefsStorageKey(currentUser?.id);
    const resolvedMode = resolveAppearanceMode(
      draftUseOrgDefault ? organizationDefaults.defaultMode : draftMode
    );
    const nextPrefsToSave: UserPreferencesData & Record<string, any> = {
      ...prefs,
      theme: resolvedMode,
      appearance_palette: draftUseOrgDefault ? null : draftPalette,
      appearance_mode: draftUseOrgDefault ? null : draftMode,
      appearance_use_org_default: draftUseOrgDefault,
    };

    try {
      localStorage.setItem(userKey, JSON.stringify(nextPrefsToSave));

      await fetchJson('/api/user/preferences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preference_key: 'global_ui',
          preference_value: nextPrefsToSave,
        }),
      });

      if (allowUserThemeOverride) {
        if (draftUseOrgDefault) {
          await resetToOrganizationDefaults();
        } else {
          await savePersonalAppearance(draftPalette, draftMode);
        }
      }

      if (onPreferencesChange) {
        onPreferencesChange(nextPrefsToSave);
      }

      setSavedSuccess(true);
      setTimeout(() => {
        setSavedSuccess(false);
        onClose();
      }, 650);
    } catch (err) {
      console.error('Failed to save preferences to server', err);
      if (allowUserThemeOverride) {
        if (draftUseOrgDefault) {
          await resetToOrganizationDefaults();
        } else {
          await savePersonalAppearance(draftPalette, draftMode);
        }
      }
      if (onPreferencesChange) onPreferencesChange(nextPrefsToSave);
      setSavedSuccess(true);
      setTimeout(() => {
        setSavedSuccess(false);
        onClose();
      }, 650);
    } finally {
      setSaving(false);
    }
  };

  const handleResetToDefaults = () => {
    handleResetAppearanceToOrgDefault();
    setPrefs({
      ...DEFAULT_PREFS,
      theme: resolveAppearanceMode(organizationDefaults.defaultMode),
    });
    const userKey = getUserPrefsStorageKey(currentUser?.id);
    localStorage.removeItem(userKey);
    if (onResetGridPreferences) {
      onResetGridPreferences();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 overflow-hidden bg-slate-950/60 backdrop-blur-xs flex justify-end animate-in fade-in duration-150"
      role="dialog"
      aria-modal="true"
      aria-label="My Display & Grid Preferences"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleCancel();
      }}
    >
      <div className="w-full max-w-md bg-white dark:bg-slate-900 h-full shadow-2xl flex flex-col justify-between border-l border-slate-200 dark:border-slate-800 animate-in slide-in-from-right duration-200">
        {/* Drawer Header */}
        <div className="p-4 sm:p-5 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-950/60">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200 dark:border-indigo-800/70 text-indigo-700 dark:text-indigo-300 flex items-center justify-center">
              <Sliders className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100 leading-tight">My Display & Grid Preferences</h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                User: <span className="font-semibold text-slate-700 dark:text-slate-200">{currentUser?.display_name || 'Standard User'}</span>
              </p>
            </div>
          </div>
          <button
            onClick={handleCancel}
            className="p-1 rounded-md text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-800 transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Drawer Content */}
        <div className="p-4 sm:p-6 overflow-y-auto space-y-6 text-xs text-slate-700 dark:text-slate-300 flex-1">
          {/* Section 0: Enterprise Appearance & Theme */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-bold text-slate-900 dark:text-slate-100 uppercase tracking-wider text-[11px] flex items-center gap-2">
                <Palette className="w-3.5 h-3.5 ap-text-primary" />
                <span>Appearance & Colour Theme</span>
              </h3>
              {allowUserThemeOverride && !draftUseOrgDefault && (
                <button
                  type="button"
                  onClick={handleResetAppearanceToOrgDefault}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold ap-text-primary hover:underline cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset to Org Default</span>
                </button>
              )}
            </div>

            <div className="bg-slate-50 dark:bg-slate-800/60 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
              {!allowUserThemeOverride ? (
                <div className="text-[11px] text-slate-600 dark:text-slate-300">
                  Personal theme overrides are managed centrally by your organization administrator.
                </div>
              ) : (
                <>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    {draftUseOrgDefault
                      ? 'Inheriting your organization / active company appearance defaults. Pick any mode or palette below to personalize your workspace.'
                      : 'Choose Light, Dark, or System mode and any of the 8 enterprise palettes. Click Save Preferences to persist across sessions.'}
                  </div>
                  <EnterprisePalettePicker
                    selectedPaletteId={draftPalette}
                    selectedMode={draftMode}
                    onSelectPalette={handleDraftPalette}
                    onSelectMode={handleDraftMode}
                    compact
                  />
                </>
              )}
            </div>
          </div>

          {/* Section 1: Navigation & Sidebar Layout */}
          <div className="space-y-3">
            <h3 className="font-bold text-slate-900 dark:text-slate-100 uppercase tracking-wider text-[11px] flex items-center gap-2">
              <Layout className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
              <span>Navigation & Layout</span>
            </h3>

            <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <div className="font-semibold text-slate-800 dark:text-slate-200">Sidebar Initial State</div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Keep navigation rail collapsed for wider data grids</div>
                </div>
                <button
                  type="button"
                  onClick={() => setPrefs((p) => ({ ...p, sidebarCollapsed: !p.sidebarCollapsed }))}
                  className={`w-11 h-6 rounded-full transition-colors relative cursor-pointer ${
                    prefs.sidebarCollapsed ? 'bg-indigo-600' : 'bg-slate-300'
                  }`}
                >
                  <span
                    className={`block w-4 h-4 rounded-full bg-white shadow-xs transition-transform absolute top-1 ${
                      prefs.sidebarCollapsed ? 'left-6' : 'left-1'
                    }`}
                  />
                </button>
              </div>

              {getUserAllowedApps(currentUser).length > 1 && (
                <div className="pt-3 border-t border-slate-200 dark:border-slate-700/80 space-y-1.5">
                  <label className="font-semibold text-slate-800 dark:text-slate-200 block">
                    Default Landing Workspace on Sign-In
                  </label>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Choose whether sign-in opens AssetPlus Hub or launches a specific app directly.
                  </p>
                  <select
                    value={prefs.defaultLandingWorkspace || 'hub'}
                    onChange={(e) =>
                      setPrefs((p) => ({
                        ...p,
                        defaultLandingWorkspace: e.target.value as InAssetWorkspace,
                      }))
                    }
                    className="w-full p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 font-medium text-xs"
                  >
                    <option value="hub">AssetPlus Hub (Recommended Launcher)</option>
                    {getUserAllowedApps(currentUser).map((appId) => (
                      <option key={appId} value={appId}>
                        {HUB_APP_MAP[appId]?.name || appId}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          </div>

          {/* Section 2: DataGrid Table Settings */}
          <div className="space-y-3">
            <h3 className="font-bold text-slate-900 dark:text-slate-100 uppercase tracking-wider text-[11px] flex items-center gap-2">
              <Table className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
              <span>Enterprise DataGrid Display</span>
            </h3>

            <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-xl border border-slate-200 dark:border-slate-800 space-y-4">
              {/* Density Setting */}
              <div>
                <label className="font-semibold text-slate-800 dark:text-slate-200 block mb-1.5">Row Padding & Density</label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setPrefs((p) => ({ ...p, gridDensity: 'compact' }))}
                    className={`py-2 px-3 rounded-lg border text-center transition cursor-pointer font-medium ${
                      prefs.gridDensity === 'compact'
                        ? 'bg-indigo-50 dark:bg-indigo-950/60 border-indigo-500 text-indigo-700 dark:text-indigo-300 font-bold shadow-2xs'
                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    <div>Compact (6px)</div>
                    <div className="text-[10px] text-slate-400 font-normal">Maximum rows visible</div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setPrefs((p) => ({ ...p, gridDensity: 'comfortable' }))}
                    className={`py-2 px-3 rounded-lg border text-center transition cursor-pointer font-medium ${
                      prefs.gridDensity === 'comfortable'
                        ? 'bg-indigo-50 dark:bg-indigo-950/60 border-indigo-500 text-indigo-700 dark:text-indigo-300 font-bold shadow-2xs'
                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    <div>Comfortable (12px)</div>
                    <div className="text-[10px] text-slate-400 font-normal">Standard touch & read</div>
                  </button>
                </div>
              </div>

              {/* Default Page Size */}
              <div>
                <label className="font-semibold text-slate-800 dark:text-slate-200 block mb-1">Default Records per Page</label>
                <select
                  value={prefs.defaultPageSize}
                  onChange={(e) => setPrefs((p) => ({ ...p, defaultPageSize: Number(e.target.value) }))}
                  className="w-full py-1.5 px-3 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg text-xs font-semibold text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                >
                  <option value={10}>10 rows per page</option>
                  <option value={25}>25 rows per page (Recommended)</option>
                  <option value={50}>50 rows per page</option>
                  <option value={100}>100 rows per page (Broadband)</option>
                </select>
              </div>

              {/* Highlight Overdue Verifications */}
              <div className="flex items-center justify-between pt-1">
                <div>
                  <div className="font-semibold text-slate-800 dark:text-slate-200">Highlight Critical EOL & Audits</div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Subtle rose highlight on expired assets</div>
                </div>
                <button
                  type="button"
                  onClick={() => setPrefs((p) => ({ ...p, highlightOverdue: !p.highlightOverdue }))}
                  className={`w-11 h-6 rounded-full transition-colors relative cursor-pointer ${
                    prefs.highlightOverdue ? 'bg-indigo-600' : 'bg-slate-300 dark:bg-slate-700'
                  }`}
                >
                  <span
                    className={`block w-4 h-4 rounded-full bg-white shadow-xs transition-transform absolute top-1 ${
                      prefs.highlightOverdue ? 'left-6' : 'left-1'
                    }`}
                  />
                </button>
              </div>
            </div>
          </div>

          {/* Section 3: Localization & Currency */}
          <div className="space-y-3">
            <h3 className="font-bold text-slate-900 dark:text-slate-100 uppercase tracking-wider text-[11px] flex items-center gap-2">
              <Monitor className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
              <span>Regional Number Formatting</span>
            </h3>

            <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
              <div>
                <label className="font-semibold text-slate-800 dark:text-slate-200 block mb-1">Currency Grouping</label>
                <select
                  value={prefs.numberFormat}
                  onChange={(e) => setPrefs((p) => ({ ...p, numberFormat: e.target.value as any }))}
                  className="w-full py-1.5 px-3 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg text-xs font-semibold text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                >
                  <option value="IN">Indian Rupee Scale (Lakhs & Crores: ₹ 1,23,456)</option>
                  <option value="INTL">International Scale (Thousands & Millions: 123,456)</option>
                </select>
              </div>
            </div>
          </div>

          {/* Reset All Custom Grid Column Widths & Filters */}
          <div className="pt-2">
            <button
              type="button"
              onClick={handleResetToDefaults}
              className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 font-semibold transition cursor-pointer text-xs"
            >
              <RotateCcw className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
              <span>Reset Column Sizes, Reordering & Grid Filters</span>
            </button>
          </div>
        </div>

        {/* Drawer Footer Actions */}
        <div className="p-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex items-center justify-between">
          <button
            type="button"
            onClick={handleCancel}
            className="px-4 py-2 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-800 dark:hover:text-white hover:bg-slate-200 dark:hover:bg-slate-800 transition cursor-pointer"
          >
            Cancel
          </button>

          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="flex items-center gap-1.5 px-5 py-2 rounded-lg text-xs font-semibold ap-btn-primary shadow-xs transition cursor-pointer disabled:opacity-50"
          >
            {savedSuccess ? (
              <>
                <CheckCircle2 className="w-4 h-4 text-emerald-300" />
                <span>Saved & Applied!</span>
              </>
            ) : (
              <>
                <Save className="w-4 h-4" />
                <span>{saving ? 'Saving...' : 'Save Preferences'}</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
