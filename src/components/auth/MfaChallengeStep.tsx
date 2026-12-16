import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Copy, Download, KeyRound, ShieldCheck, Smartphone } from 'lucide-react';
import { User } from '../../types/inasset.ts';
import { fetchJson, setSessionToken } from '../../lib/api.ts';

/**
 * Second sign-in step for local accounts with two-step verification (audit A-03).
 * Rendered inside the existing sign-in card in place of the username/password form.
 */

export interface MfaChallengeState {
  challengeToken: string;
  enrollmentRequired: boolean;
  emergency: boolean;
}

interface MfaChallengeStepProps {
  challenge: MfaChallengeState;
  onSignedIn: (user: User) => void;
  onCancel: () => void;
}

type SessionResponse = {
  success: boolean;
  user: User;
  sessionToken?: string;
  recoveryCodes?: string[];
  usedRecoveryCode?: boolean;
  recoveryCodesRemaining?: number;
};

const inputClass =
  'w-full px-3 py-2.5 text-sm bg-slate-50 dark:bg-slate-800/70 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder:text-slate-500 focus:bg-white dark:focus:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition font-mono tracking-widest text-center';
const primaryBtn =
  'w-full py-2.5 px-4 ap-btn-primary disabled:opacity-60 font-semibold text-xs rounded-lg transition shadow-md hover:shadow-lg flex items-center justify-center gap-2 cursor-pointer';
const linkBtn = 'text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer';

