import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Info,
  Loader2,
  MinusCircle,
  RefreshCw,
  X,
} from 'lucide-react';
import { useTheme } from '../theme/ThemeProvider.tsx';

/* -------------------------------------------------------------------------- */
/* AssetPlus Brand Mark & Executive Lockup (Crisp geometric SVG brand system)  */
/* -------------------------------------------------------------------------- */

export interface AssetPlusLogoMarkProps {
  size?: number;
  className?: string;
}

export const AssetPlusLogoMark: React.FC<AssetPlusLogoMarkProps> = ({
  size = 30,
  className = '',
}) => {
  const uid = useId().replace(/:/g, '');
  const bgId = `ap-bg-${uid}`;
  const rimId = `ap-rim-${uid}`;
  const whiteId = `ap-w-${uid}`;
  const goldId = `ap-g-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 40 40"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      <defs>
        <linearGradient id={bgId} x1="4" y1="2" x2="36" y2="38" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#2563EB" />
          <stop offset="52%" stopColor="#1649C8" />
          <stop offset="100%" stopColor="#0B2A85" />
        </linearGradient>
        <linearGradient id={rimId} x1="20" y1="1" x2="20" y2="39" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#93C5FD" stopOpacity="0.6" />
          <stop offset="100%" stopColor="#1E3A8A" stopOpacity="0.32" />
        </linearGradient>
        <linearGradient id={whiteId} x1="17" y1="10" x2="17" y2="31" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#E2E8F0" />
        </linearGradient>
        <linearGradient id={goldId} x1="25" y1="9" x2="35" y2="19" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FEF08A" />
          <stop offset="48%" stopColor="#F59E0B" />
          <stop offset="100%" stopColor="#EA580C" />
        </linearGradient>
      </defs>
      <rect
        x="1.25"
        y="1.25"
        width="37.5"
        height="37.5"
        rx="9.5"
        fill={`url(#${bgId})`}
        stroke={`url(#${rimId})`}
        strokeWidth="1"
      />
      {/* Signature sliced geometric A */}
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M14.7 10.6H19.3L22.8 19.9L19.8 25.8H13.5L11.8 30.4H7.3L14.7 10.6ZM17 14.5L14.3 21.8H19.7L17 14.5Z"
        fill={`url(#${whiteId})`}
      />
      {/* Detached lower-right geometric wedge */}
      <path d="M23.7 22.3L26.7 30.4H22.1L20.8 27L23.7 22.3Z" fill={`url(#${whiteId})`} />
      {/* Precision amber-gold Plus */}
      <path
        d="M28.5 8.8H31.1V12.5H34.8V15.1H31.1V18.8H28.5V15.1H24.8V12.5H28.5V8.8Z"
        fill={`url(#${goldId})`}
      />
    </svg>
  );
};

export interface AssetPlusBrandLockupProps {
  layout?: 'stacked' | 'horizontal';
  surface?: 'dark' | 'light';
  size?: 'sm' | 'md' | 'lg';
  editionLabel?: string;
  hideWordmarkOnMobile?: boolean;
  className?: string;
}

