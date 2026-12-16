// The routes live in ./masterDataRoutes/ (one file per group, registered in the original order; audit A-14).
import { Express, Request, Response } from 'express';
import { registerMasterDataPart1 } from './masterDataRoutes/01-master-employees.ts';
import { registerMasterDataPart2 } from './masterDataRoutes/02-master-sites.ts';
import { registerMasterDataPart3 } from './masterDataRoutes/03-master-vendors.ts';
import { registerMasterDataPart4 } from './masterDataRoutes/04-master-companies.ts';

export function registerMasterDataRoutes(app: Express) {
  registerMasterDataPart1(app);
  registerMasterDataPart2(app);
  registerMasterDataPart3(app);
  registerMasterDataPart4(app);
}
