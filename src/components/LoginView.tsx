import React, { useState, useEffect } from 'react';
import { User } from '../types/inasset.ts';
import { fetchJson, setSessionToken } from '../lib/api.ts';
import { ThemeSwitcher } from './theme/ThemeSwitcher.tsx';
import { useTheme } from './theme/ThemeProvider.tsx';
import { AssetPlusBrandLockup } from './ui/EnterprisePrimitives.tsx';
import { MfaChallengeStep, MfaChallengeState } from './auth/MfaChallengeStep.tsx';
import { ResetWithCodeForm } from './auth/ResetWithCodeForm.tsx';
import {
  Lock,
  User as UserIcon,
  ShieldCheck,
  Building2,
  KeyRound,
  Eye,
  EyeOff,
  AlertCircle,
  Network,
  ArrowRight,
  Palette,
  Check,
  RotateCcw,
  X,
  Layers,
  Cpu,
  BarChart3,
  QrCode,
} from 'lucide-react';

interface LoginViewProps {
  onLoginSuccess: (user: User) => void;
  logoUrl?: string;
  initialBranding?: { name?: string; code?: string; logo_url?: string | null } | null;
}

interface WallpaperOption {
  id: string;
  name: string;
  tagline: string;
  imageUrl?: string;
  isGradient?: boolean;
  gradientClass?: string;
}

const WALLPAPER_STORAGE_KEY = 'inasset_login_wallpaper';

const WALLPAPERS: WallpaperOption[] = [
  {
    id: 'smart_manufacturing',
    name: 'Smart Manufacturing',
    tagline: 'Industrial factory environment',
    imageUrl: '/wallpapers/smart_manufacturing.jpg',
  },
  {
    id: 'digital_connectivity',
    name: 'Digital Connectivity',
    tagline: 'Abstract connected network visuals',
    imageUrl: '/wallpapers/digital_connectivity.jpg',
  },
  {
    id: 'industrial_robotics',
    name: 'Industrial Robotics',
    tagline: 'Modern automated production environment',
    imageUrl: '/wallpapers/industrial_robotics.jpg',
  },
  {
    id: 'corporate_abstract',
    name: 'Corporate Abstract',
    tagline: 'Elegant geometric technology background',
    imageUrl: '/wallpapers/corporate_abstract.jpg',
  },
  {
    id: 'minimal_navy',
    name: 'Minimal Navy',
    tagline: 'Subtle dark navy corporate gradient',
    isGradient: true,
    gradientClass: 'bg-gradient-to-br from-slate-900 via-slate-950 to-indigo-950',
  },
];

interface PublicAuthProviderOption {
  providerId: 'LOCAL_AUTH' | 'IIS_WINDOWS_AUTH' | 'MICROSOFT_ENTRA_OIDC' | 'ADFS_OIDC';
  displayName: string;
  protocol: 'LOCAL_SCRYPT' | 'WINDOWS_INTEGRATED' | 'OIDC';
  isDefault: boolean;
  configStatus: string;
  availableForSignIn: boolean;
  availabilityMessage: string | null;
}

