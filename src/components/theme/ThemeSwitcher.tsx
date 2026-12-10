import React, { useEffect, useRef, useState } from 'react';
import { Check, Monitor, Moon, Palette, RotateCcw, Sun } from 'lucide-react';
import {
  AppearanceMode,
  ENTERPRISE_PALETTES,
  EnterprisePaletteId,
} from '../../lib/theme.ts';
import { useTheme } from './ThemeProvider.tsx';

interface ThemeSwitcherProps {
  /** 'header' renders dark-chrome styling suitable for the top bar; 'surface' fits light/dark cards */
  variant?: 'header' | 'surface';
  compact?: boolean;
}

/**
 * Reusable compact ThemeSwitcher allowing instant switching between Light / Dark / System
 * and all 8 curated Enterprise Colour Palettes with keyboard accessibility.
 */
export const ThemeSwitcher: React.FC<ThemeSwitcherProps> = ({
  variant = 'header',
  compact = false,
}) => {
  const {
    paletteId,
    palette,
    mode,
    resolvedMode,
    usingOrganizationDefault,
    allowUserThemeOverride,
    setPalette,
    setMode,
    resetToOrganizationDefaults,
  } = useTheme();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  if (!allowUserThemeOverride) {
    return null;
  }

  const triggerClass =
    variant === 'header'
      ? 'inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md border border-white/15 bg-white/10 hover:bg-white/15 text-xs font-medium text-slate-100 transition-colors ap-focus-ring'
      : 'inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors ap-focus-ring';

  const ModeIcon = mode === 'system' ? Monitor : resolvedMode === 'dark' ? Moon : Sun;

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={triggerClass}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`Appearance: ${palette.name} (${mode})`}
      >
        <span
          className="w-2.5 h-2.5 rounded-sm shrink-0 border border-white/30"
          style={{ backgroundColor: palette.primary }}
        />
        <ModeIcon className="w-3.5 h-3.5 shrink-0" />
        {!compact && <span className="hidden xl:inline max-w-[110px] truncate">{palette.name}</span>}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Appearance & Theme Selector"
          className="absolute right-0 mt-1.5 w-80 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg z-50 p-3.5 text-slate-900 dark:text-slate-100"
        >
          <div className="flex items-center justify-between mb-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
              <Palette className="w-3.5 h-3.5 ap-text-primary" />
              <span>Enterprise Appearance</span>
            </div>
            {!usingOrganizationDefault && (
              <button
                type="button"
                onClick={() => {
                  void resetToOrganizationDefaults();
                }}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white"
              >
                <RotateCcw className="w-3 h-3" />
                Org Default
              </button>
            )}
          </div>

          <div className="mb-3">
            <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1.5">
              Appearance Mode
            </div>
            <div className="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="Appearance Mode">
              {(
                [
                  { id: 'light', label: 'Light', icon: Sun },
                  { id: 'dark', label: 'Dark', icon: Moon },
                  { id: 'system', label: 'System', icon: Monitor },
                ] as const
              ).map(({ id, label, icon: Icon }) => {
                const active = mode === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => {
                      void setMode(id);
                    }}
                    className={`flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-md text-xs font-medium border transition-colors ${
                      active
                        ? 'ap-badge-primary border font-semibold'
                        : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1.5">
              Colour Palette ({ENTERPRISE_PALETTES.length} Enterprise Themes)
            </div>
            <div className="grid grid-cols-1 gap-1 max-h-64 overflow-y-auto pr-0.5">
              {ENTERPRISE_PALETTES.map((p) => {
                const selected = p.id === paletteId;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      void setPalette(p.id);
                    }}
                    className={`flex items-center justify-between w-full px-2.5 py-2 rounded-md border text-left transition-colors ${
                      selected
                        ? 'ap-badge-primary border'
                        : 'border-transparent hover:bg-slate-50 dark:hover:bg-slate-800/80 text-slate-700 dark:text-slate-200'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="flex items-center shrink-0 rounded overflow-hidden border border-slate-200 dark:border-slate-700">
                        <span className="w-3 h-5 block" style={{ backgroundColor: p.sidebar }} />
                        <span className="w-3 h-5 block" style={{ backgroundColor: p.primary }} />
                        <span className="w-2.5 h-5 block" style={{ backgroundColor: p.accent }} />
                      </div>
                      <span className="text-xs font-medium truncate">{p.name}</span>
                    </div>
                    {selected && <Check className="w-3.5 h-3.5 shrink-0" />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

interface EnterprisePalettePickerProps {
  selectedPaletteId: EnterprisePaletteId | null;
  selectedMode: AppearanceMode | null;
  onSelectPalette: (paletteId: EnterprisePaletteId) => void;
  onSelectMode: (mode: AppearanceMode) => void;
  allowInheritOption?: boolean;
  onClearInherit?: () => void;
  compact?: boolean;
}

/**
 * Full-width enterprise palette & mode selector grid with live visual swatch previews.
 * Reused across Personal Appearance Settings, Installation Wizard Step 6, and Admin Branding.
 */
export const EnterprisePalettePicker: React.FC<EnterprisePalettePickerProps> = ({
  selectedPaletteId,
  selectedMode,
  onSelectPalette,
  onSelectMode,
  allowInheritOption = false,
  onClearInherit,
  compact = false,
}) => {
  return (
    <div className="space-y-4">
      <div>
        <div className="flex items-center justify-between mb-2">
          <label className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Appearance Mode
          </label>
          {allowInheritOption && onClearInherit && (
            <button
              type="button"
              onClick={onClearInherit}
              className="text-xs font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
            >
              Inherit Default
            </button>
          )}
        </div>
        <div className="grid grid-cols-3 gap-2">
          {(
            [
              { id: 'light', label: 'Light Mode', icon: Sun },
              { id: 'dark', label: 'Dark Mode', icon: Moon },
              { id: 'system', label: 'System Auto', icon: Monitor },
            ] as const
          ).map(({ id, label, icon: Icon }) => {
            const active = selectedMode === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => onSelectMode(id)}
                className={`flex items-center justify-center gap-2 px-3 py-2 rounded-lg border text-xs font-medium transition-colors ap-focus-ring ${
                  active
                    ? 'ap-badge-primary border font-semibold'
                    : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div>
        <div className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
          Enterprise Colour Palette
        </div>
        <div className={`grid gap-2.5 ${compact ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-4'}`}>
          {ENTERPRISE_PALETTES.map((p) => {
            const active = selectedPaletteId === p.id;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => onSelectPalette(p.id)}
                className={`group flex flex-col text-left rounded-lg border p-2.5 transition-colors ap-focus-ring ${
                  active
                    ? 'border-[var(--ap-primary)] bg-[var(--ap-primary-soft)]'
                    : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/60 hover:border-slate-300 dark:hover:border-slate-600'
                }`}
              >
                {/* Mini chrome preview bar */}
                <div className="w-full h-9 rounded-md overflow-hidden border border-slate-200/80 dark:border-slate-700 flex mb-2">
                  <div className="w-1/4 h-full" style={{ backgroundColor: p.sidebar }} />
                  <div className="flex-1 h-full bg-slate-50 dark:bg-slate-900 p-1.5 flex flex-col justify-between">
                    <div className="flex items-center gap-1">
                      <span className="h-1.5 w-8 rounded-sm" style={{ backgroundColor: p.primary }} />
                      <span className="h-1.5 w-4 rounded-sm" style={{ backgroundColor: p.accent }} />
                    </div>
                    <div className="h-1.5 w-12 rounded-sm bg-slate-200 dark:bg-slate-700" />
                  </div>
                </div>
                <div className="flex items-center justify-between gap-1.5">
                  <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                    {p.name}
                  </span>
                  {active && <Check className="w-3.5 h-3.5 ap-text-primary shrink-0" />}
                </div>
                <div className="flex items-center gap-1.5 mt-1 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                  <span>{p.primary}</span>
                  <span>·</span>
                  <span>{p.accent}</span>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};
