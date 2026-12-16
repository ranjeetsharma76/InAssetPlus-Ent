/**
 * AssetPlus Enterprise Edition — Wave 6B Enterprise Finance, Tax Ledger & Reporting Routes
 *
 * Exposes:
 *  - Authorized Opening Balances (submit + maker-checker approve)
 *  - Indian Income Tax Block WDV Ledger (Section 32 / Section 50 + statutory scope disclosure)
 *  - CWIP Projects (create, record costs, capitalize into fixed asset with balanced GL)
 *  - Controlled Financial Transactions (component, additional cap, impairment/reversal, policy-gated revaluation)
 *  - Single-Book Enterprise Financial Reports (register, movement schedule, CWIP reconciliation,
 *    GL reconciliation, cost-centre & site financial analysis)
 */

import { Express, Request, Response } from 'express';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../authHelpers.ts';
import { getActiveDb } from '../database/providerRegistry.ts';
import { SqlParam } from '../database/types.ts';
import {
  INDIAN_IT_ACT_STATUTORY_DISCLOSURE,
  approveOpeningBalance,
  approveTaxBlockLedger,
  assertSingleBookScope,
  buildAssetMovementSchedule,
  buildCostCenterSiteFinancialAnalysis,
  buildGlReconciliationReport,
  buildSingleBookFixedAssetRegister,
  formatScaled4,
  parseDecimalToScaled4,
  postControlledFinancialTransaction,
  postControlledFinancialTransactionInTx,
  reconcileFinancialIntegrity,
  recordOpeningBalance,
  upsertAndComputeTaxBlockLedger,
} from '../services/enterpriseFinanceTaxService.ts';
import { normalizeCode, normalizeRequiredText, recordMasterAudit } from '../services/enterpriseMasterDataService.ts';
import { assertReferenceInCompany, assertVendorInScope } from '../security/referenceIntegrity.ts';
import { queryListPage, readListPage } from '../utils/listPaging.ts';

