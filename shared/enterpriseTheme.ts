/**
 * AssetPlus Enterprise Edition — Centralized Enterprise Theme & Appearance Engine (Wave 3A.1)
 *
 * Pure, isomorphic design-token module shared safely across frontend and backend:
 *  - Defines all 8 curated Enterprise Colour Palettes with WCAG 2.2 AA accessible
 *    derived light/dark tokens and consistent semantic status colours.
 *  - Supports independent Light / Dark / System appearance modes.
 *  - Strictly validates hex overrides (`^#[0-9A-Fa-f]{6}$`) to prevent CSS injection.
 *  - Provides centralized chart palette utilities for dashboards & analytics.
 *  - Zero external runtime dependencies (completely standalone).
 */

export type EnterprisePaletteId =
  | 'classic_enterprise'
  | 'midnight_enterprise'
  | 'sapphire_ice'
  | 'graphite_emerald'
  | 'oxford_copper'
  | 'indigo_lavender'
  | 'ocean_turquoise'
  | 'platinum_cobalt';

export type AppearanceMode = 'light' | 'dark' | 'system';
export type ResolvedAppearanceMode = 'light' | 'dark';

export interface EnterprisePaletteDefinition {
  id: EnterprisePaletteId;
  name: string;
  description: string;
  /** Exact base brand colours */
  primary: string;
  accent: string;
  sidebar: string;
  /** Derived accessible light-mode tokens */
  light: {
    primaryHover: string;
    primarySoft: string;
    primaryBorder: string;
    primaryForeground: string;
    accentHover: string;
    accentSoft: string;
    accentForeground: string;
    sidebarBorder: string;
    sidebarText: string;
    sidebarMuted: string;
    sidebarHoverBg: string;
    sidebarActiveBg: string;
    sidebarActiveText: string;
    headerBg: string;
    headerBorder: string;
    canvasBg: string;
    surfaceBg: string;
    surfaceSubtleBg: string;
    borderColor: string;
    textPrimary: string;
    textMuted: string;
    focusRing: string;
  };
  /** Derived accessible dark-mode tokens */
  dark: {
    primary: string;
    primaryHover: string;
    primarySoft: string;
    primaryBorder: string;
    primaryForeground: string;
    accent: string;
    accentHover: string;
    accentSoft: string;
    accentForeground: string;
    sidebarBg: string;
    sidebarBorder: string;
    sidebarText: string;
    sidebarMuted: string;
    sidebarHoverBg: string;
    sidebarActiveBg: string;
    sidebarActiveText: string;
    headerBg: string;
    headerBorder: string;
    canvasBg: string;
    surfaceBg: string;
    surfaceSubtleBg: string;
    borderColor: string;
    textPrimary: string;
    textMuted: string;
    focusRing: string;
  };
  /** Accessible chart series colours (light & dark) */
  chartSeriesLight: readonly string[];
  chartSeriesDark: readonly string[];
}

export const DEFAULT_ENTERPRISE_PALETTE_ID: EnterprisePaletteId = 'midnight_enterprise';
export const DEFAULT_APPEARANCE_MODE: AppearanceMode = 'light';

