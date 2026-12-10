import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  CheckCircle2,
  Database,
  Download,
  KeyRound,
  Lock,
  LogOut,
  RefreshCw,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  UserPlus,
  XCircle,
} from 'lucide-react';
import {
  AppearanceMode,
  DEFAULT_APPEARANCE_MODE,
  DEFAULT_ENTERPRISE_PALETTE_ID,
  EnterprisePaletteId,
} from '../../lib/theme.ts';
import { useTheme } from '../theme/ThemeProvider.tsx';
import { EnterprisePalettePicker, ThemeSwitcher } from '../theme/ThemeSwitcher.tsx';

export interface ProvisioningStatusDto {
  installationId: string | null;
  editionId?: string;
  editionName?: string;
  lifecycleState: string;
  environmentMode: string;
  installationOrigin: string;
  businessApiReady: boolean;
  startupState: string;
  providerStatus: string;
  activeDialect: 'sqlite' | 'mssql';
  hasCompletedProvisioning: boolean;
  initialAdminProvisioned: boolean;
  organizationProvisioned: boolean;
  vaultState: string;
  vaultRecoveryRequired: boolean;
  vaultStoredSecretCount: number;
  setupAuthorizationAllowed: boolean;
  recoveryAuthorizationAllowed: boolean;
  interruptedRestorePending?: boolean;
  enabledAuthProviders: string[];
  supportedAuthProviders: Array<{
    id: string;
    displayName: string;
    protocol: string;
    description: string;
    enterpriseRecommended: boolean;
    implementedInCurrentWave: boolean;
    availabilityNote: string;
  }>;
  operatorCleanupAdvisory: string | null;
  lastStateReason: string | null;
}

interface PrerequisiteItem {
  id: string;
  category: string;
  label: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  blocking: boolean;
  summary: string;
  remediation?: string | null;
}

interface EnterpriseInstallationWizardProps {
  status: ProvisioningStatusDto;
  onProvisioningComplete: () => void;
  onSwitchToRecovery?: () => void;
}

const WIZARD_STEPS = [
  { id: 1, label: 'Welcome & Auth', icon: Shield },
  { id: 2, label: 'Prerequisites', icon: CheckCircle2 },
  { id: 3, label: 'Database', icon: Database },
  { id: 4, label: 'Secret Protection', icon: KeyRound },
  { id: 5, label: 'Global Admin', icon: UserPlus },
  { id: 6, label: 'Organization', icon: Building2 },
  { id: 7, label: 'Authentication', icon: Lock },
  { id: 8, label: 'Review & Finish', icon: ShieldCheck },
] as const;

async function provFetch<T>(
  url: string,
  options: RequestInit & { token?: string | null } = {}
): Promise<T> {
  const { token, headers, ...rest } = options;
  const mergedHeaders = new Headers(headers || {});
  if (token) {
    mergedHeaders.set('X-InAsset-Provisioning-Token', token);
  }
  if (rest.body && !mergedHeaders.has('Content-Type')) {
    mergedHeaders.set('Content-Type', 'application/json');
  }
  const res = await fetch(url, {
    ...rest,
    headers: mergedHeaders,
    cache: 'no-store',
  });
  const text = await res.text();
  let parsed: any = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: text || `Request failed with HTTP ${res.status}` };
  }
  if (!res.ok) {
    const err = new Error(parsed?.error || `Request failed with HTTP ${res.status}`) as Error & {
      code?: string;
      status?: number;
    };
    err.code = parsed?.code;
    err.status = res.status;
    throw err;
  }
  return parsed as T;
}

function formatRuntimeModeLabel(mode?: string | null): string {
  if (mode === 'PRODUCTION') return 'PRODUCTION';
  if (mode === 'DISPOSABLE_DEVELOPMENT') return 'DISPOSABLE DEV';
  return 'NON-PROD (NODE_ENV unset)';
}

