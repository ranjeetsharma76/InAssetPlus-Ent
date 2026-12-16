// The routes live in ./financialRoutes/ (one file per group, registered in the original order; audit A-14).
import { Express, Request, Response } from 'express';
import { registerFinancialPart1 } from './financialRoutes/01-financial-books.ts';
import { registerFinancialPart2 } from './financialRoutes/02-financials-posting-batches.ts';
import { registerFinancialPart3 } from './financialRoutes/03-financials-depreciation-summary.ts';

export function registerFinancialRoutes(app: Express) {
  registerFinancialPart1(app);
  registerFinancialPart2(app);
  registerFinancialPart3(app);
}