export const ENTERPRISE_PALETTES: readonly EnterprisePaletteDefinition[] = [
  {
    id: 'classic_enterprise',
    name: 'Classic Enterprise',
    description: 'Deep teal primary with warm burnt-orange accents and spruce navigation.',
    primary: '#0F766E',
    accent: '#EA580C',
    sidebar: '#134E4A',
    light: {
      primaryHover: '#115E59',
      primarySoft: '#F0FDFA',
      primaryBorder: '#99F6E4',
      primaryForeground: '#FFFFFF',
      accentHover: '#C2410C',
      accentSoft: '#FFF7ED',
      accentForeground: '#0F172A',
      sidebarBorder: '#115E59',
      sidebarText: '#E2F5F2',
      sidebarMuted: '#99C7C1',
      sidebarHoverBg: '#115E59',
      sidebarActiveBg: '#0F766E',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#134E4A',
      headerBorder: '#115E59',
      canvasBg: '#F8FAFC',
      surfaceBg: '#FFFFFF',
      surfaceSubtleBg: '#F1F5F9',
      borderColor: '#E2E8F0',
      textPrimary: '#0F172A',
      textMuted: '#475569',
      focusRing: '#0F766E',
    },
    dark: {
      primary: '#14B8A6',
      primaryHover: '#2DD4BF',
      primarySoft: 'rgba(20, 184, 166, 0.16)',
      primaryBorder: 'rgba(45, 212, 191, 0.35)',
      primaryForeground: '#042F2E',
      accent: '#FB923C',
      accentHover: '#FDBA74',
      accentSoft: 'rgba(251, 146, 60, 0.16)',
      accentForeground: '#431407',
      sidebarBg: '#0D3331',
      sidebarBorder: '#134E4A',
      sidebarText: '#E2F5F2',
      sidebarMuted: '#86B7B1',
      sidebarHoverBg: '#134E4A',
      sidebarActiveBg: '#0F766E',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#0B2B29',
      headerBorder: '#134E4A',
      canvasBg: '#0B1315',
      surfaceBg: '#111C1E',
      surfaceSubtleBg: '#162528',
      borderColor: '#1E3336',
      textPrimary: '#F1F5F9',
      textMuted: '#94A3B8',
      focusRing: '#2DD4BF',
    },
    chartSeriesLight: ['#0F766E', '#EA580C', '#0284C7', '#6366F1', '#D97706', '#059669'],
    chartSeriesDark: ['#2DD4BF', '#FB923C', '#38BDF8', '#818CF8', '#FBBF24', '#34D399'],
  },
  {
    id: 'midnight_enterprise',
    name: 'Midnight Enterprise',
    description: 'High-clarity cobalt blue with crisp sky accents and midnight slate chrome.',
    primary: '#2563EB',
    accent: '#38BDF8',
    sidebar: '#0F172A',
    light: {
      primaryHover: '#1D4ED8',
      primarySoft: '#EFF6FF',
      primaryBorder: '#BFDBFE',
      primaryForeground: '#FFFFFF',
      accentHover: '#0284C7',
      accentSoft: '#F0F9FF',
      accentForeground: '#082F49',
      sidebarBorder: '#1E293B',
      sidebarText: '#E2E8F0',
      sidebarMuted: '#94A3B8',
      sidebarHoverBg: '#1E293B',
      sidebarActiveBg: '#2563EB',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#0F172A',
      headerBorder: '#1E293B',
      canvasBg: '#F8FAFC',
      surfaceBg: '#FFFFFF',
      surfaceSubtleBg: '#F1F5F9',
      borderColor: '#E2E8F0',
      textPrimary: '#0F172A',
      textMuted: '#475569',
      focusRing: '#2563EB',
    },
    dark: {
      primary: '#60A5FA',
      primaryHover: '#93C5FD',
      primarySoft: 'rgba(59, 130, 246, 0.16)',
      primaryBorder: 'rgba(96, 165, 250, 0.35)',
      primaryForeground: '#0F172A',
      accent: '#38BDF8',
      accentHover: '#7DD3FC',
      accentSoft: 'rgba(56, 189, 248, 0.16)',
      accentForeground: '#082F49',
      sidebarBg: '#090F1D',
      sidebarBorder: '#1E293B',
      sidebarText: '#E2E8F0',
      sidebarMuted: '#94A3B8',
      sidebarHoverBg: '#1E293B',
      sidebarActiveBg: '#2563EB',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#0B1220',
      headerBorder: '#1E293B',
      canvasBg: '#020617',
      surfaceBg: '#0F172A',
      surfaceSubtleBg: '#1E293B',
      borderColor: '#1E293B',
      textPrimary: '#F8FAFC',
      textMuted: '#94A3B8',
      focusRing: '#60A5FA',
    },
    chartSeriesLight: ['#2563EB', '#0EA5E9', '#10B981', '#F59E0B', '#6366F1', '#E11D48'],
    chartSeriesDark: ['#60A5FA', '#38BDF8', '#34D399', '#FBBF24', '#818CF8', '#FB7185'],
  },
  {
    id: 'sapphire_ice',
    name: 'Sapphire & Ice',
    description: 'Royal sapphire actions with glacial sky highlights and deep navy navigation.',
    primary: '#1D4ED8',
    accent: '#0EA5E9',
    sidebar: '#172554',
    light: {
      primaryHover: '#1E40AF',
      primarySoft: '#EFF6FF',
      primaryBorder: '#BFDBFE',
      primaryForeground: '#FFFFFF',
      accentHover: '#0284C7',
      accentSoft: '#F0F9FF',
      accentForeground: '#0F172A',
      sidebarBorder: '#1E3A8A',
      sidebarText: '#E0EAFF',
      sidebarMuted: '#93B4F5',
      sidebarHoverBg: '#1E3A8A',
      sidebarActiveBg: '#1D4ED8',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#172554',
      headerBorder: '#1E3A8A',
      canvasBg: '#F8FAFC',
      surfaceBg: '#FFFFFF',
      surfaceSubtleBg: '#F1F5F9',
      borderColor: '#E2E8F0',
      textPrimary: '#0F172A',
      textMuted: '#475569',
      focusRing: '#1D4ED8',
    },
    dark: {
      primary: '#60A5FA',
      primaryHover: '#93C5FD',
      primarySoft: 'rgba(96, 165, 250, 0.16)',
      primaryBorder: 'rgba(147, 197, 253, 0.35)',
      primaryForeground: '#0F172A',
      accent: '#38BDF8',
      accentHover: '#7DD3FC',
      accentSoft: 'rgba(56, 189, 248, 0.16)',
      accentForeground: '#082F49',
      sidebarBg: '#0E193B',
      sidebarBorder: '#1E3A8A',
      sidebarText: '#E0EAFF',
      sidebarMuted: '#93B4F5',
      sidebarHoverBg: '#172554',
      sidebarActiveBg: '#1D4ED8',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#0C1633',
      headerBorder: '#1E3A8A',
      canvasBg: '#070D1F',
      surfaceBg: '#0F1A36',
      surfaceSubtleBg: '#162447',
      borderColor: '#1E325F',
      textPrimary: '#F1F5F9',
      textMuted: '#94A3B8',
      focusRing: '#60A5FA',
    },
    chartSeriesLight: ['#1D4ED8', '#0EA5E9', '#0D9488', '#7C3AED', '#D97706', '#DC2626'],
    chartSeriesDark: ['#60A5FA', '#38BDF8', '#2DD4BF', '#A78BFA', '#FBBF24', '#F87171'],
  },
  {
    id: 'graphite_emerald',
    name: 'Graphite & Emerald',
    description: 'Precision emerald controls anchored by neutral architectural graphite.',
    primary: '#047857',
    accent: '#10B981',
    sidebar: '#27272A',
    light: {
      primaryHover: '#065F46',
      primarySoft: '#ECFDF5',
      primaryBorder: '#A7F3D0',
      primaryForeground: '#FFFFFF',
      accentHover: '#059669',
      accentSoft: '#ECFDF5',
      accentForeground: '#022C22',
      sidebarBorder: '#3F3F46',
      sidebarText: '#F4F4F5',
      sidebarMuted: '#A1A1AA',
      sidebarHoverBg: '#3F3F46',
      sidebarActiveBg: '#047857',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#27272A',
      headerBorder: '#3F3F46',
      canvasBg: '#FAFAFA',
      surfaceBg: '#FFFFFF',
      surfaceSubtleBg: '#F4F4F5',
      borderColor: '#E4E4E7',
      textPrimary: '#18181B',
      textMuted: '#52525B',
      focusRing: '#047857',
    },
    dark: {
      primary: '#10B981',
      primaryHover: '#34D399',
      primarySoft: 'rgba(16, 185, 129, 0.16)',
      primaryBorder: 'rgba(52, 211, 153, 0.35)',
      primaryForeground: '#022C22',
      accent: '#34D399',
      accentHover: '#6EE7B7',
      accentSoft: 'rgba(52, 211, 153, 0.16)',
      accentForeground: '#022C22',
      sidebarBg: '#18181B',
      sidebarBorder: '#27272A',
      sidebarText: '#F4F4F5',
      sidebarMuted: '#A1A1AA',
      sidebarHoverBg: '#27272A',
      sidebarActiveBg: '#047857',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#18181B',
      headerBorder: '#27272A',
      canvasBg: '#09090B',
      surfaceBg: '#141417',
      surfaceSubtleBg: '#1F1F23',
      borderColor: '#27272A',
      textPrimary: '#FAFAFA',
      textMuted: '#A1A1AA',
      focusRing: '#34D399',
    },
    chartSeriesLight: ['#047857', '#10B981', '#0284C7', '#D97706', '#6366F1', '#E11D48'],
    chartSeriesDark: ['#34D399', '#6EE7B7', '#38BDF8', '#FBBF24', '#818CF8', '#FB7185'],
  },
  {
    id: 'oxford_copper',
    name: 'Oxford Blue & Copper',
    description: 'Executive Oxford navy paired with refined burnished copper highlights.',
    primary: '#1E3A5F',
    accent: '#B45309',
    sidebar: '#14263D',
    light: {
      primaryHover: '#162C49',
      primarySoft: '#EFF4FA',
      primaryBorder: '#BFCEE0',
      primaryForeground: '#FFFFFF',
      accentHover: '#92400E',
      accentSoft: '#FFFBEB',
      accentForeground: '#FFFFFF',
      sidebarBorder: '#1E3A5F',
      sidebarText: '#E6EEF8',
      sidebarMuted: '#9FB3CC',
      sidebarHoverBg: '#1E3A5F',
      sidebarActiveBg: '#B45309',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#14263D',
      headerBorder: '#1E3A5F',
      canvasBg: '#F8FAFC',
      surfaceBg: '#FFFFFF',
      surfaceSubtleBg: '#F1F5F9',
      borderColor: '#E2E8F0',
      textPrimary: '#0F172A',
      textMuted: '#475569',
      focusRing: '#1E3A5F',
    },
    dark: {
      primary: '#60A5FA',
      primaryHover: '#93C5FD',
      primarySoft: 'rgba(96, 165, 250, 0.16)',
      primaryBorder: 'rgba(147, 197, 253, 0.35)',
      primaryForeground: '#0B1626',
      accent: '#F59E0B',
      accentHover: '#FBBF24',
      accentSoft: 'rgba(245, 158, 11, 0.16)',
      accentForeground: '#451A03',
      sidebarBg: '#0E1B2C',
      sidebarBorder: '#1E3A5F',
      sidebarText: '#E6EEF8',
      sidebarMuted: '#9FB3CC',
      sidebarHoverBg: '#162C49',
      sidebarActiveBg: '#B45309',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#0C1726',
      headerBorder: '#1E3A5F',
      canvasBg: '#08101A',
      surfaceBg: '#101C2B',
      surfaceSubtleBg: '#16273B',
      borderColor: '#1E344D',
      textPrimary: '#F1F5F9',
      textMuted: '#94A3B8',
      focusRing: '#F59E0B',
    },
    chartSeriesLight: ['#1E3A5F', '#B45309', '#0F766E', '#2563EB', '#7C3AED', '#DC2626'],
    chartSeriesDark: ['#60A5FA', '#F59E0B', '#2DD4BF', '#38BDF8', '#A78BFA', '#F87171'],
  },
  {
    id: 'indigo_lavender',
    name: 'Indigo & Lavender',
    description: 'Deep enterprise indigo paired with soft lavender accents and royal indigo rail.',
    primary: '#4338CA',
    accent: '#A78BFA',
    sidebar: '#312E81',
    light: {
      primaryHover: '#3730A3',
      primarySoft: '#EEF2FF',
      primaryBorder: '#C7D2FE',
      primaryForeground: '#FFFFFF',
      accentHover: '#7C3AED',
      accentSoft: '#F5F3FF',
      accentForeground: '#2E1065',
      sidebarBorder: '#3730A3',
      sidebarText: '#EEF2FF',
      sidebarMuted: '#A5B4FC',
      sidebarHoverBg: '#3730A3',
      sidebarActiveBg: '#4338CA',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#312E81',
      headerBorder: '#3730A3',
      canvasBg: '#F8FAFC',
      surfaceBg: '#FFFFFF',
      surfaceSubtleBg: '#F1F5F9',
      borderColor: '#E2E8F0',
      textPrimary: '#0F172A',
      textMuted: '#475569',
      focusRing: '#4338CA',
    },
    dark: {
      primary: '#818CF8',
      primaryHover: '#A5B4FC',
      primarySoft: 'rgba(129, 140, 248, 0.18)',
      primaryBorder: 'rgba(165, 180, 252, 0.35)',
      primaryForeground: '#1E1B4B',
      accent: '#A78BFA',
      accentHover: '#C4B5FD',
      accentSoft: 'rgba(167, 139, 250, 0.18)',
      accentForeground: '#2E1065',
      sidebarBg: '#1E1B4B',
      sidebarBorder: '#312E81',
      sidebarText: '#EEF2FF',
      sidebarMuted: '#A5B4FC',
      sidebarHoverBg: '#312E81',
      sidebarActiveBg: '#4338CA',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#191642',
      headerBorder: '#312E81',
      canvasBg: '#0B0A1E',
      surfaceBg: '#13122E',
      surfaceSubtleBg: '#1C1B40',
      borderColor: '#2B285C',
      textPrimary: '#F8FAFC',
      textMuted: '#A5B4FC',
      focusRing: '#818CF8',
    },
    chartSeriesLight: ['#4338CA', '#7C3AED', '#0EA5E9', '#059669', '#D97706', '#E11D48'],
    chartSeriesDark: ['#818CF8', '#A78BFA', '#38BDF8', '#34D399', '#FBBF24', '#FB7185'],
  },
  {
    id: 'ocean_turquoise',
    name: 'Ocean Blue & Turquoise',
    description: 'Deep ocean blue controls with balanced turquoise accents and marine sidebar.',
    primary: '#0369A1',
    accent: '#0D9488',
    sidebar: '#164E63',
    light: {
      primaryHover: '#075985',
      primarySoft: '#F0F9FF',
      primaryBorder: '#BAE6FD',
      primaryForeground: '#FFFFFF',
      accentHover: '#0F766E',
      accentSoft: '#F0FDFA',
      accentForeground: '#0F172A',
      sidebarBorder: '#155E75',
      sidebarText: '#ECFEFF',
      sidebarMuted: '#A5F3FC',
      sidebarHoverBg: '#155E75',
      sidebarActiveBg: '#0369A1',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#164E63',
      headerBorder: '#155E75',
      canvasBg: '#F8FAFC',
      surfaceBg: '#FFFFFF',
      surfaceSubtleBg: '#F1F5F9',
      borderColor: '#E2E8F0',
      textPrimary: '#0F172A',
      textMuted: '#475569',
      focusRing: '#0369A1',
    },
    dark: {
      primary: '#38BDF8',
      primaryHover: '#7DD3FC',
      primarySoft: 'rgba(56, 189, 248, 0.16)',
      primaryBorder: 'rgba(125, 211, 252, 0.35)',
      primaryForeground: '#082F49',
      accent: '#2DD4BF',
      accentHover: '#5EEAD4',
      accentSoft: 'rgba(45, 212, 191, 0.16)',
      accentForeground: '#042F2E',
      sidebarBg: '#0D3342',
      sidebarBorder: '#164E63',
      sidebarText: '#ECFEFF',
      sidebarMuted: '#A5F3FC',
      sidebarHoverBg: '#164E63',
      sidebarActiveBg: '#0369A1',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#0A2936',
      headerBorder: '#164E63',
      canvasBg: '#06141C',
      surfaceBg: '#0C202B',
      surfaceSubtleBg: '#122D3B',
      borderColor: '#1B3E50',
      textPrimary: '#F0F9FF',
      textMuted: '#94A3B8',
      focusRing: '#38BDF8',
    },
    chartSeriesLight: ['#0369A1', '#0D9488', '#2563EB', '#D97706', '#7C3AED', '#DC2626'],
    chartSeriesDark: ['#38BDF8', '#2DD4BF', '#60A5FA', '#FBBF24', '#A78BFA', '#F87171'],
  },
  {
    id: 'platinum_cobalt',
    name: 'Platinum & Cobalt',
    description: 'Crisp cobalt blue primary with restrained steel-slate accents and platinum rail.',
    primary: '#1D4ED8',
    accent: '#64748B',
    sidebar: '#334155',
    light: {
      primaryHover: '#1E40AF',
      primarySoft: '#EFF6FF',
      primaryBorder: '#BFDBFE',
      primaryForeground: '#FFFFFF',
      accentHover: '#475569',
      accentSoft: '#F1F5F9',
      accentForeground: '#FFFFFF',
      sidebarBorder: '#475569',
      sidebarText: '#F8FAFC',
      sidebarMuted: '#CBD5E1',
      sidebarHoverBg: '#475569',
      sidebarActiveBg: '#1D4ED8',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#334155',
      headerBorder: '#475569',
      canvasBg: '#F8FAFC',
      surfaceBg: '#FFFFFF',
      surfaceSubtleBg: '#F1F5F9',
      borderColor: '#CBD5E1',
      textPrimary: '#0F172A',
      textMuted: '#475569',
      focusRing: '#1D4ED8',
    },
    dark: {
      primary: '#60A5FA',
      primaryHover: '#93C5FD',
      primarySoft: 'rgba(96, 165, 250, 0.16)',
      primaryBorder: 'rgba(147, 197, 253, 0.35)',
      primaryForeground: '#0F172A',
      accent: '#94A3B8',
      accentHover: '#CBD5E1',
      accentSoft: 'rgba(148, 163, 184, 0.18)',
      accentForeground: '#0F172A',
      sidebarBg: '#1E293B',
      sidebarBorder: '#334155',
      sidebarText: '#F8FAFC',
      sidebarMuted: '#CBD5E1',
      sidebarHoverBg: '#334155',
      sidebarActiveBg: '#1D4ED8',
      sidebarActiveText: '#FFFFFF',
      headerBg: '#1E293B',
      headerBorder: '#334155',
      canvasBg: '#0B1120',
      surfaceBg: '#111827',
      surfaceSubtleBg: '#1E293B',
      borderColor: '#334155',
      textPrimary: '#F8FAFC',
      textMuted: '#94A3B8',
      focusRing: '#60A5FA',
    },
    chartSeriesLight: ['#1D4ED8', '#475569', '#0D9488', '#D97706', '#7C3AED', '#DC2626'],
    chartSeriesDark: ['#60A5FA', '#94A3B8', '#2DD4BF', '#FBBF24', '#A78BFA', '#F87171'],
  },
] as const;