export const MfaChallengeStep: React.FC<MfaChallengeStepProps> = ({ challenge, onSignedIn, onCancel }) => {
  const [stage, setStage] = useState<'verify' | 'enroll' | 'codes'>(
    challenge.enrollmentRequired ? 'enroll' : 'verify'
  );
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [setup, setSetup] = useState<{ qrDataUrl: string; secretBase32: string } | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [savedCodes, setSavedCodes] = useState(false);
  const pendingUser = useRef<User | null>(null);
  const codeInputId = 'mfa-code-input';

  useEffect(() => {
    if (stage !== 'enroll' || setup) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetchJson<{ qrDataUrl: string; secretBase32: string }>(
          '/api/auth/mfa/challenge/enroll/start',
          { method: 'POST', body: JSON.stringify({ challengeToken: challenge.challengeToken }) }
        );
        if (!cancelled) setSetup(res);
      } catch (err: any) {
        if (!cancelled) setError(err?.message || 'Could not start two-step verification setup.');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [stage, setup, challenge.challengeToken]);

  const finish = (res: SessionResponse) => {
    if (res.sessionToken) setSessionToken(res.sessionToken);
    onSignedIn(res.user);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      if (stage === 'enroll') {
        const res = await fetchJson<SessionResponse>('/api/auth/mfa/challenge/enroll/confirm', {
          method: 'POST',
          body: JSON.stringify({ challengeToken: challenge.challengeToken, code: code.trim() }),
        });
        if (res.sessionToken) setSessionToken(res.sessionToken);
        pendingUser.current = res.user;
        setRecoveryCodes(res.recoveryCodes || []);
        setStage('codes');
      } else {
        const res = await fetchJson<SessionResponse>('/api/auth/mfa/challenge/verify', {
          method: 'POST',
          body: JSON.stringify({ challengeToken: challenge.challengeToken, code: code.trim() }),
        });
        if (res.usedRecoveryCode && typeof res.recoveryCodesRemaining === 'number' && res.recoveryCodesRemaining <= 3) {
          // Brief heads-up; sign-in continues
          setNotice(
            `Recovery code accepted. You have ${res.recoveryCodesRemaining} left — create new ones from your profile menu.`
          );
          setTimeout(() => finish(res), 1800);
          return;
        }
        finish(res);
      }
    } catch (err: any) {
      const message: string = err?.message || 'That code is not valid.';
      setError(message);
      setCode('');
      if (/sign in again/i.test(message)) {
        setTimeout(onCancel, 1800);
      }
    } finally {
      setLoading(false);
    }
  };

  const copyCodes = async () => {
    try {
      await navigator.clipboard.writeText(recoveryCodes.join('\n'));
      setNotice('Recovery codes copied.');
    } catch {
      setNotice('Copy failed — please write the codes down.');
    }
  };

  const downloadCodes = () => {
    const blob = new Blob(
      [`AssetPlus Enterprise — two-step verification recovery codes\nEach code works once.\n\n${recoveryCodes.join('\n')}\n`],
      { type: 'text/plain' }
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'assetplus-recovery-codes.txt';
    a.click();
    URL.revokeObjectURL(url);
  };

  if (stage === 'codes') {
    return (
      <div className="space-y-4">
        <div className="flex items-start gap-2">
          <ShieldCheck className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
          <div>
            <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Two-step verification is on</h3>
            <p className="text-[11px] text-slate-600 dark:text-slate-300 mt-1">
              Save these recovery codes somewhere safe. Each one signs you in once if you lose your phone.
            </p>
          </div>
        </div>
        <ul
          aria-label="Recovery codes"
          className="grid grid-cols-2 gap-1.5 p-3 bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-lg font-mono text-xs text-slate-900 dark:text-slate-100"
        >
          {recoveryCodes.map((c) => (
            <li key={c} className="text-center">
              {c}
            </li>
          ))}
        </ul>
        <div className="flex gap-2">
          <button type="button" onClick={copyCodes} className="flex-1 py-2 px-3 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center justify-center gap-1.5 cursor-pointer">
            <Copy className="w-3.5 h-3.5" /> Copy
          </button>
          <button type="button" onClick={downloadCodes} className="flex-1 py-2 px-3 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center justify-center gap-1.5 cursor-pointer">
            <Download className="w-3.5 h-3.5" /> Download
          </button>
        </div>
        {notice && <p className="text-[11px] text-slate-600 dark:text-slate-300" role="status">{notice}</p>}
        <label className="flex items-center gap-2 text-[11px] text-slate-700 dark:text-slate-300 cursor-pointer">
          <input type="checkbox" checked={savedCodes} onChange={(e) => setSavedCodes(e.target.checked)} />
          I have saved my recovery codes
        </label>
        <button
          type="button"
          disabled={!savedCodes}
          onClick={() => pendingUser.current && onSignedIn(pendingUser.current)}
          className={primaryBtn}
        >
          <span>Continue to AssetPlus</span>
          <ArrowRight className="w-4 h-4" />
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="flex items-start gap-2">
        <Smartphone className="w-5 h-5 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
        <div>
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
            {stage === 'enroll' ? 'Set up two-step verification' : 'Two-step verification'}
          </h3>
          <p className="text-[11px] text-slate-600 dark:text-slate-300 mt-1">
            {stage === 'enroll'
              ? `${challenge.emergency ? 'Emergency administrator' : 'Administrator'} accounts need an authenticator app. Scan the code with Microsoft Authenticator, Google Authenticator or a similar app, then enter the 6-digit code it shows.`
              : useRecovery
              ? 'Enter one of your saved recovery codes.'
              : 'Enter the 6-digit code from your authenticator app.'}
          </p>
        </div>
      </div>

      {stage === 'enroll' && (
        <div className="flex flex-col items-center gap-2">
          {setup ? (
            <>
              <img
                src={setup.qrDataUrl}
                alt="QR code to add AssetPlus to your authenticator app"
                className="w-44 h-44 rounded-lg border border-slate-200 dark:border-slate-700 bg-white p-1.5"
              />
              <button type="button" className={linkBtn} onClick={() => setShowKey((v) => !v)}>
                {showKey ? 'Hide setup key' : 'Can’t scan? Enter a setup key instead'}
              </button>
              {showKey && (
                <code className="text-[11px] font-mono break-all text-center text-slate-800 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-md px-2 py-1.5 select-all">
                  {setup.secretBase32.replace(/(.{4})/g, '$1 ').trim()}
                </code>
              )}
            </>
          ) : (
            !error && (
              <div className="w-44 h-44 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center justify-center">
                <div className="w-5 h-5 border-2 border-indigo-300 border-t-indigo-600 rounded-full animate-spin" />
              </div>
            )
          )}
        </div>
      )}

      <div>
        <label htmlFor={codeInputId} className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
          {useRecovery ? 'Recovery code' : 'Verification code'}
        </label>
        <input
          id={codeInputId}
          type="text"
          required
          autoFocus
          autoComplete="one-time-code"
          inputMode={useRecovery ? 'text' : 'numeric'}
          maxLength={useRecovery ? 16 : 7}
          value={code}
          onChange={(e) => setCode(useRecovery ? e.target.value.toUpperCase() : e.target.value.replace(/[^\d]/g, ''))}
          placeholder={useRecovery ? 'XXXXX-XXXXX' : '123456'}
          className={inputClass}
          aria-describedby={error ? 'mfa-error' : undefined}
        />
      </div>

      {error && (
        <p id="mfa-error" role="alert" className="text-[11px] font-medium text-rose-600 dark:text-rose-400">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-[11px] text-slate-600 dark:text-slate-300">
          {notice}
        </p>
      )}

      <button type="submit" disabled={loading || (stage === 'enroll' && !setup)} className={primaryBtn}>
        {loading ? (
          <>
            <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            <span>Verifying...</span>
          </>
        ) : (
          <>
            <KeyRound className="w-3.5 h-3.5" />
            <span>{stage === 'enroll' ? 'Turn On and Sign In' : 'Verify and Sign In'}</span>
            <ArrowRight className="w-4 h-4" />
          </>
        )}
      </button>

      <div className="flex items-center justify-between">
        <button type="button" className={`${linkBtn} inline-flex items-center gap-1`} onClick={onCancel}>
          <ArrowLeft className="w-3 h-3" /> Back to sign-in
        </button>
        {stage === 'verify' && (
          <button
            type="button"
            className={linkBtn}
            onClick={() => {
              setUseRecovery((v) => !v);
              setCode('');
              setError(null);
            }}
          >
            {useRecovery ? 'Use authenticator app' : 'Use a recovery code'}
          </button>
        )}
      </div>
    </form>
  );
};