export function registerEnterpriseFinanceTaxRoutes(app: Express): void {
  // =========================================================================
  // 1. AUTHORIZED OPENING BALANCES (LEGACY ASSET ONBOARDING)
  // =========================================================================
  app.get('/api/financials/enterprise/opening-balances', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = `
        SELECT afp.*, a.asset_number, a.name AS asset_name,
               fb.book_code, fb.book_name, fb.book_type,
               u.display_name AS approved_by_name
        FROM asset_financial_profiles afp
        JOIN assets a ON a.id = afp.asset_id
        JOIN financial_books fb ON fb.id = afp.financial_book_id
        LEFT JOIN users u ON u.id = afp.opening_balance_approved_by_user_id
        WHERE afp.opening_balance_status != 'NONE'
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND afp.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (req.query.financial_book_id) {
        sql += ' AND afp.financial_book_id = ?';
        params.push(Number(req.query.financial_book_id));
      }
      sql += ' ORDER BY afp.id DESC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch opening balances');
    }
  });

  app.post('/api/financials/enterprise/opening-balances', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const result = await recordOpeningBalance(db, {
        companyId,
        assetId: Number(req.body?.asset_id),
        financialBookId: Number(req.body?.financial_book_id),
        originalAcquisitionCost: req.body?.original_acquisition_cost,
        capitalizedCost: req.body?.capitalized_cost,
        openingAccumulatedDepreciation: req.body?.opening_accumulated_depreciation ?? '0.00',
        openingNetBookValue: req.body?.opening_net_book_value,
        residualValue: req.body?.residual_value ?? '0.00',
        openingBalanceEffectiveDate: String(req.body?.opening_balance_effective_date || ''),
        historicalCapitalizationDate: String(req.body?.historical_capitalization_date || ''),
        usefulLifeMonths: Number(req.body?.useful_life_months),
        remainingUsefulLifeMonths: Number(req.body?.remaining_useful_life_months),
        bookMethod: String(req.body?.book_method || 'SLM').toUpperCase() === 'WDV' ? 'WDV' : 'SLM',
        bookWdvRate: req.body?.book_wdv_rate !== undefined ? Number(req.body.book_wdv_rate) : null,
        isDepApplicable: req.body?.is_dep_applicable !== false,
        supportingDocRef: String(req.body?.supporting_doc_ref || ''),
        currencyCode: req.body?.currency_code,
        actorUserId: user.id,
      });
      res.status(201).json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to record opening balance');
    }
  });

  app.post('/api/financials/enterprise/opening-balances/:profileId/approve', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const profileId = Number(req.params.profileId);
      const row = await db.queryOne<any>('SELECT company_id FROM asset_financial_profiles WHERE id = ?', [profileId]);
      if (!row) throw new HttpError(404, 'Asset financial profile not found.');
      assertTenantAccess(user, row.company_id, 'asset financial profile');
      const result = await approveOpeningBalance(db, {
        companyId: Number(row.company_id),
        profileId,
        approverUserId: user.id,
        overrideMakerChecker: Boolean(req.body?.override_maker_checker),
      });
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to approve opening balance');
    }
  });

  // =========================================================================
  // 2. INDIAN INCOME TAX BLOCK WDV LEDGER (SECTION 32 & SECTION 50)
  // =========================================================================
  app.get('/api/financials/enterprise/tax-block-ledger', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = `
        SELECT l.*, b.block_code, b.block_name, b.statutory_section,
               c.code AS company_code, c.name AS company_name
        FROM income_tax_block_wdv_ledger l
        JOIN income_tax_blocks b ON b.id = l.tax_block_id
        JOIN companies c ON c.id = l.company_id
        WHERE 1=1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND l.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (req.query.fiscal_year) {
        sql += ' AND l.fiscal_year = ?';
        params.push(String(req.query.fiscal_year));
      }
      sql += ' ORDER BY l.company_id ASC, l.fiscal_year DESC, b.block_code ASC';
      const entries = await db.queryAll<any>(sql, params);
      res.json({
        entries,
        statutoryDisclosure: INDIAN_IT_ACT_STATUTORY_DISCLOSURE,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch Income Tax block WDV ledger');
    }
  });

  app.post('/api/financials/enterprise/tax-block-ledger', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const result = await upsertAndComputeTaxBlockLedger(db, {
        companyId,
        fiscalYear: String(req.body?.fiscal_year || ''),
        taxBlockId: Number(req.body?.tax_block_id),
        explicitOpeningWdv: req.body?.opening_wdv,
        additionsGte180Days: req.body?.additions_gte_180_days ?? '0.00',
        additionsLt180Days: req.body?.additions_lt_180_days ?? '0.00',
        disposalConsideration: req.body?.disposal_consideration ?? '0.00',
        authorizedAdjustments: req.body?.authorized_adjustments ?? '0.00',
        blockCeasedSec50: Boolean(req.body?.block_ceased_sec50),
        supportingDocRef: req.body?.supporting_doc_ref ?? null,
        notes: req.body?.notes ?? null,
        actorUserId: user.id,
      });
      res.status(201).json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to compute Income Tax block WDV ledger');
    }
  });

  app.post('/api/financials/enterprise/tax-block-ledger/:id/approve', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const ledgerId = Number(req.params.id);
      const row = await db.queryOne<any>('SELECT company_id FROM income_tax_block_wdv_ledger WHERE id = ?', [ledgerId]);
      if (!row) throw new HttpError(404, 'Tax block WDV ledger entry not found.');
      assertTenantAccess(user, row.company_id, 'tax block WDV ledger');
      const approved = await approveTaxBlockLedger(db, {
        companyId: Number(row.company_id),
        ledgerId,
        approverUserId: user.id,
        overrideMakerChecker: Boolean(req.body?.override_maker_checker),
      });
      res.json({ ledger: approved, statutoryDisclosure: INDIAN_IT_ACT_STATUTORY_DISCLOSURE });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to approve tax block WDV ledger');
    }
  });

  // =========================================================================
  // 3. CWIP PROJECTS & CAPITALIZATION
  // =========================================================================
  app.get('/api/financials/enterprise/cwip', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = `
        SELECT p.*, s.name AS site_name, cc.code AS cost_center_code, cc.name AS cost_center_name,
               a.asset_number AS capitalized_asset_number
        FROM asset_cwip_projects p
        LEFT JOIN sites s ON s.id = p.site_id
        LEFT JOIN cost_centers cc ON cc.id = p.cost_center_id
        LEFT JOIN assets a ON a.id = p.capitalized_asset_id
        WHERE 1=1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND p.company_id = ?';
        params.push(scopedCompanyId);
      }
      res.json(await queryListPage<any>(db, res, readListPage(req.query), { selectSql: sql, params, orderBy: 'p.id DESC' }));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch CWIP projects');
    }
  });

  app.post('/api/financials/enterprise/cwip', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const code = normalizeCode(req.body?.cwip_code, 'cwip_code');
      const title = normalizeRequiredText(req.body?.title, 'title', 255);
      const budget = formatScaled4(parseDecimalToScaled4(req.body?.budgeted_amount ?? 0), 2);
      const now = new Date().toISOString();

      const created = await db.withTransaction(async (tx) => {
        const dup = await tx.queryOne<{ id: number }>(
          'SELECT id FROM asset_cwip_projects WHERE company_id = ? AND cwip_code = ?',
          [companyId, code]
        );
        if (dup) throw new HttpError(409, `CWIP project code "${code}" already exists.`);
        const id = await tx.executeInsert(
          `INSERT INTO asset_cwip_projects (
             company_id, site_id, cost_center_id, cwip_code, title, description,
             category_id, asset_class_id, cwip_gl_account_id, target_asset_gl_account_id,
             currency_code, budgeted_amount, accumulated_cost, status,
             project_start_date, expected_completion_date, is_temporarily_suspended,
             created_by_user_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '0.00', 'OPEN', ?, ?, 0, ?, ?, ?)`,
          [
            companyId,
            req.body?.site_id ? Number(req.body.site_id) : null,
            req.body?.cost_center_id ? Number(req.body.cost_center_id) : null,
            code,
            title,
            req.body?.description ?? null,
            req.body?.category_id ? Number(req.body.category_id) : null,
            req.body?.asset_class_id ? Number(req.body.asset_class_id) : null,
            req.body?.cwip_gl_account_id ? Number(req.body.cwip_gl_account_id) : null,
            req.body?.target_asset_gl_account_id ? Number(req.body.target_asset_gl_account_id) : null,
            req.body?.currency_code || 'INR',
            budget,
            req.body?.project_start_date ? String(req.body.project_start_date).slice(0, 10) : now.slice(0, 10),
            req.body?.expected_completion_date ? String(req.body.expected_completion_date).slice(0, 10) : null,
            user.id,
            now,
            now,
          ]
        );
        const row = await tx.queryOne<any>('SELECT * FROM asset_cwip_projects WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId,
          targetType: 'CWIP_PROJECT',
          targetId: Number(id),
          eventType: 'CWIP_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create CWIP project');
    }
  });

  app.post('/api/financials/enterprise/cwip/:id/costs', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const cwipId = Number(req.params.id);
      const project = await db.queryOne<any>('SELECT * FROM asset_cwip_projects WHERE id = ?', [cwipId]);
      if (!project) throw new HttpError(404, 'CWIP project not found.');
      assertTenantAccess(user, project.company_id, 'CWIP project');
      if (project.status === 'CAPITALIZED' || project.status === 'CANCELLED') {
        throw new HttpError(409, `Cannot add costs to a ${project.status} CWIP project.`);
      }

      const financialBookId = assertSingleBookScope(req.body?.financial_book_id);
      const amtScaled = parseDecimalToScaled4(req.body?.amount);
      if (amtScaled <= 0n) throw new HttpError(400, 'CWIP cost amount must be positive.');
      const costDate = String(req.body?.cost_date || new Date().toISOString().slice(0, 10)).slice(0, 10);
      const postingKey = String(req.body?.posting_key || `CWIP-COST:${cwipId}:${Date.now()}`);
      const description = normalizeRequiredText(req.body?.description, 'description', 500);
      const vendorId = req.body?.vendor_id ? Number(req.body.vendor_id) : null;

      if (vendorId !== null) {
        const vendorRow = await db.queryOne<{ scope_company_id: number | null }>(
          'SELECT scope_company_id FROM vendors WHERE id = ?',
          [vendorId]
        );
        if (!vendorRow || (vendorRow.scope_company_id !== null && Number(vendorRow.scope_company_id) !== Number(project.company_id))) {
          throw new HttpError(403, 'CWIP cost vendor does not belong to the project company.');
        }
      }

      const now = new Date().toISOString();
      const { updatedProject, txRes } = await db.withTransaction(async (tx) => {
        const liveProject = await tx.queryOne<any>(
          'SELECT * FROM asset_cwip_projects WHERE id = ? AND company_id = ?',
          [cwipId, project.company_id]
        );
        if (!liveProject) throw new HttpError(404, 'CWIP project not found.');
        if (liveProject.status === 'CAPITALIZED' || liveProject.status === 'CANCELLED') {
          throw new HttpError(409, `Cannot add costs to a ${liveProject.status} CWIP project.`);
        }

        // Atomic GL posting + CWIP cost entry + accumulated_cost update in ONE transaction
        const postedTx = await postControlledFinancialTransactionInTx(tx, {
          companyId: Number(liveProject.company_id),
          financialBookId,
          cwipProjectId: cwipId,
          postingKey,
          transactionType: 'CWIP_ADDITION',
          effectiveDate: costDate,
          amount: formatScaled4(amtScaled, 2),
          currencyCode: liveProject.currency_code || 'INR',
          supportingDocRef: req.body?.invoice_number ?? null,
          reason: description,
          actorUserId: user.id,
        });

        await tx.execute(
          `INSERT INTO asset_cwip_costs (
             company_id, cwip_project_id, posting_key, cost_date, vendor_id, invoice_number,
             description, amount, currency_code, posting_status, created_by_user_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'POSTED', ?, ?)`,
          [
            liveProject.company_id,
            cwipId,
            postingKey,
            costDate,
            vendorId,
            req.body?.invoice_number ?? null,
            description,
            formatScaled4(amtScaled, 2),
            liveProject.currency_code || 'INR',
            user.id,
            now,
          ]
        );

        const newAccum = parseDecimalToScaled4(liveProject.accumulated_cost) + amtScaled;
        const upd = await tx.execute(
          `UPDATE asset_cwip_projects
           SET accumulated_cost = ?, updated_at = ?
           WHERE id = ? AND status NOT IN ('CAPITALIZED', 'CANCELLED')`,
          [formatScaled4(newAccum, 2), now, cwipId]
        );
        if (Number(upd.rowsAffected) !== 1) {
          throw new HttpError(409, 'CWIP project status changed concurrently during cost posting.');
        }

        const refreshed = await tx.queryOne<any>('SELECT * FROM asset_cwip_projects WHERE id = ?', [cwipId]);
        return { updatedProject: refreshed, txRes: postedTx };
      });

      res.status(201).json({ project: updatedProject, financialTransaction: txRes });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to record CWIP cost');
    }
  });

  app.post('/api/financials/enterprise/cwip/:id/capitalize', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const cwipId = Number(req.params.id);
      const project = await db.queryOne<any>('SELECT * FROM asset_cwip_projects WHERE id = ?', [cwipId]);
      if (!project) throw new HttpError(404, 'CWIP project not found.');
      assertTenantAccess(user, project.company_id, 'CWIP project');
      if (project.status === 'CAPITALIZED' || project.status === 'CANCELLED') {
        throw new HttpError(409, `CWIP project cannot be capitalized from ${project.status} status.`);
      }
      const financialBookId = assertSingleBookScope(req.body?.financial_book_id);
      const targetAssetId = Number(req.body?.asset_id);
      if (!Number.isInteger(targetAssetId) || targetAssetId <= 0) {
        throw new HttpError(400, 'Valid target asset_id is required for CWIP capitalization.');
      }
      const capDate = String(req.body?.capitalization_date || new Date().toISOString().slice(0, 10)).slice(0, 10);
      const postingKey = `CWIP-CAP:${project.company_id}:${financialBookId}:${cwipId}`;

      const now = new Date().toISOString();
      const { updatedProject, txRes } = await db.withTransaction(async (tx) => {
        const liveProject = await tx.queryOne<any>(
          'SELECT * FROM asset_cwip_projects WHERE id = ? AND company_id = ?',
          [cwipId, project.company_id]
        );
        if (!liveProject) throw new HttpError(404, 'CWIP project not found.');
        if (liveProject.status === 'CAPITALIZED' || liveProject.status === 'CANCELLED') {
          throw new HttpError(409, `CWIP project cannot be capitalized from ${liveProject.status} status.`);
        }
        const accumScaled = parseDecimalToScaled4(liveProject.accumulated_cost);
        if (accumScaled <= 0n) {
          throw new HttpError(400, 'Cannot capitalize a CWIP project with zero accumulated cost.');
        }

        const targetAsset = await tx.queryOne<any>(
          'SELECT id, company_id, status FROM assets WHERE id = ?',
          [targetAssetId]
        );
        if (!targetAsset || Number(targetAsset.company_id) !== Number(liveProject.company_id)) {
          throw new HttpError(403, 'Target asset does not belong to the CWIP project company.');
        }
        if (targetAsset.status === 'DISPOSED' || targetAsset.status === 'WRITTEN_OFF') {
          throw new HttpError(409, `Cannot capitalize CWIP into an asset in ${targetAsset.status} status.`);
        }

        const upd = await tx.execute(
          `UPDATE asset_cwip_projects
           SET status = 'CAPITALIZED', capitalized_asset_id = ?, capitalization_date = ?,
               approved_by_user_id = ?, approved_at = ?, updated_at = ?
           WHERE id = ? AND status NOT IN ('CAPITALIZED', 'CANCELLED')`,
          [targetAssetId, capDate, user.id, now, now, cwipId]
        );
        if (Number(upd.rowsAffected) !== 1) {
          throw new HttpError(409, 'CWIP project was concurrently capitalized or cancelled.');
        }

        const postedTx = await postControlledFinancialTransactionInTx(tx, {
          companyId: Number(liveProject.company_id),
          financialBookId,
          assetId: targetAssetId,
          cwipProjectId: cwipId,
          postingKey,
          transactionType: 'CWIP_CAPITALIZATION',
          effectiveDate: capDate,
          amount: formatScaled4(accumScaled, 2),
          currencyCode: liveProject.currency_code || 'INR',
          supportingDocRef: req.body?.supporting_doc_ref ?? liveProject.cwip_code,
          reason: req.body?.reason || `Capitalization of CWIP ${liveProject.cwip_code}`,
          actorUserId: user.id,
        });

        const refreshed = await tx.queryOne<any>('SELECT * FROM asset_cwip_projects WHERE id = ?', [cwipId]);
        return { updatedProject: refreshed, txRes: postedTx };
      });

      res.json({ project: updatedProject, financialTransaction: txRes });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to capitalize CWIP project');
    }
  });

  app.post('/api/financials/enterprise/cwip/:id/suspension', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const cwipId = Number(req.params.id);
      const project = await db.queryOne<any>('SELECT * FROM asset_cwip_projects WHERE id = ?', [cwipId]);
      if (!project) throw new HttpError(404, 'CWIP project not found.');
      assertTenantAccess(user, project.company_id, 'CWIP project');
      if (project.status === 'CAPITALIZED' || project.status === 'CANCELLED') {
        throw new HttpError(409, `Cannot update suspension status for a ${project.status} CWIP project.`);
      }
      const suspended = Boolean(req.body?.is_temporarily_suspended);
      const reason = req.body?.suspension_reason ? String(req.body.suspension_reason).trim().slice(0, 500) : null;
      if (suspended && (!reason || reason.length < 5)) {
        throw new HttpError(400, 'A suspension reason (at least 5 characters) is required for Schedule III CWIP disclosure.');
      }
      const now = new Date().toISOString();
      const suspendedSince = suspended ? String(req.body?.suspended_since_date || now.slice(0, 10)).slice(0, 10) : null;
      await db.execute(
        `UPDATE asset_cwip_projects
         SET is_temporarily_suspended = ?, suspended_since_date = ?, suspension_reason = ?, updated_at = ?
         WHERE id = ?`,
        [suspended ? 1 : 0, suspendedSince, suspended ? reason : null, now, cwipId]
      );
      const updated = await db.queryOne<any>('SELECT * FROM asset_cwip_projects WHERE id = ?', [cwipId]);
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update CWIP suspension status');
    }
  });

  // =========================================================================
  // 4. CONTROLLED FINANCIAL TRANSACTIONS (Impairment, Revaluation, Component, Adj)
  // =========================================================================
  app.get('/api/financials/enterprise/transactions', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = `
        SELECT t.*, fb.book_code, fb.book_name, a.asset_number, a.name AS asset_name
        FROM asset_financial_transactions t
        JOIN financial_books fb ON fb.id = t.financial_book_id
        LEFT JOIN assets a ON a.id = t.asset_id
        WHERE 1=1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND t.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (req.query.financial_book_id) {
        sql += ' AND t.financial_book_id = ?';
        params.push(Number(req.query.financial_book_id));
      }
      sql += ' ORDER BY t.id DESC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch enterprise financial transactions');
    }
  });

  app.post('/api/financials/enterprise/transactions', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const financialBookId = assertSingleBookScope(req.body?.financial_book_id);
      // A-05: linked records must belong to the same legal entity
      await assertReferenceInCompany(db, 'asset_cwip_projects', req.body?.cwip_project_id, Number(companyId), 'CWIP project');
      await assertReferenceInCompany(db, 'assets', req.body?.component_asset_id, Number(companyId), 'component asset');
      const result = await postControlledFinancialTransaction(db, {
        companyId,
        financialBookId,
        assetId: req.body?.asset_id ? Number(req.body.asset_id) : null,
        cwipProjectId: req.body?.cwip_project_id ? Number(req.body.cwip_project_id) : null,
        componentAssetId: req.body?.component_asset_id ? Number(req.body.component_asset_id) : null,
        postingKey: String(req.body?.posting_key || ''),
        transactionType: req.body?.transaction_type,
        effectiveDate: String(req.body?.effective_date || ''),
        amount: req.body?.amount,
        currencyCode: req.body?.currency_code,
        supportingDocRef: req.body?.supporting_doc_ref ?? null,
        reason: String(req.body?.reason || ''),
        glLines: Array.isArray(req.body?.gl_lines) ? req.body.gl_lines : undefined,
        actorUserId: user.id,
      });
      res.status(201).json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to post financial transaction');
    }
  });

  // =========================================================================
  // 5. SINGLE-BOOK ENTERPRISE FINANCIAL REPORTS & RECONCILIATION
  // =========================================================================
  app.get('/api/financials/enterprise/reports/register', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const financialBookId = assertSingleBookScope(req.query.financial_book_id);
      const asOfDate = String(req.query.as_of_date || new Date().toISOString().slice(0, 10)).slice(0, 10);
      const report = await buildSingleBookFixedAssetRegister(db, {
        companyId,
        financialBookId,
        siteId: req.query.site_id ? Number(req.query.site_id) : null,
        costCenterId: req.query.cost_center_id ? Number(req.query.cost_center_id) : null,
        currencyCode: req.query.currency_code ? String(req.query.currency_code) : null,
        asOfDate,
      });
      res.json(report);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to build fixed asset register');
    }
  });

  app.get('/api/financials/enterprise/reports/movement-schedule', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const financialBookId = assertSingleBookScope(req.query.financial_book_id);
      const periodStart = String(req.query.period_start || '2025-04-01').slice(0, 10);
      const periodEnd = String(req.query.period_end || '2026-03-31').slice(0, 10);
      const report = await buildAssetMovementSchedule(db, {
        companyId,
        financialBookId,
        periodStart,
        periodEnd,
        siteId: req.query.site_id ? Number(req.query.site_id) : null,
      });
      res.json(report);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to build asset movement schedule');
    }
  });

  app.get('/api/financials/enterprise/reports/cwip-reconciliation', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const asOfDate = String(req.query.as_of_date || new Date().toISOString().slice(0, 10)).slice(0, 10);
      const asOfMs = Date.parse(`${asOfDate}T00:00:00Z`) || Date.now();
      const projects = await db.queryAll<any>(
        'SELECT * FROM asset_cwip_projects WHERE company_id = ? ORDER BY cwip_code ASC',
        [companyId]
      );
      let openTotal = 0n;
      let suspendedTotal = 0n;
      let capitalizedTotal = 0n;
      let overrunCount = 0;
      let overdueCount = 0;

      const emptyAgeBuckets = () => ({ lt1Yr: 0n, yr1To2: 0n, yr2To3: 0n, gt3Yr: 0n });
      const inProgressBuckets = emptyAgeBuckets();
      const suspendedBuckets = emptyAgeBuckets();

      for (const p of projects) {
        const amt = parseDecimalToScaled4(p.accumulated_cost);
        const bud = parseDecimalToScaled4(p.budgeted_amount);
        const isSuspended = Boolean(p.is_temporarily_suspended);
        const startIso = String(p.project_start_date || p.created_at || asOfDate).slice(0, 10);
        const startMs = Date.parse(`${startIso}T00:00:00Z`) || asOfMs;
        const ageDays = Math.max(0, Math.floor((asOfMs - startMs) / 86400000));

        if (p.status === 'CAPITALIZED') {
          capitalizedTotal += amt;
        } else if (p.status === 'OPEN' || p.status === 'PARTIALLY_CAPITALIZED') {
          if (bud > 0n && amt > bud) overrunCount += 1;
          if (p.expected_completion_date && String(p.expected_completion_date).slice(0, 10) < asOfDate) {
            overdueCount += 1;
          }
          const target = isSuspended ? suspendedBuckets : inProgressBuckets;
          if (isSuspended) suspendedTotal += amt;
          else openTotal += amt;

          if (ageDays < 365) target.lt1Yr += amt;
          else if (ageDays < 730) target.yr1To2 += amt;
          else if (ageDays < 1095) target.yr2To3 += amt;
          else target.gt3Yr += amt;
        }
      }
      const fmtBuckets = (b: { lt1Yr: bigint; yr1To2: bigint; yr2To3: bigint; gt3Yr: bigint }) => ({
        lt1Year: formatScaled4(b.lt1Yr, 2),
        year1To2: formatScaled4(b.yr1To2, 2),
        year2To3: formatScaled4(b.yr2To3, 2),
        gt3Years: formatScaled4(b.gt3Yr, 2),
        total: formatScaled4(b.lt1Yr + b.yr1To2 + b.yr2To3 + b.gt3Yr, 2),
      });
      res.json({
        companyId,
        asOfDate,
        projectCount: projects.length,
        totals: {
          openCwipBalance: formatScaled4(openTotal + suspendedTotal, 2),
          inProgressCwipBalance: formatScaled4(openTotal, 2),
          suspendedCwipBalance: formatScaled4(suspendedTotal, 2),
          capitalizedTotal: formatScaled4(capitalizedTotal, 2),
          overrunCount,
          overdueCount,
        },
        scheduleIIIAgeing: {
          projectsInProgress: fmtBuckets(inProgressBuckets),
          projectsTemporarilySuspended: fmtBuckets(suspendedBuckets),
        },
        projects,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to build CWIP reconciliation report');
    }
  });

  app.get('/api/financials/enterprise/reports/gl-reconciliation', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const financialBookId = assertSingleBookScope(req.query.financial_book_id);
      const report = await buildGlReconciliationReport(db, { companyId, financialBookId });
      res.json(report);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to build GL reconciliation report');
    }
  });

  app.get('/api/financials/enterprise/reports/cost-center-analysis', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const financialBookId = assertSingleBookScope(req.query.financial_book_id);
      const asOfDate = String(req.query.as_of_date || new Date().toISOString().slice(0, 10)).slice(0, 10);
      const report = await buildCostCenterSiteFinancialAnalysis(db, {
        companyId,
        financialBookId,
        asOfDate,
        siteId: req.query.site_id ? Number(req.query.site_id) : null,
      });
      res.json(report);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to build cost-centre & site financial analysis');
    }
  });

  // Read-only financial integrity reconciliation (never silently rewrites historical accounting records)
  app.get('/api/financials/enterprise/reconciliation/integrity', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const report = await reconcileFinancialIntegrity(db, companyId);
      res.json(report);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to run read-only financial integrity reconciliation');
    }
  });
}
