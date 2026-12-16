// The routes live in ./assetRoutes/ (one file per group, registered in the original order; audit A-14).
import { Express, Request, Response } from 'express';
import { registerAssetPart1 } from './assetRoutes/01-assets.ts';
import { registerAssetPart2 } from './assetRoutes/02-assets.ts';
import { registerAssetPart3 } from './assetRoutes/03-assets.ts';
import { registerAssetPart4 } from './assetRoutes/04-assets-custody.ts';

export function registerAssetRoutes(app: Express) {
  registerAssetPart1(app);
  registerAssetPart2(app);
  registerAssetPart3(app);
  registerAssetPart4(app);
}