export const EnterpriseInstallationWizard: React.FC<EnterpriseInstallationWizardProps> = ({
  status,
  onProvisioningComplete,
  onSwitchToRecovery,
}) => {
  const { previewAppearance } = useTheme();

  // Strictly memory-only credentials & restricted setup session token (NEVER persisted to browser storage)
  const [bootstrapTokenInput, setBootstrapTokenInput] = useState('');
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [sessionExpiresAt, setSessionExpiresAt] = useState<string | null>(null);
  const [sessionExpiredBanner, setSessionExpiredBanner] = useState(false);

  const [currentStep, setCurrentStep] = useState<number>(1);
  const [completedSteps, setCompletedSteps] = useState<number[]>([]);
  const [installationProfile, setInstallationProfile] = useState<'PRODUCTION' | 'DEMONSTRATION'>(
    status.environmentMode === 'DISPOSABLE_DEVELOPMENT' ? 'DEMONSTRATION' : 'PRODUCTION'
  );
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  // Step 2: Prerequisites
  const [prereqReport, setPrereqReport] = useState<{
    checkedAt: string;
    overallReady: boolean;
    blockingFailures: number;
    warnings: number;
    checks: PrerequisiteItem[];
  } | null>(null);

  // Step 3: Database Configuration
  const [dbDialect, setDbDialect] = useState<'sqlite' | 'mssql'>(status.activeDialect || 'sqlite');
  const [mssqlServer, setMssqlServer] = useState('');
  const [mssqlPort, setMssqlPort] = useState('1433');
  const [mssqlInstance, setMssqlInstance] = useState('');
  const [mssqlDatabase, setMssqlDatabase] = useState('AssetPlusEnterprise');
  const [mssqlAuthMode, setMssqlAuthMode] = useState<'sql' | 'ntlm'>('sql');
  const [mssqlDomain, setMssqlDomain] = useState('');
  const [mssqlUsername, setMssqlUsername] = useState('');
  const [mssqlPassword, setMssqlPassword] = useState('');
  const [mssqlEncrypt, setMssqlEncrypt] = useState(true);
  const [mssqlTrustCert, setMssqlTrustCert] = useState(false);
  const [mssqlCreateDb, setMssqlCreateDb] = useState(false);
  const [useTempSetupCreds, setUseTempSetupCreds] = useState(false);
  const [mssqlSetupUser, setMssqlSetupUser] = useState('');
  const [mssqlSetupPass, setMssqlSetupPass] = useState('');
  const [dbTestResult, setDbTestResult] = useState<{ success: boolean; message: string } | null>(null);
  const [dbConfigured, setDbConfigured] = useState(false);

  // Step 4: Secret Protection
  const [secretStatus, setSecretStatus] = useState<any | null>(null);
  const [backupPassphrase, setBackupPassphrase] = useState('');
  const [backupExported, setBackupExported] = useState(false);
  const [secretConfirmed, setSecretConfirmed] = useState(false);

  // Step 5: Initial Global Administrator
  const [adminUsername, setAdminUsername] = useState('admin');
  const [adminDisplayName, setAdminDisplayName] = useState('Global System Administrator');
  const [adminEmail, setAdminEmail] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [adminPasswordConfirm, setAdminPasswordConfirm] = useState('');

  // Step 6: Organization, Financial Book & Optional Appearance
  const [configureOrgNow, setConfigureOrgNow] = useState(true);
  const [organizationName, setOrganizationName] = useState('');
  const [companyCode, setCompanyCode] = useState('CORP01');
  const [companyName, setCompanyName] = useState('');
  const [companyLegalName, setCompanyLegalName] = useState('');
  const [countryCode, setCountryCode] = useState('IND');
  const [baseCurrencyCode, setBaseCurrencyCode] = useState('INR');
  const [fyStartMonth, setFyStartMonth] = useState('4');
  const [timeZone, setTimeZone] = useState('Asia/Kolkata');
  const [bookCode, setBookCode] = useState('CORPORATE');
  const [bookName, setBookName] = useState('Corporate Statutory Book');
  const [bookType, setBookType] = useState('STATUTORY');
  const [siteCode, setSiteCode] = useState('HQ-MAIN');
  const [siteName, setSiteName] = useState('Corporate Headquarters');
  const [siteCity, setSiteCity] = useState('');
  const [deptCode, setDeptCode] = useState('IT-OPS');
  const [deptName, setDeptName] = useState('Information Technology');
  const [selectedPalette, setSelectedPalette] = useState<EnterprisePaletteId>(DEFAULT_ENTERPRISE_PALETTE_ID);
  const [selectedMode, setSelectedMode] = useState<AppearanceMode>(DEFAULT_APPEARANCE_MODE);

  // Step 7: Authentication Providers
  const [enabledAuthProviders, setEnabledAuthProviders] = useState<string[]>(['LOCAL_AUTH']);

  // Step 8: Review & Final Completion
  const [irreversibleConfirmed, setIrreversibleConfirmed] = useState(false);
  const [completionResult, setCompletionResult] = useState<{
    installationId: string;
    adminUsername: string;
    organizationProvisioned: boolean;
    enabledAuthProviders: string[];
    provisionedAt: string;
  } | null>(null);

  const handleApiError = useCallback((err: any) => {
    if (
      err?.code === 'PROVISIONING_SESSION_EXPIRED' ||
      err?.code === 'INVALID_PROVISIONING_SESSION' ||
      err?.status === 401
    ) {
      setSessionToken(null);
      setSessionExpiredBanner(true);
      setErrorMsg('Your short-lived setup session has expired. Authorize with a fresh host setup token to resume from your saved step.');
      return;
    }
    setErrorMsg(err?.message || 'An error occurred during installation.');
  }, []);

  const persistProgress = useCallback(
    async (nextStep: number, nextCompleted: number[], extra: Record<string, any> = {}) => {
      if (!sessionToken) return;
      try {
        await provFetch('/api/provisioning/setup/progress', {
          method: 'POST',
          token: sessionToken,
          body: JSON.stringify({
            currentStep: nextStep,
            completedSteps: nextCompleted,
            installationProfile,
            databaseDialectSelected: dbDialect,
            selectedPaletteId: selectedPalette,
            selectedAppearanceMode: selectedMode,
            ...extra,
          }),
        });
      } catch {
        // Non-blocking progress save
      }
    },
    [sessionToken, installationProfile, dbDialect, selectedPalette, selectedMode]
  );

  const loadPrerequisites = useCallback(
    async (tok: string) => {
      setBusy(true);
      setErrorMsg(null);
      try {
        const rep = await provFetch<any>('/api/provisioning/setup/prerequisites', { token: tok });
        setPrereqReport(rep);
      } catch (err) {
        handleApiError(err);
      } finally {
        setBusy(false);
      }
    },
    [handleApiError]
  );

  const loadSecretStatus = useCallback(
    async (tok: string) => {
      try {
        const st = await provFetch<any>('/api/provisioning/setup/secrets/status', { token: tok });
        setSecretStatus(st);
      } catch (err) {
        handleApiError(err);
      }
    },
    [handleApiError]
  );

  // Step 1: Exchange host setup bootstrap token for restricted setup session
  const handleAuthorizeSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bootstrapTokenInput.trim()) {
      setErrorMsg('Enter the host-issued setup bootstrap token to begin.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setSessionExpiredBanner(false);
    try {
      const res = await provFetch<{
        sessionToken: string;
        expiresAt: string;
        operatorCleanupAdvisory?: string | null;
      }>('/api/provisioning/setup/session', {
        method: 'POST',
        body: JSON.stringify({ bootstrapToken: bootstrapTokenInput.trim() }),
      });
      setSessionToken(res.sessionToken);
      setSessionExpiresAt(res.expiresAt);
      setBootstrapTokenInput(''); // Clear raw bootstrap token immediately from memory

      const state = await provFetch<any>('/api/provisioning/setup/state', { token: res.sessionToken });
      if (state?.wizardProgress) {
        const wp = state.wizardProgress;
        setCompletedSteps(Array.isArray(wp.completedSteps) ? wp.completedSteps : [1]);
        setDbConfigured(Boolean(wp.databaseConfigured));
        setSecretConfirmed(Boolean(wp.secretProtectionVerified));
        if (wp.databaseDialectSelected) setDbDialect(wp.databaseDialectSelected);
        if (wp.adminStepDraftUsername) setAdminUsername(wp.adminStepDraftUsername);
        if (wp.selectedPaletteId) setSelectedPalette(wp.selectedPaletteId);
        if (wp.selectedAppearanceMode) setSelectedMode(wp.selectedAppearanceMode);
        if (wp.installationProfile) setInstallationProfile(wp.installationProfile);
        const targetStep = Math.max(2, Number(wp.currentStep || 2));
        setCurrentStep(targetStep);
      } else {
        setCompletedSteps([1]);
        setCurrentStep(2);
      }
      if (state?.secretProtection) {
        setSecretStatus(state.secretProtection);
      }
      await loadPrerequisites(res.sessionToken);
      if (res.operatorCleanupAdvisory) {
        setInfoMsg(res.operatorCleanupAdvisory);
      }
    } catch (err) {
      handleApiError(err);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (sessionToken && currentStep === 2 && !prereqReport) {
      void loadPrerequisites(sessionToken);
    }
    if (sessionToken && currentStep === 4 && !secretStatus) {
      void loadSecretStatus(sessionToken);
    }
  }, [sessionToken, currentStep, prereqReport, secretStatus, loadPrerequisites, loadSecretStatus]);

  const buildDatabasePayload = () => {
    if (dbDialect === 'sqlite') {
      return { dialect: 'sqlite' as const };
    }
    return {
      dialect: 'mssql' as const,
      mssql: {
        server: mssqlServer.trim(),
        port: Number(mssqlPort || 1433),
        instanceName: mssqlInstance.trim() || undefined,
        database: mssqlDatabase.trim(),
        authMode: mssqlAuthMode,
        domain: mssqlAuthMode === 'ntlm' ? mssqlDomain.trim() : undefined,
        username: mssqlUsername.trim(),
        password: mssqlPassword,
        encrypt: mssqlEncrypt,
        trustServerCertificate: mssqlTrustCert,
        createDatabaseIfMissing: mssqlCreateDb,
        setupCredentials:
          useTempSetupCreds && mssqlSetupUser.trim() && mssqlSetupPass
            ? {
                username: mssqlSetupUser.trim(),
                password: mssqlSetupPass,
                authMode: mssqlAuthMode,
                domain: mssqlAuthMode === 'ntlm' ? mssqlDomain.trim() : undefined,
              }
            : null,
      },
    };
  };

  const handleTestDatabase = async () => {
    if (!sessionToken) return;
    setBusy(true);
    setErrorMsg(null);
    setDbTestResult(null);
    try {
      const res = await provFetch<{ success: boolean; message: string }>(
        '/api/provisioning/setup/database/test',
        {
          method: 'POST',
          token: sessionToken,
          body: JSON.stringify(buildDatabasePayload()),
        }
      );
      setDbTestResult(res);
    } catch (err) {
      handleApiError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleConfigureDatabase = async () => {
    if (!sessionToken) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await provFetch<{ success: boolean; message: string; wizardProgress?: any }>(
        '/api/provisioning/setup/database/configure',
        {
          method: 'POST',
          token: sessionToken,
          body: JSON.stringify(buildDatabasePayload()),
        }
      );
      setDbConfigured(true);
      setDbTestResult({ success: true, message: res.message });
      setMssqlSetupPass(''); // Discard temporary setup password immediately
      const nextComp = Array.from(new Set([...completedSteps, 1, 2, 3])).sort((a, b) => a - b);
      setCompletedSteps(nextComp);
      setCurrentStep(4);
      await loadSecretStatus(sessionToken);
    } catch (err) {
      handleApiError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleExportKeyBackup = async () => {
    if (!sessionToken) return;
    if (backupPassphrase.trim().length < 16) {
      setErrorMsg('Protected Key Backup passphrase must be at least 16 characters with high entropy.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await provFetch<{ bundle: any; filename: string }>(
        '/api/provisioning/setup/secrets/backup-export',
        {
          method: 'POST',
          token: sessionToken,
          body: JSON.stringify({ passphrase: backupPassphrase }),
        }
      );
      const blob = new Blob([JSON.stringify(res.bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.filename || 'AssetPlus_ProtectedKeyBackup.json';
      a.click();
      URL.revokeObjectURL(url);
      setBackupPassphrase('');
      setBackupExported(true);
      setInfoMsg('Protected Key Backup downloaded. Store this encrypted recovery bundle offline outside the application host.');
    } catch (err) {
      handleApiError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmSecretProtection = async () => {
    if (!sessionToken) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await provFetch('/api/provisioning/setup/secrets/confirm', {
        method: 'POST',
        token: sessionToken,
      });
      setSecretConfirmed(true);
      const nextComp = Array.from(new Set([...completedSteps, 4])).sort((a, b) => a - b);
      setCompletedSteps(nextComp);
      setCurrentStep(5);
    } catch (err) {
      handleApiError(err);
    } finally {
      setBusy(false);
    }
  };

  // Password policy helpers for Step 5
  const pwLongEnough = adminPassword.trim().length >= 15;
  const pwClasses =
    (/[a-z]/.test(adminPassword) ? 1 : 0) +
    (/[A-Z]/.test(adminPassword) ? 1 : 0) +
    (/[0-9]/.test(adminPassword) ? 1 : 0) +
    (/[^a-zA-Z0-9]/.test(adminPassword) ? 1 : 0);
  const pwMatches = adminPassword.length > 0 && adminPassword === adminPasswordConfirm;
  const adminValid =
    /^[a-z0-9._-]{3,64}$/.test(adminUsername.trim().toLowerCase()) &&
    adminDisplayName.trim().length >= 2 &&
    pwLongEnough &&
    pwClasses >= 2 &&
    pwMatches;

  const handleCompleteInstallation = async () => {
    if (!sessionToken) return;
    if (!irreversibleConfirmed) {
      setErrorMsg('Confirm the irreversible provisioning checkbox before executing installation.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await provFetch<any>('/api/provisioning/setup/complete', {
        method: 'POST',
        token: sessionToken,
        body: JSON.stringify({
          adminUsername: adminUsername.trim().toLowerCase(),
          adminDisplayName: adminDisplayName.trim(),
          adminEmail: adminEmail.trim() || undefined,
          adminPassword,
          adminPasswordConfirm,
          enabledAuthProviders,
          installationProfile,
          seedStarterOrganization: configureOrgNow,
          company: configureOrgNow
            ? {
                organizationName: organizationName.trim() || companyName.trim(),
                code: companyCode.trim().toUpperCase(),
                name: companyName.trim(),
                legalName: companyLegalName.trim() || companyName.trim(),
                countryCode: countryCode.trim().toUpperCase(),
                baseCurrencyCode: baseCurrencyCode.trim().toUpperCase(),
                fiscalYearStartMonth: Number(fyStartMonth || 4),
                timeZone: timeZone.trim(),
                initialFinancialBook: {
                  bookCode: bookCode.trim().toUpperCase(),
                  bookName: bookName.trim(),
                  bookType,
                },
                initialSite: siteName.trim()
                  ? {
                      code: siteCode.trim().toUpperCase() || 'HQ-MAIN',
                      name: siteName.trim(),
                      city: siteCity.trim() || 'Headquarters',
                      countryCode: countryCode.trim().toUpperCase(),
                    }
                  : null,
                initialDepartment: deptName.trim()
                  ? {
                      code: deptCode.trim().toUpperCase() || 'IT-OPS',
                      name: deptName.trim(),
                    }
                  : null,
                appearance: {
                  defaultPalette: selectedPalette,
                  defaultMode: selectedMode,
                },
              }
            : {
                organizationName: organizationName.trim() || undefined,
                appearance: {
                  defaultPalette: selectedPalette,
                  defaultMode: selectedMode,
                },
              },
        }),
      });
      // Immediately clear sensitive credentials from React state
      setAdminPassword('');
      setAdminPasswordConfirm('');
      setMssqlPassword('');
      setSessionToken(null);
      setCompletionResult(res);
    } catch (err) {
      handleApiError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleSignOutSetup = async () => {
    if (sessionToken) {
      await provFetch('/api/provisioning/session/logout', {
        method: 'POST',
        token: sessionToken,
      }).catch(() => {});
    }
    setSessionToken(null);
    setCurrentStep(1);
    setInfoMsg('Setup session terminated safely. Non-sensitive progress has been preserved for host-authorized resumption.');
  };

  const goToStep = (next: number, markDone?: number) => {
    setErrorMsg(null);
    const nextComp = markDone
      ? Array.from(new Set([...completedSteps, markDone])).sort((a, b) => a - b)
      : completedSteps;
    setCompletedSteps(nextComp);
    setCurrentStep(next);
    void persistProgress(next, nextComp, {
      adminStepDraftUsername: adminUsername.trim().toLowerCase(),
      organizationConfigured: configureOrgNow && companyName.trim().length > 0,
      authConfigured: enabledAuthProviders.includes('LOCAL_AUTH'),
      appearanceConfigured: true,
    });
  };

  return (
    <div className="min-h-screen ap-canvas flex flex-col">
      {/* Top Enterprise Chrome */}
      <header className="ap-header border-b h-14 px-6 flex items-center justify-between text-white shrink-0">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-md bg-white/15 flex items-center justify-center">
            <Shield className="w-4 h-4 text-white" />
          </div>
          <div>
            <div className="text-sm font-semibold tracking-tight leading-tight">
              {status.editionName || 'AssetPlus Enterprise Edition'}
            </div>
            <div className="text-[11px] text-slate-300 leading-tight">
              Initial Installation &amp; Enterprise Provisioning Wizard
            </div>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className="hidden sm:inline font-mono text-[11px] text-slate-300 border-r border-white/15 pr-3">
            {status.editionId || 'ENTERPRISE'} · {status.lifecycleState} · {formatRuntimeModeLabel(status.environmentMode)}
          </span>
          <ThemeSwitcher variant="header" compact />
          {sessionToken && (
            <button
              type="button"
              onClick={handleSignOutSetup}
              className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md border border-white/15 bg-white/10 hover:bg-white/15 text-xs font-medium text-slate-100"
            >
              <LogOut className="w-3.5 h-3.5" />
              End Session
            </button>
          )}
        </div>
      </header>

      <div className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Stepper Rail */}
        <aside className="lg:col-span-3 ap-surface rounded-lg border p-4">
          <div className="text-[11px] font-semibold uppercase tracking-wider ap-text-muted mb-3">
            Installation Steps
          </div>
          <ol className="space-y-1">
            {WIZARD_STEPS.map((step) => {
              const Icon = step.icon;
              const isActive = currentStep === step.id && !completionResult;
              const isDone = completionResult !== null || completedSteps.includes(step.id);
              const canJump = Boolean(sessionToken) && !completionResult && step.id > 1 && step.id <= Math.max(currentStep, ...completedSteps, 2);
              return (
                <li key={step.id}>
                  <button
                    type="button"
                    disabled={!canJump}
                    onClick={() => canJump && setCurrentStep(step.id)}
                    className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-left text-xs transition-colors ${
                      isActive
                        ? 'ap-badge-primary border font-semibold'
                        : isDone
                        ? 'text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800/70'
                        : 'text-slate-400 dark:text-slate-500 cursor-default'
                    }`}
                  >
                    <span
                      className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-mono shrink-0 border ${
                        isDone
                          ? 'bg-emerald-600 border-emerald-600 text-white'
                          : isActive
                          ? 'border-current font-bold'
                          : 'border-slate-300 dark:border-slate-700'
                      }`}
                    >
                      {isDone ? <Check className="w-3 h-3" /> : step.id}
                    </span>
                    <Icon className="w-3.5 h-3.5 shrink-0 opacity-80" />
                    <span className="truncate">{step.label}</span>
                  </button>
                </li>
              );
            })}
          </ol>

          <div className="mt-4 pt-4 border-t border-slate-200 dark:border-slate-800 space-y-2 text-[11px] ap-text-muted">
            <div className="flex items-center justify-between">
              <span>Database</span>
              <span className="font-mono uppercase">{dbDialect}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>Profile</span>
              <span className="font-mono">{installationProfile}</span>
            </div>
            {sessionExpiresAt && (
              <div className="flex items-center justify-between">
                <span>Session TTL</span>
                <span className="font-mono tabular-nums">
                  {new Date(sessionExpiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
              </div>
            )}
            {onSwitchToRecovery && status.recoveryAuthorizationAllowed && (
              <button
                type="button"
                onClick={onSwitchToRecovery}
                className="w-full mt-2 px-2.5 py-1.5 rounded-md border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-200 text-xs font-medium hover:bg-amber-100 dark:hover:bg-amber-950/60"
              >
                Open Recovery Console
              </button>
            )}
          </div>
        </aside>

        {/* Right Main Panel */}
        <main className="lg:col-span-9 ap-surface rounded-lg border p-6 space-y-5">
          {errorMsg && (
            <div className="flex items-start gap-2.5 p-3.5 rounded-md border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 text-red-800 dark:text-red-200 text-xs">
              <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="flex-1">{errorMsg}</div>
            </div>
          )}
          {infoMsg && (
            <div className="flex items-start gap-2.5 p-3.5 rounded-md border border-blue-200 dark:border-blue-900/60 bg-blue-50 dark:bg-blue-950/30 text-blue-800 dark:text-blue-200 text-xs">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="flex-1">{infoMsg}</div>
            </div>
          )}
          {sessionExpiredBanner && (
            <div className="flex items-start gap-2.5 p-3.5 rounded-md border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 text-xs">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div>
                Session expired. Re-authorize below with a fresh host-issued setup token to resume.
              </div>
            </div>
          )}

          {/* COMPLETION VIEW */}
          {completionResult ? (
            <div className="space-y-5 py-4">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-lg bg-emerald-100 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 flex items-center justify-center">
                  <ShieldCheck className="w-6 h-6" />
                </div>
                <div>
                  <h1 className="text-lg font-semibold">Enterprise Installation Completed</h1>
                  <p className="text-xs ap-text-muted">
                    First-run provisioning is permanently locked. Ordinary business APIs and Enterprise RBAC are active.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs border rounded-md p-4 border-slate-200 dark:border-slate-800">
                <div>
                  <div className="ap-text-muted">Installation ID</div>
                  <div className="font-mono font-semibold mt-0.5">{completionResult.installationId}</div>
                </div>
                <div>
                  <div className="ap-text-muted">Global Administrator</div>
                  <div className="font-mono font-semibold mt-0.5">{completionResult.adminUsername}</div>
                </div>
                <div>
                  <div className="ap-text-muted">Organization Provisioned</div>
                  <div className="font-semibold mt-0.5">
                    {completionResult.organizationProvisioned ? 'Yes (Company & Financial Book Created)' : 'Deferred to Post-Login Setup'}
                  </div>
                </div>
                <div>
                  <div className="ap-text-muted">Enabled Authentication</div>
                  <div className="font-mono mt-0.5">{completionResult.enabledAuthProviders.join(', ')}</div>
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={onProvisioningComplete}
                  className="ap-btn-primary inline-flex items-center gap-2 px-5 py-2.5 rounded-md text-xs font-semibold"
                >
                  Proceed to Sign In
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          ) : !sessionToken || currentStep === 1 ? (
            /* STEP 1: WELCOME & HOST AUTHORIZATION */
            <form onSubmit={handleAuthorizeSetup} className="space-y-5">
              <div>
                <h1 className="text-lg font-semibold">Step 1 — Welcome &amp; Host Installation Authorization</h1>
                <p className="text-xs ap-text-muted mt-1">
                  Enterprise first-run provisioning requires explicit host-side authorization using a single-use, short-lived setup bootstrap token (`INDOZUKI_SETUP_BOOTSTRAP_TOKEN` or host-issued credential).
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                  <div className="ap-text-muted">Product Edition</div>
                  <div className="font-mono font-semibold mt-1">{status.editionId || 'ENTERPRISE'}</div>
                  <div className="text-[10px] ap-text-muted mt-0.5 truncate" title={status.editionName || 'AssetPlus Enterprise'}>
                    {status.editionName || 'AssetPlus Enterprise'}
                  </div>
                </div>
                <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                  <div className="ap-text-muted">Lifecycle State</div>
                  <div className="font-mono font-semibold mt-1">{status.lifecycleState}</div>
                </div>
                <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                  <div className="ap-text-muted">Runtime Mode</div>
                  <div className="font-mono font-semibold mt-1">{formatRuntimeModeLabel(status.environmentMode)}</div>
                  {status.environmentMode !== 'PRODUCTION' && (
                    <div className="text-[10px] text-amber-600 dark:text-amber-400 mt-0.5">
                      Set NODE_ENV=production on live servers
                    </div>
                  )}
                </div>
                <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                  <div className="ap-text-muted">Secret Vault</div>
                  <div className="font-mono font-semibold mt-1">{status.vaultState}</div>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1.5">Installation Profile</label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {(
                    [
                      {
                        id: 'PRODUCTION',
                        title: 'Clean Production Deployment',
                        desc: 'Zero demonstration records. Configures clean enterprise schema, Global Admin, and initial organization.',
                      },
                      {
                        id: 'DEMONSTRATION',
                        title: 'Evaluation / Staging Profile',
                        desc: 'Standard clean provisioning with optional post-login demonstration dataset generation.',
                      },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setInstallationProfile(opt.id)}
                      className={`text-left p-3 rounded-md border transition-colors ${
                        installationProfile === opt.id
                          ? 'ap-badge-primary border'
                          : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                      }`}
                    >
                      <div className="text-xs font-semibold">{opt.title}</div>
                      <div className="text-[11px] opacity-80 mt-0.5">{opt.desc}</div>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label htmlFor="setup-bootstrap-token" className="block text-xs font-semibold mb-1.5">
                  Host Setup Bootstrap Token (Memory-Only — Never Stored in Browser)
                </label>
                <input
                  id="setup-bootstrap-token"
                  type="password"
                  autoComplete="off"
                  value={bootstrapTokenInput}
                  onChange={(e) => setBootstrapTokenInput(e.target.value)}
                  placeholder="hst_setup_... or INDOZUKI_SETUP_BOOTSTRAP_TOKEN value"
                  className="w-full h-10 px-3 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs ap-focus-ring"
                />
                <p className="text-[11px] ap-text-muted mt-1.5">
                  Client / server operator: run <code className="font-mono">npm run setup:issue-token</code> on the host (or check{' '}
                  <code className="font-mono">.setup-bootstrap.token</code> inside <code className="font-mono">INASSET_DATA_DIR</code>) or set{' '}
                  <code className="font-mono">INDOZUKI_SETUP_BOOTSTRAP_TOKEN</code> in server environment variables before starting.
                </p>
              </div>

              <div className="flex items-center justify-between pt-2">
                <span className="text-[11px] ap-text-muted">
                  Ordinary business APIs remain locked (HTTP 503) until setup completes.
                </span>
                <button
                  type="submit"
                  disabled={busy || !status.setupAuthorizationAllowed}
                  className="ap-btn-primary inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold disabled:opacity-50"
                >
                  {busy ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <KeyRound className="w-3.5 h-3.5" />}
                  Authorize &amp; Continue
                </button>
              </div>
            </form>
          ) : currentStep === 2 ? (
            /* STEP 2: SYSTEM PREREQUISITES */
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-base font-semibold">Step 2 — System Prerequisite Checks</h2>
                  <p className="text-xs ap-text-muted mt-0.5">
                    Non-destructive verification of runtime compatibility, storage permissions, database schema, and key protection.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => sessionToken && loadPrerequisites(sessionToken)}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
                  Re-run Checks
                </button>
              </div>

              <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-md">
                {(prereqReport?.checks || []).map((chk) => (
                  <div key={chk.id} className="p-3.5 flex items-start gap-3">
                    <div className="mt-0.5 shrink-0">
                      {chk.status === 'PASS' ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                      ) : chk.status === 'WARN' ? (
                        <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                      ) : (
                        <XCircle className="w-4 h-4 text-red-600 dark:text-red-400" />
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold">{chk.label}</span>
                        <span className="font-mono text-[10px] uppercase tracking-wider ap-text-muted">
                          {chk.category} · {chk.status}
                        </span>
                      </div>
                      <p className="text-xs ap-text-muted mt-0.5">{chk.summary}</p>
                      {chk.remediation && (
                        <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-1">
                          Action: {chk.remediation}
                        </p>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex items-center justify-between pt-2">
                <span className="text-xs ap-text-muted tabular-nums">
                  {prereqReport
                    ? `${prereqReport.blockingFailures} blocking failure(s) · ${prereqReport.warnings} warning(s)`
                    : 'Running checks...'}
                </span>
                <button
                  type="button"
                  disabled={!prereqReport || !prereqReport.overallReady}
                  onClick={() => goToStep(3, 2)}
                  className="ap-btn-primary inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold disabled:opacity-50"
                >
                  Continue to Database Setup
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ) : currentStep === 3 ? (
            /* STEP 3: DATABASE SELECTION & CONFIGURATION */
            <div className="space-y-4">
              <div>
                <h2 className="text-base font-semibold">Step 3 — Database Selection &amp; Configuration</h2>
                <p className="text-xs ap-text-muted mt-0.5">
                  Select the operational database engine. Existing databases are never overwritten and Microsoft SQL Server never silently falls back to SQLite.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => {
                    setDbDialect('sqlite');
                    setDbTestResult(null);
                  }}
                  className={`p-3.5 rounded-md border text-left ${
                    dbDialect === 'sqlite'
                      ? 'ap-badge-primary border'
                      : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <div className="flex items-center gap-2 text-xs font-semibold">
                    <Database className="w-4 h-4" />
                    SQLite (Single-Node Embedded)
                  </div>
                  <p className="text-[11px] opacity-80 mt-1">
                    Zero external server required. Suitable for single-host deployments, evaluation, and smaller teams.
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDbDialect('mssql');
                    setDbTestResult(null);
                  }}
                  className={`p-3.5 rounded-md border text-left ${
                    dbDialect === 'mssql'
                      ? 'ap-badge-primary border'
                      : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <div className="flex items-center gap-2 text-xs font-semibold">
                    <Server className="w-4 h-4" />
                    Microsoft SQL Server (Enterprise)
                  </div>
                  <p className="text-[11px] opacity-80 mt-1">
                    Recommended for production multi-company deployments. Runtime credentials are stored encrypted in Secret Vault.
                  </p>
                </button>
              </div>

              {dbDialect === 'mssql' && (
                <div className="space-y-3 p-4 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium mb-1">Server / Host *</label>
                      <input
                        value={mssqlServer}
                        onChange={(e) => setMssqlServer(e.target.value)}
                        placeholder="sql-prod.corp.local"
                        className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium mb-1">Port (or leave blank for Instance)</label>
                      <input
                        value={mssqlPort}
                        onChange={(e) => setMssqlPort(e.target.value)}
                        placeholder="1433"
                        className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium mb-1">Named Instance (Optional)</label>
                      <input
                        value={mssqlInstance}
                        onChange={(e) => setMssqlInstance(e.target.value)}
                        placeholder="SQLEXPRESS"
                        className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium mb-1">Target Database Name *</label>
                      <input
                        value={mssqlDatabase}
                        onChange={(e) => setMssqlDatabase(e.target.value)}
                        className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium mb-1">Authentication Mode</label>
                      <select
                        value={mssqlAuthMode}
                        onChange={(e) => setMssqlAuthMode(e.target.value as 'sql' | 'ntlm')}
                        className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                      >
                        <option value="sql">SQL Server Authentication</option>
                        <option value="ntlm">Domain NTLM Credentials</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    {mssqlAuthMode === 'ntlm' && (
                      <div>
                        <label className="block text-[11px] font-medium mb-1">AD Domain *</label>
                        <input
                          value={mssqlDomain}
                          onChange={(e) => setMssqlDomain(e.target.value)}
                          placeholder="CORP"
                          className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                        />
                      </div>
                    )}
                    <div>
                      <label className="block text-[11px] font-medium mb-1">Runtime DB Username *</label>
                      <input
                        value={mssqlUsername}
                        onChange={(e) => setMssqlUsername(e.target.value)}
                        autoComplete="off"
                        className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium mb-1">Runtime DB Password *</label>
                      <input
                        type="password"
                        value={mssqlPassword}
                        onChange={(e) => setMssqlPassword(e.target.value)}
                        autoComplete="new-password"
                        className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-4 text-xs pt-1">
                    <label className="inline-flex items-center gap-1.5">
                      <input type="checkbox" checked={mssqlEncrypt} onChange={(e) => setMssqlEncrypt(e.target.checked)} />
                      TLS Encryption (Recommended)
                    </label>
                    <label className="inline-flex items-center gap-1.5">
                      <input type="checkbox" checked={mssqlTrustCert} onChange={(e) => setMssqlTrustCert(e.target.checked)} />
                      Trust Server Certificate (Self-signed)
                    </label>
                    <label className="inline-flex items-center gap-1.5">
                      <input type="checkbox" checked={mssqlCreateDb} onChange={(e) => setMssqlCreateDb(e.target.checked)} />
                      Create Database if Missing
                    </label>
                    <label className="inline-flex items-center gap-1.5">
                      <input type="checkbox" checked={useTempSetupCreds} onChange={(e) => setUseTempSetupCreds(e.target.checked)} />
                      Use Separate Temporary Setup Credentials
                    </label>
                  </div>

                  {useTempSetupCreds && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-200 dark:border-slate-700">
                      <div>
                        <label className="block text-[11px] font-medium mb-1">Temporary Setup Admin User (Not Stored)</label>
                        <input
                          value={mssqlSetupUser}
                          onChange={(e) => setMssqlSetupUser(e.target.value)}
                          className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium mb-1">Temporary Setup Password (Discarded After Setup)</label>
                        <input
                          type="password"
                          value={mssqlSetupPass}
                          onChange={(e) => setMssqlSetupPass(e.target.value)}
                          className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}

              {dbTestResult && (
                <div
                  className={`p-3 rounded-md border text-xs flex items-start gap-2 ${
                    dbTestResult.success
                      ? 'border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200'
                      : 'border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/30 text-red-800 dark:text-red-200'
                  }`}
                >
                  {dbTestResult.success ? <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" /> : <XCircle className="w-4 h-4 shrink-0 mt-0.5" />}
                  <span>{dbTestResult.message}</span>
                </div>
              )}

              <div className="flex items-center justify-between pt-2">
                <button
                  type="button"
                  onClick={() => setCurrentStep(2)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-medium"
                >
                  <ArrowLeft className="w-3.5 h-3.5" /> Back
                </button>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleTestDatabase}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
                  >
                    Test Connection
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleConfigureDatabase}
                    className="ap-btn-primary inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold disabled:opacity-50"
                  >
                    {busy ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : null}
                    Apply Database &amp; Continue
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
          ) : currentStep === 4 ? (
            /* STEP 4: SECRET PROTECTION & KEY CUSTODY */
            <div className="space-y-4">
              <div>
                <h2 className="text-base font-semibold">Step 4 — Secret Protection &amp; Encryption Key Custody</h2>
                <p className="text-xs ap-text-muted mt-0.5">
                  AssetPlus protects database credentials and sensitive secrets using a two-level envelope encryption hierarchy (RMK → DEK).
                </p>
              </div>

              {secretStatus && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                  <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                    <div className="ap-text-muted">Vault State</div>
                    <div className="font-mono font-semibold mt-1">{secretStatus.vaultState}</div>
                  </div>
                  <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                    <div className="ap-text-muted">Active Key Protector</div>
                    <div className="font-semibold mt-1">{secretStatus.protector?.displayName}</div>
                  </div>
                  <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                    <div className="ap-text-muted">Key Versions</div>
                    <div className="font-mono font-semibold mt-1 tabular-nums">
                      RMK v{secretStatus.activeRmkVersion} · DEK v{secretStatus.activeDekVersion}
                    </div>
                  </div>
                </div>
              )}

              {secretStatus?.nonProductionWarning && (
                <div className="p-3.5 rounded-md border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 text-xs flex items-start gap-2.5">
                  <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold">Non-Production Key Custody Notice</div>
                    <p className="mt-0.5">{secretStatus.nonProductionWarning}</p>
                  </div>
                </div>
              )}

              <div className="p-4 rounded-md border border-slate-200 dark:border-slate-800 space-y-3">
                <div className="text-xs font-semibold">Optional: Export Encrypted Protected Key Backup Now</div>
                <p className="text-[11px] ap-text-muted">
                  Export a passphrase-wrapped recovery bundle (`scrypt` + `AES-256-GCM`) so encryption custody can be restored in the Recovery Console if the host keystore is ever lost. Raw RMK/DEK bytes are never exposed.
                </p>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={backupPassphrase}
                    onChange={(e) => setBackupPassphrase(e.target.value)}
                    placeholder="Enter strong 16+ char recovery passphrase"
                    className="flex-1 h-9 px-3 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                  />
                  <button
                    type="button"
                    disabled={busy || backupPassphrase.trim().length < 16}
                    onClick={handleExportKeyBackup}
                    className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                  >
                    <Download className="w-3.5 h-3.5" />
                    {backupExported ? 'Export Again' : 'Export Key Backup'}
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-between pt-2">
                <button
                  type="button"
                  onClick={() => setCurrentStep(3)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-medium"
                >
                  <ArrowLeft className="w-3.5 h-3.5" /> Back
                </button>
                <button
                  type="button"
                  disabled={busy || Boolean(secretStatus?.productionBlockingIssue)}
                  onClick={handleConfirmSecretProtection}
                  className="ap-btn-primary inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold disabled:opacity-50"
                >
                  Confirm Secret Protection &amp; Continue
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ) : currentStep === 5 ? (
            /* STEP 5: INITIAL GLOBAL ADMINISTRATOR */
            <div className="space-y-4">
              <div>
                <h2 className="text-base font-semibold">Step 5 — Initial Global Administrator Account</h2>
                <p className="text-xs ap-text-muted mt-0.5">
                  Create the founding administrator account. It will be assigned the authoritative Enterprise RBAC `GLOBAL_ADMIN` role with salted `scrypt` password protection.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-medium mb-1">Username *</label>
                  <input
                    value={adminUsername}
                    onChange={(e) => setAdminUsername(e.target.value)}
                    placeholder="admin"
                    className="w-full h-9 px-3 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium mb-1">Display Name *</label>
                  <input
                    value={adminDisplayName}
                    onChange={(e) => setAdminDisplayName(e.target.value)}
                    className="w-full h-9 px-3 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-[11px] font-medium mb-1">Email Address (Optional)</label>
                  <input
                    type="email"
                    value={adminEmail}
                    onChange={(e) => setAdminEmail(e.target.value)}
                    placeholder="security-admin@enterprise.com"
                    className="w-full h-9 px-3 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium mb-1">Password (Minimum 15 Characters) *</label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={adminPassword}
                    onChange={(e) => setAdminPassword(e.target.value)}
                    className="w-full h-9 px-3 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium mb-1">Confirm Password *</label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={adminPasswordConfirm}
                    onChange={(e) => setAdminPasswordConfirm(e.target.value)}
                    className="w-full h-9 px-3 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px] p-3 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                <div className={pwLongEnough ? 'text-emerald-700 dark:text-emerald-400 font-medium' : 'ap-text-muted'}>
                  {pwLongEnough ? '✓' : '○'} 15+ characters ({adminPassword.trim().length})
                </div>
                <div className={pwClasses >= 2 ? 'text-emerald-700 dark:text-emerald-400 font-medium' : 'ap-text-muted'}>
                  {pwClasses >= 2 ? '✓' : '○'} 2+ character classes
                </div>
                <div className={pwMatches ? 'text-emerald-700 dark:text-emerald-400 font-medium' : 'ap-text-muted'}>
                  {pwMatches ? '✓' : '○'} Confirmation matches
                </div>
              </div>

              <div className="flex items-center justify-between pt-2">
                <button
                  type="button"
                  onClick={() => setCurrentStep(4)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-medium"
                >
                  <ArrowLeft className="w-3.5 h-3.5" /> Back
                </button>
                <button
                  type="button"
                  disabled={!adminValid}
                  onClick={() => goToStep(6, 5)}
                  className="ap-btn-primary inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold disabled:opacity-50"
                >
                  Continue to Organization Setup
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ) : currentStep === 6 ? (
            /* STEP 6: ORGANIZATION, FINANCIAL BOOK & OPTIONAL APPEARANCE */
            <div className="space-y-5">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-base font-semibold">Step 6 — Organization, Financial Book &amp; Default Appearance</h2>
                  <p className="text-xs ap-text-muted mt-0.5">
                    Configure your founding legal entity, base currency, fiscal year, initial financial book, and optional default visual theme.
                  </p>
                </div>
                <label className="inline-flex items-center gap-2 text-xs font-medium">
                  <input
                    type="checkbox"
                    checked={configureOrgNow}
                    onChange={(e) => setConfigureOrgNow(e.target.checked)}
                  />
                  Provision First Company Now
                </label>
              </div>

              {configureOrgNow && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[11px] font-medium mb-1">Organization Display Name</label>
                    <input
                      value={organizationName}
                      onChange={(e) => setOrganizationName(e.target.value)}
                      placeholder="Acme Global Holdings"
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium mb-1">Company Code *</label>
                    <input
                      value={companyCode}
                      onChange={(e) => setCompanyCode(e.target.value.toUpperCase())}
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium mb-1">First Company Name *</label>
                    <input
                      value={companyName}
                      onChange={(e) => setCompanyName(e.target.value)}
                      placeholder="Acme Manufacturing Pvt. Ltd."
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] font-medium mb-1">Legal Entity Name</label>
                    <input
                      value={companyLegalName}
                      onChange={(e) => setCompanyLegalName(e.target.value)}
                      placeholder="Acme Manufacturing Private Limited"
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium mb-1">Country Code</label>
                    <input
                      value={countryCode}
                      onChange={(e) => setCountryCode(e.target.value.toUpperCase())}
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium mb-1">Base Currency</label>
                    <select
                      value={baseCurrencyCode}
                      onChange={(e) => setBaseCurrencyCode(e.target.value)}
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                    >
                      <option value="INR">INR — Indian Rupee</option>
                      <option value="USD">USD — US Dollar</option>
                      <option value="EUR">EUR — Euro</option>
                      <option value="GBP">GBP — British Pound</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium mb-1">Fiscal Year Start Month</label>
                    <select
                      value={fyStartMonth}
                      onChange={(e) => setFyStartMonth(e.target.value)}
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                    >
                      <option value="1">January (Calendar Year)</option>
                      <option value="4">April (Apr–Mar)</option>
                      <option value="7">July (Jul–Jun)</option>
                      <option value="10">October (Oct–Sep)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium mb-1">Time Zone</label>
                    <input
                      value={timeZone}
                      onChange={(e) => setTimeZone(e.target.value)}
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium mb-1">Initial Financial Book Code</label>
                    <input
                      value={bookCode}
                      onChange={(e) => setBookCode(e.target.value.toUpperCase())}
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium mb-1">Initial Financial Book Name</label>
                    <input
                      value={bookName}
                      onChange={(e) => setBookName(e.target.value)}
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium mb-1">Book Type</label>
                    <select
                      value={bookType}
                      onChange={(e) => setBookType(e.target.value)}
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                    >
                      <option value="STATUTORY">STATUTORY</option>
                      <option value="IFRS">IFRS</option>
                      <option value="US_GAAP">US_GAAP</option>
                      <option value="MANAGEMENT">MANAGEMENT</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium mb-1">Initial Site Name (Optional)</label>
                    <input
                      value={siteName}
                      onChange={(e) => setSiteName(e.target.value)}
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium mb-1">Initial Site City</label>
                    <input
                      value={siteCity}
                      onChange={(e) => setSiteCity(e.target.value)}
                      placeholder="Bengaluru"
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium mb-1">Initial Department (Optional)</label>
                    <input
                      value={deptName}
                      onChange={(e) => setDeptName(e.target.value)}
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                    />
                  </div>
                </div>
              )}

              <div className="pt-3 border-t border-slate-200 dark:border-slate-800">
                <div className="text-xs font-semibold mb-2">
                  Default Organization Appearance (Live Preview)
                </div>
                <EnterprisePalettePicker
                  selectedPaletteId={selectedPalette}
                  selectedMode={selectedMode}
                  onSelectPalette={(p) => {
                    setSelectedPalette(p);
                    previewAppearance(p, selectedMode);
                  }}
                  onSelectMode={(m) => {
                    setSelectedMode(m);
                    previewAppearance(selectedPalette, m);
                  }}
                />
              </div>

              <div className="flex items-center justify-between pt-2">
                <button
                  type="button"
                  onClick={() => setCurrentStep(5)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-medium"
                >
                  <ArrowLeft className="w-3.5 h-3.5" /> Back
                </button>
                <button
                  type="button"
                  disabled={configureOrgNow && (!companyName.trim() || !companyCode.trim())}
                  onClick={() => goToStep(7, 6)}
                  className="ap-btn-primary inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold disabled:opacity-50"
                >
                  Continue to Authentication Providers
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ) : currentStep === 7 ? (
            /* STEP 7: AUTHENTICATION PROVIDERS */
            <div className="space-y-4">
              <div>
                <h2 className="text-base font-semibold">Step 7 — Authentication Provider Configuration</h2>
                <p className="text-xs ap-text-muted mt-0.5">
                  Select the enterprise authentication providers planned for this deployment. Local Authentication remains required during initial setup so you can safely configure, test, and live-verify external identity providers (IIS Windows Auth, Microsoft Entra ID, AD FS) without risking administrator lockout.
                </p>
              </div>

              <div className="space-y-2.5">
                {status.supportedAuthProviders.map((prov) => {
                  const checked = enabledAuthProviders.includes(prov.id);
                  const isLockedRequired = prov.id === 'LOCAL_AUTH';
                  return (
                    <div
                      key={prov.id}
                      className={`p-3.5 rounded-md border flex items-start justify-between gap-3 ${
                        checked
                          ? 'border-indigo-400/70 dark:border-indigo-500/60 ap-surface'
                          : 'border-slate-200 dark:border-slate-700 ap-surface-subtle'
                      }`}
                    >
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold">{prov.displayName}</span>
                          <span className="font-mono text-[10px] ap-text-muted">({prov.protocol})</span>
                          {isLockedRequired ? (
                            <span className="text-[10px] font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-300">
                              Required for Initial Setup
                            </span>
                          ) : (
                            <span className="text-[10px] font-semibold uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
                              Post-Setup Configuration
                            </span>
                          )}
                        </div>
                        <p className="text-xs ap-text-muted">{prov.description}</p>
                        <p className="text-[11px] ap-text-muted">{prov.availabilityNote}</p>
                      </div>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={isLockedRequired || !prov.implementedInCurrentWave}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setEnabledAuthProviders((prev) => Array.from(new Set([...prev, prov.id])));
                          } else if (!isLockedRequired) {
                            setEnabledAuthProviders((prev) => prev.filter((id) => id !== prov.id));
                          }
                        }}
                        className="mt-1"
                      />
                    </div>
                  );
                })}
              </div>

              <div className="flex items-center justify-between pt-2">
                <button
                  type="button"
                  onClick={() => setCurrentStep(6)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-medium"
                >
                  <ArrowLeft className="w-3.5 h-3.5" /> Back
                </button>
                <button
                  type="button"
                  onClick={() => goToStep(8, 7)}
                  className="ap-btn-primary inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold"
                >
                  Continue to Final Review
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ) : (
            /* STEP 8: REVIEW & IRREVERSIBLE CONFIRMATION */
            <div className="space-y-4">
              <div>
                <h2 className="text-base font-semibold">Step 8 — Review &amp; Execute Enterprise Provisioning</h2>
                <p className="text-xs ap-text-muted mt-0.5">
                  Review your installation summary carefully. Completing provisioning permanently locks first-run setup and enables ordinary application authentication.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs border border-slate-200 dark:border-slate-800 rounded-md p-4">
                <div>
                  <div className="ap-text-muted">Deployment Profile</div>
                  <div className="font-semibold mt-0.5">{installationProfile} (Zero Auto Demo Data)</div>
                </div>
                <div>
                  <div className="ap-text-muted">Database Engine</div>
                  <div className="font-mono font-semibold mt-0.5 uppercase">
                    {dbDialect} {dbConfigured ? '(Verified)' : '(Using Active Provider)'}
                  </div>
                </div>
                <div>
                  <div className="ap-text-muted">Secret Custody</div>
                  <div className="font-semibold mt-0.5">
                    {secretStatus?.protector?.displayName || status.vaultState}{' '}
                    {secretConfirmed ? '(Confirmed)' : ''}
                  </div>
                </div>
                <div>
                  <div className="ap-text-muted">Global Administrator</div>
                  <div className="font-mono font-semibold mt-0.5">
                    {adminUsername.trim().toLowerCase()} ({adminDisplayName})
                  </div>
                </div>
                <div>
                  <div className="ap-text-muted">Initial Organization</div>
                  <div className="font-semibold mt-0.5">
                    {configureOrgNow ? `${companyName} (${companyCode} · ${baseCurrencyCode})` : 'Deferred to Post-Login'}
                  </div>
                </div>
                <div>
                  <div className="ap-text-muted">Default Appearance</div>
                  <div className="font-mono font-semibold mt-0.5">
                    {selectedPalette} · {selectedMode}
                  </div>
                </div>
              </div>

              <label className="flex items-start gap-2.5 p-3.5 rounded-md border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={irreversibleConfirmed}
                  onChange={(e) => setIrreversibleConfirmed(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  I confirm that the database target, encryption custody, and Global Administrator credentials are verified. Completing installation permanently locks first-run setup.
                </span>
              </label>

              <div className="flex items-center justify-between pt-2">
                <button
                  type="button"
                  onClick={() => setCurrentStep(7)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-medium"
                >
                  <ArrowLeft className="w-3.5 h-3.5" /> Back
                </button>
                <button
                  type="button"
                  disabled={busy || !irreversibleConfirmed || !adminValid}
                  onClick={handleCompleteInstallation}
                  className="ap-btn-primary inline-flex items-center gap-2 px-5 py-2.5 rounded-md text-xs font-semibold disabled:opacity-50"
                >
                  {busy ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
                  Complete Enterprise Installation
                </button>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
};
