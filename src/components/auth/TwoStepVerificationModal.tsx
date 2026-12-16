import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Copy, ShieldCheck, Smartphone, X } from 'lucide-react';
import { fetchJson } from '../../lib/api.ts';

/** Self-service two-step verification settings (audit A-03), opened from the user menu. */

interface TwoStepVerificationModalProps {
  isOpen: boolean;
  username?: string;
  onClose: () => void;
}

interface MfaStatus {
  enabled: boolean;
  enabledAt: string | null;
  required: boolean;
  recoveryCodesRemaining: number;
  eligible: boolean;
}

const fieldClass =
  'w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-800/70 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition';
const primaryBtn =
  'w-full py-2 px-3 ap-btn-primary disabled:opacity-60 font-semibold text-xs rounded-lg transition flex items-center justify-center gap-1.5 cursor-pointer';
const secondaryBtn =
  'w-full py-2 px-3 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold ap-text hover:bg-[var(--ap-surface-hover)] transition flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60';

export const TwoStepVerificationModal: React.FC<TwoStepVerificationModalProps> = ({ isOpen, username, onClose }) => {
  const [status, setStatus] = useState<MfaStatus | null>(null);
  const [mode, setMode] = useState<'overview' | 'setup' | 'codes' | 'disable' | 'regenerate'>('overview');
  const [setup, setSetup] = useState<{ qrDataUrl: string; secretBase32: string } | null>(null);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [codes, setCodes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const reset = () => {
    setMode('overview');
    setSetup(null);
    setCode('');
    setPassword('');
    setCodes([]);
    setError(null);
    setMessage(null);
  };

  const load = useCallback(async () => {
    try {
      setStatus(await fetchJson<MfaStatus>('/api/auth/mfa/status'));
    } catch (err: any) {
      setError(err?.message || 'Could not load two-step verification settings.');
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      reset();
      void load();
    }
  }, [isOpen, load]);

  if (!isOpen) return null;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await fn();
    } catch (err: any) {
      setError(err?.message || 'Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const startSetup = () =>
    run(async () => {
      const res = await fetchJson<{ qrDataUrl: string; secretBase32: string }>('/api/auth/mfa/setup/start', {
        method: 'POST',
        body: '{}',
      });
      setSetup(res);
      setCode('');
      setMode('setup');
    });

  const confirmSetup = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const res = await fetchJson<{ recoveryCodes: string[] }>('/api/auth/mfa/setup/confirm', {
        method: 'POST',
        body: JSON.stringify({ code: code.trim() }),
      });
      setCodes(res.recoveryCodes);
      setMode('codes');
      await load();
    });
  };

  const regenerate = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const res = await fetchJson<{ recoveryCodes: string[] }>('/api/auth/mfa/recovery-codes', {
        method: 'POST',
        body: JSON.stringify({ password }),
      });
      setPassword('');
      setCodes(res.recoveryCodes);
      setMode('codes');
      await load();
    });
  };

  const disable = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await fetchJson('/api/auth/mfa/disable', {
        method: 'POST',
        body: JSON.stringify({ password, code: code.trim() }),
      });
      setPassword('');
      setCode('');
      setMode('overview');
      setMessage('Two-step verification is now off.');
      await load();
    });
  };

  const copyCodes = async () => {
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      setMessage('Recovery codes copied.');
    } catch {
      setMessage('Copy failed — please write the codes down.');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="two-step-title"
    >
      <div className="w-full max-w-md ap-surface border rounded-xl shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b ap-divider flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/70 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
              <Smartphone className="w-4 h-4" />
            </div>
            <div>
              <h2 id="two-step-title" className="text-sm font-bold ap-text">Two-Step Verification</h2>
              <p className="text-[11px] ap-text-muted">Authenticator app codes for {username || 'your account'}.</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg ap-text-muted hover:bg-[var(--ap-surface-hover)] transition cursor-pointer"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs">
          {error && (
            <div role="alert" className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}
          {message && (
            <div role="status" className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{message}</span>
            </div>
          )}

          {!status && !error && <p className="ap-text-muted">Loading…</p>}

          {status && !status.eligible && (
            <div className="p-3.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800/70 text-indigo-900 dark:text-indigo-200 flex items-start gap-2">
              <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5" />
              <span>Your account signs in through your organization’s identity provider, which handles two-step verification.</span>
            </div>
          )}

          {status?.eligible && mode === 'overview' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between p-3 rounded-lg border ap-divider">
                <div>
                  <div className="font-semibold ap-text">{status.enabled ? 'On' : 'Off'}</div>
                  <div className="text-[11px] ap-text-muted">
                    {status.enabled
                      ? `${status.recoveryCodesRemaining} recovery code${status.recoveryCodesRemaining === 1 ? '' : 's'} left`
                      : status.required
                      ? 'Required for administrator accounts'
                      : 'Adds a code from your phone at sign-in'}
                  </div>
                </div>
                <ShieldCheck className={`w-5 h-5 ${status.enabled ? 'text-emerald-600 dark:text-emerald-400' : 'ap-text-muted'}`} />
              </div>
              {!status.enabled && (
                <button type="button" className={primaryBtn} disabled={busy} onClick={startSetup}>
                  Turn on two-step verification
                </button>
              )}
              {status.enabled && (
                <>
                  <button type="button" className={secondaryBtn} disabled={busy} onClick={() => { setMode('regenerate'); setError(null); setMessage(null); }}>
                    Create new recovery codes
                  </button>
                  {status.required ? (
                    <p className="text-[11px] ap-text-muted">Required for administrator accounts, so it cannot be turned off.</p>
                  ) : (
                    <button type="button" className={secondaryBtn} disabled={busy} onClick={() => { setMode('disable'); setError(null); setMessage(null); }}>
                      Turn off
                    </button>
                  )}
                </>
              )}
            </div>
          )}

          {mode === 'setup' && setup && (
            <form onSubmit={confirmSetup} className="space-y-3">
              <p className="ap-text">Scan this code with Microsoft Authenticator, Google Authenticator or a similar app, then enter the 6-digit code it shows.</p>
              <div className="flex flex-col items-center gap-2">
                <img src={setup.qrDataUrl} alt="QR code to add AssetPlus to your authenticator app" className="w-40 h-40 rounded-lg border ap-divider bg-white p-1.5" />
                <code className="text-[11px] font-mono break-all text-center ap-text select-all">
                  {setup.secretBase32.replace(/(.{4})/g, '$1 ').trim()}
                </code>
              </div>
              <div>
                <label htmlFor="two-step-setup-code" className="block font-semibold ap-text mb-1">Verification code</label>
                <input
                  id="two-step-setup-code"
                  className={`${fieldClass} font-mono tracking-widest text-center`}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={7}
                  required
                  autoFocus
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/[^\d]/g, ''))}
                  placeholder="123456"
                />
              </div>
              <button type="submit" className={primaryBtn} disabled={busy}>Turn on</button>
              <button type="button" className={secondaryBtn} onClick={reset}>Cancel</button>
            </form>
          )}

          {mode === 'codes' && (
            <div className="space-y-3">
              <p className="ap-text">Save these recovery codes somewhere safe. Each one signs you in once if you lose your phone. They will not be shown again.</p>
              <ul aria-label="Recovery codes" className="grid grid-cols-2 gap-1.5 p-3 rounded-lg border ap-divider font-mono ap-text">
                {codes.map((c) => (
                  <li key={c} className="text-center">{c}</li>
                ))}
              </ul>
              <button type="button" className={secondaryBtn} onClick={copyCodes}>
                <Copy className="w-3.5 h-3.5" /> Copy codes
              </button>
              <button type="button" className={primaryBtn} onClick={() => { setCodes([]); setMode('overview'); }}>
                Done
              </button>
            </div>
          )}

          {mode === 'regenerate' && (
            <form onSubmit={regenerate} className="space-y-3">
              <p className="ap-text">New codes replace all of your old recovery codes.</p>
              <div>
                <label htmlFor="two-step-regen-password" className="block font-semibold ap-text mb-1">Current password</label>
                <input id="two-step-regen-password" type="password" className={fieldClass} required autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
              </div>
              <button type="submit" className={primaryBtn} disabled={busy}>Create new codes</button>
              <button type="button" className={secondaryBtn} onClick={reset}>Cancel</button>
            </form>
          )}

          {mode === 'disable' && (
            <form onSubmit={disable} className="space-y-3">
              <p className="ap-text">Confirm with your password and a current code to turn two-step verification off.</p>
              <div>
                <label htmlFor="two-step-disable-password" className="block font-semibold ap-text mb-1">Current password</label>
                <input id="two-step-disable-password" type="password" className={fieldClass} required autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
              </div>
              <div>
                <label htmlFor="two-step-disable-code" className="block font-semibold ap-text mb-1">Code from your app or a recovery code</label>
                <input id="two-step-disable-code" className={`${fieldClass} font-mono`} required value={code} onChange={(e) => setCode(e.target.value)} />
              </div>
              <button type="submit" className={primaryBtn} disabled={busy}>Turn off</button>
              <button type="button" className={secondaryBtn} onClick={reset}>Cancel</button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
