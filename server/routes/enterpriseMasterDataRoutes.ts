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

// The routes live in ./enterpriseMasterDataRoutes/ (one file per group, registered in the original order; audit A-14).
import { Express, Request, Response } from 'express';
import { registerEnterpriseMasterDataPart1 } from './enterpriseMasterDataRoutes/01-master-enterprise.ts';
import { registerEnterpriseMasterDataPart2 } from './enterpriseMasterDataRoutes/02-master-enterprise.ts';
import { registerEnterpriseMasterDataPart3 } from './enterpriseMasterDataRoutes/03-master-enterprise.ts';
import { registerEnterpriseMasterDataPart4 } from './enterpriseMasterDataRoutes/04-master-enterprise.ts';

export function registerEnterpriseMasterDataRoutes(app: Express) {
  registerEnterpriseMasterDataPart1(app);
  registerEnterpriseMasterDataPart2(app);
  registerEnterpriseMasterDataPart3(app);
  registerEnterpriseMasterDataPart4(app);
}
