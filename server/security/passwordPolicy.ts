/**
 * AssetPlus Enterprise Edition — Centralized Security Policy & Password Validation
 *
 * Shared across Local Authentication user creation, user modification, self-service
 * password changes, demo account password resets, failed-login lockout, and session timeouts.
 * Compatible with both SQLite and Microsoft SQL Server via IDatabaseProvider.
 */

import type { IDatabaseProvider } from '../database/types.ts';

export interface EffectiveSecurityPolicy {
  sessionTimeoutMinutes: number;
  absoluteSessionHours: number;
  minPasswordLength: number;
  requireSpecialChar: boolean;
  maxFailedLogins: number;
  lockoutDurationMinutes: number;
  emergencyMaintenanceMode: boolean;
}

export interface PasswordValidationResult {
  valid: boolean;
  error?: string;
}

const DEFAULT_POLICY: EffectiveSecurityPolicy = {
  sessionTimeoutMinutes: 60,
  absoluteSessionHours: 12,
  minPasswordLength: 8,
  requireSpecialChar: true,
  maxFailedLogins: 5,
  lockoutDurationMinutes: 15,
  emergencyMaintenanceMode: false,
};

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

export function computeAbsoluteSessionHours(sessionTimeoutMinutes: number): number {
  const envRaw = process.env.ASSETPLUS_ABSOLUTE_SESSION_HOURS?.trim();
  if (envRaw) {
    return clampInt(envRaw, 12, 1, 72);
  }
  // At least 8 hours (or 4x idle timeout), capped at 24 hours
  const derivedHours = Math.ceil(Math.max(8 * 60, sessionTimeoutMinutes * 4) / 60);
  return clampInt(derivedHours, 12, 8, 24);
}

export async function getSecurityPolicySettings(
  db: IDatabaseProvider
): Promise<EffectiveSecurityPolicy> {
  const row = await db.queryOne<{
    session_timeout_minutes: number;
    min_password_length: number;
    require_special_char: number;
    max_failed_logins: number;
    lockout_duration_minutes: number;
    emergency_maintenance_mode: number;
  }>(
    `SELECT session_timeout_minutes, min_password_length, require_special_char,
            max_failed_logins, lockout_duration_minutes, emergency_maintenance_mode
     FROM system_security_settings
     WHERE id = 1`
  );

  if (!row) {
    return {
      ...DEFAULT_POLICY,
      absoluteSessionHours: computeAbsoluteSessionHours(DEFAULT_POLICY.sessionTimeoutMinutes),
    };
  }

  const sessionTimeoutMinutes = clampInt(row.session_timeout_minutes, 60, 1, 1440);
  return {
    sessionTimeoutMinutes,
    absoluteSessionHours: computeAbsoluteSessionHours(sessionTimeoutMinutes),
    minPasswordLength: clampInt(row.min_password_length, 8, 8, 128),
    requireSpecialChar: Number(row.require_special_char ?? 1) === 1,
    maxFailedLogins: clampInt(row.max_failed_logins, 5, 3, 20),
    lockoutDurationMinutes: clampInt(row.lockout_duration_minutes, 15, 1, 1440),
    emergencyMaintenanceMode: Number(row.emergency_maintenance_mode ?? 0) === 1,
  };
}

export function validatePasswordAgainstPolicy(
  rawPassword: unknown,
  policy: Pick<EffectiveSecurityPolicy, 'minPasswordLength' | 'requireSpecialChar'>,
  options?: { minLengthFloor?: number }
): PasswordValidationResult {
  if (typeof rawPassword !== 'string') {
    return { valid: false, error: 'A valid password string is required.' };
  }

  const trimmed = rawPassword.trim();
  const minLen = Math.max(8, policy.minPasswordLength, options?.minLengthFloor ?? 0);

  if (!trimmed || trimmed.length < minLen) {
    return {
      valid: false,
      error: `Password must be at least ${minLen} characters long.`,
    };
  }

  if (trimmed.length > 256) {
    return {
      valid: false,
      error: 'Password must not exceed 256 characters.',
    };
  }

  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return {
      valid: false,
      error: 'Password must not contain control characters.',
    };
  }

  if (policy.requireSpecialChar && !/[^A-Za-z0-9\s]/.test(trimmed)) {
    return {
      valid: false,
      error: 'Password must include at least one special character (e.g., !@#$%^&*).',
    };
  }

  return { valid: true };
}
