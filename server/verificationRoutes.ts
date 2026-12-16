// The routes live in ./verificationRoutes/ (one file per group, registered in the original order; audit A-14).
import { Express, Request, Response } from 'express';
import { registerVerificationPart1 } from './verificationRoutes/01-assets-import-preview.ts';
import { registerVerificationPart2 } from './verificationRoutes/02-verification-execute.ts';
import { registerVerificationPart3 } from './verificationRoutes/03-verification-self-confirm.ts';

export function setupVerificationRoutes(app: Express) {
  registerVerificationPart1(app);
  registerVerificationPart2(app);
  registerVerificationPart3(app);
}
