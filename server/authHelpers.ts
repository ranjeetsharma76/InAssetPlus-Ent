import crypto from 'node:crypto';
import { Request, Response } from 'express';
import { DatabaseProviderUnavailableError } from './database/types.ts';
import type {
  SerializedAuthorizationSummary,
  UserAuthorizationContext,
} from './rbac/types.ts';

export type UserRole = 'Administrator' | 'Finance' | 'AssetManager' | 'Viewer';
export type InAssetAppId = 'itam' | 'eam' | 'operations' | 'finance' | 'admin' | 'portal';

const VALID_APP_IDS: InAssetAppId[] = ['itam', 'eam', 'operations', 'finance', 'admin', 'portal'];

export function getDefaultAppAccessForRole(roleCode: string): InAssetAppId[] {
  switch (roleCode) {
    case 'Administrator':
      return ['itam', 'eam', 'operations', 'finance', 'admin', 'portal'];
    case 'Finance':
      return ['finance', 'portal'];
    case 'AssetManager':
      return ['itam', 'eam', 'operations', 'portal'];
    case 'Viewer':
      return ['itam', 'eam', 'operations', 'finance', 'portal'];
    default:
      return ['portal'];
  }
}

export function resolveUserAppAccess(
  roleCode: string,
  rawAppAccess?: string | string[] | null
): InAssetAppId[] {
  let parsed: string[] | null = null;
  if (Array.isArray(rawAppAccess)) {
    parsed = rawAppAccess;
  } else if (typeof rawAppAccess === 'string' && rawAppAccess.trim()) {
    try {
      const candidate = JSON.parse(rawAppAccess);
      if (Array.isArray(candidate)) parsed = candidate;
    } catch {
      parsed = null;
    }
  }

  if (parsed && parsed.length > 0) {
    const clean = Array.from(
      new Set(parsed.filter((item): item is InAssetAppId => VALID_APP_IDS.includes(item as InAssetAppId)))
    );
    if (clean.length > 0) {
      return clean;
    }
  }

  return getDefaultAppAccessForRole(roleCode);
}

/**
 * Checks workspace entitlement derived strictly from authoritative RBAC context.
 * No permissive fallback to legacy `users.role_code`.
 */
export function hasAnyAppAccess(
  user: AuthenticatedUser | null | undefined,
  requiredApps: InAssetAppId[]
): boolean {
  if (!user) return false;
  if (!requiredApps.length) return true;
  if (user.authz) {
    const userApps = Array.isArray(user.app_access) ? user.app_access : [];
    return requiredApps.some((appId) => userApps.includes(appId));
  }
  return false;
}

