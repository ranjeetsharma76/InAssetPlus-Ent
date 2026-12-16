import React, { useState, useRef, useEffect } from 'react';
import { User } from '../../types/inasset.ts';
import { ThemeMode } from '../../lib/theme.ts';
import { getPrimaryRoleLabel, isGlobalAdminUser } from '../../lib/rbacClient.ts';
import { EnterpriseDialog, EnterpriseButton } from '../ui/EnterprisePrimitives.tsx';
import { ChangePasswordModal } from '../auth/ChangePasswordModal.tsx';
import { TwoStepVerificationModal } from '../auth/TwoStepVerificationModal.tsx';
import { StatutoryRulesGuideModal } from '../help/StatutoryRulesGuideModal.tsx';
import { useTheme } from '../theme/ThemeProvider.tsx';
import {
  User as UserIcon,
  Settings,
  Shield,
  HelpCircle,
  BookOpen,
  LogOut,
  ChevronDown,
  Mail,
  Sun,
  Moon,
  UserCheck,
  Palette,
  KeyRound,
  Smartphone,
} from 'lucide-react';

interface InAssetUserMenuProps {
  currentUser: User | null;
  theme?: ThemeMode;
  onToggleTheme?: () => void;
  onLogout: () => void;
  onOpenPreferences?: () => void;
  onOpenSecurity?: () => void;
  onOpenSelfService?: () => void;
}