export const AssetPlusBrandLockup: React.FC<AssetPlusBrandLockupProps> = ({
  layout = 'stacked',
  surface = 'dark',
  size = 'md',
  editionLabel,
  hideWordmarkOnMobile = false,
  className = '',
}) => {
  const iconSize = size === 'lg' ? 42 : size === 'sm' ? 28 : layout === 'horizontal' ? 34 : 30;
  const isLight = surface === 'light';
  const editionUpper = editionLabel ? editionLabel.trim().toUpperCase() : '';
  const hasEdition = Boolean(editionUpper);

  const assetColorClass = isLight ? 'text-slate-900' : 'text-white';
  const plusGradientClass = isLight
    ? 'bg-gradient-to-br from-amber-500 via-orange-500 to-orange-600 bg-clip-text text-transparent'
    : 'bg-gradient-to-br from-amber-200 via-amber-400 to-orange-500 bg-clip-text text-transparent';
  const wordmarkHideClass = hideWordmarkOnMobile ? 'hidden sm:flex' : 'flex';

  if (layout === 'horizontal') {
    const titleSizeClass =
      size === 'lg'
        ? 'text-[26px] sm:text-[29px] tracking-[-0.03em]'
        : size === 'sm'
        ? 'text-base tracking-[-0.02em]'
        : 'text-[21px] tracking-[-0.025em]';
    const divHeightClass = size === 'lg' ? 'h-6 w-[2px]' : 'h-5 w-[1.5px]';
    const editionClass =
      size === 'lg'
        ? 'text-[11px] sm:text-xs tracking-[0.28em]'
        : 'text-[10px] tracking-[0.24em]';

    return (
      <div className={`inline-flex items-center gap-3 select-none ${className}`}>
        <AssetPlusLogoMark
          size={iconSize}
          className={size === 'lg' ? 'drop-shadow-[0_6px_14px_rgba(15,23,42,0.55)]' : ''}
        />
        <div className={`${wordmarkHideClass} items-center gap-3 leading-none`}>
          <span className={`font-extrabold whitespace-nowrap ${titleSizeClass}`}>
            <span className={assetColorClass}>Asset</span>
            <span className={plusGradientClass}>Plus</span>
          </span>
          {hasEdition && (
            <>
              <span
                aria-hidden="true"
                className={`${divHeightClass} rounded-full shrink-0 ${
                  isLight
                    ? 'bg-gradient-to-b from-amber-500 to-orange-500'
                    : 'bg-gradient-to-b from-amber-300 via-amber-500 to-orange-500/80'
                }`}
              />
              <span
                className={`font-bold uppercase whitespace-nowrap ${editionClass} ${
                  isLight ? 'text-slate-600' : 'text-slate-200/95'
                }`}
              >
                {editionUpper}
              </span>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={`inline-flex items-center gap-2.5 select-none ${className}`}>
      <AssetPlusLogoMark
        size={iconSize}
        className={isLight ? '' : 'drop-shadow-[0_2px_6px_rgba(15,23,42,0.45)]'}
      />
      <div className={`${wordmarkHideClass} flex-col items-start justify-center leading-none`}>
        <span
          className={`font-extrabold tracking-[-0.025em] whitespace-nowrap leading-none ${
            hasEdition ? 'text-[15.5px]' : 'text-[17.5px]'
          }`}
        >
          <span className={assetColorClass}>Asset</span>
          <span className={plusGradientClass}>Plus</span>
        </span>
        {hasEdition && (
          <div className="mt-[3px] flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className={`w-2.5 h-[1.5px] rounded-full shrink-0 ${
                isLight ? 'bg-amber-500' : 'bg-amber-400/90'
              }`}
            />
            <span
              className={`text-[9px] font-bold uppercase tracking-[0.24em] whitespace-nowrap leading-none ${
                isLight ? 'text-slate-600' : 'text-slate-300/90'
              }`}
            >
              {editionUpper}
            </span>
          </div>
        )}
      </div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* Contrast-Aware Tenant Logo Renderer                                         */
/* -------------------------------------------------------------------------- */

type LogoInkTone = 'unknown' | 'light-ink' | 'dark-ink' | 'mid';

function sampleLogoInkTone(img: HTMLImageElement): LogoInkTone {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 48;
    canvas.height = 48;
    const ctx = canvas.getContext('2d');
    if (!ctx) return 'unknown';
    ctx.drawImage(img, 0, 0, 48, 48);
    const { data } = ctx.getImageData(0, 0, 48, 48);
    let lumSum = 0;
    let samples = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 40) {
        lumSum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
        samples++;
      }
    }
    if (samples === 0) return 'unknown';
    const avgLum = lumSum / samples;
    if (avgLum >= 195) return 'light-ink';
    if (avgLum < 105) return 'dark-ink';
    return 'mid';
  } catch {
    return 'unknown';
  }
}

export interface TenantBrandLogoProps {
  src: string;
  alt: string;
  surface?: 'dark' | 'light';
  imgClassName?: string;
  className?: string;
  onError?: () => void;
}

export const TenantBrandLogo: React.FC<TenantBrandLogoProps> = ({
  src,
  alt,
  surface = 'dark',
  imgClassName = 'h-6 w-auto object-contain shrink-0',
  className = '',
  onError,
}) => {
  const [tone, setTone] = useState<LogoInkTone>('unknown');

  useEffect(() => {
    setTone('unknown');
  }, [src]);

  const backdropClass =
    surface === 'dark' && tone === 'dark-ink'
      ? 'bg-white/95 rounded px-2 py-0.5 shadow-2xs'
      : surface === 'light' && tone === 'light-ink'
      ? 'bg-slate-900 rounded px-2 py-0.5 shadow-2xs'
      : '';

  return (
    <div className={`inline-flex items-center justify-center shrink-0 ${backdropClass} ${className}`}>
      <img
        src={src}
        alt={alt}
        className={imgClassName}
        onLoad={(e) => setTone(sampleLogoInkTone(e.currentTarget))}
        onError={onError}
      />
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* Buttons                                                                     */
/* -------------------------------------------------------------------------- */

export type EnterpriseButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type EnterpriseButtonSize = 'sm' | 'md';

export interface EnterpriseButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: EnterpriseButtonVariant;
  size?: EnterpriseButtonSize;
  loading?: boolean;
  icon?: React.ComponentType<{ className?: string }>;
}

const BUTTON_VARIANT_CLASS: Record<EnterpriseButtonVariant, string> = {
  primary: 'ap-btn-primary',
  secondary: 'ap-btn-secondary',
  ghost: 'ap-btn-ghost',
  danger: 'ap-btn-danger',
};

const BUTTON_SIZE_CLASS: Record<EnterpriseButtonSize, string> = {
  sm: 'h-8 px-2.5 text-xs gap-1.5',
  md: 'h-9 px-3.5 text-xs gap-2',
};

export const EnterpriseButton: React.FC<EnterpriseButtonProps> = ({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon: Icon,
  disabled,
  className = '',
  children,
  type = 'button',
  ...rest
}) => (
  <button
    type={type}
    disabled={disabled || loading}
    className={`inline-flex items-center justify-center rounded-md font-semibold transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap ${BUTTON_VARIANT_CLASS[variant]} ${BUTTON_SIZE_CLASS[size]} ${className}`}
    {...rest}
  >
    {loading ? (
      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
    ) : Icon ? (
      <Icon className="w-3.5 h-3.5 shrink-0" />
    ) : null}
    {children}
  </button>
);

/* -------------------------------------------------------------------------- */
/* Surfaces / Cards                                                            */
/* -------------------------------------------------------------------------- */

export interface EnterpriseSurfaceProps {
  title?: string;
  subtitle?: string;
  actions?: React.ReactNode;
  subtitleActions?: React.ReactNode;
  subtle?: boolean;
  padded?: boolean;
  className?: string;
  children: React.ReactNode;
}

export const EnterpriseSurface: React.FC<EnterpriseSurfaceProps> = ({
  title,
  subtitle,
  actions,
  subtitleActions,
  subtle = false,
  padded = true,
  className = '',
  children,
}) => (
  <section
    className={`${
      subtle ? 'ap-surface-subtle' : 'ap-surface'
    } rounded-lg border ${className}`}
  >
    {(title || actions || subtitleActions) && (
      <div className="px-4 py-3 border-b ap-divider">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            {title && (
              <h2 className="text-sm font-semibold ap-text leading-snug truncate">
                {title}
              </h2>
            )}
            {subtitle && !subtitleActions && (
              <p className="text-xs ap-text-muted mt-0.5 leading-snug">{subtitle}</p>
            )}
          </div>
          {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
        </div>
        {(subtitle && subtitleActions) && (
          <div className="flex flex-wrap items-center justify-between gap-2 mt-1">
            <p className="text-xs ap-text-muted leading-snug">{subtitle}</p>
            <div className="flex items-center gap-1.5 flex-wrap shrink-0 ml-auto">
              {subtitleActions}
            </div>
          </div>
        )}
        {(!subtitle && subtitleActions) && (
          <div className="flex items-center justify-end gap-1.5 flex-wrap mt-1">
            {subtitleActions}
          </div>
        )}
      </div>
    )}
    <div className={padded ? 'p-4' : ''}>{children}</div>
  </section>
);

/* -------------------------------------------------------------------------- */
/* Form Controls                                                               */
/* -------------------------------------------------------------------------- */

export interface EnterpriseFieldProps {
  label: string;
  htmlFor?: string;
  required?: boolean;
  hint?: string;
  error?: string;
  className?: string;
  children: React.ReactNode;
}

export const EnterpriseField: React.FC<EnterpriseFieldProps> = ({
  label,
  htmlFor,
  required,
  hint,
  error,
  className = '',
  children,
}) => (
  <div className={`space-y-1 ${className}`}>
    <label
      htmlFor={htmlFor}
      className="block text-xs font-semibold ap-text leading-tight"
    >
      {label}
      {required && (
        <span style={{ color: 'var(--ap-danger-text)' }} className="ml-0.5">
          *
        </span>
      )}
    </label>
    {children}
    {error ? (
      <p
        role="alert"
        className="text-[11px] font-medium flex items-center gap-1"
        style={{ color: 'var(--ap-danger-text)' }}
      >
        <AlertCircle className="w-3 h-3 shrink-0" />
        <span>{error}</span>
      </p>
    ) : hint ? (
      <p className="text-[11px] ap-text-subtle">{hint}</p>
    ) : null}
  </div>
);

export const EnterpriseInput = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className = '', ...props }, ref) => (
  <input
    ref={ref}
    className={`ap-input w-full h-9 px-3 rounded-md text-xs ${className}`}
    {...props}
  />
));
EnterpriseInput.displayName = 'EnterpriseInput';

export const EnterpriseSelect = React.forwardRef<
  HTMLSelectElement,
  React.SelectHTMLAttributes<HTMLSelectElement>
>(({ className = '', children, ...props }, ref) => (
  <select
    ref={ref}
    className={`ap-input w-full h-9 px-2.5 rounded-md text-xs ${className}`}
    {...props}
  >
    {children}
  </select>
));
EnterpriseSelect.displayName = 'EnterpriseSelect';

export const EnterpriseTextarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(({ className = '', ...props }, ref) => (
  <textarea
    ref={ref}
    className={`ap-input w-full px-3 py-2 rounded-md text-xs leading-relaxed ${className}`}
    {...props}
  />
));
EnterpriseTextarea.displayName = 'EnterpriseTextarea';

/* -------------------------------------------------------------------------- */
/* Tabs                                                                        */
/* -------------------------------------------------------------------------- */

export interface EnterpriseTabItem {
  id: string;
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  count?: number | string;
}

export interface EnterpriseTabsProps {
  items: EnterpriseTabItem[];
  activeId?: string;
  onChange: (id: string) => void;
  ariaLabel?: string;
  className?: string;
}

export const EnterpriseTabs: React.FC<EnterpriseTabsProps> = ({
  items,
  activeId,
  onChange,
  ariaLabel = 'Workspace sections',
  className = '',
}) => {
  const listRef = useRef<HTMLDivElement>(null);
  const activeTabRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const list = listRef.current;
    const activeTab = activeTabRef.current;
    if (!list || !activeTab) return;

    const revealActiveTab = () => {
      const viewport = list.getBoundingClientRect();
      const tab = activeTab.getBoundingClientRect();
      if (tab.left < viewport.left) list.scrollLeft += tab.left - viewport.left;
      else if (tab.right > viewport.right) list.scrollLeft += tab.right - viewport.right;
    };

    revealActiveTab();
    const observer = new ResizeObserver(revealActiveTab);
    observer.observe(list);
    observer.observe(activeTab);
    return () => observer.disconnect();
  }, [activeId]);

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel}
      className={`ap-tab-strip flex items-center gap-1 overflow-x-auto ap-scroll-x border-b ap-divider ${className}`}
    >
      {items.map((item) => {
        const Icon = item.icon;
        const isActive = item.id === activeId;
        return (
          <button
            key={item.id}
            ref={isActive ? activeTabRef : undefined}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onChange(item.id)}
            style={
              isActive
                ? {
                    backgroundColor: 'var(--ap-primary)',
                    borderBottomColor: 'var(--ap-primary)',
                    color: 'var(--ap-primary-fg)',
                  }
                : undefined
            }
            className={`inline-flex max-w-full items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-t-md border-b-2 -mb-px transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              isActive
                ? 'shadow-2xs'
                : 'border-transparent ap-text-muted hover:text-[var(--ap-text)] hover:bg-[var(--ap-surface-hover)]'
            }`}
          >
            {Icon && <Icon className="w-3.5 h-3.5 shrink-0" />}
            <span className="min-w-0 truncate">{item.label}</span>
            {item.count !== undefined && item.count !== null && (
              <span
                className={`shrink-0 text-[11px] font-mono tabular-nums ${
                  isActive ? 'opacity-90' : 'opacity-75'
                }`}
              >
                ({item.count})
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* Non-Hue-Only Business Status Indicator                                      */
/* -------------------------------------------------------------------------- */

export type EnterpriseStatusTone =
  | 'success'
  | 'warning'
  | 'danger'
  | 'info'
  | 'neutral';

export interface EnterpriseStatusIndicatorProps {
  tone: EnterpriseStatusTone;
  label: string;
  showIcon?: boolean;
  className?: string;
}

const STATUS_META: Record<
  EnterpriseStatusTone,
  {
    bg: string;
    text: string;
    border: string;
    icon: React.ComponentType<{ className?: string }>;
  }
> = {
  success: {
    bg: 'var(--ap-success-soft)',
    text: 'var(--ap-success-text)',
    border: 'var(--ap-success-border)',
    icon: CheckCircle2,
  },
  warning: {
    bg: 'var(--ap-warning-soft)',
    text: 'var(--ap-warning-text)',
    border: 'var(--ap-warning-border)',
    icon: AlertTriangle,
  },
  danger: {
    bg: 'var(--ap-danger-soft)',
    text: 'var(--ap-danger-text)',
    border: 'var(--ap-danger-border)',
    icon: AlertCircle,
  },
  info: {
    bg: 'var(--ap-info-soft)',
    text: 'var(--ap-info-text)',
    border: 'var(--ap-info-border)',
    icon: Info,
  },
  neutral: {
    bg: 'var(--ap-neutral-soft)',
    text: 'var(--ap-neutral-text)',
    border: 'var(--ap-neutral-border)',
    icon: MinusCircle,
  },
};

export const EnterpriseStatusIndicator: React.FC<
  EnterpriseStatusIndicatorProps
> = ({ tone, label, showIcon = true, className = '' }) => {
  const meta = STATUS_META[tone];
  const Icon = meta.icon;
  return (
    <span
      style={{
        backgroundColor: meta.bg,
        color: meta.text,
        borderColor: meta.border,
      }}
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold border whitespace-nowrap ${className}`}
    >
      {showIcon && <Icon className="w-3 h-3 shrink-0" aria-hidden="true" />}
      <span>{label}</span>
    </span>
  );
};

/* -------------------------------------------------------------------------- */
/* Tables                                                                      */
/* -------------------------------------------------------------------------- */

export const EnterpriseTableContainer: React.FC<{
  className?: string;
  children: React.ReactNode;
}> = ({ className = '', children }) => (
  <div className={`ap-surface rounded-lg border overflow-hidden ${className}`}>
    <div className="ap-table-scroll ap-scroll-x">{children}</div>
  </div>
);

export function EnterpriseCardTable(props: React.TableHTMLAttributes<HTMLTableElement>) {
  return (
    <EnterpriseTableContainer>
      <table {...props} />
    </EnterpriseTableContainer>
  );
}

export const EnterpriseTh: React.FC<
  React.ThHTMLAttributes<HTMLTableCellElement>
> = ({ className = '', children, ...props }) => (
  <th
    scope="col"
    className={`ap-table-head px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wider whitespace-nowrap ${className}`}
    {...props}
  >
    {children}
  </th>
);

export const EnterpriseTd: React.FC<
  React.TdHTMLAttributes<HTMLTableCellElement> & { numeric?: boolean }
> = ({ className = '', numeric = false, children, ...props }) => (
  <td
    className={`px-3 py-2 text-xs ap-text align-middle ${
      numeric ? 'text-right font-mono tabular-nums' : ''
    } ${className}`}
    {...props}
  >
    {children}
  </td>
);

/* -------------------------------------------------------------------------- */
/* Dialog / Modal                                                              */
/* -------------------------------------------------------------------------- */

export interface EnterpriseDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  footer?: React.ReactNode;
  children: React.ReactNode;
}

const DIALOG_WIDTH: Record<'sm' | 'md' | 'lg' | 'xl', string> = {
  sm: 'max-w-md',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
};

export const EnterpriseDialog: React.FC<EnterpriseDialogProps> = ({
  open,
  onClose,
  title,
  description,
  size = 'md',
  footer,
  children,
}) => {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const prevFocused = document.activeElement as HTMLElement | null;
    const panelEl = panelRef.current;

    const focusTimer = window.setTimeout(() => {
      if (!panelEl) return;
      const focusables = panelEl.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (focusables.length > 0) {
        focusables[0].focus();
      } else {
        panelEl.focus();
      }
    }, 0);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (e.key === 'Tab' && panelEl) {
        const focusables = Array.from(
          panelEl.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !panelEl.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !panelEl.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
      if (prevFocused && typeof prevFocused.focus === 'function') {
        prevFocused.focus();
      }
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4"
      style={{ backgroundColor: 'var(--ap-overlay-backdrop)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className={`ap-surface-elevated w-full ${DIALOG_WIDTH[size]} rounded-lg border shadow-xl overflow-hidden flex flex-col max-h-[92dvh] sm:max-h-[88vh] outline-none`}
      >
        <div className="flex items-start justify-between gap-3 px-3.5 sm:px-4 py-3 border-b ap-divider">
          <div className="min-w-0">
            <h2 id={titleId} className="text-sm font-semibold ap-text">
              {title}
            </h2>
            {description && (
              <p className="text-xs ap-text-muted mt-0.5">{description}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="p-1 rounded ap-btn-ghost cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-3.5 sm:p-4 overflow-y-auto flex-1">{children}</div>

        {footer && (
          <div className="flex flex-wrap items-center justify-end gap-2 px-3.5 sm:px-4 py-3 border-t ap-divider ap-surface-subtle">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* Dropdown Menu                                                               */
/* -------------------------------------------------------------------------- */

export interface EnterpriseDropdownItem {
  id: string;
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface EnterpriseDropdownProps {
  trigger: React.ReactNode;
  items: EnterpriseDropdownItem[];
  align?: 'left' | 'right';
}

export const EnterpriseDropdown: React.FC<EnterpriseDropdownProps> = ({
  trigger,
  items,
  align = 'right',
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative inline-block">
      <div onClick={() => setOpen((prev) => !prev)}>{trigger}</div>
      {open && (
        <div
          role="menu"
          className={`absolute ${
            align === 'right' ? 'right-0' : 'left-0'
          } mt-1.5 min-w-[180px] ap-surface-elevated border rounded-md shadow-lg py-1 z-50`}
        >
          {items.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  setOpen(false);
                  item.onSelect();
                }}
                style={item.danger ? { color: 'var(--ap-danger-text)' } : undefined}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs ap-text hover:bg-[var(--ap-surface-hover)] disabled:opacity-45 cursor-pointer transition-colors"
              >
                {Icon && <Icon className="w-3.5 h-3.5 shrink-0" />}
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* Tooltip                                                                     */
/* -------------------------------------------------------------------------- */

export interface EnterpriseTooltipProps {
  content: string;
  children: React.ReactNode;
}

export const EnterpriseTooltip: React.FC<EnterpriseTooltipProps> = ({
  content,
  children,
}) => (
  <span className="relative inline-flex group/ap-tip">
    {children}
    <span
      role="tooltip"
      style={{
        backgroundColor: 'var(--ap-tooltip-bg)',
        color: 'var(--ap-tooltip-text)',
      }}
      className="pointer-events-none opacity-0 group-hover/ap-tip:opacity-100 group-focus-within/ap-tip:opacity-100 transition-opacity absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 px-2 py-1 rounded text-[11px] font-medium whitespace-nowrap shadow-md z-50"
    >
      {content}
    </span>
  </span>
);

/* -------------------------------------------------------------------------- */
/* Loading, Empty & Error States                                               */
/* -------------------------------------------------------------------------- */

export const EnterpriseLoadingState: React.FC<{
  label?: string;
  compact?: boolean;
}> = ({ label = 'Loading workspace data...', compact = false }) => (
  <div
    className={`flex items-center justify-center gap-2 ap-text-muted text-xs ${
      compact ? 'py-8' : 'py-20'
    }`}
    role="status"
    aria-live="polite"
  >
    <Loader2
      className="w-4 h-4 animate-spin shrink-0"
      style={{ color: 'var(--ap-primary)' }}
    />
    <span>{label}</span>
  </div>
);

export const EnterpriseEmptyState: React.FC<{
  title: string;
  description?: string;
  icon?: React.ComponentType<{ className?: string }>;
  action?: React.ReactNode;
}> = ({ title, description, icon: Icon, action }) => (
  <div className="ap-surface-subtle border rounded-lg px-6 py-10 text-center">
    {Icon && (
      <div className="w-9 h-9 rounded-md border ap-surface flex items-center justify-center mx-auto mb-3 ap-text-muted">
        <Icon className="w-4 h-4" />
      </div>
    )}
    <h3 className="text-sm font-semibold ap-text">{title}</h3>
    {description && (
      <p className="text-xs ap-text-muted mt-1 max-w-md mx-auto leading-relaxed">
        {description}
      </p>
    )}
    {action && <div className="mt-4 flex justify-center">{action}</div>}
  </div>
);

export const EnterpriseErrorState: React.FC<{
  title?: string;
  message: string;
  onRetry?: () => void;
}> = ({ title = 'Unable to load section', message, onRetry }) => (
  <div
    role="alert"
    style={{
      backgroundColor: 'var(--ap-danger-soft)',
      borderColor: 'var(--ap-danger-border)',
    }}
    className="rounded-lg border px-4 py-3 flex items-start justify-between gap-3"
  >
    <div className="flex items-start gap-2.5 min-w-0">
      <AlertCircle
        className="w-4 h-4 mt-0.5 shrink-0"
        style={{ color: 'var(--ap-danger-text)' }}
      />
      <div className="min-w-0">
        <h3
          className="text-xs font-semibold"
          style={{ color: 'var(--ap-danger-text)' }}
        >
          {title}
        </h3>
        <p className="text-xs ap-text-muted mt-0.5 break-words">{message}</p>
      </div>
    </div>
    {onRetry && (
      <EnterpriseButton size="sm" variant="secondary" icon={RefreshCw} onClick={onRetry}>
        Retry
      </EnterpriseButton>
    )}
  </div>
);

/* -------------------------------------------------------------------------- */
/* Theme-Aware Chart Frame                                                     */
/* -------------------------------------------------------------------------- */

export interface EnterpriseChartTheme {
  colors: string[];
  gridColor: string;
  axisColor: string;
  tooltipBg: string;
  tooltipBorder: string;
  tooltipText: string;
}

export function useEnterpriseChartTheme(): EnterpriseChartTheme {
  const { chartPalette, resolvedMode } = useTheme();
  return {
    colors: [...chartPalette],
    gridColor: resolvedMode === 'dark' ? '#1e293b' : '#e2e8f0',
    axisColor: resolvedMode === 'dark' ? '#94a3b8' : '#64748b',
    tooltipBg: resolvedMode === 'dark' ? '#131d2e' : '#ffffff',
    tooltipBorder: resolvedMode === 'dark' ? '#334155' : '#cbd5e1',
    tooltipText: resolvedMode === 'dark' ? '#f1f5f9' : '#0f172a',
  };
}

export const EnterpriseChartFrame: React.FC<{
  title: string;
  subtitle?: string;
  actions?: React.ReactNode;
  children: (theme: EnterpriseChartTheme) => React.ReactNode;
}> = ({ title, subtitle, actions, children }) => {
  const chartTheme = useEnterpriseChartTheme();
  return (
    <EnterpriseSurface title={title} subtitle={subtitle} actions={actions}>
      {children(chartTheme)}
    </EnterpriseSurface>
  );
};

/* -------------------------------------------------------------------------- */
/* Contextual Breadcrumb Bar                                                   */
/* -------------------------------------------------------------------------- */

export interface BreadcrumbSegment {
  label: string;
  onClick?: () => void;
}

export interface EnterpriseBreadcrumbBarProps {
  items: BreadcrumbSegment[];
  contextLabel?: string;
}

export const EnterpriseBreadcrumbBar: React.FC<EnterpriseBreadcrumbBarProps> = ({
  items,
  contextLabel,
}) => {
  if (!items.length) return null;
  return (
    <nav
      aria-label="Breadcrumb"
      className="ap-breadcrumb-bar print:hidden ap-surface border-b px-3 sm:px-6 lg:px-8 h-9 flex items-center justify-between gap-2 sm:gap-4 text-xs shrink-0"
    >
      <ol className="flex items-center gap-1.5 min-w-0 overflow-x-auto ap-no-scrollbar whitespace-nowrap">
        {items.map((item, idx) => {
          const isLast = idx === items.length - 1;
          return (
            <li key={`${item.label}-${idx}`} className="flex items-center gap-1.5 min-w-0">
              {idx > 0 && (
                <ChevronRight className="w-3.5 h-3.5 ap-text-subtle shrink-0" aria-hidden="true" />
              )}
              {item.onClick && !isLast ? (
                <button
                  type="button"
                  onClick={item.onClick}
                  className="ap-text-muted hover:text-[var(--ap-text)] transition-colors cursor-pointer truncate"
                >
                  {item.label}
                </button>
              ) : (
                <span
                  aria-current={isLast ? 'page' : undefined}
                  className={`truncate ${
                    isLast ? 'font-semibold ap-text' : 'ap-text-muted'
                  }`}
                >
                  {item.label}
                </span>
              )}
            </li>
          );
        })}
      </ol>
      {contextLabel && (
        <span className="hidden md:inline text-[11px] ap-text-subtle whitespace-nowrap tabular-nums shrink-0">
          {contextLabel}
        </span>
      )}
    </nav>
  );
};
