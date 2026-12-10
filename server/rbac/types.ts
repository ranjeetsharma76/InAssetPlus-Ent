/**
 * Enterprise RBAC Domain Types (Wave 2A–2E)
 */

export type RbacScopeLevel = 'GLOBAL' | 'COMPANY' | 'SITE' | 'SELF';
export type RbacAssignmentScopeType = 'GLOBAL' | 'COMPANY' | 'SITE';
export type RbacSensitivity = 'STANDARD' | 'ELEVATED' | 'CRITICAL';
export type RbacScopeRequirement = 'GLOBAL' | 'COMPANY' | 'SITE' | 'SELF' | 'ANY';

export interface PermissionDefinition {
  code: string;
  module: string;
  resource: string;
  action: string;
  name: string;
  description: string;
  sensitivity: RbacSensitivity;
  scopeRequirement: RbacScopeRequirement;
  requiresMakerChecker?: boolean;
}

export interface RoleTemplateDefinition {
  code: string;
  name: string;
  description: string;
  scopeLevel: RbacScopeLevel;
  isSystem: boolean;
  isProtected: boolean;
  hierarchyRank: number;
  maxDelegationRank: number;
  permissions: string[];
}

export interface DelegationRuleDefinition {
  delegatorRoleCode: string;
  targetRoleCode: string;
  allowedScopeTypes: RbacAssignmentScopeType[];
  canGrantCustomRoles: boolean;
  canManageRolePermissions: boolean;
  maxSensitivity: RbacSensitivity;
}

export interface EffectiveRoleAssignment {
  assignmentId: number;
  roleId: number;
  roleCode: string;
  roleName: string;
  scopeLevel: RbacScopeLevel;
  hierarchyRank: number;
  maxDelegationRank: number;
  scopeType: RbacAssignmentScopeType;
  companyId: number | null;
  companyCode?: string | null;
  companyName?: string | null;
  siteId: number | null;
  siteCode?: string | null;
  siteName?: string | null;
  effectiveFrom: string | null;
  effectiveUntil: string | null;
  permissions: string[];
}

export interface EffectiveWorkflowDelegation {
  id: number;
  delegatorUserId: number;
  delegateUserId: number;
  permissionCode: string;
  scopeType: 'COMPANY' | 'SITE';
  companyId: number;
  siteId: number | null;
  validFrom: string;
  validUntil: string;
  reason: string;
}

/**
 * Resolved authorization snapshot for an authenticated user.
 * Permissions are ALWAYS evaluated per scope (never combining a permission
 * from Company A with a scope assignment from Company B).
 */
export interface UserAuthorizationContext {
  userId: number;
  authzVersion: number;
  isGlobalAdmin: boolean;
  globalPermissions: Set<string>;
  /** companyId -> company-wide permissions (NOT site-only) */
  companyPermissions: Map<number, Set<string>>;
  /** `${companyId}:${siteId}` -> site-scoped permissions */
  sitePermissions: Map<string, Set<string>>;
  /** companyId -> set of siteIds where user has ANY active site-scoped role */
  companySiteMap: Map<number, Set<number>>;
  /** All companies where user has at least one active assignment (company or site) */
  authorizedCompanyIds: Set<number>;
  /** Companies where user holds company-wide access (not strictly site-limited) */
  companyWideCompanyIds: Set<number>;
  assignments: EffectiveRoleAssignment[];
  workflowDelegations: EffectiveWorkflowDelegation[];
  /** Union of all permissions held across any scope (for coarse UI discovery only; backend ALWAYS checks scope!) */
  allEffectivePermissions: Set<string>;
  /** Permissions held via direct active RBAC role assignments only (excludes temporary workflow delegations) */
  directEffectivePermissions: Set<string>;
  /** Highest hierarchy rank held globally or per company */
  maxGlobalRank: number;
  maxCompanyRank: Map<number, number>;
  maxSiteRank: Map<string, number>;
  /** Highest delegation ceiling rank across active direct role assignments */
  maxDelegationRank: number;
}

export interface SerializedAuthorizationSummary {
  authzVersion: number;
  isGlobalAdmin: boolean;
  authorizedCompanyIds: number[];
  companyWideCompanyIds: number[];
  companySites: Record<string, number[]>;
  globalPermissions: string[];
  companyPermissions: Record<string, string[]>;
  sitePermissions: Record<string, string[]>;
  allPermissions: string[];
  roles: Array<{
    assignmentId: number;
    roleId: number;
    roleCode: string;
    roleName: string;
    scopeType: RbacAssignmentScopeType;
    companyId: number | null;
    companyCode?: string | null;
    companyName?: string | null;
    siteId: number | null;
    siteCode?: string | null;
    siteName?: string | null;
    effectiveFrom: string | null;
    effectiveUntil: string | null;
  }>;
  activeDelegations: Array<{
    id: number;
    delegatorUserId: number;
    permissionCode: string;
    scopeType: 'COMPANY' | 'SITE';
    companyId: number;
    siteId: number | null;
    validFrom: string;
    validUntil: string;
  }>;
}

export interface ScopeCheckRequest {
  permission: string;
  companyId?: number | null;
  siteId?: number | null;
  /** True when evaluating a company-wide resource that has no site_id (site-only users denied unless allowSiteUserReadCompanyRef is true) */
  requiresCompanyWide?: boolean;
  /** True for read-only reference/lookup endpoints (e.g. categories, vendors, classes) usable by site-scoped users inside their company */
  allowSiteScopedWithinCompany?: boolean;
  /** Optional resource owner employeeId for Employee/Custodian self-service checks */
  ownerEmployeeId?: number | null;
  /** Optional resource owner userId */
  ownerUserId?: number | null;
}

export interface AuthzDecision {
  allowed: boolean;
  reason: string;
  matchedScope?: 'GLOBAL' | 'COMPANY' | 'SITE' | 'DELEGATION' | 'SELF';
  delegationId?: number | null;
}
