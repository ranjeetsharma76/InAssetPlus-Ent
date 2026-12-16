/**
 * AssetPlus Enterprise RBAC — Centralized Route Authorization Registry & Middleware (Wave 2B)
 *
 * DENY-BY-DEFAULT architecture:
 *  - Every `/api/*` endpoint is explicitly registered here with its required
 *    permission(s), HTTP method(s), and scope rules.
 *  - Unregistered protected routes are AUTOMATICALLY DENIED with HTTP 403
 *    (`RBAC_ROUTE_UNREGISTERED`) so no endpoint can silently bypass RBAC.
 *  - Evaluates requested `company_id` (query, body, header `X-AssetPlus-Company-Id`)
 *    and `site_id` against the user's authoritative `UserAuthorizationContext`,
 *    validates that `site_id` belongs to `company_id` when both are provided,
 *    and records denied access attempts in `rbac_audit_events`.
 */

import { NextFunction, Request, Response } from 'express';
import { AuthenticatedUser, HttpError, attachRoutePermissionContext } from '../authHelpers.ts';
import { getServerEditionProfile, isApiPathAllowedInEdition } from '../../shared/editionProfile.ts';
import { getActiveDb } from '../database/providerRegistry.ts';
import {
  assertSiteBelongsToCompany,
  evaluatePermission,
  recordRbacAuditEvent,
} from './authorizationEngine.ts';

export type RouteAccessMode = 'PUBLIC' | 'AUTHENTICATED_ONLY' | 'RBAC';

export interface RouteAuthorizationRule {
  id: string;
  methods: Array<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | '*'>;
  pattern: RegExp;
  pathDisplay: string;
  module: string;
  mode: RouteAccessMode;
  /** Required permission(s): caller must satisfy AT LEAST ONE in the requested scope */
  anyOfPermissions?: string[];
  /** True when route operates on company-wide data (site-only assignments denied) */
  requiresCompanyWide?: boolean;
  /** True when list/filter/reference endpoints permit site-scoped users within their company */
  allowSiteScopedWithinCompany?: boolean;
  /** Optional explicit company param location if in route params (e.g. '/master/companies/:id') */
  companyIdParamIndex?: number;
}