export const InAssetUserMenu: React.FC<InAssetUserMenuProps> = ({
  currentUser,
  theme = 'light',
  onToggleTheme,
  onLogout,
  onOpenPreferences,
  onOpenSecurity,
  onOpenSelfService,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [activeModal, setActiveModal] = useState<'profile' | 'preferences' | 'help' | null>(null);
  const [changePwOpen, setChangePwOpen] = useState(false);
  const [twoStepOpen, setTwoStepOpen] = useState(false);
  const [rulesGuideOpen, setRulesGuideOpen] = useState(false);
  const { allowUserThemeOverride } = useTheme();
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setIsOpen(false);
        setActiveModal(null);
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  const getInitials = (name?: string) => {
    if (!name) return 'U';
    const clean = name.replace(/\(.*?\)/g, '').trim();
    const parts = clean.split(' ').filter(Boolean);
    if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
    return (parts[0] ? parts[0].slice(0, 2) : 'U').toUpperCase();
  };

  const cleanDisplayName = (name?: string) => {
    if (!name) return 'User';
    return name.replace(/\(.*?\)/g, '').trim();
  };

  const primaryRoleLabel = getPrimaryRoleLabel(currentUser);

  return (
    <div className="relative" ref={menuRef}>
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        aria-expanded={isOpen}
        aria-haspopup="menu"
        className="ap-header-control flex items-center gap-2 p-1 sm:px-2 sm:py-1 rounded-md border transition cursor-pointer select-none"
        title="Account & User Settings"
      >
        <div
          style={{
            backgroundColor: 'var(--ap-primary)',
            color: 'var(--ap-primary-fg)',
          }}
          className="w-6 h-6 rounded-md flex items-center justify-center font-bold text-[10px] shrink-0"
        >
          {getInitials(currentUser?.display_name)}
        </div>

        <div className="text-left leading-tight hidden xl:block">
          <div className="text-xs font-semibold truncate max-w-[110px] 2xl:max-w-[140px]">
            {cleanDisplayName(currentUser?.display_name)}
          </div>
          <div
            className="text-[10px] truncate max-w-[110px]"
            style={{ color: 'var(--ap-header-muted)' }}
          >
            {primaryRoleLabel}
          </div>
        </div>

        <ChevronDown
          style={{ color: 'var(--ap-header-muted)' }}
          className={`w-3.5 h-3.5 transition-transform duration-150 shrink-0 ${
            isOpen ? 'rotate-180' : ''
          }`}
        />
      </button>

      {isOpen && (
        <div
          role="menu"
          className="absolute right-0 mt-1.5 w-64 rounded-lg ap-surface-elevated border shadow-xl z-50 overflow-hidden"
        >
          <div className="px-3.5 py-3 border-b ap-divider ap-surface-subtle">
            <div className="font-semibold text-xs ap-text truncate">
              {currentUser?.display_name || 'System User'}
            </div>
            <div className="text-[11px] ap-text-muted font-mono truncate mt-0.5 flex items-center gap-1.5">
              <Mail className="w-3 h-3 ap-text-subtle shrink-0" />
              <span className="truncate">{currentUser?.email || currentUser?.username}</span>
            </div>
            <div className="mt-2 flex items-center gap-1.5 flex-wrap">
              <span
                style={{
                  backgroundColor: 'var(--ap-primary-soft)',
                  color: 'var(--ap-primary-soft-text)',
                  borderColor: 'var(--ap-info-border)',
                }}
                className="px-1.5 py-0.5 rounded text-[10px] font-semibold border"
              >
                {primaryRoleLabel}
              </span>
              {currentUser?.company_code && (
                <span className="px-1.5 py-0.5 rounded text-[10px] font-mono ap-text-muted ap-surface border">
                  {currentUser.company_code}
                </span>
              )}
            </div>
          </div>

          <div className="p-1.5 text-xs space-y-0.5">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setIsOpen(false);
                setActiveModal('profile');
              }}
              className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md ap-text hover:bg-[var(--ap-surface-hover)] transition cursor-pointer text-left"
            >
              <UserIcon className="w-3.5 h-3.5 ap-text-muted shrink-0" />
              <span>Profile &amp; Identity</span>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setIsOpen(false);
                setChangePwOpen(true);
              }}
              className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md ap-text hover:bg-[var(--ap-surface-hover)] transition cursor-pointer text-left"
            >
              <KeyRound className="w-3.5 h-3.5 ap-text-muted shrink-0" />
              <span>Change Password</span>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setIsOpen(false);
                setTwoStepOpen(true);
              }}
              className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md ap-text hover:bg-[var(--ap-surface-hover)] transition cursor-pointer text-left"
            >
              <Smartphone className="w-3.5 h-3.5 ap-text-muted shrink-0" />
              <span>Two-Step Verification</span>
            </button>

            {onOpenSelfService && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setIsOpen(false);
                  onOpenSelfService();
                }}
                className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md ap-text hover:bg-[var(--ap-surface-hover)] transition cursor-pointer text-left"
              >
                <UserCheck className="w-3.5 h-3.5 ap-text-muted shrink-0" />
                <span>My Assigned Assets &amp; Verification</span>
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setIsOpen(false);
                if (onOpenPreferences) onOpenPreferences();
                else setActiveModal('preferences');
              }}
              className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md ap-text hover:bg-[var(--ap-surface-hover)] transition cursor-pointer text-left"
            >
              <Palette className="w-3.5 h-3.5 ap-text-muted shrink-0" />
              <span>Enterprise Appearance</span>
            </button>

            {onToggleTheme && allowUserThemeOverride && (
              <button
                type="button"
                role="menuitem"
                onClick={() => onToggleTheme()}
                className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-md ap-text hover:bg-[var(--ap-surface-hover)] transition cursor-pointer text-left"
              >
                <span className="flex items-center gap-2.5">
                  {theme === 'dark' ? (
                    <Sun className="w-3.5 h-3.5 ap-text-muted shrink-0" />
                  ) : (
                    <Moon className="w-3.5 h-3.5 ap-text-muted shrink-0" />
                  )}
                  <span>{theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}</span>
                </span>
                <span className="text-[10px] font-mono uppercase ap-text-subtle">
                  {theme}
                </span>
              </button>
            )}

            {onOpenSecurity && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setIsOpen(false);
                  onOpenSecurity();
                }}
                className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md ap-text hover:bg-[var(--ap-surface-hover)] transition cursor-pointer text-left"
              >
                <Shield className="w-3.5 h-3.5 ap-text-muted shrink-0" />
                <span>Risk, Compliance &amp; Audit</span>
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setIsOpen(false);
                setRulesGuideOpen(true);
              }}
              className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md ap-text hover:bg-[var(--ap-surface-hover)] transition cursor-pointer text-left"
            >
              <BookOpen className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
              <span>User Guide &amp; Gov Rules</span>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setIsOpen(false);
                setActiveModal('help');
              }}
              className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md ap-text hover:bg-[var(--ap-surface-hover)] transition cursor-pointer text-left"
            >
              <HelpCircle className="w-3.5 h-3.5 ap-text-muted shrink-0" />
              <span>Platform Information</span>
            </button>
          </div>

          <div className="p-1.5 border-t ap-divider ap-surface-subtle">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setIsOpen(false);
                onLogout();
              }}
              style={{ color: 'var(--ap-danger-text)' }}
              className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md hover:bg-[var(--ap-danger-soft)] transition cursor-pointer font-semibold text-xs text-left"
            >
              <LogOut className="w-3.5 h-3.5 shrink-0" />
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      )}

      <EnterpriseDialog
        open={activeModal !== null}
        onClose={() => setActiveModal(null)}
        size="sm"
        title={
          activeModal === 'profile'
            ? 'User Identity & Role Details'
            : activeModal === 'preferences'
            ? 'User Display Preferences'
            : 'AssetPlus Enterprise Edition'
        }
        footer={
          <EnterpriseButton variant="primary" size="sm" onClick={() => setActiveModal(null)}>
            Close
          </EnterpriseButton>
        }
      >
        {activeModal === 'profile' && (
          <div className="space-y-3 text-xs">
            <div className="ap-surface-subtle p-3 rounded-md border space-y-2">
              <div className="flex justify-between gap-2">
                <span className="ap-text-muted font-medium">Display Name</span>
                <span className="font-semibold ap-text">{currentUser?.display_name}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="ap-text-muted font-medium">Username / UPN</span>
                <span className="font-mono ap-text">{currentUser?.username}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="ap-text-muted font-medium">Email</span>
                <span className="font-mono ap-text">{currentUser?.email || 'Not configured'}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="ap-text-muted font-medium">Primary Role</span>
                <span className="font-semibold" style={{ color: 'var(--ap-primary)' }}>
                  {primaryRoleLabel}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="ap-text-muted font-medium">Operating Entity</span>
                <span className="font-semibold ap-text">
                  {isGlobalAdminUser(currentUser)
                    ? 'All Legal Entities (Global)'
                    : currentUser?.company_code
                    ? `${currentUser.company_code} — ${currentUser.company_name || ''}`
                    : 'Scoped Assignments'}
                </span>
              </div>
              {currentUser?.authzSummary && currentUser.authzSummary.roles.length > 0 && (
                <div className="pt-2 border-t ap-divider space-y-1">
                  <div className="text-[10px] font-semibold uppercase tracking-wider ap-text-subtle">
                    Active Role Assignments
                  </div>
                  {currentUser.authzSummary.roles.map((r) => (
                    <div key={r.assignmentId} className="flex justify-between text-[11px]">
                      <span className="font-medium ap-text">{r.roleName}</span>
                      <span className="font-mono ap-text-muted">
                        {r.scopeType === 'GLOBAL'
                          ? 'GLOBAL'
                          : r.scopeType === 'SITE'
                          ? `${r.companyCode || r.companyId} / ${r.siteCode || r.siteName || r.siteId}`
                          : r.companyCode || `Company #${r.companyId}`}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <p className="text-[11px] ap-text-subtle">
              Authenticated via Enterprise RBAC session (
              {currentUser?.authzSummary?.allPermissions.length ?? 0} effective permissions).
            </p>
          </div>
        )}

        {activeModal === 'preferences' && (
          <div className="space-y-3 text-xs ap-text-muted">
            <p>
              Appearance palette, light/dark/system mode, and grid view preferences are saved per
              user and synchronized to your account profile.
            </p>
          </div>
        )}

        {activeModal === 'help' && (
          <div className="space-y-3 text-xs ap-text-muted leading-relaxed">
            <p>
              <strong className="ap-text">AssetPlus Enterprise Edition</strong> unifies Asset
              Register, Asset Finance &amp; Accounting, ITAM, EAM, Procurement, Contracts, Physical
              Verification, CAPEX Planning, and Audit Governance on a single authoritative asset
              identity.
            </p>
            <p>
              Use <kbd className="px-1.5 py-0.5 border ap-divider rounded font-mono text-[10px]">Ctrl+K</kbd>{' '}
              anywhere to jump directly to any module or search live assets.
            </p>
            <p className="text-[11px] ap-text-subtle">
              Software Owner &amp; Publisher: <strong className="ap-text">Indozuki</strong> · Product: <strong className="ap-text">AssetPlus Enterprise</strong>
            </p>
            <button
              type="button"
              onClick={() => {
                setActiveModal(null);
                setRulesGuideOpen(true);
              }}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-indigo-200 dark:border-indigo-800 bg-indigo-50/80 dark:bg-indigo-950/45 text-indigo-700 dark:text-indigo-300 font-semibold text-xs hover:bg-indigo-100 transition cursor-pointer"
            >
              <BookOpen className="w-3.5 h-3.5" />
              <span>Open Full System Logic &amp; Statutory Rules Guide</span>
            </button>
          </div>
        )}
      </EnterpriseDialog>

      <ChangePasswordModal
        isOpen={changePwOpen}
        username={currentUser?.username}
        authProvider={currentUser?.auth_provider}
        onClose={() => setChangePwOpen(false)}
        onSuccess={() => {
          setTimeout(() => setChangePwOpen(false), 1200);
        }}
      />

      <TwoStepVerificationModal
        isOpen={twoStepOpen}
        username={currentUser?.username}
        onClose={() => setTwoStepOpen(false)}
      />

      <StatutoryRulesGuideModal
        isOpen={rulesGuideOpen}
        onClose={() => setRulesGuideOpen(false)}
        initialTab="platform"
        initialCategory="ALL"
      />
    </div>
  );
};
