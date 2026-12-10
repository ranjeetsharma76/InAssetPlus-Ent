import React, { useState } from 'react';
import { Eye, EyeOff, KeyRound, Lock, ShieldCheck, AlertCircle, CheckCircle2, LogOut, X } from 'lucide-react';
import { fetchJson } from '../../lib/api.ts';

interface ChangePasswordModalProps {
  isOpen: boolean;
  required?: boolean;
  username?: string;
  authProvider?: string;
  onClose?: () => void;
  onSuccess: () => void;
  onLogout?: () => void;
}

export const ChangePasswordModal: React.FC<ChangePasswordModalProps> = ({
  isOpen,
  required = false,
  username,
  authProvider = 'LOCAL',
  onClose,
  onSuccess,
  onLogout,
}) => {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  if (!isOpen) return null;

  const isLocal = String(authProvider || 'LOCAL').toUpperCase() === 'LOCAL';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);

    if (!currentPassword) {
      setError('Enter your current password.');
      return;
    }
    if (newPassword.length < 10) {
      setError('New password must be at least 10 characters long.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('New password and confirmation do not match.');
      return;
    }
    if (newPassword === currentPassword) {
      setError('New password must be different from your current password.');
      return;
    }

    try {
      setSubmitting(true);
      const res = await fetchJson<{ success: boolean; message?: string }>('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({
          current_password: currentPassword,
          new_password: newPassword,
        }),
      });
      setSuccessMsg(res?.message || 'Password updated successfully.');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      onSuccess();
    } catch (err: any) {
      setError(err?.message || 'Failed to update password.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center p-4 ${
        required ? 'ap-canvas' : 'bg-slate-950/60 backdrop-blur-xs'
      }`}
      role="dialog"
      aria-modal="true"
      aria-label={required ? 'Password Change Required' : 'Change Password'}
    >
      <div className="w-full max-w-md ap-surface border rounded-xl shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b ap-divider flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/70 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
              <KeyRound className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold ap-text">
                {required ? 'Password Update Required' : 'Change Account Password'}
              </h2>
              <p className="text-[11px] ap-text-muted">
                {required
                  ? `Signed in as ${username || 'user'} — set a new private password before continuing.`
                  : `Rotate local sign-in credentials for ${username || 'your account'}.`}
              </p>
            </div>
          </div>

          {!required && onClose && (
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg ap-text-muted hover:bg-[var(--ap-surface-hover)] transition cursor-pointer"
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="p-5 space-y-4">
          {!isLocal ? (
            <div className="p-3.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800/70 text-xs text-indigo-900 dark:text-indigo-200 space-y-1.5">
              <div className="font-bold flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 shrink-0" />
                <span>Federated Corporate Identity ({authProvider})</span>
              </div>
              <p className="leading-relaxed opacity-90">
                Your password is managed by your enterprise directory (Microsoft Entra ID / Active Directory). Use your corporate password portal to update it.
              </p>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-3.5 text-xs">
              {error && (
                <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              {successMsg && (
                <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{successMsg}</span>
                </div>
              )}

              <div>
                <label className="block font-semibold ap-text mb-1">
                  Current Password *
                </label>
                <div className="relative">
                  <Lock className="w-3.5 h-3.5 ap-text-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type={showCurrent ? 'text' : 'password'}
                    required
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    placeholder="Enter current or temporary password"
                    className="w-full pl-9 pr-9 py-2 rounded-lg border ap-input font-mono text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => setShowCurrent((v) => !v)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 ap-text-muted cursor-pointer"
                    tabIndex={-1}
                  >
                    {showCurrent ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block font-semibold ap-text mb-1">
                  New Password *
                </label>
                <div className="relative">
                  <KeyRound className="w-3.5 h-3.5 ap-text-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type={showNew ? 'text' : 'password'}
                    required
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="Minimum 10 characters (upper, lower, number, symbol)"
                    className="w-full pl-9 pr-9 py-2 rounded-lg border ap-input font-mono text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => setShowNew((v) => !v)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 ap-text-muted cursor-pointer"
                    tabIndex={-1}
                  >
                    {showNew ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block font-semibold ap-text mb-1">
                  Confirm New Password *
                </label>
                <input
                  type={showNew ? 'text' : 'password'}
                  required
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter new password"
                  className="w-full px-3 py-2 rounded-lg border ap-input font-mono text-xs"
                />
              </div>

              <div className="p-2.5 rounded-lg ap-surface-subtle border ap-divider text-[11px] ap-text-muted flex items-start gap-2">
                <ShieldCheck className="w-4 h-4 text-indigo-500 shrink-0 mt-0.5" />
                <span>
                  Enforces enterprise password policy and signs out any other active sessions on your account.
                </span>
              </div>

              <div className="flex items-center justify-between gap-2 pt-2">
                {required && onLogout ? (
                  <button
                    type="button"
                    onClick={onLogout}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border ap-divider text-xs font-semibold ap-text-muted hover:bg-[var(--ap-surface-hover)] cursor-pointer"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Sign Out</span>
                  </button>
                ) : (
                  <span />
                )}
                <div className="flex items-center gap-2">
                  {!required && onClose && (
                    <button
                      type="button"
                      onClick={onClose}
                      className="px-3.5 py-2 rounded-lg border ap-divider text-xs font-semibold ap-text-muted hover:bg-[var(--ap-surface-hover)] cursor-pointer"
                    >
                      Cancel
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={submitting}
                    className="px-4 py-2 rounded-lg ap-btn-primary text-xs font-semibold disabled:opacity-60 cursor-pointer"
                  >
                    {submitting ? 'Updating...' : 'Save New Password'}
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
