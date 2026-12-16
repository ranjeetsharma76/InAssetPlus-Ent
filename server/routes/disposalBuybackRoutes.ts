// The routes live in ./disposalBuybackRoutes/ (one file per group, registered in the original order; audit A-14).
import { Express, Request, Response } from 'express';
import { registerDisposalBuybackPart1 } from './disposalBuybackRoutes/01-disposals.ts';
import { registerDisposalBuybackPart2 } from './disposalBuybackRoutes/02-assets-maintenance.ts';

export function registerDisposalBuybackRoutes(app: Express) {
  registerDisposalBuybackPart1(app);
  registerDisposalBuybackPart2(app);
}
