// Shared helpers for registerEnterpriseMasterDataRoutes (moved unchanged from enterpriseMasterDataRoutes.ts; audit A-14).

/**
 * AssetPlus Enterprise Edition — Wave 6A Enterprise Master Data Routes
 *
 * Exposes normalized CRUD, dependency-aware deactivation, restore, bulk CSV import/export,
 * financial period lifecycle, and safe legacy reference normalization + exception reports.
 *
 * Security:
 *  - Every route is registered in `server/rbac/routeAuthorizationRegistry.ts` (deny-by-default).
 *  - Strict tenant isolation via `resolveTenantCompanyId`, `assertTenantAccess`, and site ownership checks.
 *  - 100% parameterized SQL compatible with both SQLite and Microsoft SQL Server.
 */

import { Express, Request, Response } from 'express';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../../authHelpers.ts';
import { getActiveDb } from '../../database/providerRegistry.ts';
import { SqlParam } from '../../database/types.ts';
import { assertSiteBelongsToCompany } from '../../rbac/authorizationEngine.ts';
import {
  assertEffectiveDateOrder,
  assertNoHierarchyCycle,
  checkMasterDependencies,
  escapeCsvField,
  generateFinancialPeriodsForFy,
  normalizeCode,
  normalizeOptionalDate,
  normalizeRequiredText,
  parseCsvLines,
  recordMasterAudit,
  runLegacyMasterReferenceMigration,
} from '../../services/enterpriseMasterDataService.ts';
import { assertReferenceInCompany, assertVendorInScope } from '../../security/referenceIntegrity.ts';

export function isUniqueConstraintError(err: any): boolean {
  const msg = String(err?.message || '');
  return (
    msg.includes('UNIQUE constraint failed') ||
    msg.includes('Cannot insert duplicate key') ||
    msg.includes('Violation of UNIQUE KEY')
  );
}