export const ROUTE_AUTHORIZATION_RULES: RouteAuthorizationRule[] = [
  // =========================================================================
  // PUBLIC & PROVISIONING / RECOVERY (Independent of ordinary RBAC roles!)
  // =========================================================================
  { id: 'pub-health', methods: ['GET'], pattern: /^\/health$/, pathDisplay: '/api/health', module: 'System', mode: 'PUBLIC' },
  { id: 'pub-auth-me', methods: ['GET'], pattern: /^\/auth\/me$/, pathDisplay: '/api/auth/me', module: 'Auth', mode: 'PUBLIC' },
  { id: 'pub-auth-login', methods: ['POST'], pattern: /^\/auth\/login$/, pathDisplay: '/api/auth/login', module: 'Auth', mode: 'PUBLIC' },
  { id: 'pub-auth-logout', methods: ['POST'], pattern: /^\/auth\/logout$/, pathDisplay: '/api/auth/logout', module: 'Auth', mode: 'PUBLIC' },
  { id: 'pub-auth-switch', methods: ['POST'], pattern: /^\/auth\/switch-user$/, pathDisplay: '/api/auth/switch-user', module: 'Auth', mode: 'PUBLIC' },
  { id: 'pub-auth-providers', methods: ['GET'], pattern: /^\/auth\/providers$/, pathDisplay: '/api/auth/providers', module: 'Auth', mode: 'PUBLIC' },
  { id: 'pub-auth-forgot-req', methods: ['POST'], pattern: /^\/auth\/forgot-password-request$/, pathDisplay: '/api/auth/forgot-password-request', module: 'Auth', mode: 'PUBLIC' },
  { id: 'pub-auth-iis', methods: ['POST'], pattern: /^\/auth\/iis\/login$/, pathDisplay: '/api/auth/iis/login', module: 'Auth', mode: 'PUBLIC' },
  { id: 'pub-auth-password-reset-redeem', methods: ['POST'], pattern: /^\/auth\/password-reset\/redeem$/, pathDisplay: '/api/auth/password-reset/redeem', module: 'Auth', mode: 'PUBLIC' },
  { id: 'pub-auth-mfa-challenge', methods: ['POST'], pattern: /^\/auth\/mfa\/challenge\/(verify|enroll\/start|enroll\/confirm)$/, pathDisplay: '/api/auth/mfa/challenge/*', module: 'Auth', mode: 'PUBLIC' },
  { id: 'pub-auth-emergency', methods: ['POST'], pattern: /^\/auth\/local\/emergency-login$/, pathDisplay: '/api/auth/local/emergency-login', module: 'Auth', mode: 'PUBLIC' },
  { id: 'pub-auth-oidc-start', methods: ['POST'], pattern: /^\/auth\/oidc\/(MICROSOFT_ENTRA_OIDC|ADFS_OIDC)\/start$/i, pathDisplay: '/api/auth/oidc/:providerId/start', module: 'Auth', mode: 'PUBLIC' },
  { id: 'pub-auth-oidc-cb', methods: ['GET'], pattern: /^\/auth\/oidc\/(MICROSOFT_ENTRA_OIDC|ADFS_OIDC)\/callback$/i, pathDisplay: '/api/auth/oidc/:providerId/callback', module: 'Auth', mode: 'PUBLIC' },
  { id: 'pub-auth-oidc-ex', methods: ['POST'], pattern: /^\/auth\/oidc\/exchange$/, pathDisplay: '/api/auth/oidc/exchange', module: 'Auth', mode: 'PUBLIC' },
  { id: 'pub-prov', methods: ['*'], pattern: /^\/provisioning(\/.*)?$/, pathDisplay: '/api/provisioning/*', module: 'Provisioning & Recovery', mode: 'PUBLIC' },
  { id: 'pub-appearance', methods: ['GET'], pattern: /^\/appearance\/public$/, pathDisplay: '/api/appearance/public', module: 'Appearance & Branding', mode: 'PUBLIC' },

  // =========================================================================
  // SELF-SERVICE AUTH, APPEARANCE & RBAC CONTEXT
  // =========================================================================
  { id: 'auth-mfa-self', methods: ['GET', 'POST'], pattern: /^\/auth\/mfa\/(status|setup\/start|setup\/confirm|recovery-codes|disable)$/, pathDisplay: '/api/auth/mfa/*', module: 'Auth', mode: 'AUTHENTICATED_ONLY' },
  { id: 'auth-change-pw', methods: ['POST'], pattern: /^\/auth\/change-password$/, pathDisplay: '/api/auth/change-password', module: 'Auth', mode: 'AUTHENTICATED_ONLY' },
  { id: 'rbac-my-ctx', methods: ['GET'], pattern: /^\/rbac\/my-context$/, pathDisplay: '/api/rbac/my-context', module: 'RBAC', mode: 'AUTHENTICATED_ONLY' },
  { id: 'user-prefs', methods: ['GET', 'POST', 'DELETE'], pattern: /^\/user\/preferences(\/[^/]+)?$/, pathDisplay: '/api/user/preferences', module: 'Employee Portal', mode: 'AUTHENTICATED_ONLY' },
  { id: 'appearance-effective', methods: ['GET'], pattern: /^\/appearance\/effective$/, pathDisplay: '/api/appearance/effective', module: 'Appearance & Branding', mode: 'AUTHENTICATED_ONLY' },
  { id: 'appearance-org-read', methods: ['GET'], pattern: /^\/admin\/appearance\/organization$/, pathDisplay: '/api/admin/appearance/organization', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.read', 'platform.settings.update'] },
  { id: 'appearance-org-upd', methods: ['PUT'], pattern: /^\/admin\/appearance\/organization$/, pathDisplay: '/api/admin/appearance/organization', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.update'] },
  { id: 'appearance-comp-read', methods: ['GET'], pattern: /^\/admin\/appearance\/company\/(\d+)$/, pathDisplay: '/api/admin/appearance/company/:companyId', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.companies.read', 'master.companies.update'], allowSiteScopedWithinCompany: true, companyIdParamIndex: 1 },
  { id: 'appearance-comp-upd', methods: ['PUT'], pattern: /^\/admin\/appearance\/company\/(\d+)$/, pathDisplay: '/api/admin/appearance/company/:companyId', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.companies.update'], requiresCompanyWide: true, companyIdParamIndex: 1 },

  // =========================================================================
  // ENTERPRISE RBAC MANAGEMENT & WORKFLOW DELEGATIONS (Wave 2C/2D/2E)
  // =========================================================================
  { id: 'rbac-perms', methods: ['GET'], pattern: /^\/rbac\/permissions$/, pathDisplay: '/api/rbac/permissions', module: 'Role & Access Governance', mode: 'RBAC', anyOfPermissions: ['roles.read'], allowSiteScopedWithinCompany: true },
  { id: 'rbac-roles-list', methods: ['GET'], pattern: /^\/rbac\/roles(\/\d+)?$/, pathDisplay: '/api/rbac/roles', module: 'Role & Access Governance', mode: 'RBAC', anyOfPermissions: ['roles.read'], allowSiteScopedWithinCompany: true },
  { id: 'rbac-roles-create', methods: ['POST'], pattern: /^\/rbac\/roles(\/\d+\/clone)?$/, pathDisplay: '/api/rbac/roles', module: 'Role & Access Governance', mode: 'RBAC', anyOfPermissions: ['roles.create'] },
  { id: 'rbac-roles-update', methods: ['PUT'], pattern: /^\/rbac\/roles\/\d+$/, pathDisplay: '/api/rbac/roles/:id', module: 'Role & Access Governance', mode: 'RBAC', anyOfPermissions: ['roles.update'] },
  { id: 'rbac-roles-delete', methods: ['DELETE'], pattern: /^\/rbac\/roles\/\d+$/, pathDisplay: '/api/rbac/roles/:id', module: 'Role & Access Governance', mode: 'RBAC', anyOfPermissions: ['roles.delete'] },
  { id: 'rbac-user-assign-read', methods: ['GET'], pattern: /^\/rbac\/users\/\d+\/assignments$/, pathDisplay: '/api/rbac/users/:userId/assignments', module: 'Role & Access Governance', mode: 'RBAC', anyOfPermissions: ['roles.read', 'users.read', 'roles.review'], allowSiteScopedWithinCompany: true },
  { id: 'rbac-assign-create', methods: ['POST'], pattern: /^\/rbac\/assignments$/, pathDisplay: '/api/rbac/assignments', module: 'Role & Access Governance', mode: 'RBAC', anyOfPermissions: ['roles.assign'], allowSiteScopedWithinCompany: true },
  { id: 'rbac-assign-revoke', methods: ['POST'], pattern: /^\/rbac\/assignments\/\d+\/revoke$/, pathDisplay: '/api/rbac/assignments/:id/revoke', module: 'Role & Access Governance', mode: 'RBAC', anyOfPermissions: ['roles.revoke'], allowSiteScopedWithinCompany: true },
  { id: 'rbac-review', methods: ['GET'], pattern: /^\/rbac\/access-review$/, pathDisplay: '/api/rbac/access-review', module: 'Role & Access Governance', mode: 'RBAC', anyOfPermissions: ['roles.review'], allowSiteScopedWithinCompany: true },
  { id: 'rbac-audit', methods: ['GET'], pattern: /^\/rbac\/audit-events$/, pathDisplay: '/api/rbac/audit-events', module: 'Audit Logs', mode: 'RBAC', anyOfPermissions: ['audit.logs.read', 'roles.review'], allowSiteScopedWithinCompany: true },
  { id: 'rbac-wf-del-read', methods: ['GET'], pattern: /^\/rbac\/workflow-delegations$/, pathDisplay: '/api/rbac/workflow-delegations', module: 'Workflow Governance', mode: 'RBAC', anyOfPermissions: ['workflow.delegations.manage', 'roles.review'], allowSiteScopedWithinCompany: true },
  { id: 'rbac-wf-del-write', methods: ['POST'], pattern: /^\/rbac\/workflow-delegations(\/\d+\/revoke)?$/, pathDisplay: '/api/rbac/workflow-delegations', module: 'Workflow Governance', mode: 'RBAC', anyOfPermissions: ['workflow.delegations.manage'], allowSiteScopedWithinCompany: true },

  // =========================================================================
  // USERS MANAGEMENT
  // =========================================================================
  { id: 'users-read', methods: ['GET'], pattern: /^\/master\/users$/, pathDisplay: '/api/master/users', module: 'User Management', mode: 'RBAC', anyOfPermissions: ['users.read'], allowSiteScopedWithinCompany: true },
  { id: 'users-create', methods: ['POST'], pattern: /^\/master\/users$/, pathDisplay: '/api/master/users', module: 'User Management', mode: 'RBAC', anyOfPermissions: ['users.create'] },
  { id: 'users-update', methods: ['PUT'], pattern: /^\/master\/users\/\d+$/, pathDisplay: '/api/master/users/:id', module: 'User Management', mode: 'RBAC', anyOfPermissions: ['users.update', 'users.deactivate', 'users.password.reset'] },
  { id: 'users-password-reset-code', methods: ['POST'], pattern: /^\/master\/users\/\d+\/password-reset-code$/, pathDisplay: '/api/master/users/:id/password-reset-code', module: 'User Management', mode: 'RBAC', anyOfPermissions: ['users.password.reset'] },
  { id: 'users-mfa-reset', methods: ['POST'], pattern: /^\/master\/users\/\d+\/mfa\/reset$/, pathDisplay: '/api/master/users/:id/mfa/reset', module: 'User Management', mode: 'RBAC', anyOfPermissions: ['users.unlock'], allowSiteScopedWithinCompany: true },
  { id: 'users-unlock', methods: ['POST'], pattern: /^\/master\/users\/\d+\/unlock$/, pathDisplay: '/api/master/users/:id/unlock', module: 'User Management', mode: 'RBAC', anyOfPermissions: ['users.unlock'], allowSiteScopedWithinCompany: true },

  // =========================================================================
  // MASTER DATA (Companies, Sites, Employees, Categories, Vendors, Reference)
  // =========================================================================
  { id: 'master-comp-read', methods: ['GET'], pattern: /^\/master\/companies$/, pathDisplay: '/api/master/companies', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.companies.read'], allowSiteScopedWithinCompany: true },
  { id: 'master-comp-deps', methods: ['GET'], pattern: /^\/master\/companies\/(\d+)\/dependencies$/, pathDisplay: '/api/master/companies/:id/dependencies', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.companies.read'], allowSiteScopedWithinCompany: true, companyIdParamIndex: 1 },
  { id: 'master-comp-export', methods: ['GET'], pattern: /^\/master\/companies\/export(\.xlsx|\.csv)?$/, pathDisplay: '/api/master/companies/export', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.companies.export'], requiresCompanyWide: true },
  { id: 'master-comp-import', methods: ['POST'], pattern: /^\/master\/companies\/import-csv$/, pathDisplay: '/api/master/companies/import-csv', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.companies.import'] },
  { id: 'master-comp-create', methods: ['POST'], pattern: /^\/master\/companies$/, pathDisplay: '/api/master/companies', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.companies.create'] },
  { id: 'master-comp-update', methods: ['PUT'], pattern: /^\/master\/companies\/(\d+)$/, pathDisplay: '/api/master/companies/:id', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.companies.update'], requiresCompanyWide: true, companyIdParamIndex: 1 },
  { id: 'master-comp-delete', methods: ['DELETE', 'POST'], pattern: /^\/master\/companies\/(\d+)(\/restore)?$/, pathDisplay: '/api/master/companies/:id', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.companies.delete'], companyIdParamIndex: 1 },

  { id: 'master-sites-read', methods: ['GET'], pattern: /^\/master\/sites(\/\d+\/dependencies)?$/, pathDisplay: '/api/master/sites', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.sites.read'], allowSiteScopedWithinCompany: true },
  { id: 'master-sites-export', methods: ['GET'], pattern: /^\/master\/sites\/export(\.xlsx|\.csv)?$/, pathDisplay: '/api/master/sites/export', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.sites.export'], allowSiteScopedWithinCompany: true },
  { id: 'master-sites-import', methods: ['POST'], pattern: /^\/master\/sites\/import-csv$/, pathDisplay: '/api/master/sites/import-csv', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.sites.import'], requiresCompanyWide: true },
  { id: 'master-sites-create', methods: ['POST'], pattern: /^\/master\/sites$/, pathDisplay: '/api/master/sites', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.sites.create'], requiresCompanyWide: true },
  { id: 'master-sites-update', methods: ['PUT'], pattern: /^\/master\/sites\/\d+$/, pathDisplay: '/api/master/sites/:id', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.sites.update'], allowSiteScopedWithinCompany: true },
  { id: 'master-sites-delete', methods: ['DELETE', 'POST'], pattern: /^\/master\/sites\/\d+(\/restore)?$/, pathDisplay: '/api/master/sites/:id', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.sites.delete'], requiresCompanyWide: true },

  { id: 'master-emp-read', methods: ['GET'], pattern: /^\/master\/employees(\/\d+\/dependencies|\/template\.csv)?$/, pathDisplay: '/api/master/employees', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.employees.read'], allowSiteScopedWithinCompany: true },
  { id: 'master-emp-export', methods: ['GET'], pattern: /^\/master\/employees\/export(\.xlsx|\.csv)?$/, pathDisplay: '/api/master/employees/export', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.employees.export'], requiresCompanyWide: true },
  { id: 'master-emp-import', methods: ['POST'], pattern: /^\/master\/employees\/import-csv$/, pathDisplay: '/api/master/employees/import-csv', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.employees.import'], requiresCompanyWide: true },
  { id: 'master-emp-create', methods: ['POST'], pattern: /^\/master\/employees$/, pathDisplay: '/api/master/employees', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.employees.create'], requiresCompanyWide: true },
  { id: 'master-emp-update', methods: ['PUT'], pattern: /^\/master\/employees\/\d+$/, pathDisplay: '/api/master/employees/:id', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.employees.update'], requiresCompanyWide: true },
  { id: 'master-emp-delete', methods: ['DELETE', 'POST'], pattern: /^\/master\/employees\/\d+(\/restore)?$/, pathDisplay: '/api/master/employees/:id', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.employees.delete'], requiresCompanyWide: true },

  { id: 'master-cat-read', methods: ['GET'], pattern: /^\/master\/categories(\/\d+\/dependencies|\/export(\.xlsx|\.csv)?)?$/, pathDisplay: '/api/master/categories', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.categories.read', 'master.categories.manage'], allowSiteScopedWithinCompany: true },
  { id: 'master-cat-manage', methods: ['POST', 'PUT', 'DELETE'], pattern: /^\/master\/categories(\/import-csv|\/\d+(\/restore)?)?$/, pathDisplay: '/api/master/categories', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.categories.manage'], requiresCompanyWide: true },

  { id: 'master-vnd-read', methods: ['GET'], pattern: /^\/master\/vendors(\/\d+\/dependencies|\/export(\.xlsx|\.csv)?)?$/, pathDisplay: '/api/master/vendors', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.vendors.read', 'master.vendors.manage'], allowSiteScopedWithinCompany: true },
  { id: 'master-vnd-manage', methods: ['POST', 'PUT', 'DELETE'], pattern: /^\/master\/vendors(\/import-csv|\/\d+(\/restore)?)?$/, pathDisplay: '/api/master/vendors', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.vendors.manage'], requiresCompanyWide: true },

  { id: 'master-ref-read', methods: ['GET'], pattern: /^\/master\/(departments|classes|currencies|category-class-mappings|custom-fields)$/, pathDisplay: '/api/master/{reference}', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.reference.read'], allowSiteScopedWithinCompany: true },
  { id: 'master-dept-manage', methods: ['POST', 'PUT', 'DELETE'], pattern: /^\/master\/departments(\/\d+)?$/, pathDisplay: '/api/master/departments', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.companies.update', 'master.sites.update', 'master.categories.manage'], requiresCompanyWide: true },
  { id: 'master-class-manage', methods: ['POST', 'PUT', 'DELETE'], pattern: /^\/master\/classes(\/\d+)?$/, pathDisplay: '/api/master/classes', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.categories.manage'], requiresCompanyWide: true },
  // Wave 6A: Enterprise Master Data Governance
  { id: 'master-ent-read', methods: ['GET'], pattern: /^\/master\/enterprise\/(locations(\/\d+\/dependencies)?|cost-centers|profit-centers|manufacturers|brands|models|uom|classifications|gl-accounts|gl-mappings|class-accounting-profiles|financial-calendars|financial-periods|tax-rate-rules|legacy-migration\/exceptions)$/, pathDisplay: '/api/master/enterprise/*', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.reference.read', 'master.sites.read', 'financial.books.read'], allowSiteScopedWithinCompany: true },
  { id: 'master-ent-export', methods: ['GET'], pattern: /^\/master\/enterprise\/[^/]+\/export\.csv$/, pathDisplay: '/api/master/enterprise/:entity/export.csv', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.sites.export', 'master.companies.export', 'master.categories.manage'], requiresCompanyWide: true },
  { id: 'master-ent-import', methods: ['POST'], pattern: /^\/master\/enterprise\/[^/]+\/import-csv$/, pathDisplay: '/api/master/enterprise/:entity/import-csv', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.sites.import', 'master.companies.import', 'master.categories.manage'], requiresCompanyWide: true },
  { id: 'master-ent-manage', methods: ['POST', 'PUT', 'DELETE'], pattern: /^\/master\/enterprise\/(locations(\/\d+(\/restore)?)?|cost-centers(\/\d+)?|profit-centers(\/\d+)?|manufacturers|brands|models|uom|classifications|gl-accounts(\/\d+)?|gl-mappings|class-accounting-profiles|financial-calendars|financial-periods\/generate|tax-blocks|tax-rate-rules|legacy-migration\/run)$/, pathDisplay: '/api/master/enterprise/*', module: 'Master Data', mode: 'RBAC', anyOfPermissions: ['master.companies.update', 'master.sites.create', 'master.categories.manage', 'financial.books.update'], requiresCompanyWide: true },
  { id: 'master-ent-period-close', methods: ['POST'], pattern: /^\/master\/enterprise\/financial-periods\/\d+\/close$/, pathDisplay: '/api/master/enterprise/financial-periods/:id/close', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.close.approve', 'financial.close.create'], requiresCompanyWide: true },
  { id: 'master-ent-period-reopen', methods: ['POST'], pattern: /^\/master\/enterprise\/financial-periods\/\d+\/reopen$/, pathDisplay: '/api/master/enterprise/financial-periods/:id/reopen', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.close.reopen'], requiresCompanyWide: true },

  // =========================================================================
  // FIXED ASSETS & CATALOG
  // =========================================================================
  { id: 'assets-export', methods: ['GET'], pattern: /^\/assets\/(export(\.xlsx|\.csv)?|template\.(csv|xlsx))$/, pathDisplay: '/api/assets/export', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.export', 'assets.import'], allowSiteScopedWithinCompany: true },
  { id: 'assets-import', methods: ['POST'], pattern: /^\/assets\/(import-csv|import-preview)$/, pathDisplay: '/api/assets/import', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.import'], requiresCompanyWide: true },
  { id: 'assets-import-batches', methods: ['GET'], pattern: /^\/assets\/import-batches(\/\d+(\/exceptions\.csv)?)?$/, pathDisplay: '/api/assets/import-batches', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.import', 'assets.read'], requiresCompanyWide: true },
  { id: 'assets-list', methods: ['GET'], pattern: /^\/assets$/, pathDisplay: '/api/assets', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.read', 'assets.self.read'], allowSiteScopedWithinCompany: true },
  { id: 'assets-create', methods: ['POST'], pattern: /^\/assets$/, pathDisplay: '/api/assets', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.create'], allowSiteScopedWithinCompany: true },
  { id: 'assets-detail', methods: ['GET'], pattern: /^\/assets\/\d+(\/(amc-renewals|qr|card|verifications))?$/, pathDisplay: '/api/assets/:id', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.read', 'assets.self.read'], allowSiteScopedWithinCompany: true },
  { id: 'assets-update', methods: ['PUT'], pattern: /^\/assets\/\d+$/, pathDisplay: '/api/assets/:id', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.update'], allowSiteScopedWithinCompany: true },
  { id: 'assets-custody', methods: ['POST'], pattern: /^\/assets\/\d+\/custody$/, pathDisplay: '/api/assets/:id/custody', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.custody.manage'], allowSiteScopedWithinCompany: true },
  { id: 'assets-movement', methods: ['POST'], pattern: /^\/assets\/\d+\/movement$/, pathDisplay: '/api/assets/:id/movement', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.transfer.create', 'assets.transfer.approve'], allowSiteScopedWithinCompany: true },
  { id: 'assets-maint', methods: ['POST'], pattern: /^\/assets\/\d+\/maintenance$/, pathDisplay: '/api/assets/:id/maintenance', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.maintenance.create'], allowSiteScopedWithinCompany: true },
  { id: 'assets-amc', methods: ['POST'], pattern: /^\/assets\/\d+\/amc-renewal$/, pathDisplay: '/api/assets/:id/amc-renewal', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.amc.manage'], allowSiteScopedWithinCompany: true },
  // Wave 6C: Controlled Asset Transfers, Custody Chain, Split/Merge/Components & Maker-Checker Retirement
  { id: 'lifecycle-transfers-read', methods: ['GET'], pattern: /^\/lifecycle\/transfers$/, pathDisplay: '/api/lifecycle/transfers', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.read', 'assets.transfer.create', 'assets.transfer.approve'], allowSiteScopedWithinCompany: true },
  { id: 'lifecycle-transfers-create', methods: ['POST'], pattern: /^\/lifecycle\/transfers$/, pathDisplay: '/api/lifecycle/transfers', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.transfer.create'], allowSiteScopedWithinCompany: true },
  { id: 'lifecycle-transfers-review', methods: ['POST'], pattern: /^\/lifecycle\/transfers\/\d+\/review$/, pathDisplay: '/api/lifecycle/transfers/:id/review', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.transfer.approve'], allowSiteScopedWithinCompany: true },
  { id: 'lifecycle-transfers-exec', methods: ['POST'], pattern: /^\/lifecycle\/transfers\/\d+\/(dispatch|receive)$/, pathDisplay: '/api/lifecycle/transfers/:id/{dispatch|receive}', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.transfer.create', 'assets.transfer.approve'], allowSiteScopedWithinCompany: true },
  { id: 'lifecycle-custody-read', methods: ['GET'], pattern: /^\/lifecycle\/custody-chain$/, pathDisplay: '/api/lifecycle/custody-chain', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.read', 'assets.self.read', 'assets.custody.manage'], allowSiteScopedWithinCompany: true },
  { id: 'lifecycle-custody-ack', methods: ['POST'], pattern: /^\/lifecycle\/custody\/\d+\/acknowledge$/, pathDisplay: '/api/lifecycle/custody/:eventId/acknowledge', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.custody.manage', 'assets.self.read'], allowSiteScopedWithinCompany: true },
  { id: 'lifecycle-restructures-read', methods: ['GET'], pattern: /^\/lifecycle\/(restructures|quantity-movements\/\d+)$/, pathDisplay: '/api/lifecycle/restructures', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.read', 'financial.profiles.read'], allowSiteScopedWithinCompany: true },
  { id: 'lifecycle-restructures-exec', methods: ['POST'], pattern: /^\/lifecycle\/(split-quantity|split-value|merge|components)$/, pathDisplay: '/api/lifecycle/{split|merge|components}', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.update', 'financial.adjustments.create'], requiresCompanyWide: true },
  { id: 'lifecycle-retirements-read', methods: ['GET'], pattern: /^\/lifecycle\/retirements$/, pathDisplay: '/api/lifecycle/retirements', module: 'Disposal & Buyback', mode: 'RBAC', anyOfPermissions: ['disposal.read', 'buyback.read', 'assets.read'], requiresCompanyWide: true },
  { id: 'lifecycle-retirements-create', methods: ['POST'], pattern: /^\/lifecycle\/retirements$/, pathDisplay: '/api/lifecycle/retirements', module: 'Disposal & Buyback', mode: 'RBAC', anyOfPermissions: ['disposal.create', 'disposal.execute', 'buyback.execute'], requiresCompanyWide: true },
  { id: 'lifecycle-retirements-review', methods: ['POST'], pattern: /^\/lifecycle\/retirements\/\d+\/review$/, pathDisplay: '/api/lifecycle/retirements/:id/review', module: 'Disposal & Buyback', mode: 'RBAC', anyOfPermissions: ['disposal.execute', 'financial.close.approve'], requiresCompanyWide: true },

  { id: 'catalog-export', methods: ['GET'], pattern: /^\/catalog\/export(\.xlsx|\.csv)?$/, pathDisplay: '/api/catalog/export', module: 'Asset Catalog', mode: 'RBAC', anyOfPermissions: ['catalog.export'], requiresCompanyWide: true },
  { id: 'catalog-read', methods: ['GET'], pattern: /^\/catalog$/, pathDisplay: '/api/catalog', module: 'Asset Catalog', mode: 'RBAC', anyOfPermissions: ['catalog.read'], allowSiteScopedWithinCompany: true },
  { id: 'catalog-create', methods: ['POST'], pattern: /^\/catalog$/, pathDisplay: '/api/catalog', module: 'Asset Catalog', mode: 'RBAC', anyOfPermissions: ['catalog.create'], requiresCompanyWide: true },
  { id: 'catalog-update', methods: ['PUT'], pattern: /^\/catalog\/\d+$/, pathDisplay: '/api/catalog/:id', module: 'Asset Catalog', mode: 'RBAC', anyOfPermissions: ['catalog.update'], requiresCompanyWide: true },
  { id: 'catalog-delete', methods: ['DELETE'], pattern: /^\/catalog\/\d+$/, pathDisplay: '/api/catalog/:id', module: 'Asset Catalog', mode: 'RBAC', anyOfPermissions: ['catalog.delete'], requiresCompanyWide: true },

  // =========================================================================
  // FINANCIAL MANAGEMENT (Multi-Book, Profiles, Tax, Close, Adjustments)
  // =========================================================================
  { id: 'fin-books-read', methods: ['GET'], pattern: /^\/financial-books$/, pathDisplay: '/api/financial-books', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.books.read'], requiresCompanyWide: true },
  { id: 'fin-books-create', methods: ['POST'], pattern: /^\/financial-books$/, pathDisplay: '/api/financial-books', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.books.create'], requiresCompanyWide: true },
  { id: 'fin-books-update', methods: ['PUT'], pattern: /^\/financial-books\/\d+$/, pathDisplay: '/api/financial-books/:id', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.books.update'], requiresCompanyWide: true },
  { id: 'fin-books-primary', methods: ['POST'], pattern: /^\/financial-books\/\d+\/set-primary$/, pathDisplay: '/api/financial-books/:id/set-primary', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.books.set_primary'], requiresCompanyWide: true },
  { id: 'fin-books-delete', methods: ['DELETE'], pattern: /^\/financial-books\/\d+$/, pathDisplay: '/api/financial-books/:id', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.books.delete'], requiresCompanyWide: true },

  { id: 'fin-profiles-read', methods: ['GET'], pattern: /^\/financials\/asset\/\d+\/(profiles|calculation)$/, pathDisplay: '/api/financials/asset/:id/{profiles|calculation}', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.profiles.read'], requiresCompanyWide: true },
  { id: 'fin-profiles-create', methods: ['POST'], pattern: /^\/financials\/asset\/\d+\/profile$/, pathDisplay: '/api/financials/asset/:id/profile', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.profiles.create'], requiresCompanyWide: true },
  { id: 'fin-profiles-revise', methods: ['PUT'], pattern: /^\/financials\/asset\/\d+\/profile$/, pathDisplay: '/api/financials/asset/:id/profile', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.profiles.revise'], requiresCompanyWide: true },
  { id: 'fin-batches-read', methods: ['GET'], pattern: /^\/financials\/posting-batches$/, pathDisplay: '/api/financials/posting-batches', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.posting_batches.read'], requiresCompanyWide: true },
  { id: 'fin-depr-summary', methods: ['GET'], pattern: /^\/financials\/depreciation-summary$/, pathDisplay: '/api/financials/depreciation-summary', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.depreciation.read', 'assets.read'], allowSiteScopedWithinCompany: true },
  { id: 'fin-tax-read', methods: ['GET'], pattern: /^\/financials\/tax-(blocks|depreciation)$/, pathDisplay: '/api/financials/tax-{blocks|depreciation}', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.tax.read'], requiresCompanyWide: true },
  { id: 'fin-recon-read', methods: ['GET'], pattern: /^\/financials\/reconciliation-test$/, pathDisplay: '/api/financials/reconciliation-test', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.reconciliation.read'], requiresCompanyWide: true },
  { id: 'fin-export', methods: ['GET'], pattern: /^\/financials\/export-(register|schedule|statutory-pack)(\.xlsx|\.csv)?$/, pathDisplay: '/api/financials/export-{register|schedule|statutory-pack}', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.reports.export'], requiresCompanyWide: true },

  { id: 'closes-read', methods: ['GET'], pattern: /^\/closes(\/\d+)?$/, pathDisplay: '/api/closes', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.close.read'], requiresCompanyWide: true },
  { id: 'closes-create', methods: ['POST'], pattern: /^\/closes$/, pathDisplay: '/api/closes', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.close.create'], requiresCompanyWide: true },
  { id: 'closes-submit', methods: ['POST'], pattern: /^\/closes\/\d+\/submit$/, pathDisplay: '/api/closes/:id/submit', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.close.submit'], requiresCompanyWide: true },
  { id: 'closes-approve', methods: ['POST'], pattern: /^\/closes\/\d+\/approve$/, pathDisplay: '/api/closes/:id/approve', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.close.approve'], requiresCompanyWide: true },
  { id: 'closes-reopen', methods: ['POST'], pattern: /^\/closes\/\d+\/reopen$/, pathDisplay: '/api/closes/:id/reopen', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.close.reopen'], requiresCompanyWide: true },
  { id: 'closes-adj', methods: ['POST'], pattern: /^\/closes\/\d+\/adjustments$/, pathDisplay: '/api/closes/:id/adjustments', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.adjustments.create'], requiresCompanyWide: true },
  // Wave 6B: Enterprise Opening Balances, Income Tax WDV Ledger, CWIP, Transactions & Reports
  { id: 'fin-ent-ob-read', methods: ['GET'], pattern: /^\/financials\/enterprise\/opening-balances$/, pathDisplay: '/api/financials/enterprise/opening-balances', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.profiles.read'], requiresCompanyWide: true },
  { id: 'fin-ent-ob-create', methods: ['POST'], pattern: /^\/financials\/enterprise\/opening-balances$/, pathDisplay: '/api/financials/enterprise/opening-balances', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.profiles.create', 'financial.profiles.revise'], requiresCompanyWide: true },
  { id: 'fin-ent-ob-approve', methods: ['POST'], pattern: /^\/financials\/enterprise\/opening-balances\/\d+\/approve$/, pathDisplay: '/api/financials/enterprise/opening-balances/:profileId/approve', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.close.approve', 'financial.profiles.revise'], requiresCompanyWide: true },
  { id: 'fin-ent-tax-read', methods: ['GET'], pattern: /^\/financials\/enterprise\/tax-block-ledger$/, pathDisplay: '/api/financials/enterprise/tax-block-ledger', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.tax.read'], requiresCompanyWide: true },
  { id: 'fin-ent-tax-write', methods: ['POST'], pattern: /^\/financials\/enterprise\/tax-block-ledger(\/\d+\/approve)?$/, pathDisplay: '/api/financials/enterprise/tax-block-ledger', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.tax.read', 'financial.close.approve'], requiresCompanyWide: true },
  { id: 'fin-ent-cwip-read', methods: ['GET'], pattern: /^\/financials\/enterprise\/cwip$/, pathDisplay: '/api/financials/enterprise/cwip', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.profiles.read', 'financial.depreciation.read'], requiresCompanyWide: true },
  { id: 'fin-ent-cwip-manage', methods: ['POST'], pattern: /^\/financials\/enterprise\/cwip(\/\d+\/(costs|capitalize|suspension))?$/, pathDisplay: '/api/financials/enterprise/cwip', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.profiles.create', 'financial.adjustments.create'], requiresCompanyWide: true },
  { id: 'fin-ent-tx-read', methods: ['GET'], pattern: /^\/financials\/enterprise\/transactions$/, pathDisplay: '/api/financials/enterprise/transactions', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.posting_batches.read', 'financial.reconciliation.read'], requiresCompanyWide: true },
  { id: 'fin-ent-tx-post', methods: ['POST'], pattern: /^\/financials\/enterprise\/transactions$/, pathDisplay: '/api/financials/enterprise/transactions', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.adjustments.create', 'financial.close.approve'], requiresCompanyWide: true },
  { id: 'fin-ent-reports', methods: ['GET'], pattern: /^\/financials\/enterprise\/reports\/(register|movement-schedule|cwip-reconciliation|gl-reconciliation|cost-center-analysis)$/, pathDisplay: '/api/financials/enterprise/reports/*', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.reconciliation.read', 'financial.depreciation.read', 'financial.reports.export'], allowSiteScopedWithinCompany: true },
  { id: 'fin-ent-reconcile-integrity', methods: ['GET'], pattern: /^\/financials\/enterprise\/reconciliation\/integrity$/, pathDisplay: '/api/financials/enterprise/reconciliation/integrity', module: 'Financial Management', mode: 'RBAC', anyOfPermissions: ['financial.reconciliation.read', 'financial.close.read'], requiresCompanyWide: true },

  // =========================================================================
  // DISPOSALS, BUYBACK & EMPLOYEE CLEARANCE
  // =========================================================================
  { id: 'disp-export', methods: ['GET'], pattern: /^\/disposals\/export(\.xlsx|\.csv)?$/, pathDisplay: '/api/disposals/export', module: 'Disposal & Buyback', mode: 'RBAC', anyOfPermissions: ['disposal.export'], requiresCompanyWide: true },
  { id: 'disp-preview', methods: ['GET'], pattern: /^\/disposals\/preview\/\d+$/, pathDisplay: '/api/disposals/preview/:assetId', module: 'Disposal & Buyback', mode: 'RBAC', anyOfPermissions: ['disposal.preview', 'disposal.read'], requiresCompanyWide: true },
  { id: 'disp-read', methods: ['GET'], pattern: /^\/disposals(\/\d+\/book-entries)?$/, pathDisplay: '/api/disposals', module: 'Disposal & Buyback', mode: 'RBAC', anyOfPermissions: ['disposal.read'], requiresCompanyWide: true },
  { id: 'disp-execute', methods: ['POST'], pattern: /^\/disposals$/, pathDisplay: '/api/disposals', module: 'Disposal & Buyback', mode: 'RBAC', anyOfPermissions: ['disposal.execute', 'disposal.create'], requiresCompanyWide: true },

  { id: 'buyback-read', methods: ['GET'], pattern: /^\/buyback\/(eligible-assets|evaluate\/\d+|history)$/, pathDisplay: '/api/buyback/*', module: 'Disposal & Buyback', mode: 'RBAC', anyOfPermissions: ['buyback.read'], requiresCompanyWide: true },
  { id: 'buyback-exec', methods: ['POST'], pattern: /^\/buyback\/retire$/, pathDisplay: '/api/buyback/retire', module: 'Disposal & Buyback', mode: 'RBAC', anyOfPermissions: ['buyback.execute'], requiresCompanyWide: true },
  { id: 'buyback-pol-read', methods: ['GET'], pattern: /^\/buyback\/policies$/, pathDisplay: '/api/buyback/policies', module: 'Disposal & Buyback', mode: 'RBAC', anyOfPermissions: ['buyback.policies.read'], requiresCompanyWide: true },
  { id: 'buyback-pol-manage', methods: ['POST'], pattern: /^\/buyback\/policies$/, pathDisplay: '/api/buyback/policies', module: 'Disposal & Buyback', mode: 'RBAC', anyOfPermissions: ['buyback.policies.manage'], requiresCompanyWide: true },

  { id: 'emp-alloc', methods: ['GET'], pattern: /^\/employees\/\d+\/allocated-assets$/, pathDisplay: '/api/employees/:id/allocated-assets', module: 'Fixed Asset Management', mode: 'RBAC', anyOfPermissions: ['assets.read', 'assets.self.read'], allowSiteScopedWithinCompany: true },
  { id: 'emp-clearance', methods: ['GET'], pattern: /^\/employees\/\d+\/clearance-sheet\/export(\.xlsx|\.csv)?$/, pathDisplay: '/api/employees/:id/clearance-sheet/export', module: 'Reports & Exports', mode: 'RBAC', anyOfPermissions: ['reports.operational.export', 'portal.my_assets.clearance_export'], allowSiteScopedWithinCompany: true },

  // =========================================================================
  // ITAM
  // =========================================================================
  { id: 'itam-hw-read', methods: ['GET'], pattern: /^\/itam\/hardware$/, pathDisplay: '/api/itam/hardware', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.hardware.read'], allowSiteScopedWithinCompany: true },
  { id: 'itam-yoy-procurement', methods: ['GET'], pattern: /^\/itam\/yoy-procurement$/, pathDisplay: '/api/itam/yoy-procurement', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.hardware.read', 'budget.read', 'assets.read'], allowSiteScopedWithinCompany: true },
  { id: 'itam-hw-update', methods: ['PUT'], pattern: /^\/itam\/hardware\/\d+$/, pathDisplay: '/api/itam/hardware/:assetId', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.hardware.update'], allowSiteScopedWithinCompany: true },
  { id: 'itam-sw-read', methods: ['GET'], pattern: /^\/itam\/software$/, pathDisplay: '/api/itam/software', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.software.read'], requiresCompanyWide: true },
  { id: 'itam-sw-manage', methods: ['POST'], pattern: /^\/itam\/software$/, pathDisplay: '/api/itam/software', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.software.manage'], requiresCompanyWide: true },
  { id: 'itam-sw-alloc', methods: ['POST'], pattern: /^\/itam\/(software\/\d+\/allocate|allocations\/\d+\/reclaim)$/, pathDisplay: '/api/itam/software/allocate|reclaim', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.software.allocate'], requiresCompanyWide: true },
  { id: 'itam-wf-read', methods: ['GET'], pattern: /^\/itam\/workflows$/, pathDisplay: '/api/itam/workflows', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.workflows.read'], requiresCompanyWide: true },
  { id: 'itam-wf-create', methods: ['POST'], pattern: /^\/itam\/workflows$/, pathDisplay: '/api/itam/workflows', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.workflows.create'], requiresCompanyWide: true },
  { id: 'itam-wf-exec', methods: ['POST'], pattern: /^\/itam\/workflows\/\d+\/execute$/, pathDisplay: '/api/itam/workflows/:id/execute', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.workflows.execute'], requiresCompanyWide: true },
  { id: 'itam-inc-read', methods: ['GET'], pattern: /^\/itam\/incidents$/, pathDisplay: '/api/itam/incidents', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.incidents.read'], allowSiteScopedWithinCompany: true },
  { id: 'itam-inc-create', methods: ['POST'], pattern: /^\/itam\/incidents$/, pathDisplay: '/api/itam/incidents', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.incidents.create'], allowSiteScopedWithinCompany: true },
  { id: 'itam-inc-update', methods: ['PUT'], pattern: /^\/itam\/incidents\/\d+$/, pathDisplay: '/api/itam/incidents/:id', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.incidents.update'], allowSiteScopedWithinCompany: true },
  // Wave 6D: ITAM Discovery, CMDB Dependencies & SAM Compliance/Reclamation
  { id: 'itam-disc-read', methods: ['GET'], pattern: /^\/itam\/discovery\/runs$/, pathDisplay: '/api/itam/discovery/runs', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.hardware.read'], allowSiteScopedWithinCompany: true },
  { id: 'itam-disc-ingest', methods: ['POST'], pattern: /^\/itam\/discovery\/ingest$/, pathDisplay: '/api/itam/discovery/ingest', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.hardware.update'], requiresCompanyWide: true },
  { id: 'itam-cmdb-read', methods: ['GET'], pattern: /^\/itam\/cmdb\/relationships$/, pathDisplay: '/api/itam/cmdb/relationships', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.hardware.read'], allowSiteScopedWithinCompany: true },
  { id: 'itam-cmdb-write', methods: ['POST', 'DELETE'], pattern: /^\/itam\/cmdb\/relationships(\/\d+)?$/, pathDisplay: '/api/itam/cmdb/relationships', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.hardware.update'], requiresCompanyWide: true },
  { id: 'itam-sam-read', methods: ['GET'], pattern: /^\/itam\/sam\/(compliance|policies)$/, pathDisplay: '/api/itam/sam/{compliance|policies}', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.software.read'], requiresCompanyWide: true },
  { id: 'itam-sam-policies-write', methods: ['POST'], pattern: /^\/itam\/sam\/policies$/, pathDisplay: '/api/itam/sam/policies', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.software.manage'], requiresCompanyWide: true },
  { id: 'itam-sam-reclaim', methods: ['POST'], pattern: /^\/itam\/sam\/(reclamation-scan|reclaim-batch)$/, pathDisplay: '/api/itam/sam/{reclamation-scan|reclaim-batch}', module: 'ITAM', mode: 'RBAC', anyOfPermissions: ['itam.software.allocate', 'itam.software.manage'], requiresCompanyWide: true },

  // =========================================================================
  // EAM
  // =========================================================================
  { id: 'eam-assets-read', methods: ['GET'], pattern: /^\/eam\/assets$/, pathDisplay: '/api/eam/assets', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.assets.read'], allowSiteScopedWithinCompany: true },
  { id: 'eam-assets-create', methods: ['POST'], pattern: /^\/eam\/assets$/, pathDisplay: '/api/eam/assets', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.assets.create'], allowSiteScopedWithinCompany: true },
  { id: 'eam-assets-update', methods: ['PUT'], pattern: /^\/eam\/assets\/\d+$/, pathDisplay: '/api/eam/assets/:assetId', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.assets.update'], allowSiteScopedWithinCompany: true },
  { id: 'eam-meters-read', methods: ['GET'], pattern: /^\/eam\/meters$/, pathDisplay: '/api/eam/meters', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.meters.read'], allowSiteScopedWithinCompany: true },
  { id: 'eam-meters-create', methods: ['POST'], pattern: /^\/eam\/meters$/, pathDisplay: '/api/eam/meters', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.meters.create'], allowSiteScopedWithinCompany: true },
  { id: 'eam-spares-read', methods: ['GET'], pattern: /^\/eam\/spare-parts(\/movements)?$/, pathDisplay: '/api/eam/spare-parts', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.spare_parts.read'], allowSiteScopedWithinCompany: true },
  { id: 'eam-spares-manage', methods: ['POST'], pattern: /^\/eam\/spare-parts(\/\d+\/restock)?$/, pathDisplay: '/api/eam/spare-parts', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.spare_parts.manage'], allowSiteScopedWithinCompany: true },
  { id: 'eam-wo-read', methods: ['GET'], pattern: /^\/eam\/work-orders(\/\d+\/tasks)?$/, pathDisplay: '/api/eam/work-orders', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.work_orders.read'], allowSiteScopedWithinCompany: true },
  { id: 'eam-wo-create', methods: ['POST'], pattern: /^\/eam\/work-orders$/, pathDisplay: '/api/eam/work-orders', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.work_orders.create'], allowSiteScopedWithinCompany: true },
  { id: 'eam-wo-update', methods: ['PUT', 'POST'], pattern: /^\/eam\/work-orders\/\d+(\/(consume-part|return-part|tasks(\/\d+)?))?$/, pathDisplay: '/api/eam/work-orders/:id', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.work_orders.update', 'eam.work_orders.approve', 'eam.work_orders.close'], allowSiteScopedWithinCompany: true },
  { id: 'eam-rma-read', methods: ['GET'], pattern: /^\/eam\/rma-recalls$/, pathDisplay: '/api/eam/rma-recalls', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.rma.read'], allowSiteScopedWithinCompany: true },
  { id: 'eam-rma-manage', methods: ['POST', 'PUT'], pattern: /^\/eam\/rma-recalls(\/\d+|\/campaign)?$/, pathDisplay: '/api/eam/rma-recalls', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.rma.manage'], allowSiteScopedWithinCompany: true },
  // Wave 6E: EAM PM Schedules & Equipment Reliability Analytics
  { id: 'eam-pm-read', methods: ['GET'], pattern: /^\/eam\/pm-schedules$/, pathDisplay: '/api/eam/pm-schedules', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.meters.read', 'eam.work_orders.read'], allowSiteScopedWithinCompany: true },
  { id: 'eam-pm-write', methods: ['POST'], pattern: /^\/eam\/pm-schedules(\/generate-due)?$/, pathDisplay: '/api/eam/pm-schedules', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.work_orders.create', 'eam.meters.create'], allowSiteScopedWithinCompany: true },
  { id: 'eam-reliability-read', methods: ['GET'], pattern: /^\/eam\/reliability-metrics$/, pathDisplay: '/api/eam/reliability-metrics', module: 'EAM', mode: 'RBAC', anyOfPermissions: ['eam.work_orders.read', 'eam.assets.read'], allowSiteScopedWithinCompany: true },

  // =========================================================================
  // PLATFORM SHARED (Executive Rollup, Stockrooms, Contracts, Procurement)
  // =========================================================================
  { id: 'plat-rollup', methods: ['GET'], pattern: /^\/platform\/executive-rollup$/, pathDisplay: '/api/platform/executive-rollup', module: 'Reports & Exports', mode: 'RBAC', anyOfPermissions: ['reports.executive.read', 'assets.read', 'financial.depreciation.read'], allowSiteScopedWithinCompany: true },
  { id: 'plat-stock-read', methods: ['GET'], pattern: /^\/platform\/stockrooms$/, pathDisplay: '/api/platform/stockrooms', module: 'Contracts & AMCs', mode: 'RBAC', anyOfPermissions: ['stockrooms.read'], allowSiteScopedWithinCompany: true },
  { id: 'plat-stock-manage', methods: ['POST', 'PUT'], pattern: /^\/platform\/stockrooms(\/\d+)?$/, pathDisplay: '/api/platform/stockrooms', module: 'Contracts & AMCs', mode: 'RBAC', anyOfPermissions: ['stockrooms.manage'], allowSiteScopedWithinCompany: true },
  { id: 'plat-contract-read', methods: ['GET'], pattern: /^\/platform\/contracts(\/alerts|\/sla-logs|\/\d+\/details)?$/, pathDisplay: '/api/platform/contracts', module: 'Contracts & AMCs', mode: 'RBAC', anyOfPermissions: ['contracts.read'], requiresCompanyWide: true },
  { id: 'plat-contract-create', methods: ['POST'], pattern: /^\/platform\/contracts$/, pathDisplay: '/api/platform/contracts', module: 'Contracts & AMCs', mode: 'RBAC', anyOfPermissions: ['contracts.create'], requiresCompanyWide: true },
  { id: 'plat-contract-update', methods: ['PUT', 'POST'], pattern: /^\/platform\/contracts\/\d+(\/(assets|sla-logs))?$/, pathDisplay: '/api/platform/contracts/:id', module: 'Contracts & AMCs', mode: 'RBAC', anyOfPermissions: ['contracts.update'], requiresCompanyWide: true },
  { id: 'plat-contract-renew', methods: ['POST'], pattern: /^\/platform\/contracts\/\d+\/renew$/, pathDisplay: '/api/platform/contracts/:id/renew', module: 'Contracts & AMCs', mode: 'RBAC', anyOfPermissions: ['contracts.renew'], requiresCompanyWide: true },
  { id: 'plat-proc-read', methods: ['GET'], pattern: /^\/platform\/procurement(\/receipts)?$/, pathDisplay: '/api/platform/procurement', module: 'Procurement', mode: 'RBAC', anyOfPermissions: ['procurement.read'], requiresCompanyWide: true },
  { id: 'plat-proc-create', methods: ['POST'], pattern: /^\/platform\/procurement$/, pathDisplay: '/api/platform/procurement', module: 'Procurement', mode: 'RBAC', anyOfPermissions: ['procurement.create'], requiresCompanyWide: true },
  { id: 'plat-proc-trans', methods: ['POST'], pattern: /^\/platform\/procurement\/\d+\/transition$/, pathDisplay: '/api/platform/procurement/:id/transition', module: 'Procurement', mode: 'RBAC', anyOfPermissions: ['procurement.review', 'procurement.approve', 'procurement.reject', 'procurement.execute', 'procurement.cancel'], requiresCompanyWide: true },
  // Wave 6F: Procurement GRN Receipts, 3-Way Match Variance Override, Capitalization & Warranty Claims
  { id: 'plat-proc-receipt-create', methods: ['POST'], pattern: /^\/platform\/procurement\/\d+\/receipts$/, pathDisplay: '/api/platform/procurement/:id/receipts', module: 'Procurement', mode: 'RBAC', anyOfPermissions: ['procurement.execute'], requiresCompanyWide: true },
  { id: 'plat-proc-receipt-override', methods: ['POST'], pattern: /^\/platform\/procurement\/receipts\/\d+\/override-variance$/, pathDisplay: '/api/platform/procurement/receipts/:receiptId/override-variance', module: 'Procurement', mode: 'RBAC', anyOfPermissions: ['procurement.approve'], requiresCompanyWide: true },
  { id: 'plat-proc-receipt-cap', methods: ['POST'], pattern: /^\/platform\/procurement\/receipts\/\d+\/capitalize$/, pathDisplay: '/api/platform/procurement/receipts/:receiptId/capitalize', module: 'Procurement', mode: 'RBAC', anyOfPermissions: ['procurement.execute', 'assets.create'], requiresCompanyWide: true },
  { id: 'plat-warranty-read', methods: ['GET'], pattern: /^\/platform\/warranties\/(summary|claims)$/, pathDisplay: '/api/platform/warranties/*', module: 'Contracts & AMCs', mode: 'RBAC', anyOfPermissions: ['contracts.read', 'assets.read'], requiresCompanyWide: true },
  { id: 'plat-warranty-manage', methods: ['POST', 'PUT'], pattern: /^\/platform\/warranties\/claims(\/\d+)?$/, pathDisplay: '/api/platform/warranties/claims', module: 'Contracts & AMCs', mode: 'RBAC', anyOfPermissions: ['contracts.update', 'assets.amc.manage'], requiresCompanyWide: true },

  // =========================================================================
  // BUDGETING (incl. Wave 6G CAPEX Planning, Commitments & Revisions)
  // =========================================================================
  { id: 'budget-read', methods: ['GET'], pattern: /^\/budget\/(forecast|targets|items|capex-plans|control-summary|multi-year-rollup|commitments|revisions)$/, pathDisplay: '/api/budget/*', module: 'Budgeting', mode: 'RBAC', anyOfPermissions: ['budget.read'], requiresCompanyWide: true },
  { id: 'budget-targets', methods: ['POST'], pattern: /^\/budget\/(targets(\/\d+\/lock)?|revisions)$/, pathDisplay: '/api/budget/{targets|revisions}', module: 'Budgeting', mode: 'RBAC', anyOfPermissions: ['budget.targets.manage'], requiresCompanyWide: true },
  { id: 'budget-items-create', methods: ['POST'], pattern: /^\/budget\/(items|capex-plans)$/, pathDisplay: '/api/budget/{items|capex-plans}', module: 'Budgeting', mode: 'RBAC', anyOfPermissions: ['budget.items.create'], requiresCompanyWide: true },
  { id: 'budget-capex-submit', methods: ['POST'], pattern: /^\/budget\/capex-plans\/\d+\/submit$/, pathDisplay: '/api/budget/capex-plans/:id/submit', module: 'Budgeting', mode: 'RBAC', anyOfPermissions: ['budget.items.update', 'budget.items.create'], requiresCompanyWide: true },
  { id: 'budget-capex-review', methods: ['POST'], pattern: /^\/budget\/capex-plans\/\d+\/review$/, pathDisplay: '/api/budget/capex-plans/:id/review', module: 'Budgeting', mode: 'RBAC', anyOfPermissions: ['budget.targets.manage'], requiresCompanyWide: true },
  { id: 'budget-items-update', methods: ['PUT'], pattern: /^\/budget\/items\/\d+$/, pathDisplay: '/api/budget/items/:id', module: 'Budgeting', mode: 'RBAC', anyOfPermissions: ['budget.items.update'], requiresCompanyWide: true },
  { id: 'budget-items-delete', methods: ['DELETE'], pattern: /^\/budget\/items\/\d+$/, pathDisplay: '/api/budget/items/:id', module: 'Budgeting', mode: 'RBAC', anyOfPermissions: ['budget.items.delete'], requiresCompanyWide: true },

  // =========================================================================
  // PHYSICAL VERIFICATION & EMPLOYEE SELF-SERVICE PORTAL
  // =========================================================================
  { id: 'ver-pol-read', methods: ['GET'], pattern: /^\/verification\/policies$/, pathDisplay: '/api/verification/policies', module: 'Physical Verification', mode: 'RBAC', anyOfPermissions: ['verification.policies.read'], requiresCompanyWide: true },
  { id: 'ver-pol-manage', methods: ['POST'], pattern: /^\/verification\/policies$/, pathDisplay: '/api/verification/policies', module: 'Physical Verification', mode: 'RBAC', anyOfPermissions: ['verification.policies.manage'], requiresCompanyWide: true },
  { id: 'ver-camp-read', methods: ['GET'], pattern: /^\/verification\/campaigns(\/\d+\/assets)?$/, pathDisplay: '/api/verification/campaigns', module: 'Physical Verification', mode: 'RBAC', anyOfPermissions: ['verification.campaigns.read'], allowSiteScopedWithinCompany: true },
  { id: 'ver-camp-create', methods: ['POST'], pattern: /^\/verification\/campaigns$/, pathDisplay: '/api/verification/campaigns', module: 'Physical Verification', mode: 'RBAC', anyOfPermissions: ['verification.campaigns.create'], requiresCompanyWide: true },
  { id: 'ver-camp-status', methods: ['POST'], pattern: /^\/verification\/campaigns\/\d+\/(status|signoff)$/, pathDisplay: '/api/verification/campaigns/:id/{status|signoff}', module: 'Physical Verification', mode: 'RBAC', anyOfPermissions: ['verification.campaigns.manage', 'verification.campaigns.close'], requiresCompanyWide: true },
  { id: 'ver-exec', methods: ['POST'], pattern: /^\/verification\/(execute|found-assets|campaigns\/\d+\/batch-scan)$/, pathDisplay: '/api/verification/{execute|found-assets|batch-scan}', module: 'Physical Verification', mode: 'RBAC', anyOfPermissions: ['verification.execute'], allowSiteScopedWithinCompany: true },
  { id: 'ver-disc-read', methods: ['GET'], pattern: /^\/verification\/(discrepancies|found-assets|caro-materiality)$/, pathDisplay: '/api/verification/{discrepancies|found-assets|caro-materiality}', module: 'Physical Verification', mode: 'RBAC', anyOfPermissions: ['verification.discrepancies.read'], allowSiteScopedWithinCompany: true },
  { id: 'ver-disc-resolve', methods: ['PUT'], pattern: /^\/verification\/(discrepancies|found-assets)\/\d+\/resolve$/, pathDisplay: '/api/verification/{discrepancies|found-assets}/:id/resolve', module: 'Physical Verification', mode: 'RBAC', anyOfPermissions: ['verification.discrepancies.resolve'], requiresCompanyWide: true },
  { id: 'ver-my-assets', methods: ['GET'], pattern: /^\/verification\/my-assets$/, pathDisplay: '/api/verification/my-assets', module: 'Employee Portal', mode: 'RBAC', anyOfPermissions: ['portal.my_assets.read', 'verification.self.confirm'], allowSiteScopedWithinCompany: true },
  { id: 'ver-self-confirm', methods: ['POST'], pattern: /^\/verification\/self-confirm$/, pathDisplay: '/api/verification/self-confirm', module: 'Employee Portal', mode: 'RBAC', anyOfPermissions: ['verification.self.confirm'], allowSiteScopedWithinCompany: true },
  { id: 'portal-my-assets', methods: ['GET'], pattern: /^\/portal\/my-assets$/, pathDisplay: '/api/portal/my-assets', module: 'Employee Portal', mode: 'RBAC', anyOfPermissions: ['portal.my_assets.read'], allowSiteScopedWithinCompany: true },
  { id: 'portal-ack', methods: ['POST'], pattern: /^\/portal\/my-assets\/\d+\/acknowledge$/, pathDisplay: '/api/portal/my-assets/:assetId/acknowledge', module: 'Employee Portal', mode: 'RBAC', anyOfPermissions: ['portal.my_assets.acknowledge'], allowSiteScopedWithinCompany: true },
  { id: 'portal-clearance', methods: ['GET'], pattern: /^\/portal\/my-assets\/clearance\.csv$/, pathDisplay: '/api/portal/my-assets/clearance.csv', module: 'Employee Portal', mode: 'RBAC', anyOfPermissions: ['portal.my_assets.clearance_export'], allowSiteScopedWithinCompany: true },

  // =========================================================================
  // REPORTS, AUDIT PACK & SCHEDULED REPORTS
  // =========================================================================
  { id: 'rep-ver-export', methods: ['GET'], pattern: /^\/reports\/verification\/[^/]+\/export(\.xlsx|\.csv)?$/, pathDisplay: '/api/reports/verification/:type/export', module: 'Physical Verification', mode: 'RBAC', anyOfPermissions: ['verification.reports.export'], allowSiteScopedWithinCompany: true },
  { id: 'rep-ver-read', methods: ['GET'], pattern: /^\/reports\/verification\/[^/]+$/, pathDisplay: '/api/reports/verification/:type', module: 'Physical Verification', mode: 'RBAC', anyOfPermissions: ['verification.reports.read'], allowSiteScopedWithinCompany: true },
  { id: 'rep-signoff', methods: ['GET'], pattern: /^\/reports\/signoff\/(clearance\/\d+|verification-certificate)$/, pathDisplay: '/api/reports/signoff/*', module: 'Reports & Exports', mode: 'RBAC', anyOfPermissions: ['reports.signoff.read'], requiresCompanyWide: true },
  { id: 'rep-audit-read', methods: ['GET'], pattern: /^\/reports\/audit-pack\/(preview|manifest\.json)$/, pathDisplay: '/api/reports/audit-pack/preview', module: 'Reports & Exports', mode: 'RBAC', anyOfPermissions: ['reports.audit_pack.read'], requiresCompanyWide: true },
  { id: 'rep-audit-export', methods: ['GET'], pattern: /^\/reports\/audit-pack\/export\.xlsx$/, pathDisplay: '/api/reports/audit-pack/export.xlsx', module: 'Reports & Exports', mode: 'RBAC', anyOfPermissions: ['reports.audit_pack.export'], requiresCompanyWide: true },
  { id: 'rep-sched-read', methods: ['GET'], pattern: /^\/reports\/schedules(\/\d+\/(runs|download))?$/, pathDisplay: '/api/reports/schedules', module: 'Reports & Exports', mode: 'RBAC', anyOfPermissions: ['reports.schedules.read'], requiresCompanyWide: true },
  { id: 'rep-sched-manage', methods: ['POST', 'PUT', 'DELETE'], pattern: /^\/reports\/schedules(\/\d+)?$/, pathDisplay: '/api/reports/schedules', module: 'Reports & Exports', mode: 'RBAC', anyOfPermissions: ['reports.schedules.manage'], requiresCompanyWide: true },
  { id: 'rep-sched-run', methods: ['POST'], pattern: /^\/reports\/schedules\/\d+\/run$/, pathDisplay: '/api/reports/schedules/:id/run', module: 'Reports & Exports', mode: 'RBAC', anyOfPermissions: ['reports.schedules.run'], requiresCompanyWide: true },
  { id: 'rep-op-export', methods: ['GET'], pattern: /^\/reports\/export(\.xlsx|\.csv)?$/, pathDisplay: '/api/reports/export', module: 'Reports & Exports', mode: 'RBAC', anyOfPermissions: ['reports.operational.export'], allowSiteScopedWithinCompany: true },
  { id: 'rep-op-read', methods: ['GET'], pattern: /^\/reports\/(po|po\/items|age|location)$/, pathDisplay: '/api/reports/{po|age|location}', module: 'Reports & Exports', mode: 'RBAC', anyOfPermissions: ['reports.operational.read'], allowSiteScopedWithinCompany: true },

  // =========================================================================
  // DOCUMENTS & ALERTS
  // =========================================================================
  { id: 'docs-upload', methods: ['POST'], pattern: /^\/documents\/upload$/, pathDisplay: '/api/documents/upload', module: 'Documents & Attachments', mode: 'RBAC', anyOfPermissions: ['documents.upload'], allowSiteScopedWithinCompany: true },
  { id: 'docs-download', methods: ['GET'], pattern: /^\/documents\/\d+\/download$/, pathDisplay: '/api/documents/:id/download', module: 'Documents & Attachments', mode: 'RBAC', anyOfPermissions: ['documents.read', 'assets.self.read'], allowSiteScopedWithinCompany: true },
  { id: 'docs-delete', methods: ['DELETE'], pattern: /^\/documents\/\d+$/, pathDisplay: '/api/documents/:id', module: 'Documents & Attachments', mode: 'RBAC', anyOfPermissions: ['documents.delete'], requiresCompanyWide: true },

  { id: 'alerts-export', methods: ['GET'], pattern: /^\/alerts\/(unified\/export|export)(\.xlsx|\.csv)?$/, pathDisplay: '/api/alerts/export', module: 'Alerts & Reminders', mode: 'RBAC', anyOfPermissions: ['alerts.export'], allowSiteScopedWithinCompany: true },
  { id: 'alerts-action-centre', methods: ['GET'], pattern: /^\/alerts\/(action-centre|module-dashboards)$/, pathDisplay: '/api/alerts/action-centre', module: 'Alerts & Reminders', mode: 'RBAC', anyOfPermissions: ['alerts.read', 'assets.read', 'financial.close.read', 'disposal.read', 'procurement.read', 'verification.campaigns.read', 'eam.work_orders.read', 'itam.incidents.read', 'itam.software.read', 'users.read'], allowSiteScopedWithinCompany: true },
  { id: 'alerts-read', methods: ['GET'], pattern: /^\/alerts\/(unified|badge-summary|scheduler-status|maintenance-lifecycle|\d+\/audit)$/, pathDisplay: '/api/alerts/*', module: 'Alerts & Reminders', mode: 'RBAC', anyOfPermissions: ['alerts.read'], allowSiteScopedWithinCompany: true },
  { id: 'alerts-eval', methods: ['POST'], pattern: /^\/alerts\/evaluate$/, pathDisplay: '/api/alerts/evaluate', module: 'Alerts & Reminders', mode: 'RBAC', anyOfPermissions: ['alerts.evaluate'], requiresCompanyWide: true },
  { id: 'alerts-triage', methods: ['POST', 'PATCH'], pattern: /^\/alerts\/(\d+\/(notes|triage)|bulk-triage)$/, pathDisplay: '/api/alerts/triage', module: 'Alerts & Reminders', mode: 'RBAC', anyOfPermissions: ['alerts.triage'], allowSiteScopedWithinCompany: true },
  { id: 'alerts-snooze', methods: ['POST'], pattern: /^\/alerts\/(snooze|unsnooze)$/, pathDisplay: '/api/alerts/snooze', module: 'Alerts & Reminders', mode: 'RBAC', anyOfPermissions: ['alerts.snooze'], allowSiteScopedWithinCompany: true },

  // =========================================================================
  // BACKUPS, SECURITY, AUDIT LOGS, SESSIONS, SECRETS, DB MIGRATION, DEMO
  // =========================================================================
  { id: 'bkp-read', methods: ['GET'], pattern: /^\/admin\/(backups|backups\/attachment-consistency|backups\/recovery-status|backup-schedules|storage-health)$/, pathDisplay: '/api/admin/{backups|storage-health}', module: 'Backup Administration', mode: 'RBAC', anyOfPermissions: ['backups.read', 'platform.metrics.read', 'platform.settings.read'] },
  { id: 'bkp-preview', methods: ['GET'], pattern: /^\/admin\/backups\/\d+\/preview$/, pathDisplay: '/api/admin/backups/:id/preview', module: 'Backup Administration', mode: 'RBAC', anyOfPermissions: ['backups.read', 'backups.restore.execute'] },
  { id: 'bkp-create', methods: ['POST'], pattern: /^\/admin\/backups\/generate$/, pathDisplay: '/api/admin/backups/generate', module: 'Backup Administration', mode: 'RBAC', anyOfPermissions: ['backups.create'] },
  { id: 'bkp-export', methods: ['GET'], pattern: /^\/admin\/backups\/\d+\/download$/, pathDisplay: '/api/admin/backups/:id/download', module: 'Backup Administration', mode: 'RBAC', anyOfPermissions: ['backups.export'] },
  { id: 'bkp-verify', methods: ['POST'], pattern: /^\/admin\/backups\/\d+\/verify$/, pathDisplay: '/api/admin/backups/:id/verify', module: 'Backup Administration', mode: 'RBAC', anyOfPermissions: ['backups.verify'] },
  { id: 'bkp-delete', methods: ['DELETE'], pattern: /^\/admin\/backups\/\d+$/, pathDisplay: '/api/admin/backups/:id', module: 'Backup Administration', mode: 'RBAC', anyOfPermissions: ['backups.delete'] },
  { id: 'bkp-upload-stage', methods: ['POST', 'DELETE'], pattern: /^\/admin\/backups\/upload-stage(\/[a-zA-Z0-9_-]+)?$/, pathDisplay: '/api/admin/backups/upload-stage', module: 'Backup Administration', mode: 'RBAC', anyOfPermissions: ['backups.restore.execute'] },
  { id: 'bkp-restore', methods: ['POST'], pattern: /^\/admin\/backups\/(restore|restore-uploaded)$/, pathDisplay: '/api/admin/backups/{restore|restore-uploaded}', module: 'Backup Administration', mode: 'RBAC', anyOfPermissions: ['backups.restore.execute'] },
  { id: 'bkp-reconcile', methods: ['POST'], pattern: /^\/admin\/backups\/recovery-reconcile$/, pathDisplay: '/api/admin/backups/recovery-reconcile', module: 'Backup Administration', mode: 'RBAC', anyOfPermissions: ['backups.recovery.reconcile'] },
  { id: 'bkp-sched', methods: ['PUT', 'POST'], pattern: /^\/admin\/backup-schedules\/\d+(\/run-now)?$/, pathDisplay: '/api/admin/backup-schedules/:id', module: 'Backup Administration', mode: 'RBAC', anyOfPermissions: ['backups.schedules.manage'] },

  { id: 'sec-metrics', methods: ['GET'], pattern: /^\/admin\/security\/metrics$/, pathDisplay: '/api/admin/security/metrics', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.metrics.read'] },
  { id: 'sec-settings-read', methods: ['GET'], pattern: /^\/admin\/security\/settings$/, pathDisplay: '/api/admin/security/settings', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.read'] },
  { id: 'sec-settings-upd', methods: ['PUT'], pattern: /^\/admin\/security\/settings$/, pathDisplay: '/api/admin/security/settings', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.update'] },
  { id: 'sec-maint', methods: ['POST'], pattern: /^\/admin\/security\/maintenance-mode$/, pathDisplay: '/api/admin/security/maintenance-mode', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.maintenance.execute'] },

  { id: 'audit-read', methods: ['GET'], pattern: /^\/admin\/audit-logs$/, pathDisplay: '/api/admin/audit-logs', module: 'Audit Logs', mode: 'RBAC', anyOfPermissions: ['audit.logs.read'], allowSiteScopedWithinCompany: true },
  { id: 'audit-export', methods: ['GET'], pattern: /^\/admin\/audit-logs\/export\.csv$/, pathDisplay: '/api/admin/audit-logs/export.csv', module: 'Audit Logs', mode: 'RBAC', anyOfPermissions: ['audit.logs.export'], allowSiteScopedWithinCompany: true },
  { id: 'audit-verify', methods: ['POST'], pattern: /^\/admin\/audit-logs\/verify-ledger$/, pathDisplay: '/api/admin/audit-logs/verify-ledger', module: 'Audit Logs', mode: 'RBAC', anyOfPermissions: ['audit.ledger.verify'], requiresCompanyWide: true },

  { id: 'sess-read', methods: ['GET'], pattern: /^\/admin\/sessions$/, pathDisplay: '/api/admin/sessions', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.sessions.read'] },
  { id: 'sess-revoke', methods: ['POST'], pattern: /^\/admin\/sessions\/(\d+\/revoke|revoke-all-others)$/, pathDisplay: '/api/admin/sessions/revoke', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.sessions.revoke'] },

  { id: 'sec-vault-read', methods: ['GET'], pattern: /^\/admin\/secrets\/(status|entries|keys|audit)$/, pathDisplay: '/api/admin/secrets/*', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.secrets.read'] },
  { id: 'sec-vault-manage', methods: ['POST', 'DELETE'], pattern: /^\/admin\/secrets\/(entries(\/[^/]+)?|refresh-cache|self-test|backup\/validate)$/, pathDisplay: '/api/admin/secrets/entries', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.secrets.manage'] },
  { id: 'sec-vault-rotate', methods: ['POST'], pattern: /^\/admin\/secrets\/(rotate-dek|rotate-rmk|backup\/export|recovery\/restore|legacy\/migrate|legacy\/retire-keyfile)$/, pathDisplay: '/api/admin/secrets/rotate|recovery', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.secrets.rotate'] },

  { id: 'dbmig-read', methods: ['GET'], pattern: /^\/admin\/db-migration\/(status|ddl-preview|sources|audit|jobs(\/[^/]+)?|enterprise\/(pathways|audit|jobs(\/[^/]+)?))$/, pathDisplay: '/api/admin/db-migration/{status|ddl-preview|sources|audit|jobs|enterprise/*}', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.db_migration.read'] },
  { id: 'dbmig-report-read', methods: ['GET'], pattern: /^\/admin\/db-migration\/(jobs|enterprise\/jobs)\/[^/]+\/(report|reconciliation)$/, pathDisplay: '/api/admin/db-migration/[enterprise/]jobs/:jobId/{report|reconciliation}', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.db_migration.reconcile', 'platform.db_migration.read'] },
  { id: 'dbmig-configure', methods: ['POST', 'PUT', 'DELETE'], pattern: /^\/admin\/db-migration\/(connection(\/test)?|sqlite\/validate|jobs\/draft|jobs\/[^/]+\/configure|enterprise\/jobs)$/, pathDisplay: '/api/admin/db-migration/{connection|sqlite/validate|jobs/draft|enterprise/jobs}', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.db_migration.configure'] },
  { id: 'dbmig-assess', methods: ['POST'], pattern: /^\/admin\/db-migration\/(assess|jobs\/[^/]+\/(assess|dry-run)|enterprise\/(assess|jobs\/[^/]+\/(assess|dry-run)))$/, pathDisplay: '/api/admin/db-migration/[enterprise/]{assess|dry-run}', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.db_migration.assess'] },
  { id: 'dbmig-execute', methods: ['POST'], pattern: /^\/admin\/db-migration\/(jobs|jobs\/[^/]+\/(checkpoint|execute|resume)|enterprise\/jobs\/[^/]+\/(checkpoint|execute|resume))$/, pathDisplay: '/api/admin/db-migration/[enterprise/]jobs/{execute|checkpoint|resume}', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.db_migration.execute'] },
  { id: 'dbmig-reconcile', methods: ['POST'], pattern: /^\/admin\/db-migration\/(jobs|enterprise\/jobs)\/[^/]+\/reconcile$/, pathDisplay: '/api/admin/db-migration/[enterprise/]jobs/:jobId/reconcile', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.db_migration.reconcile'] },
  { id: 'dbmig-cancel', methods: ['POST'], pattern: /^\/admin\/db-migration\/(jobs|enterprise\/jobs)\/[^/]+\/cancel$/, pathDisplay: '/api/admin/db-migration/[enterprise/]jobs/:jobId/cancel', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.db_migration.cancel'] },
  { id: 'dbmig-cutover', methods: ['POST'], pattern: /^\/admin\/db-migration\/(cutover|rollback|recovery\/reconcile|jobs\/[^/]+\/(cutover|rollback|recover)|enterprise\/(rollback|cutover\/enable-writes|recovery\/resolve|jobs\/[^/]+\/cutover))$/, pathDisplay: '/api/admin/db-migration/[enterprise/]{cutover|rollback|recovery}', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.db_migration.cutover'] },

  { id: 'demo-manage', methods: ['GET', 'POST'], pattern: /^\/admin\/demo\/(status|seed|reset-password)$/, pathDisplay: '/api/admin/demo/*', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.demo.manage'] },

  // =========================================================================
  // WAVE 4 — ENTERPRISE AUTHENTICATION PROVIDERS & EXTERNAL IDENTITY MAPPING
  // =========================================================================
  { id: 'auth-prov-read', methods: ['GET'], pattern: /^\/admin\/auth\/providers$/, pathDisplay: '/api/admin/auth/providers', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.read', 'platform.settings.update'] },
  { id: 'auth-prov-update', methods: ['PUT'], pattern: /^\/admin\/auth\/providers\/(LOCAL_AUTH|IIS_WINDOWS_AUTH|MICROSOFT_ENTRA_OIDC|ADFS_OIDC)$/i, pathDisplay: '/api/admin/auth/providers/:providerId', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.update'] },
  { id: 'auth-prov-test', methods: ['POST'], pattern: /^\/admin\/auth\/providers\/(LOCAL_AUTH|IIS_WINDOWS_AUTH|MICROSOFT_ENTRA_OIDC|ADFS_OIDC)\/test$/i, pathDisplay: '/api/admin/auth/providers/:providerId/test', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.update'] },
  { id: 'auth-iis-probe', methods: ['POST'], pattern: /^\/admin\/auth\/providers\/IIS_WINDOWS_AUTH\/probe-headers$/i, pathDisplay: '/api/admin/auth/providers/IIS_WINDOWS_AUTH/probe-headers', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.update'] },
  { id: 'auth-emerg-admin', methods: ['POST'], pattern: /^\/admin\/auth\/emergency-admin\/\d+$/, pathDisplay: '/api/admin/auth/emergency-admin/:userId', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.update'] },
  { id: 'auth-ext-id-read', methods: ['GET'], pattern: /^\/admin\/auth\/identities$/, pathDisplay: '/api/admin/auth/identities', module: 'User Management', mode: 'RBAC', anyOfPermissions: ['users.read', 'platform.settings.read'], allowSiteScopedWithinCompany: true },
  { id: 'auth-ext-id-write', methods: ['POST'], pattern: /^\/admin\/auth\/(identities|identities\/\d+\/revoke)$/, pathDisplay: '/api/admin/auth/identities/*', module: 'User Management', mode: 'RBAC', anyOfPermissions: ['users.update', 'platform.settings.update'] },
  { id: 'auth-pending-id-read', methods: ['GET'], pattern: /^\/admin\/auth\/pending-identities$/, pathDisplay: '/api/admin/auth/pending-identities', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.read', 'platform.settings.update'] },
  { id: 'auth-pending-id-deny', methods: ['POST'], pattern: /^\/admin\/auth\/pending-identities\/\d+\/deny$/, pathDisplay: '/api/admin/auth/pending-identities/:id/deny', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.update'] },

  // =========================================================================
  // WAVE 6I — NOTIFICATIONS, WEBHOOK/ERP INTEGRATIONS & SCHEDULED AUTOMATION
  // =========================================================================
  { id: 'auto-health-read', methods: ['GET'], pattern: /^\/automation\/health$/, pathDisplay: '/api/automation/health', module: 'Alerts & Automation', mode: 'RBAC', anyOfPermissions: ['alerts.read', 'platform.settings.read'], allowSiteScopedWithinCompany: true },
  { id: 'auto-notif-inbox-read', methods: ['GET'], pattern: /^\/automation\/notifications$/, pathDisplay: '/api/automation/notifications', module: 'Alerts & Automation', mode: 'AUTHENTICATED_ONLY' },
  { id: 'auto-notif-inbox-ack', methods: ['POST'], pattern: /^\/automation\/notifications\/(read-all|\d+\/read)$/, pathDisplay: '/api/automation/notifications/{read-all|:id/read}', module: 'Alerts & Automation', mode: 'AUTHENTICATED_ONLY' },
  { id: 'auto-notif-rules-read', methods: ['GET'], pattern: /^\/automation\/notification-rules$/, pathDisplay: '/api/automation/notification-rules', module: 'Alerts & Automation', mode: 'RBAC', anyOfPermissions: ['alerts.read', 'platform.settings.read'], allowSiteScopedWithinCompany: true },
  { id: 'auto-notif-rules-write', methods: ['POST', 'PUT', 'DELETE'], pattern: /^\/automation\/notification-rules(\/\d+)?$/, pathDisplay: '/api/automation/notification-rules[/:id]', module: 'Alerts & Automation', mode: 'RBAC', anyOfPermissions: ['alerts.triage', 'platform.settings.update'] },
  { id: 'auto-endpoints-read', methods: ['GET'], pattern: /^\/automation\/endpoints$/, pathDisplay: '/api/automation/endpoints', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.read', 'alerts.read'] },
  { id: 'auto-endpoints-write', methods: ['POST', 'PUT', 'DELETE'], pattern: /^\/automation\/endpoints(\/\d+(\/(test|reset-circuit))?)?$/, pathDisplay: '/api/automation/endpoints[/:id][/{test|reset-circuit}]', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.update'] },
  { id: 'auto-outbox-read', methods: ['GET'], pattern: /^\/automation\/outbox(\/\d+\/attempts)?$/, pathDisplay: '/api/automation/outbox[/:id/attempts]', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.read', 'alerts.read'] },
  { id: 'auto-outbox-ops', methods: ['POST'], pattern: /^\/automation\/(outbox\/(dispatch|\d+\/replay)|events\/publish)$/, pathDisplay: '/api/automation/{outbox/dispatch|outbox/:id/replay|events/publish}', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.update', 'alerts.triage'] },
  { id: 'auto-jobs-read', methods: ['GET'], pattern: /^\/automation\/jobs(\/runs)?$/, pathDisplay: '/api/automation/jobs[/runs]', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.read', 'alerts.read'] },
  { id: 'auto-jobs-write', methods: ['POST', 'PUT'], pattern: /^\/automation\/jobs(\/\d+(\/run)?)?$/, pathDisplay: '/api/automation/jobs[/:id][/run]', module: 'Platform Administration', mode: 'RBAC', anyOfPermissions: ['platform.settings.update'] },
];

// Pre-compile case-insensitive regexes so Express case-insensitive routing can NEVER desync from RBAC registry matching
const COMPILED_ROUTE_RULES: Array<{ rule: RouteAuthorizationRule; ciPattern: RegExp }> =
  ROUTE_AUTHORIZATION_RULES.map((rule) => ({
    rule,
    ciPattern: new RegExp(
      rule.pattern.source,
      rule.pattern.flags.includes('i') ? rule.pattern.flags : `${rule.pattern.flags}i`
    ),
  }));

export function matchRouteAuthorizationRuleWithCaptures(
  method: string,
  apiSubPath: string
): { rule: RouteAuthorizationRule; match: RegExpExecArray } | null {
  const upperMethod = method.toUpperCase() as RouteAuthorizationRule['methods'][number];
  const normalizedPath = apiSubPath.length > 1 && apiSubPath.endsWith('/')
    ? apiSubPath.slice(0, -1)
    : apiSubPath;

  for (const entry of COMPILED_ROUTE_RULES) {
    if (!entry.rule.methods.includes('*') && !entry.rule.methods.includes(upperMethod)) {
      continue;
    }
    const m = entry.ciPattern.exec(normalizedPath);
    if (m) {
      return { rule: entry.rule, match: m };
    }
  }
  return null;
}

export function matchRouteAuthorizationRule(
  method: string,
  apiSubPath: string
): RouteAuthorizationRule | null {
  const found = matchRouteAuthorizationRuleWithCaptures(method, apiSubPath);
  return found ? found.rule : null;
}

function parsePositiveInt(val: any): number | null {
  if (val === undefined || val === null) return null;
  if (Array.isArray(val)) {
    // Reject conflicting multi-value query params like ?company_id=1&company_id=2
    const distinct = new Set<number>();
    for (const item of val) {
      const parsed = parsePositiveInt(item);
      if (parsed !== null) distinct.add(parsed);
    }
    if (distinct.size > 1) {
      throw new HttpError(
        400,
        'CONFLICTING_SCOPE_PARAMS: Multiple conflicting scope parameter values were provided in the same request.'
      );
    }
    return distinct.size === 1 ? Array.from(distinct)[0] : null;
  }
  const s = String(val).trim();
  if (!s || s.toUpperCase() === 'ALL' || s.toUpperCase() === 'NULL') return null;
  const n = Number(s);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Stage 1: Unified Request Scope Extractor & Validator.
 *  - Evaluates path param (`companyIdParamIndex`), query, body, and `X-AssetPlus-Company-Id` header.
 *  - Rejects conflicting `company_id` or `site_id` values across channels with HTTP 400 (`CONFLICTING_SCOPE_PARAMS`).
 *  - When `site_id` is supplied WITHOUT `company_id`, resolves authoritative `company_id` from `sites` table
 *    so site-only requests can NEVER bypass company/site authorization.
 *  - When both `company_id` and `site_id` are supplied, verifies `site_id` belongs to `company_id`.
 */
export async function extractAndValidateRequestScope(
  req: Request,
  options?: { pathCompanyId?: number | null }
): Promise<{ companyId: number | null; siteId: number | null }> {
  const companyCandidates = [
    options?.pathCompanyId !== undefined ? parsePositiveInt(options.pathCompanyId) : null,
    parsePositiveInt(req.query?.company_id),
    parsePositiveInt(req.body?.company_id),
    parsePositiveInt(req.headers['x-assetplus-company-id']),
    parsePositiveInt(req.headers['x-inasset-company-id']),
  ].filter((v): v is number => v !== null);

  const distinctCompanyIds = new Set<number>(companyCandidates);
  if (distinctCompanyIds.size > 1) {
    throw new HttpError(
      400,
      `CONFLICTING_SCOPE_PARAMS: Conflicting company_id values (${Array.from(distinctCompanyIds).join(', ')}) were supplied across path, query, body, and header.`
    );
  }

  const siteCandidates = [
    parsePositiveInt(req.query?.site_id),
    parsePositiveInt(req.body?.site_id),
  ].filter((v): v is number => v !== null);

  const distinctSiteIds = new Set<number>(siteCandidates);
  if (distinctSiteIds.size > 1) {
    throw new HttpError(
      400,
      `CONFLICTING_SCOPE_PARAMS: Conflicting site_id values (${Array.from(distinctSiteIds).join(', ')}) were supplied across query and body.`
    );
  }

  let resolvedCompanyId: number | null =
    distinctCompanyIds.size === 1 ? Array.from(distinctCompanyIds)[0] : null;
  const resolvedSiteId: number | null =
    distinctSiteIds.size === 1 ? Array.from(distinctSiteIds)[0] : null;

  if (resolvedSiteId !== null) {
    const db = getActiveDb();
    if (resolvedCompanyId !== null) {
      await assertSiteBelongsToCompany(db, resolvedCompanyId, resolvedSiteId);
    } else {
      // Site-only request: derive authoritative company_id directly from the site record
      const siteRow = await db.queryOne<{ id: number; company_id: number }>(
        'SELECT id, company_id FROM sites WHERE id = ?',
        [resolvedSiteId]
      );
      if (!siteRow) {
        throw new HttpError(404, `Site #${resolvedSiteId} does not exist.`);
      }
      resolvedCompanyId = Number(siteRow.company_id);
    }
  }

  (req as any).resolvedScope = { companyId: resolvedCompanyId, siteId: resolvedSiteId };
  return { companyId: resolvedCompanyId, siteId: resolvedSiteId };
}

/**
 * Centralized Deny-by-Default RBAC Enforcement Middleware (`app.use('/api', apiRbacGuard)`).
 */
export async function apiRbacGuard(req: Request, res: Response, next: NextFunction) {
  try {
    const matched = matchRouteAuthorizationRuleWithCaptures(req.method, req.path);

    if (!matched) {
      const user = req.user ?? null;
      if (user) {
        try {
          await recordRbacAuditEvent(getActiveDb(), {
            eventType: 'ROUTE_UNREGISTERED_DENIED',
            actorUserId: user.id,
            decision: 'DENY',
            reason: `Deny-by-default blocked unregistered API route ${req.method} /api${req.path}`,
            ipAddress: req.ip || null,
          });
        } catch {
          // Ignore audit failure on deny
        }
      }
      return res.status(403).json({
        error: `Forbidden: Endpoint ${req.method} /api${req.path} is not registered in the Enterprise RBAC authorization policy (deny-by-default).`,
        code: 'RBAC_ROUTE_UNREGISTERED',
      });
    }

    const { rule, match } = matched;

    const edition = getServerEditionProfile();
    const editionCheck = isApiPathAllowedInEdition(req.path, edition);
    if (!editionCheck.allowed) {
      return res.status(403).json({
        error: editionCheck.reason || `Feature disabled in ${edition.name}.`,
        code: 'EDITION_FEATURE_DISABLED',
        edition: edition.id,
        feature: editionCheck.feature,
      });
    }

    if (rule.mode === 'PUBLIC') {
      return next();
    }

    const user = req.user ?? null;
    if (!user) {
      return res.status(401).json({ error: 'Authentication required. Please log in to proceed.' });
    }

    if (rule.mode === 'AUTHENTICATED_ONLY') {
      return next();
    }

    // Extract path-parameterized companyId when declared by the route rule
    const pathCompanyId =
      rule.companyIdParamIndex !== undefined && match[rule.companyIdParamIndex]
        ? parsePositiveInt(match[rule.companyIdParamIndex])
        : null;

    let requestedCompanyId: number | null = null;
    let requestedSiteId: number | null = null;
    try {
      const scope = await extractAndValidateRequestScope(req, { pathCompanyId });
      requestedCompanyId = scope.companyId;
      requestedSiteId = scope.siteId;
    } catch (err: any) {
      const status = err?.status || 400;
      const msg = err?.message || 'Invalid or conflicting company/site scope parameters.';
      return res.status(status).json({
        error: msg,
        code: msg.includes('CONFLICTING_SCOPE_PARAMS') ? 'CONFLICTING_SCOPE_PARAMS' : 'INVALID_SCOPE_PARAMS',
      });
    }

    const requiredPerms = rule.anyOfPermissions || [];
    let allowedDecision = null;
    let lastReason = 'Forbidden: Insufficient permissions.';

    for (const permCode of requiredPerms) {
      const decision = evaluatePermission(
        user.authz,
        {
          permission: permCode,
          companyId: requestedCompanyId,
          siteId: requestedSiteId,
          requiresCompanyWide: Boolean(rule.requiresCompanyWide),
          allowSiteScopedWithinCompany: Boolean(rule.allowSiteScopedWithinCompany),
        },
        user
      );
      if (decision.allowed) {
        allowedDecision = decision;
        (req as any).rbacDecision = decision;
        (req as any).rbacMatchedRule = rule.id;
        (req as any).rbacMatchedPermission = permCode;
        break;
      }
      lastReason = decision.reason;
    }

    if (!allowedDecision) {
      try {
        await recordRbacAuditEvent(getActiveDb(), {
          eventType: 'API_ACCESS_DENIED',
          actorUserId: user.id,
          companyId: requestedCompanyId,
          siteId: requestedSiteId,
          permissionCode: requiredPerms.join('|'),
          decision: 'DENY',
          reason: `${req.method} /api${req.path}: ${lastReason}`,
          ipAddress: req.ip || null,
        });
      } catch {
        // Non-blocking audit
      }
      return res.status(403).json({
        error: lastReason,
        code: 'RBAC_FORBIDDEN',
        requiredPermissions: requiredPerms,
      });
    }

    // A-01: record-level checks in handlers re-evaluate these permissions in the record's own
    // company/site, so a permission held in one company cannot authorize records of another.
    attachRoutePermissionContext(user, {
      ruleId: rule.id,
      permissions: requiredPerms,
      requiresCompanyWide: Boolean(rule.requiresCompanyWide),
      allowSiteScopedWithinCompany: Boolean(rule.allowSiteScopedWithinCompany),
      isMutation: !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase()),
    });

    return next();
  } catch (err) {
    return next(err);
  }
}