export const ENTERPRISE_PALETTE_MAP: Record<EnterprisePaletteId, EnterprisePaletteDefinition> =
  ENTERPRISE_PALETTES.reduce((acc, p) => {
    acc[p.id] = p;
    return acc;
  }, {} as Record<EnterprisePaletteId, EnterprisePaletteDefinition>);

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

export function isValidEnterprisePaletteId(value: unknown): value is EnterprisePaletteId {
  return typeof value === 'string' && value in ENTERPRISE_PALETTE_MAP;
}

export function normalizeEnterprisePaletteId(
  value: unknown,
  fallback: EnterprisePaletteId = DEFAULT_ENTERPRISE_PALETTE_ID
): EnterprisePaletteId {
  return isValidEnterprisePaletteId(value) ? value : fallback;
}

export function isValidAppearanceMode(value: unknown): value is AppearanceMode {
  return value === 'light' || value === 'dark' || value === 'system';
}

export function normalizeAppearanceMode(
  value: unknown,
  fallback: AppearanceMode = DEFAULT_APPEARANCE_MODE
): AppearanceMode {
  return isValidAppearanceMode(value) ? value : fallback;
}

/**
 * Validates an optional hex colour override strictly (`#RRGGBB`) to prevent any CSS injection.
 */
export function validateSafeHexColor(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') {
    throw new Error('Colour override must be a string in #RRGGBB hexadecimal format.');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!HEX_COLOR_RE.test(trimmed)) {
    throw new Error(`Invalid colour value "${trimmed}". Only 6-digit hex colours (#RRGGBB) are permitted.`);
  }
  return trimmed.toUpperCase();
}

