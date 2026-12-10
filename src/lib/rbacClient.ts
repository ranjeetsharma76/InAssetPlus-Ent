/**
 * Frontend Enterprise RBAC Helper Utilities (Wave 2C)
 *
 * UI visibility hints strictly mirror the server-provided `user.authzSummary`.
 * All authoritative enforcement remains server-side.
 */

import { User } from '../types/inasset.ts';

export function isGlobalAdminUser(user: User | null | undefined): boolean {
  if (!user) return false;
  return Boolean(user.authzSummary?.isGlobalAdmin);
}

/**
 * Checks whether the user holds a specific granular permission.
 * When `companyId` is provided, checks strictly within GLOBAL or that company's
 * company-wide / site-level / active delegation grants (never mixing companies).
 */
export function hasPermission(
  user: User | null | undefined,
  permissionCode: string,
  companyId?: number | null
): boolean {
  const summary = user?.authzSummary;
  if (!summary) return false;
  if (summary.isGlobalAdmin && permissionCode !== 'workflow.override.execute') return true;
  if (summary.globalPermissions.includes(permissionCode)) return true;

  if (companyId && Number.isInteger(companyId) && companyId > 0) {
    const key = String(companyId);
    const compPerms = summary.companyPermissions[key] || [];
    if (compPerms.includes(permissionCode)) return true;

    const siteIds = summary.companySites[key] || [];
    for (const sId of siteIds) {
      const sitePerms = summary.sitePermissions[`${companyId}:${sId}`] || [];
      if (sitePerms.includes(permissionCode)) return true;
    }

    if (
      summary.activeDelegations.some(
        (d) => d.permissionCode === permissionCode && d.companyId === companyId
      )
    ) {
      return true;
    }
    return false;
  }

  return summary.allPermissions.includes(permissionCode);
}

export function hasAnyPermission(
  user: User | null | undefined,
  permissionCodes: string[],
  companyId?: number | null
): boolean {
  return permissionCodes.some((p) => hasPermission(user, p, companyId));
}

export function getAuthorizedCompanyIds(user: User | null | undefined): number[] {
  return user?.authzSummary?.authorizedCompanyIds || [];
}

export function getPrimaryRoleLabel(user: User | null | undefined): string {
  if (!user) return 'Guest';
  const summary = user.authzSummary;
  if (summary?.isGlobalAdmin) return 'Global Administrator';
  if (summary && summary.roles.length > 0) {
    const first = summary.roles[0].roleName;
    return summary.roles.length > 1 ? `${first} (+${summary.roles.length - 1})` : first;
  }
  return user.role_code || 'Unassigned';
}

export function canManageUsers(user: User | null | undefined, companyId?: number | null): boolean {
  return hasAnyPermission(user, ['users.create', 'users.update', 'roles.assign'], companyId);
}

export function canManageRoles(user: User | null | undefined): boolean {
  return hasAnyPermission(user, ['roles.create', 'roles.update', 'roles.delete']);
}

export function canViewAccessReview(user: User | null | undefined): boolean {
  return hasAnyPermission(user, ['roles.read', 'roles.review', 'audit.logs.read', 'users.read']);
}