export const LoginView: React.FC<LoginViewProps> = ({ onLoginSuccess, initialBranding }) => {
  const { organizationDefaults } = useTheme();
  const [customerHeroLogoFailed, setCustomerHeroLogoFailed] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [externalLoadingId, setExternalLoadingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A-03: second sign-in step (authenticator code or first-time setup)
  const [mfaChallenge, setMfaChallenge] = useState<MfaChallengeState | null>(null);

  // Forgot Password / Account Recovery Modal State
  const [forgotOpen, setForgotOpen] = useState(false);
  const [forgotMode, setForgotMode] = useState<'request' | 'code'>('request');
  const [forgotIdentity, setForgotIdentity] = useState('');
  const [forgotReason, setForgotReason] = useState('');
  const [forgotSubmitting, setForgotSubmitting] = useState(false);
  const [forgotFeedback, setForgotFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Dynamic Wave 4 Enabled Authentication Providers
  const [enabledProviders, setEnabledProviders] = useState<PublicAuthProviderOption[]>([
    {
      providerId: 'LOCAL_AUTH',
      displayName: 'Local Authentication',
      protocol: 'LOCAL_SCRYPT',
      isDefault: true,
      configStatus: 'LIVE_VERIFIED',
      availableForSignIn: true,
      availabilityMessage: null,
    },
  ]);
  const [emergencyLocalAdminAvailable, setEmergencyLocalAdminAvailable] = useState(false);
  const [showEmergencyForm, setShowEmergencyForm] = useState(false);

  // Dynamic Tenant / Legal Entity Branding State (driven solely by DB / server; zero hardcoded customer strings)
  const [legalEntityName, setLegalEntityName] = useState<string>(
    initialBranding?.name || ''
  );
  const [legalEntityCode, setLegalEntityCode] = useState<string>(
    initialBranding?.code || ''
  );
  const [legalEntityLogo, setLegalEntityLogo] = useState<string | null>(
    initialBranding?.logo_url || null
  );

  const customerLogoUrl = organizationDefaults.logoUrl || legalEntityLogo || null;
  const customerDisplayName = organizationDefaults.organizationName || legalEntityName || '';

  useEffect(() => {
    setCustomerHeroLogoFailed(false);
  }, [customerLogoUrl]);

  // Load enabled auth providers from server (never shows unconfigured/disabled providers)
  useEffect(() => {
    const controller = new AbortController();
    fetchJson<{
      providers: PublicAuthProviderOption[];
      emergencyLocalAdminAvailable: boolean;
    }>('/api/auth/providers', {
      signal: controller.signal,
      timeoutMs: 8_000,
      skipCompanyHeader: true,
    })
      .then((res) => {
        if (controller.signal.aborted || !res) return;
        if (Array.isArray(res.providers) && res.providers.length > 0) {
          setEnabledProviders(res.providers);
        }
        setEmergencyLocalAdminAvailable(Boolean(res.emergencyLocalAdminAvailable));
      })
      .catch(() => {
        // Keep default Local Auth option on transient network error
      });
    return () => controller.abort();
  }, []);

  // Finalize single-use OIDC exchange via HttpOnly browser-bound cookie (never from URL query strings)
  const finalizeOidcExchange = React.useCallback(
    async () => {
      setError(null);
      setExternalLoadingId('OIDC_EXCHANGE');
      try {
        const res = await fetchJson<{ success: boolean; user: User; sessionToken?: string }>(
          '/api/auth/oidc/exchange',
          {
            method: 'POST',
            body: JSON.stringify({}),
            skipCompanyHeader: true,
          }
        );
        if (res?.user && res?.sessionToken) {
          setSessionToken(res.sessionToken);
          onLoginSuccess(res.user);
        } else {
          setError('Unable to finalize enterprise sign-in session.');
        }
      } catch (err: any) {
        setError(err?.message || 'Enterprise sign-in could not be completed.');
      } finally {
        setExternalLoadingId(null);
      }
    },
    [onLoginSuccess]
  );

  // Listen for OIDC popup completion postMessage (strict same-origin) AND handle redirect completion flag
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const oidcComplete = params.get('oidc_complete');
    const oidcErr = params.get('oidc_error');
    if (oidcComplete || oidcErr) {
      params.delete('oidc_complete');
      params.delete('oidc_ticket');
      params.delete('oidc_error');
      const cleaned = params.toString();
      window.history.replaceState(
        null,
        '',
        window.location.pathname + (cleaned ? `?${cleaned}` : '')
      );
      if (oidcErr) {
        setError(oidcErr);
      } else if (oidcComplete === '1') {
        void finalizeOidcExchange();
      }
    }

    const handlePopupMessage = (event: MessageEvent) => {
      // Strictly accept completion notifications from our exact application origin only
      if (String(event.origin || '') !== window.location.origin) return;
      const data = event.data;
      if (!data || data.type !== 'ASSETPLUS_OIDC_COMPLETE') return;
      if (data.ok) {
        void finalizeOidcExchange();
      } else {
        setExternalLoadingId(null);
        setError(data.error || 'Enterprise identity provider sign-in failed.');
      }
    };
    window.addEventListener('message', handlePopupMessage);
    return () => window.removeEventListener('message', handlePopupMessage);
  }, [finalizeOidcExchange]);

  useEffect(() => {
    if (initialBranding !== undefined) {
      if (initialBranding?.name) setLegalEntityName(initialBranding.name);
      if (initialBranding?.code) setLegalEntityCode(initialBranding.code);
      if (initialBranding?.logo_url) setLegalEntityLogo(initialBranding.logo_url);
      return;
    }
    const controller = new AbortController();
    fetchJson<{ branding?: { name?: string; code?: string; logo_url?: string } }>('/api/auth/me', {
      signal: controller.signal,
      timeoutMs: 8_000,
      skipCompanyHeader: true,
    })
      .then((res) => {
        if (controller.signal.aborted || !res?.branding) return;
        const primary = res.branding;
        if (primary.name) setLegalEntityName(primary.name);
        if (primary.code) setLegalEntityCode(primary.code);
        if (primary.logo_url) setLegalEntityLogo(primary.logo_url);
      })
      .catch(() => {
        // Use default branding on fallback
      });
    return () => controller.abort();
  }, [initialBranding]);

  // Wallpaper state & persistence
  const [selectedWallpaperId, setSelectedWallpaperId] = useState<string>(() => {
    try {
      const saved = localStorage.getItem(WALLPAPER_STORAGE_KEY);
      if (saved && WALLPAPERS.some((w) => w.id === saved)) {
        return saved;
      }
    } catch {
      // fallback
    }
    return 'smart_manufacturing';
  });

  const [isWallpaperPickerOpen, setIsWallpaperPickerOpen] = useState(false);

  const handleSelectWallpaper = (id: string) => {
    setSelectedWallpaperId(id);
    try {
      localStorage.setItem(WALLPAPER_STORAGE_KEY, id);
    } catch {
      // ignore storage quota errors
    }
  };

  const handleResetWallpaper = () => {
    setSelectedWallpaperId('smart_manufacturing');
    try {
      localStorage.setItem(WALLPAPER_STORAGE_KEY, 'smart_manufacturing');
    } catch {
      // ignore
    }
  };

  const currentWallpaper =
    WALLPAPERS.find((w) => w.id === selectedWallpaperId) || WALLPAPERS[0];

  const localProviderEnabled = enabledProviders.some((p) => p.providerId === 'LOCAL_AUTH');
  const externalProviders = enabledProviders.filter((p) => p.providerId !== 'LOCAL_AUTH');

  const handleLocalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    try {
      const endpoint =
        !localProviderEnabled && showEmergencyForm
          ? '/api/auth/local/emergency-login'
          : '/api/auth/login';
      const response = await fetchJson<{
        success: boolean;
        user: User;
        sessionToken?: string;
        mfaRequired?: boolean;
        enrollmentRequired?: boolean;
        challengeToken?: string;
      }>(
        endpoint,
        {
          method: 'POST',
          body: JSON.stringify({
            username: username.trim(),
            password,
            auth_type: 'LOCAL',
          }),
        }
      );

      if (response?.mfaRequired && response.challengeToken) {
        setPassword('');
        setMfaChallenge({
          challengeToken: response.challengeToken,
          enrollmentRequired: Boolean(response.enrollmentRequired),
          emergency: endpoint === '/api/auth/local/emergency-login',
        });
      } else if (response && response.user && response.sessionToken) {
        setSessionToken(response.sessionToken);
        onLoginSuccess(response.user);
      } else {
        setError('Login failed. Please verify your credentials.');
      }
    } catch (err: any) {
      setError(err.message || 'Authentication error. Please check your username and password.');
    } finally {
      setLoading(false);
    }
  };

  const handleIisWindowsSignIn = async () => {
    setError(null);
    setExternalLoadingId('IIS_WINDOWS_AUTH');
    try {
      const response = await fetchJson<{ success: boolean; user: User; sessionToken?: string }>(
        '/api/auth/iis/login',
        { method: 'POST', skipCompanyHeader: true }
      );
      if (response?.user && response?.sessionToken) {
        setSessionToken(response.sessionToken);
        onLoginSuccess(response.user);
      } else {
        setError('IIS Windows Authentication did not establish a valid session.');
      }
    } catch (err: any) {
      setError(
        err?.message ||
          'IIS Windows Authentication is unavailable from this connection. Ensure you are accessing AssetPlus through the configured IIS reverse proxy.'
      );
    } finally {
      setExternalLoadingId(null);
    }
  };

  const handleOidcSignIn = async (providerId: 'MICROSOFT_ENTRA_OIDC' | 'ADFS_OIDC') => {
    setError(null);
    setExternalLoadingId(providerId);
    try {
      const started = await fetchJson<{ authorizationUrl: string }>(
        `/api/auth/oidc/${providerId}/start`,
        {
          method: 'POST',
          body: JSON.stringify({ flowMode: 'popup', returnTo: '/' }),
          skipCompanyHeader: true,
        }
      );
      if (!started?.authorizationUrl) {
        throw new Error('Identity provider authorization URL could not be generated.');
      }
      const popup = window.open(
        started.authorizationUrl,
        `assetplus_oidc_${providerId}`,
        'width=540,height=680,menubar=no,toolbar=no,status=no'
      );
      if (!popup) {
        setError('Sign-in popup was blocked by your browser. Please allow popups for this site and try again.');
        setExternalLoadingId(null);
      }
    } catch (err: any) {
      setError(err?.message || 'Unable to contact the configured enterprise identity provider.');
      setExternalLoadingId(null);
    }
  };

  return (
    <div className="min-h-screen w-full flex flex-col lg:flex-row font-sans selection:bg-[#5140F5] selection:text-white">
      {/* ========================================================
          LEFT SECTION — 40% Login Workspace Area
          ======================================================== */}
      <div className="w-full lg:w-[40%] min-h-dvh lg:min-h-screen ap-canvas flex flex-col justify-center items-center p-4 sm:p-8 lg:p-12 relative order-1">
        <div className="w-full max-w-md space-y-4 sm:space-y-5">
          {/* Mobile-only dark brand bar so the exact white/gold AssetPlus lockup stays visible on narrow screens */}
          <div className="lg:hidden inline-flex items-center px-3.5 py-2 rounded-xl bg-slate-900 border border-slate-800 shadow-sm">
            <AssetPlusBrandLockup
              layout="horizontal"
              surface="dark"
              size="sm"
              editionLabel="Enterprise"
            />
          </div>

          <div className="ap-surface rounded-2xl shadow-xl border p-5 sm:p-8 lg:p-9">
            {/* Clean Card Header with Enterprise Theme Switcher */}
            <div className="mb-6 flex items-start justify-between gap-3">
              <div>
                <h1 className="text-2xl font-extrabold text-slate-900 dark:text-slate-100 tracking-tight">
                  Welcome Back
                </h1>
                <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-1">
                  {customerDisplayName
                    ? `Sign in to ${customerDisplayName} workspace`
                    : 'Sign in to your AssetPlus enterprise account'}
                </p>
              </div>
              <ThemeSwitcher variant="surface" compact />
            </div>

            {/* Error Message */}
            {error && (
              <div className="mb-5 p-3 rounded-lg bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 text-xs flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <div className="leading-snug">{error}</div>
              </div>
            )}

            {/* Enabled Enterprise SSO / Windows Providers */}
            {!mfaChallenge && externalProviders.length > 0 && (
              <div className="space-y-2.5 mb-5">
                {externalProviders.map((prov) => {
                  const isBusy = externalLoadingId === prov.providerId;
                  return (
                    <button
                      key={prov.providerId}
                      type="button"
                      disabled={!prov.availableForSignIn || Boolean(externalLoadingId)}
                      onClick={() => {
                        if (prov.providerId === 'IIS_WINDOWS_AUTH') {
                          void handleIisWindowsSignIn();
                        } else if (
                          prov.providerId === 'MICROSOFT_ENTRA_OIDC' ||
                          prov.providerId === 'ADFS_OIDC'
                        ) {
                          void handleOidcSignIn(prov.providerId);
                        }
                      }}
                      className="w-full py-2.5 px-4 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-900 dark:text-slate-100 text-xs font-semibold flex items-center justify-between transition cursor-pointer disabled:opacity-50"
                    >
                      <span className="flex items-center gap-2">
                        {prov.providerId === 'IIS_WINDOWS_AUTH' ? (
                          <Building2 className="w-4 h-4 text-indigo-500" />
                        ) : (
                          <Network className="w-4 h-4 text-indigo-500" />
                        )}
                        <span>
                          {isBusy ? `Connecting to ${prov.displayName}...` : `Sign in with ${prov.displayName}`}
                        </span>
                      </span>
                      <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
                    </button>
                  );
                })}
              </div>
            )}

            {!mfaChallenge && externalProviders.length > 0 && (localProviderEnabled || showEmergencyForm) && (
              <div className="relative my-5">
                <div className="absolute inset-0 flex items-center">
                  <div className="w-full border-t border-slate-200 dark:border-slate-700" />
                </div>
                <div className="relative flex justify-center text-[11px] uppercase tracking-wider">
                  <span className="px-2.5 ap-surface text-slate-400 font-semibold">
                    {localProviderEnabled ? 'Or Local Credentials' : 'Emergency Admin Recovery'}
                  </span>
                </div>
              </div>
            )}

            {/* Local Sign-In Form (only shown when LOCAL_AUTH is enabled OR protected emergency recovery toggled) */}
            {mfaChallenge && (
              <MfaChallengeStep
                challenge={mfaChallenge}
                onSignedIn={(signedInUser) => {
                  setMfaChallenge(null);
                  onLoginSuccess(signedInUser);
                }}
                onCancel={() => {
                  setMfaChallenge(null);
                  setError(null);
                }}
              />
            )}

            {!mfaChallenge && (localProviderEnabled || showEmergencyForm) && (
              <form onSubmit={handleLocalSubmit} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                    {showEmergencyForm && !localProviderEnabled
                      ? 'Emergency Administrator Username'
                      : 'Username or Corporate Email'}
                  </label>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
                      <UserIcon className="w-4 h-4" />
                    </div>
                    <input
                      type="text"
                      required
                      autoFocus
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="e.g. admin or username"
                      className="w-full pl-9 pr-3 py-2.5 text-xs bg-slate-50 dark:bg-slate-800/70 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder:text-slate-500 focus:bg-white dark:focus:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition"
                    />
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Password
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setForgotIdentity(username);
                        setForgotFeedback(null);
                        setForgotMode('request');
                        setForgotOpen(true);
                      }}
                      className="text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                    >
                      Forgot password?
                    </button>
                  </div>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
                      <Lock className="w-4 h-4" />
                    </div>
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter your account password"
                      className="w-full pl-9 pr-10 py-2.5 text-xs bg-slate-50 dark:bg-slate-800/70 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder:text-slate-500 focus:bg-white dark:focus:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 transition cursor-pointer"
                      tabIndex={-1}
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={loading || Boolean(externalLoadingId)}
                  className="w-full py-2.5 px-4 ap-btn-primary disabled:opacity-60 font-semibold text-xs rounded-lg transition shadow-md hover:shadow-lg flex items-center justify-center gap-2 cursor-pointer mt-5"
                >
                  {loading ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                      <span>Verifying Credentials...</span>
                    </>
                  ) : (
                    <>
                      <KeyRound className="w-3.5 h-3.5" />
                      <span>
                        {showEmergencyForm && !localProviderEnabled
                          ? 'Sign In as Emergency Administrator'
                          : 'Sign In to AssetPlus'}
                      </span>
                      <ArrowRight className="w-4 h-4" />
                    </>
                  )}
                </button>
              </form>
            )}

            {/* Protected Emergency Local Admin Recovery Toggle (only when LOCAL_AUTH is disabled) */}
            {!mfaChallenge && !localProviderEnabled && emergencyLocalAdminAvailable && (
              <div className="mt-4 text-center">
                <button
                  type="button"
                  onClick={() => {
                    setShowEmergencyForm((v) => !v);
                    setError(null);
                  }}
                  className="text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                >
                  {showEmergencyForm
                    ? 'Hide Emergency Administrator Recovery'
                    : 'Protected Emergency Administrator Sign-In'}
                </button>
              </div>
            )}

            {/* Security Context Callout */}
            <div className="mt-4 p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] text-slate-600 dark:text-slate-300 flex items-start gap-2">
              <ShieldCheck className="w-4 h-4 text-indigo-500 dark:text-indigo-400 shrink-0 mt-0.5" />
              <span>
                Centralized Enterprise RBAC enforced across all enabled identity providers. External identities must be explicitly linked to an active account.
              </span>
            </div>
          </div>

          {forgotOpen && (
            <div
              className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4"
              role="dialog"
              aria-modal="true"
              aria-label="Password Recovery & Reset Request"
            >
              <div className="w-full max-w-md ap-surface border rounded-xl shadow-2xl overflow-hidden text-left">
                <div className="px-5 py-4 border-b ap-divider flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <KeyRound className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                    <h2 className="text-sm font-bold ap-text">Forgot Password / Account Recovery</h2>
                  </div>
                  <button
                    type="button"
                    onClick={() => setForgotOpen(false)}
                    className="p-1 rounded-lg ap-text-muted hover:bg-[var(--ap-surface-hover)] cursor-pointer"
                    aria-label="Close"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div className="px-5 pt-4 flex gap-1.5" role="tablist" aria-label="Recovery options">
                  {([
                    ['request', 'Ask an administrator'],
                    ['code', 'I have a reset code'],
                  ] as const).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      role="tab"
                      aria-selected={forgotMode === mode}
                      onClick={() => setForgotMode(mode)}
                      className={`flex-1 px-3 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer ${
                        forgotMode === mode ? 'ap-btn-primary' : 'ap-divider ap-text-muted hover:bg-[var(--ap-surface-hover)]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {forgotMode === 'code' ? (
                  <ResetWithCodeForm
                    initialUsername={forgotIdentity.includes('@') ? '' : forgotIdentity}
                    onCancel={() => setForgotOpen(false)}
                    onDone={(name) => {
                      setUsername(name);
                      setPassword('');
                      setForgotOpen(false);
                    }}
                  />
                ) : (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setForgotFeedback(null);
                    if (!forgotIdentity.trim()) {
                      setForgotFeedback({ type: 'err', text: 'Please enter your username or corporate email.' });
                      return;
                    }
                    try {
                      setForgotSubmitting(true);
                      const resp = await fetchJson<{ success: boolean; message: string }>(
                        '/api/auth/forgot-password-request',
                        {
                          method: 'POST',
                          body: JSON.stringify({
                            identity: forgotIdentity.trim(),
                            reason: forgotReason.trim() || undefined,
                          }),
                        }
                      );
                      setForgotFeedback({
                        type: 'ok',
                        text:
                          resp?.message ||
                          'Reset request logged for administrator review.',
                      });
                    } catch (err: any) {
                      setForgotFeedback({
                        type: 'err',
                        text: err?.message || 'Unable to submit password reset request.',
                      });
                    } finally {
                      setForgotSubmitting(false);
                    }
                  }}
                  className="p-5 space-y-3.5 text-xs"
                >
                  <p className="ap-text-muted leading-relaxed">
                    Submit a password reset request to your Company or System Administrator. For security, unauthenticated web forms cannot directly overwrite passwords.
                  </p>

                  {forgotFeedback && (
                    <div
                      className={`p-3 rounded-lg border flex items-start gap-2 ${
                        forgotFeedback.type === 'ok'
                          ? 'bg-emerald-50 dark:bg-emerald-950/45 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                          : 'bg-rose-50 dark:bg-rose-950/45 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300'
                      }`}
                    >
                      {forgotFeedback.type === 'ok' ? (
                        <Check className="w-4 h-4 shrink-0 mt-0.5" />
                      ) : (
                        <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      )}
                      <span>{forgotFeedback.text}</span>
                    </div>
                  )}

                  <div>
                    <label className="block font-semibold ap-text mb-1">
                      Username or Corporate Email *
                    </label>
                    <input
                      type="text"
                      required
                      value={forgotIdentity}
                      onChange={(e) => setForgotIdentity(e.target.value)}
                      placeholder="e.g. priya.nair@company.com or demo.finance"
                      className="w-full px-3 py-2 rounded-lg border ap-input text-xs"
                    />
                  </div>

                  <div>
                    <label className="block font-semibold ap-text mb-1">
                      Optional Note for Administrator
                    </label>
                    <input
                      type="text"
                      value={forgotReason}
                      onChange={(e) => setForgotReason(e.target.value)}
                      placeholder="e.g. Locked out after laptop swap"
                      className="w-full px-3 py-2 rounded-lg border ap-input text-xs"
                    />
                  </div>

                  <div className="p-2.5 rounded-lg ap-surface-subtle border ap-divider text-[11px] ap-text-muted space-y-1">
                    <div>
                      <strong>Microsoft Entra ID / AD Users:</strong> Reset via your corporate Microsoft / Windows portal.
                    </div>
                    <div>
                      <strong>Administrators:</strong> Your administrator gives you a one-time reset code. If no administrator can sign in, run <code>npm run access:recover -- --user &lt;name&gt;</code> on the server.
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setForgotOpen(false)}
                      className="px-3.5 py-2 rounded-lg border ap-divider text-xs font-semibold ap-text-muted hover:bg-[var(--ap-surface-hover)] cursor-pointer"
                    >
                      Close
                    </button>
                    <button
                      type="submit"
                      disabled={forgotSubmitting}
                      className="px-4 py-2 rounded-lg ap-btn-primary text-xs font-semibold disabled:opacity-60 cursor-pointer"
                    >
                      {forgotSubmitting ? 'Submitting...' : 'Request Admin Reset'}
                    </button>
                  </div>
                </form>
                )}
              </div>
            </div>
          )}

          {/* Security Information Footer */}
          <div className="space-y-2 text-center">
            <div className="inline-flex items-center justify-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
              <span>256-bit SSL encrypted · Enterprise RBAC · Audited Sessions</span>
            </div>
            <p className="text-[11px] text-slate-400 dark:text-slate-500">
              Powered by <strong>Indozuki</strong> · © {new Date().getFullYear()} Indozuki. All rights reserved.
            </p>
          </div>
        </div>
      </div>

      {/* ========================================================
          RIGHT SECTION — 60% Branding Area with Wallpaper Background
          ======================================================== */}
      <div className="w-full lg:w-[60%] min-h-[340px] sm:min-h-[420px] lg:min-h-screen relative flex flex-col justify-between p-5 sm:p-10 lg:p-14 text-white overflow-hidden select-none order-2">
        {/* Dynamic Wallpaper Background */}
        <div className="absolute inset-0 z-0 overflow-hidden">
          {currentWallpaper.imageUrl ? (
            <div
              key={currentWallpaper.id}
              className="absolute inset-0 bg-cover bg-center bg-no-repeat transition-all duration-700 transform scale-105"
              style={{
                backgroundImage: `url('${currentWallpaper.imageUrl}')`,
              }}
            />
          ) : (
            <div
              key={currentWallpaper.id}
              className={`absolute inset-0 ${currentWallpaper.gradientClass || 'bg-slate-950'} transition-all duration-700`}
            />
          )}

          {/* High-fidelity dark overlay ensuring crystal-clear text contrast & branding permanence */}
          <div className="absolute inset-0 bg-gradient-to-t from-slate-950 via-slate-950/75 to-slate-950/60" />
          <div className="absolute inset-0 bg-radial from-transparent via-slate-950/40 to-slate-950/80" />

          {/* Subtle industrial grid accent pattern */}
          <div
            className="absolute inset-0 opacity-[0.04] pointer-events-none"
            style={{
              backgroundImage: `radial-gradient(circle, #ffffff 1px, transparent 1px)`,
              backgroundSize: '24px 24px',
            }}
          />
        </div>

        {/* Top Header: Primary AssetPlus Enterprise Lockup & Wallpaper Customizer */}
        <div className="relative z-10 flex items-start justify-between gap-4">
          <div className="space-y-3">
            <AssetPlusBrandLockup
              layout="horizontal"
              surface="dark"
              size="lg"
              editionLabel="Enterprise"
            />
            <p className="text-xs sm:text-sm font-medium text-slate-300 tracking-wide">
              Enterprise Asset Management · Unified Governance Platform
            </p>
          </div>

          {/* Wallpaper Picker Button */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setIsWallpaperPickerOpen(!isWallpaperPickerOpen)}
              className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-slate-900/80 hover:bg-slate-800 text-slate-200 hover:text-white border border-white/15 shadow-md backdrop-blur-md text-xs font-medium transition cursor-pointer"
              title="Customize login wallpaper"
            >
              <Palette className="w-3.5 h-3.5 text-indigo-400" />
              <span className="hidden sm:inline">Wallpaper</span>
            </button>

            {/* Wallpaper Selection Popover Gallery */}
            {isWallpaperPickerOpen && (
              <>
                <div
                  className="fixed inset-0 z-30"
                  onClick={() => setIsWallpaperPickerOpen(false)}
                />
                <div className="absolute right-0 top-full mt-2 w-72 sm:w-80 bg-slate-900/95 border border-slate-700/80 rounded-xl shadow-2xl backdrop-blur-xl p-3 z-40 text-slate-200 animate-in fade-in zoom-in-95 duration-150">
                  <div className="flex items-center justify-between pb-2 mb-2 border-b border-slate-800">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
                      <Palette className="w-3.5 h-3.5 text-indigo-400" />
                      <span>Select Wallpaper</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleResetWallpaper}
                        className="text-[11px] text-slate-400 hover:text-indigo-300 flex items-center gap-1 transition cursor-pointer"
                        title="Reset to default wallpaper"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>Reset</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsWallpaperPickerOpen(false)}
                        className="text-slate-400 hover:text-white p-0.5 rounded cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="space-y-1.5 max-h-80 overflow-y-auto pr-1">
                    {WALLPAPERS.map((wp) => {
                      const isSelected = wp.id === selectedWallpaperId;
                      return (
                        <button
                          key={wp.id}
                          type="button"
                          onClick={() => {
                            handleSelectWallpaper(wp.id);
                          }}
                          className={`w-full flex items-center gap-2.5 p-2 rounded-lg text-left transition cursor-pointer border ${
                            isSelected
                              ? 'bg-indigo-600/20 border-[#5140F5] text-white shadow-xs'
                              : 'bg-slate-800/40 hover:bg-slate-800/80 border-slate-700/40 text-slate-300'
                          }`}
                        >
                          {/* Thumbnail preview */}
                          <div className="w-14 h-9 rounded-md overflow-hidden shrink-0 border border-slate-700 relative bg-slate-950">
                            {wp.imageUrl ? (
                              <img
                                src={wp.imageUrl}
                                alt={wp.name}
                                className="w-full h-full object-cover"
                              />
                            ) : (
                              <div
                                className={`w-full h-full ${wp.gradientClass || 'bg-slate-900'}`}
                              />
                            )}
                            {isSelected && (
                              <div className="absolute inset-0 bg-[#5140F5]/40 flex items-center justify-center">
                                <Check className="w-3.5 h-3.5 text-white stroke-[3]" />
                              </div>
                            )}
                          </div>

                          <div className="flex-1 min-w-0">
                            <div className="flex items-center justify-between">
                              <span className="text-xs font-semibold truncate text-white">
                                {wp.name}
                              </span>
                              {isSelected && (
                                <span className="text-[10px] text-indigo-400 font-medium">
                                  Active
                                </span>
                              )}
                            </div>
                            <p className="text-[10px] text-slate-400 truncate">
                              {wp.tagline}
                            </p>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                  <div className="mt-2.5 pt-2 border-t border-slate-800 text-[10px] text-slate-400 text-center">
                    Saved automatically to your device preferences
                  </div>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Central Hero Message & Supporting Description */}
        <div className="relative z-10 max-w-xl my-8 lg:my-12 space-y-4">
          {customerLogoUrl && !customerHeroLogoFailed ? (
            <div className="inline-flex flex-wrap items-center gap-3.5 px-4 py-2.5 rounded-xl bg-slate-900/60 border border-white/15 backdrop-blur-sm shadow-sm">
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0" />
              <img
                src={customerLogoUrl}
                alt={customerDisplayName || 'Customer Organization Logo'}
                className="h-8 sm:h-9 w-auto object-contain"
                onError={() => setCustomerHeroLogoFailed(true)}
              />
              {legalEntityCode && (
                <span className="text-[11px] font-semibold text-indigo-300/90 border-l border-white/15 pl-3 tracking-wide">
                  {legalEntityCode}
                </span>
              )}
            </div>
          ) : (
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-indigo-500/15 border border-indigo-400/25 text-indigo-300 text-xs font-semibold tracking-wide">
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
              <span>
                {organizationDefaults.organizationName ||
                  (legalEntityName ? `${legalEntityName} Operations` : 'Enterprise Asset Management')}
              </span>
            </div>
          )}

          <h2 className="text-2xl sm:text-3xl lg:text-4xl font-extrabold text-white tracking-tight leading-snug">
            One platform. Every asset. Complete lifecycle.
          </h2>

          <p className="text-sm sm:text-base text-slate-300/90 leading-relaxed font-normal">
            Unified enterprise asset governance from acquisition through statutory depreciation, physical verification, multi-site custody tracking, and structured capitalization.
          </p>

          {/* Key capability highlights */}
          <div className="pt-2 grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div className="flex items-center gap-2 p-2.5 rounded-lg bg-white/5 border border-white/10 backdrop-blur-xs">
              <BarChart3 className="w-4 h-4 text-indigo-400 shrink-0" />
              <span className="text-xs font-medium text-slate-200">SLM & WDV Books</span>
            </div>
            <div className="flex items-center gap-2 p-2.5 rounded-lg bg-white/5 border border-white/10 backdrop-blur-xs">
              <QrCode className="w-4 h-4 text-indigo-400 shrink-0" />
              <span className="text-xs font-medium text-slate-200">QR Custody Audits</span>
            </div>
            <div className="flex items-center gap-2 p-2.5 rounded-lg bg-white/5 border border-white/10 backdrop-blur-xs">
              <Cpu className="w-4 h-4 text-indigo-400 shrink-0" />
              <span className="text-xs font-medium text-slate-200">RBAC Governance</span>
            </div>
          </div>
        </div>

        {/* Bottom Branding Footer - Dynamically reflects legal entity name and code */}
        <div className="relative z-10 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-400 border-t border-white/10 pt-4">
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 text-indigo-400" />
            <span>
              {organizationDefaults.organizationName || legalEntityName
                ? `${organizationDefaults.organizationName || legalEntityName}${legalEntityCode ? ` (${legalEntityCode})` : ''} · Corporate Asset Platform`
                : 'AssetPlus Enterprise · Powered by Indozuki'}
            </span>
          </div>
          <div className="text-[11px] text-slate-500">
            Current: {currentWallpaper.name}
          </div>
        </div>
      </div>
    </div>
  );
};