/**
 * Computes WCAG 2.x relative luminance for a 6-digit hex colour (#RRGGBB).
 */
export function computeRelativeLuminance(hexColor: string): number {
  if (!HEX_COLOR_RE.test(hexColor)) return 0;
  const r = parseInt(hexColor.slice(1, 3), 16) / 255;
  const g = parseInt(hexColor.slice(3, 5), 16) / 255;
  const b = parseInt(hexColor.slice(5, 7), 16) / 255;
  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/**
 * Computes WCAG 2.x contrast ratio (1.0 to 21.0) between two 6-digit hex colours.
 */
export function computeContrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = computeRelativeLuminance(foregroundHex);
  const l2 = computeRelativeLuminance(backgroundHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Computes WCAG relative luminance and picks black or white foreground for >= 4.5:1 legibility.
 */
export function pickAccessibleForeground(hexColor: string): '#FFFFFF' | '#0F172A' {
  if (!HEX_COLOR_RE.test(hexColor)) return '#FFFFFF';
  const contrastWhite = computeContrastRatio('#FFFFFF', hexColor);
  const contrastDark = computeContrastRatio('#0F172A', hexColor);
  return contrastWhite >= contrastDark ? '#FFFFFF' : '#0F172A';
}

export interface BrandingColorOverrides {
  primaryColorOverride?: string | null;
  accentColorOverride?: string | null;
}

/**
 * Builds the complete semantic CSS variable map for a given palette, resolved light/dark mode,
 * and optional validated organization/company colour overrides.
 */
export function buildThemeCssVariables(
  paletteId: EnterprisePaletteId,
  resolvedMode: ResolvedAppearanceMode,
  overrides?: BrandingColorOverrides | null
): Record<string, string> {
  const palette = ENTERPRISE_PALETTE_MAP[paletteId] || ENTERPRISE_PALETTE_MAP[DEFAULT_ENTERPRISE_PALETTE_ID];
  const safePrimary =
    overrides?.primaryColorOverride && HEX_COLOR_RE.test(overrides.primaryColorOverride)
      ? overrides.primaryColorOverride.toUpperCase()
      : null;
  const safeAccent =
    overrides?.accentColorOverride && HEX_COLOR_RE.test(overrides.accentColorOverride)
      ? overrides.accentColorOverride.toUpperCase()
      : null;

  const charts = resolvedMode === 'dark' ? palette.chartSeriesDark : palette.chartSeriesLight;

  if (resolvedMode === 'dark') {
    const t = palette.dark;
    const primary = safePrimary || t.primary;
    const accent = safeAccent || t.accent;
    return {
      '--ap-primary': primary,
      '--ap-primary-hover': safePrimary || t.primaryHover,
      '--ap-primary-soft': t.primarySoft,
      '--ap-primary-border': t.primaryBorder,
      '--ap-primary-fg': safePrimary ? pickAccessibleForeground(safePrimary) : t.primaryForeground,
      '--ap-primary-soft-text': primary,
      '--ap-accent': accent,
      '--ap-accent-hover': safeAccent || t.accentHover,
      '--ap-accent-soft': t.accentSoft,
      '--ap-accent-fg': safeAccent ? pickAccessibleForeground(safeAccent) : t.accentForeground,
      '--ap-sidebar-bg': t.sidebarBg,
      '--ap-sidebar-border': t.sidebarBorder,
      '--ap-sidebar-text': t.sidebarText,
      '--ap-sidebar-muted': t.sidebarMuted,
      '--ap-sidebar-hover': t.sidebarHoverBg,
      '--ap-sidebar-active': safePrimary || t.sidebarActiveBg,
      '--ap-sidebar-active-fg': safePrimary ? pickAccessibleForeground(safePrimary) : t.sidebarActiveText,
      '--ap-header-bg': t.headerBg,
      '--ap-header-border': t.headerBorder,
      '--ap-header-text': t.sidebarText,
      '--ap-header-muted': t.sidebarMuted,
      '--ap-header-control-bg': 'rgba(255, 255, 255, 0.08)',
      '--ap-header-control-hover': 'rgba(255, 255, 255, 0.14)',
      '--ap-header-control-border': 'rgba(255, 255, 255, 0.14)',
      '--ap-canvas': t.canvasBg,
      '--ap-surface': t.surfaceBg,
      '--ap-surface-elevated': t.surfaceSubtleBg,
      '--ap-surface-subtle': t.surfaceSubtleBg,
      '--ap-surface-hover': 'rgba(255, 255, 255, 0.04)',
      '--ap-border': t.borderColor,
      '--ap-border-strong': 'rgba(148, 163, 184, 0.28)',
      '--ap-divider': 'rgba(148, 163, 184, 0.14)',
      '--ap-text': t.textPrimary,
      '--ap-text-muted': t.textMuted,
      '--ap-text-subtle': '#94A3B8',
      '--ap-focus-ring': safePrimary || t.focusRing,
      // Forms, Tables & Overlays (dark)
      '--ap-input-bg': t.canvasBg,
      '--ap-input-border': t.borderColor,
      '--ap-input-placeholder': '#64748B',
      '--ap-table-header-bg': t.surfaceSubtleBg,
      '--ap-table-row-hover': 'rgba(255, 255, 255, 0.035)',
      '--ap-table-row-selected': t.primarySoft,
      '--ap-overlay-backdrop': 'rgba(2, 6, 23, 0.72)',
      '--ap-tooltip-bg': '#F8FAFC',
      '--ap-tooltip-text': '#0F172A',
      // Consistent semantic status tokens across all themes (dark)
      '--ap-success': '#22C55E',
      '--ap-success-soft': 'rgba(34, 197, 94, 0.14)',
      '--ap-success-text': '#86EFAC',
      '--ap-success-border': 'rgba(34, 197, 94, 0.32)',
      '--ap-warning': '#F59E0B',
      '--ap-warning-soft': 'rgba(245, 158, 11, 0.15)',
      '--ap-warning-text': '#FCD34D',
      '--ap-warning-border': 'rgba(245, 158, 11, 0.34)',
      '--ap-danger': '#F87171',
      '--ap-danger-soft': 'rgba(248, 113, 113, 0.15)',
      '--ap-danger-text': '#FCA5A5',
      '--ap-danger-border': 'rgba(248, 113, 113, 0.34)',
      '--ap-info': '#38BDF8',
      '--ap-info-soft': 'rgba(56, 189, 248, 0.15)',
      '--ap-info-text': '#7DD3FC',
      '--ap-info-border': 'rgba(56, 189, 248, 0.32)',
      '--ap-neutral': '#94A3B8',
      '--ap-neutral-soft': 'rgba(148, 163, 184, 0.14)',
      '--ap-neutral-text': '#CBD5E1',
      '--ap-neutral-border': 'rgba(148, 163, 184, 0.28)',
      // Chart tokens (dark)
      '--ap-chart-grid': 'rgba(148, 163, 184, 0.14)',
      '--ap-chart-axis': '#94A3B8',
      '--ap-chart-tooltip-bg': t.surfaceBg,
      '--ap-chart-tooltip-border': t.borderColor,
      '--ap-chart-tooltip-text': t.textPrimary,
      '--ap-chart-1': charts[0] || primary,
      '--ap-chart-2': charts[1] || accent,
      '--ap-chart-3': charts[2] || '#34D399',
      '--ap-chart-4': charts[3] || '#FBBF24',
      '--ap-chart-5': charts[4] || '#818CF8',
      '--ap-chart-6': charts[5] || '#FB7185',
    };
  }

  const t = palette.light;
  const primary = safePrimary || palette.primary;
  const accent = safeAccent || palette.accent;
  return {
    '--ap-primary': primary,
    '--ap-primary-hover': safePrimary || t.primaryHover,
    '--ap-primary-soft': t.primarySoft,
    '--ap-primary-border': t.primaryBorder,
    '--ap-primary-fg': safePrimary ? pickAccessibleForeground(safePrimary) : t.primaryForeground,
    '--ap-primary-soft-text': primary,
    '--ap-accent': accent,
    '--ap-accent-hover': safeAccent || t.accentHover,
    '--ap-accent-soft': t.accentSoft,
    '--ap-accent-fg': safeAccent ? pickAccessibleForeground(safeAccent) : t.accentForeground,
    '--ap-sidebar-bg': palette.sidebar,
    '--ap-sidebar-border': t.sidebarBorder,
    '--ap-sidebar-text': t.sidebarText,
    '--ap-sidebar-muted': t.sidebarMuted,
    '--ap-sidebar-hover': t.sidebarHoverBg,
    '--ap-sidebar-active': safePrimary || t.sidebarActiveBg,
    '--ap-sidebar-active-fg': safePrimary ? pickAccessibleForeground(safePrimary) : t.sidebarActiveText,
    '--ap-header-bg': t.headerBg,
    '--ap-header-border': t.headerBorder,
    '--ap-header-text': t.sidebarText,
    '--ap-header-muted': t.sidebarMuted,
    '--ap-header-control-bg': 'rgba(255, 255, 255, 0.10)',
    '--ap-header-control-hover': 'rgba(255, 255, 255, 0.17)',
    '--ap-header-control-border': 'rgba(255, 255, 255, 0.18)',
    '--ap-canvas': t.canvasBg,
    '--ap-surface': t.surfaceBg,
    '--ap-surface-elevated': '#FFFFFF',
    '--ap-surface-subtle': t.surfaceSubtleBg,
    '--ap-surface-hover': 'rgba(15, 23, 42, 0.03)',
    '--ap-border': t.borderColor,
    '--ap-border-strong': '#CBD5E1',
    '--ap-divider': 'rgba(15, 23, 42, 0.08)',
    '--ap-text': t.textPrimary,
    '--ap-text-muted': t.textMuted,
    '--ap-text-subtle': '#64748B',
    '--ap-focus-ring': safePrimary || t.focusRing,
    // Forms, Tables & Overlays (light)
    '--ap-input-bg': '#FFFFFF',
    '--ap-input-border': '#CBD5E1',
    '--ap-input-placeholder': '#64748B',
    '--ap-table-header-bg': t.surfaceSubtleBg,
    '--ap-table-row-hover': '#F8FAFC',
    '--ap-table-row-selected': t.primarySoft,
    '--ap-overlay-backdrop': 'rgba(15, 23, 42, 0.56)',
    '--ap-tooltip-bg': '#0F172A',
    '--ap-tooltip-text': '#F8FAFC',
    // Consistent semantic status tokens across all themes (light)
    '--ap-success': '#15803D',
    '--ap-success-soft': '#DCFCE7',
    '--ap-success-text': '#166534',
    '--ap-success-border': '#86EFAC',
    '--ap-warning': '#B45309',
    '--ap-warning-soft': '#FEF3C7',
    '--ap-warning-text': '#92400E',
    '--ap-warning-border': '#FCD34D',
    '--ap-danger': '#B91C1C',
    '--ap-danger-soft': '#FEE2E2',
    '--ap-danger-text': '#991B1B',
    '--ap-danger-border': '#FCA5A5',
    '--ap-info': '#0369A1',
    '--ap-info-soft': '#E0F2FE',
    '--ap-info-text': '#075985',
    '--ap-info-border': '#7DD3FC',
    '--ap-neutral': '#475569',
    '--ap-neutral-soft': '#F1F5F9',
    '--ap-neutral-text': '#334155',
    '--ap-neutral-border': '#CBD5E1',
    // Chart tokens (light)
    '--ap-chart-grid': '#E2E8F0',
    '--ap-chart-axis': '#475569',
    '--ap-chart-tooltip-bg': '#FFFFFF',
    '--ap-chart-tooltip-border': '#CBD5E1',
    '--ap-chart-tooltip-text': '#0F172A',
    '--ap-chart-1': charts[0] || primary,
    '--ap-chart-2': charts[1] || accent,
    '--ap-chart-3': charts[2] || '#059669',
    '--ap-chart-4': charts[3] || '#D97706',
    '--ap-chart-5': charts[4] || '#6366F1',
    '--ap-chart-6': charts[5] || '#E11D48',
  };
}

/**
 * Returns accessible multi-series chart colours for the active palette and light/dark mode.
 */
export function getEnterpriseChartPalette(
  paletteId: EnterprisePaletteId,
  resolvedMode: ResolvedAppearanceMode
): readonly string[] {
  const palette = ENTERPRISE_PALETTE_MAP[paletteId] || ENTERPRISE_PALETTE_MAP[DEFAULT_ENTERPRISE_PALETTE_ID];
  return resolvedMode === 'dark' ? palette.chartSeriesDark : palette.chartSeriesLight;
}