export interface AuthenticatedUser {
  id: number;
  company_id: number | null;
  username: string;
  display_name: string;
  /** Legacy compatibility label retained for display/historical records only; NOT authoritative for access decisions. */
  role_code: UserRole;
  sub_role?: string | null;
  employee_id: number | null;
  email?: string | null;
  auth_provider?: string;
  ad_domain?: string | null;
  ad_upn?: string | null;
  must_change_password?: boolean;
  company_code?: string;
  company_name?: string;
  app_access?: InAssetAppId[];
  /** Authoritative Enterprise RBAC context (server-side only; stripped before JSON responses) */
  authz?: UserAuthorizationContext;
  /** Serializable Enterprise RBAC summary for frontend discovery & workspace rendering */
  authzSummary?: SerializedAuthorizationSummary;
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Authoritative Global Administrator check backed exclusively by Enterprise RBAC.
 */
export function isGlobalAdmin(user: AuthenticatedUser | null | undefined): boolean {
  return Boolean(user?.authz?.isGlobalAdmin);
}

/**
 * Extracts requested company_id from explicit query/body/params or `X-AssetPlus-Company-Id` header.
 */
export function extractRequestedCompanyId(req: Request, fallbackValue?: any): any {
  if (fallbackValue !== undefined && fallbackValue !== null && String(fallbackValue).trim() !== '') {
    return fallbackValue;
  }
  if (req.query?.company_id !== undefined && String(req.query.company_id).trim() !== '') {
    return req.query.company_id;
  }
  if (req.body?.company_id !== undefined && req.body?.company_id !== null && String(req.body.company_id).trim() !== '') {
    return req.body.company_id;
  }
  const headerVal = req.headers['x-assetplus-company-id'];
  if (typeof headerVal === 'string' && headerVal.trim() !== '') {
    return headerVal.trim();
  }
  return undefined;
}

/**
 * Resolves the effective company_id for a query or creation request using authoritative Enterprise RBAC.
 * - Global Admin (or global permission holder): may specify requestedCompanyId, or returns null (all companies) / concrete default if requireConcreteForAdmin=true.
 * - Non-Global users (single-company or multi-company):
 *   - Must have at least one active company assignment in `user.authz.authorizedCompanyIds`.
 *   - If requestedCompanyId is provided, it MUST be in `user.authz.authorizedCompanyIds`, else 403.
 *   - Never returns `null` for non-global users (prevents accidental cross-company unfiltered queries).
 */
export function resolveTenantCompanyId(
  user: AuthenticatedUser | null | undefined,
  requestedCompanyId?: any,
  requireConcreteForAdmin = false
): number | null {
  if (!user || !user.authz) {
    throw new HttpError(401, 'Authentication required. Please log in to proceed.');
  }

  const rawStr = requestedCompanyId !== undefined && requestedCompanyId !== null ? String(requestedCompanyId).trim() : '';
  const parsedReq =
    rawStr !== '' && rawStr.toUpperCase() !== 'ALL' && rawStr.toUpperCase() !== 'NULL'
      ? Number(rawStr)
      : null;

  if (parsedReq !== null && (!Number.isInteger(parsedReq) || parsedReq <= 0)) {
    throw new HttpError(400, 'Invalid company_id parameter');
  }

  if (user.authz.isGlobalAdmin) {
    if (parsedReq !== null) return parsedReq;
    return requireConcreteForAdmin ? (user.company_id || 1) : null;
  }

  const authorizedIds = Array.from(user.authz.authorizedCompanyIds).sort((a, b) => a - b);
  if (authorizedIds.length === 0) {
    throw new HttpError(403, 'Access denied: User account has no active legal entity authorization.');
  }

  if (parsedReq !== null) {
    if (!user.authz.authorizedCompanyIds.has(parsedReq)) {
      throw new HttpError(403, 'Forbidden: Cross-company data access is prohibited.');
    }
    return parsedReq;
  }

  if (user.company_id && user.authz.authorizedCompanyIds.has(Number(user.company_id))) {
    return Number(user.company_id);
  }

  return authorizedIds[0];
}

/**
 * Verifies the authenticated user can access a specific record owned by resourceCompanyId
 * using authoritative Enterprise RBAC company assignments.
 */
export function assertTenantAccess(
  user: AuthenticatedUser | null | undefined,
  resourceCompanyId: number | null | undefined,
  resourceLabel = 'record'
): void {
  if (!user || !user.authz) {
    throw new HttpError(401, 'Authentication required. Please log in to proceed.');
  }
  if (user.authz.isGlobalAdmin) return;

  if (user.authz.authorizedCompanyIds.size === 0) {
    throw new HttpError(403, 'Access denied: User account has no active legal entity authorization.');
  }
  if (!resourceCompanyId || !user.authz.authorizedCompanyIds.has(Number(resourceCompanyId))) {
    throw new HttpError(403, `Access denied: This ${resourceLabel} belongs to another legal entity.`);
  }
}

export function stripInternalAuthz<T extends Partial<AuthenticatedUser> | null | undefined>(
  user: T
): Omit<NonNullable<T>, 'authz'> | null {
  if (!user) return null;
  const { authz: _internal, ...safeUser } = user as AuthenticatedUser;
  return safeUser as Omit<NonNullable<T>, 'authz'>;
}

export function handleRouteError(res: Response, err: any, fallbackMessage?: string) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message });
  }
  if (err instanceof DatabaseProviderUnavailableError) {
    return res.status(503).json({
      error: 'Database service is temporarily unavailable. Please try again shortly.',
      code: 'DB_PROVIDER_UNAVAILABLE',
    });
  }
  const correlationId = `ERR-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  console.error(`[API Error ${correlationId}]`, err);

  // Never leak raw SQL/SQLite/MSSQL error details, table names, or filesystem paths in 500 responses
  const safeMessage =
    fallbackMessage || 'An unexpected server error occurred. Please try again or contact your administrator.';
  return res.status(500).json({
    error: safeMessage,
    correlationId,
  });
}
