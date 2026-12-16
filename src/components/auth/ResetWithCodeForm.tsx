import React, { useState } from 'react';
import { AlertCircle, Check } from 'lucide-react';
import { fetchJson } from '../../lib/api.ts';

/**
 * "I have a reset code" form on the sign-in page. The code comes from an administrator
 * (User Management -> Generate reset code) or from the server break-glass command.
 */

interface ResetWithCodeFormProps {
  initialUsername?: string;
  onDone: (username: string) => void;
  onCancel: () => void;
}

export const ResetWithCodeForm: React.FC<ResetWithCodeFormProps> = ({ initialUsername = '', onDone, onCancel }) => {
  const [username, setUsername] = useState(initialUsername);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    if (password !== confirm) {
      setFeedback({ type: 'err', text: 'The two passwords do not match.' });
      return;
    }
    setBusy(true);
    try {
      const res = await fetchJson<{ message: string; mfaReset?: boolean }>('/api/auth/password-reset/redeem', {
        method: 'POST',
        body: JSON.stringify({ username: username.trim(), code: code.trim(), new_password: password }),
      });
      setFeedback({
        type: 'ok',
        text: `${res.message}${res.mfaReset ? ' You will set up two-step verification again after signing in.' : ''}`,
      });
      setPassword('');
      setConfirm('');
      setTimeout(() => onDone(username.trim()), 1600);
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Password reset failed.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="p-5 space-y-3.5 text-xs">
      <p className="ap-text-muted leading-relaxed">
        Enter the one-time reset code your administrator gave you, then choose a new password.
      </p>

      {feedback && (
        <div
          role={feedback.type === 'ok' ? 'status' : 'alert'}
          className={`p-3 rounded-lg border flex items-start gap-2 ${
            feedback.type === 'ok'
              ? 'bg-emerald-50 dark:bg-emerald-950/45 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
              : 'bg-rose-50 dark:bg-rose-950/45 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300'
          }`}
        >
          {feedback.type === 'ok' ? <Check className="w-4 h-4 shrink-0 mt-0.5" /> : <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />}
          <span>{feedback.text}</span>
        </div>
      )}

      <div>
        <label htmlFor="reset-code-username" className="block font-semibold ap-text mb-1">Username *</label>
        <input
          id="reset-code-username"
          type="text"
          required
          autoComplete="username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          className="w-full px-3 py-2 rounded-lg border ap-input text-xs"
        />
      </div>
      <div>
        <label htmlFor="reset-code-value" className="block font-semibold ap-text mb-1">Reset code *</label>
        <input
          id="reset-code-value"
          type="text"
          required
          autoComplete="one-time-code"
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase())}
          placeholder="XXXX-XXXX-XXXX"
          maxLength={20}
          className="w-full px-3 py-2 rounded-lg border ap-input text-xs font-mono tracking-wider"
        />
      </div>
      <div>
        <label htmlFor="reset-code-password" className="block font-semibold ap-text mb-1">New password *</label>
        <input
          id="reset-code-password"
          type="password"
          required
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-full px-3 py-2 rounded-lg border ap-input text-xs"
        />
      </div>
      <div>
        <label htmlFor="reset-code-confirm" className="block font-semibold ap-text mb-1">Confirm new password *</label>
        <input
          id="reset-code-confirm"
          type="password"
          required
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          className="w-full px-3 py-2 rounded-lg border ap-input text-xs"
        />
      </div>

      <div className="flex items-center justify-end gap-2 pt-1">
        <button
          type="button"
          onClick={onCancel}
          className="px-3.5 py-2 rounded-lg border ap-divider text-xs font-semibold ap-text-muted hover:bg-[var(--ap-surface-hover)] cursor-pointer"
        >
          Close
        </button>
        <button
          type="submit"
          disabled={busy}
          className="px-4 py-2 rounded-lg ap-btn-primary text-xs font-semibold disabled:opacity-60 cursor-pointer"
        >
          {busy ? 'Saving...' : 'Set New Password'}
        </button>
      </div>
    </form>
  );
};
