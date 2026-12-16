import { Express, Request, Response } from 'express';
import crypto from 'node:crypto';
import { getActiveDb } from '../database/providerRegistry.ts';
import { ITransactionContext } from '../database/types.ts';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../authHelpers.ts';
import { roundToMinor } from '../depreciationEngine.ts';
import {
  loadValuationContextForAssetsAsync,
  resolveCloseAssetSnapshotValuation,
} from '../valuationService.ts';
import {
  assertMakerCheckerSeparation,
  assertPermissionInScope,
  recordRbacAuditEvent,
} from '../rbac/authorizationEngine.ts';
import { withIdempotency } from '../utils/idempotency.ts';

async function getNextCloseEventNumber(tx: ITransactionContext, closeId: number): Promise<number> {
  const row = await tx.queryOne<{ max_ev: number }>(
    'SELECT COALESCE(MAX(event_number), 0) AS max_ev FROM financial_close_events WHERE close_id = ?',
    [closeId]
  );
  return Number(row?.max_ev ?? 0) + 1;
}

export function registerYearCloseRoutes(app: Express) {
  // ==========================================
  // 5. FINANCIAL YEAR CLOSE (GROUP I) & MAKER-CHECKER
  // ==========================================

  app.get('/api/closes', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
      const rawBookId = req.query.financial_book_id;
      let requestedBookId: number | null = null;
      if (rawBookId !== undefined && String(rawBookId).trim() !== '') {
        const parsed = Number(rawBookId);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          return res.status(400).json({ error: 'Invalid financial_book_id parameter.' });
        }
        const bookRow = await activeDb.queryOne<{ id: number; company_id: number }>(
          'SELECT id, company_id FROM financial_books WHERE id = ?',
          [parsed]
        );
        if (!bookRow) {
          return res.status(404).json({ error: 'Financial book not found.' });
        }
        assertTenantAccess(currentUser, bookRow.company_id, 'financial book');
        if (scopedCompanyId !== null && Number(bookRow.company_id) !== scopedCompanyId) {
          return res.status(403).json({ error: 'Financial book does not belong to requested company.' });
        }
        requestedBookId = parsed;
      }

      let sql = `
        SELECT fyc.*, c.name as company_name, c.code as company_code,
               fb.book_code, fb.book_name, fb.book_type, fb.is_primary as book_is_primary, fb.currency_code as book_currency_code,
               u1.display_name as prepared_by_name,
               u2.display_name as approved_by_name
        FROM financial_year_closes fyc
        JOIN companies c ON c.id = fyc.company_id
        LEFT JOIN financial_books fb ON fb.id = fyc.financial_book_id
        LEFT JOIN users u1 ON u1.id = fyc.prepared_by_user_id
        LEFT JOIN users u2 ON u2.id = fyc.approved_by_user_id
        WHERE 1=1
      `;
      const params: any[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND fyc.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (requestedBookId !== null) {
        sql += ' AND fyc.financial_book_id = ?';
        params.push(requestedBookId);
      }
      sql += ' ORDER BY fyc.period_start DESC, fyc.revision_number DESC';
      const closes = await activeDb.queryAll<any>(sql, params);

      res.json(closes);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch financial closes');
    }
  });

  app.get('/api/closes/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const closeId = Number(req.params.id);
      const close = await activeDb.queryOne<any>(
        `SELECT fyc.*, c.name as company_name, c.code as company_code,
                fb.book_code, fb.book_name, fb.book_type, fb.is_primary as book_is_primary, fb.currency_code as book_currency_code,
                u1.display_name as prepared_by_name,
                u2.display_name as approved_by_name
         FROM financial_year_closes fyc
         JOIN companies c ON c.id = fyc.company_id
         LEFT JOIN financial_books fb ON fb.id = fyc.financial_book_id
         LEFT JOIN users u1 ON u1.id = fyc.prepared_by_user_id
         LEFT JOIN users u2 ON u2.id = fyc.approved_by_user_id
         WHERE fyc.id = ?`,
        [closeId]
      );

      if (!close) {
        return res.status(404).json({ error: 'Financial year close not found' });
      }
      assertTenantAccess(currentUser, close.company_id, 'financial close');

      // Snapshots (preserve acquisition_cost separately alongside snapshot opening_cost / depreciable_cost)
      const snapshots = await activeDb.queryAll<any>(
        `SELECT s.*, a.asset_number, a.name as asset_name, a.acquisition_cost
         FROM financial_close_snapshots s
         JOIN assets a ON a.id = s.asset_id
         WHERE s.close_id = ?
         ORDER BY s.id ASC`,
        [closeId]
      );

      // Adjustments
      const adjustments = await activeDb.queryAll<any>(
        `SELECT fa.*, a.asset_number, a.name as asset_name,
                u1.display_name as created_by_name,
                u2.display_name as reviewed_by_name
         FROM financial_adjustments fa
         JOIN assets a ON a.id = fa.asset_id
         LEFT JOIN users u1 ON u1.id = fa.created_by_user_id
         LEFT JOIN users u2 ON u2.id = fa.reviewed_by_user_id
         WHERE fa.close_id = ?`,
        [closeId]
      );

      // Posting Batches and Lines
      const batches = await activeDb.queryAll<any>(
        `SELECT pb.*, u1.display_name as created_by_name, u2.display_name as approved_by_name
         FROM posting_batches pb
         LEFT JOIN users u1 ON u1.id = pb.created_by_user_id
         LEFT JOIN users u2 ON u2.id = pb.approved_by_user_id
         WHERE pb.close_id = ?`,
        [closeId]
      );

      const postingLines = await activeDb.queryAll<any>(
        `SELECT pbl.*, a.asset_number, a.name as asset_name
         FROM posting_batch_lines pbl
         JOIN assets a ON a.id = pbl.asset_id
         WHERE pbl.close_id = ?
         ORDER BY pbl.line_number ASC`,
        [closeId]
      );

      const totalOpeningNbv = roundToMinor(
        snapshots.reduce((s, r) => s + (Number(r.opening_nbv) || 0), 0)
      );
      const totalPeriodDepreciation = roundToMinor(
        snapshots.reduce((s, r) => s + (Number(r.period_depreciation) || 0), 0)
      );
      const totalAdjustments = roundToMinor(
        snapshots.reduce((s, r) => s + (Number(r.adjustment_amount) || 0), 0)
      );
      const totalAccumulatedDepreciation = roundToMinor(
        snapshots.reduce((s, r) => s + (Number(r.accumulated_depreciation) || 0), 0)
      );
      const totalClosingNbv = roundToMinor(
        snapshots.reduce((s, r) => s + (Number(r.closing_nbv) || 0), 0)
      );
      const totalGlDebit = roundToMinor(
        postingLines.reduce((s, l) => s + (Number(l.debit_amount) || 0), 0)
      );
      const totalGlCredit = roundToMinor(
        postingLines.reduce((s, l) => s + (Number(l.credit_amount) || 0), 0)
      );

      res.json({
        close,
        snapshots,
        adjustments,
        batches,
        postingLines,
        reconciliation: {
          snapshotCount: snapshots.length,
          totalOpeningNbv,
          totalPeriodDepreciation,
          totalAdjustments,
          totalAccumulatedDepreciation,
          totalClosingNbv,
          totalGlDebit,
          totalGlCredit,
          isBalanced:
            totalGlDebit === totalGlCredit &&
            totalGlDebit === totalPeriodDepreciation,
        },
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch close details');
    }
  });

  // Create new DRAFT close (FR-I-001)
  app.post('/api/closes', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const { company_id, fiscal_year, notes, financial_book_id } = req.body;
      const targetCompanyId = resolveTenantCompanyId(currentUser, company_id, true)!;
      assertPermissionInScope(currentUser, 'financial.close.create', {
        companyId: targetCompanyId,
        requiresCompanyWide: true,
      });
      if (!fiscal_year || !/^\d{4}-\d{2}$/.test(fiscal_year)) {
        return res.status(400).json({ error: 'Fiscal year must be in format YYYY-YY (e.g. 2025-26)' });
      }

      // Resolve and validate financial_book_id for the target company (fail closed on cross-company book)
      let targetBookId: number;
      if (financial_book_id !== undefined && financial_book_id !== null && String(financial_book_id).trim() !== '') {
        const parsedBook = Number(financial_book_id);
        if (!Number.isInteger(parsedBook) || parsedBook <= 0) {
          return res.status(400).json({ error: 'Invalid financial_book_id parameter.' });
        }
        const bookRow = await activeDb.queryOne<{ id: number; company_id: number }>(
          'SELECT id, company_id FROM financial_books WHERE id = ?',
          [parsedBook]
        );
        if (!bookRow) {
          return res.status(404).json({ error: 'Financial book not found.' });
        }
        assertTenantAccess(currentUser, bookRow.company_id, 'financial book');
        if (Number(bookRow.company_id) !== Number(targetCompanyId)) {
          return res.status(403).json({ error: 'Financial book does not belong to the target company.' });
        }
        targetBookId = Number(bookRow.id);
      } else {
        const companyActiveProfileBook = await activeDb.queryOne<{ financial_book_id: number }>(
          `SELECT afp.financial_book_id
           FROM asset_financial_profiles afp
           JOIN financial_books fb ON fb.id = afp.financial_book_id
           WHERE afp.company_id = ?
           GROUP BY afp.financial_book_id, fb.company_id, fb.is_primary, fb.book_type
           ORDER BY CASE WHEN fb.is_primary = 1 THEN 0 ELSE 1 END,
                    CASE WHEN fb.company_id = ? THEN 0 ELSE 1 END,
                    CASE WHEN fb.book_type = 'STATUTORY' THEN 0 ELSE 1 END,
                    afp.financial_book_id ASC
           LIMIT 1`,
          [targetCompanyId, targetCompanyId]
        );
        if (companyActiveProfileBook) {
          targetBookId = Number(companyActiveProfileBook.financial_book_id);
        } else {
          const defaultBook = await activeDb.queryOne<{ id: number }>(
            `SELECT id FROM financial_books
             WHERE company_id = ? AND is_active = 1
             ORDER BY CASE WHEN is_primary = 1 THEN 0 ELSE 1 END,
                      CASE WHEN book_type = 'STATUTORY' THEN 0 ELSE 1 END,
                      id ASC
             LIMIT 1`,
            [targetCompanyId]
          );
          if (!defaultBook) {
            return res.status(400).json({
              error: 'No active financial book found for this company. Create a financial book before initiating a close.',
            });
          }
          targetBookId = Number(defaultBook.id);
        }
      }

      const startYear = parseInt(fiscal_year.substring(0, 4), 10);
      const periodStart = `${startYear}-04-01`;
      const periodEnd = `${startYear + 1}-03-31`;
      const now = new Date().toISOString();

      // Check if active close already exists for this company + financial book + fiscal year (FR-I-002)
      const existing = await activeDb.queryOne<{ id: number }>(
        `SELECT id FROM financial_year_closes
         WHERE company_id = ? AND financial_book_id = ? AND fiscal_year = ? AND status IN ('DRAFT', 'SUBMITTED', 'APPROVED')`,
        [targetCompanyId, targetBookId, fiscal_year]
      );

      if (existing) {
        return res.status(400).json({
          error: `An active close for fiscal year ${fiscal_year} already exists for this company and financial book.`,
        });
      }

      const closeId = await activeDb.withTransaction(async (tx) => {
        const insertedId = await tx.executeInsert(
          `INSERT INTO financial_year_closes (
            company_id, financial_book_id, period_start, period_end, fiscal_year, revision_number,
            status, prepared_by_user_id, notes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 1, 'DRAFT', ?, ?, ?, ?)`,
          [targetCompanyId, targetBookId, periodStart, periodEnd, fiscal_year, currentUser.id, notes || null, now, now]
        );
        const newId = Number(insertedId);

        await tx.execute(
          `INSERT INTO financial_close_events (close_id, event_number, event_type, to_status, actor_user_id, reason, occurred_at)
           VALUES (?, 1, 'CREATED', 'DRAFT', ?, 'Draft financial close initiated', ?)`,
          [newId, currentUser.id, now]
        );
        return newId;
      });

      res.status(201).json({ id: closeId, financialBookId: targetBookId, fiscalYear: fiscal_year, status: 'DRAFT' });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create financial close');
    }
  });

  // Submit DRAFT close for review (FR-I-003)
  app.post('/api/closes/:id/submit', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const closeId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      const close = await activeDb.queryOne<any>('SELECT * FROM financial_year_closes WHERE id = ?', [closeId]);
      if (!close) return res.status(404).json({ error: 'Close not found' });
      assertTenantAccess(currentUser, close.company_id, 'financial close');
      assertPermissionInScope(currentUser, 'financial.close.submit', {
        companyId: close.company_id,
        requiresCompanyWide: true,
      });

      return await withIdempotency(req, res, `close-submit:${closeId}`, currentUser.id, async () => {
        if (close.status !== 'DRAFT') {
          return { status: 400, body: { error: 'Only DRAFT closes can be submitted' } };
        }

        const now = new Date().toISOString();
        await activeDb.withTransaction(async (tx) => {
          await tx.execute(
            `UPDATE financial_year_closes SET status = 'SUBMITTED', submitted_at = ?, updated_at = ?
             WHERE id = ?`,
            [now, now, closeId]
          );

          const nextEventNum = await getNextCloseEventNumber(tx, closeId);
          await tx.execute(
            `INSERT INTO financial_close_events (close_id, event_number, event_type, from_status, to_status, actor_user_id, reason, occurred_at)
             VALUES (?, ?, 'SUBMITTED', 'DRAFT', 'SUBMITTED', ?, 'Submitted for maker-checker review', ?)`,
            [closeId, nextEventNum, currentUser.id, now]
          );
        });

        return { status: 200, body: { success: true, status: 'SUBMITTED' } };
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to submit close');
    }
  });

  // Approve Close with STRICT Maker-Checker Separation (FR-I-004, FR-I-005)
  app.post('/api/closes/:id/approve', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const closeId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      const close = await activeDb.queryOne<any>('SELECT * FROM financial_year_closes WHERE id = ?', [closeId]);
      if (!close) return res.status(404).json({ error: 'Close not found' });
      assertTenantAccess(currentUser, close.company_id, 'financial close');

      const decision = assertPermissionInScope(currentUser, 'financial.close.approve', {
        companyId: close.company_id,
        requiresCompanyWide: true,
      });

      return await withIdempotency(req, res, `close-approve:${closeId}`, currentUser.id, async () => {
        if (close.status !== 'SUBMITTED') {
          return { status: 400, body: { error: 'Only SUBMITTED closes can be approved' } };
        }

        // CRITICAL MAKER-CHECKER ENFORCEMENT (Wave 2D): Blocks self-approval even across multiple roles and Global Admin,
        // unless explicit audited `workflow.override.execute` permission is invoked.
        const makerCheck = await assertMakerCheckerSeparation({
          db: activeDb,
          actor: currentUser,
          makerUserId: close.prepared_by_user_id,
          workflowName: 'Financial Year Close',
          targetType: 'FINANCIAL_CLOSE',
          targetId: closeId,
          companyId: close.company_id,
          permissionCode: 'financial.close.approve',
          allowExplicitOverride: true,
          overrideMakerChecker: Boolean(req.body?.override_maker_checker),
          overrideReason: req.body?.override_reason,
        });

        if (decision.matchedScope === 'DELEGATION') {
          await recordRbacAuditEvent(activeDb, {
            eventType: 'DELEGATED_APPROVAL_EXECUTED',
            actorUserId: currentUser.id,
            companyId: close.company_id,
            permissionCode: 'financial.close.approve',
            decision: 'ALLOW',
            reason: `Approved Financial Year Close #${closeId} using workflow delegation #${decision.delegationId}`,
            metadata: { closeId, delegationId: decision.delegationId, overridden: makerCheck.overridden },
          });
        }

        const now = new Date().toISOString();

        const approvalResult = await activeDb.withTransaction(async (tx) => {
          // 0. Guard against duplicate snapshots or posting batches on the same close revision
        const existingSnapRow = await tx.queryOne<{ cnt: number }>(
          'SELECT COUNT(*) as cnt FROM financial_close_snapshots WHERE close_id = ?',
          [closeId]
        );
        const existingBatchRow = await tx.queryOne<{ cnt: number }>(
          "SELECT COUNT(*) as cnt FROM posting_batches WHERE close_id = ? AND status = 'RECORDED'",
          [closeId]
        );
        if (Number(existingSnapRow?.cnt ?? 0) > 0 || Number(existingBatchRow?.cnt ?? 0) > 0) {
          throw new HttpError(409, 'Close snapshots or GL posting batch already exist for this close revision.');
        }

        // 1. Atomically mark Close as APPROVED (only if still SUBMITTED)
        const approveUpd = await tx.execute(
          `UPDATE financial_year_closes
           SET status = 'APPROVED', approved_by_user_id = ?, approved_at = ?, updated_at = ?
           WHERE id = ? AND status = 'SUBMITTED'`,
          [currentUser.id, now, now, closeId]
        );
        if (Number(approveUpd.rowsAffected) !== 1) {
          throw new HttpError(409, 'Financial year close is no longer in SUBMITTED status.');
        }

        // 2. Locate immediately preceding APPROVED close (without ever modifying historical snapshots)
        const prevApprovedClose = await tx.queryOne<any>(
          `SELECT *
           FROM financial_year_closes
           WHERE company_id = ?
             AND financial_book_id = ?
             AND status = 'APPROVED'
             AND period_end < ?
           ORDER BY period_end DESC, revision_number DESC
           LIMIT 1`,
          [close.company_id, close.financial_book_id, close.period_start]
        );

        const prevSnapshotByAssetId = new Map<number, any>();
        if (prevApprovedClose) {
          const prevSnapshots = await tx.queryAll<any>(
            'SELECT * FROM financial_close_snapshots WHERE close_id = ? ORDER BY id ASC',
            [Number(prevApprovedClose.id)]
          );
          for (const ps of prevSnapshots) {
            prevSnapshotByAssetId.set(Number(ps.asset_id), ps);
          }
        }

        // 3. Batch-load candidate company assets, segmented profiles, disposals, and adjustments
        const companyAssets = await tx.queryAll<any>(
          'SELECT * FROM assets WHERE company_id = ? ORDER BY id ASC',
          [close.company_id]
        );
        const valuationCtx = await loadValuationContextForAssetsAsync(
          companyAssets.map((a) => Number(a.id)),
          tx,
          {
            companyId: Number(close.company_id),
            financialBookId: Number(close.financial_book_id),
          }
        );

        // 4. Insert Posting Batch Header
        const batchNumber = `PB-${close.fiscal_year}-${String(close.revision_number).padStart(3, '0')}`;
        const batchIdRaw = await tx.executeInsert(
          `INSERT INTO posting_batches (
             company_id, financial_book_id, close_id, batch_number, revision_number,
             status, created_by_user_id, approved_by_user_id, created_at, approved_at
           ) VALUES (?, ?, ?, ?, ?, 'RECORDED', ?, ?, ?, ?)`,
          [
            close.company_id,
            close.financial_book_id,
            closeId,
            batchNumber,
            close.revision_number,
            close.prepared_by_user_id,
            currentUser.id,
            now,
            now,
          ]
        );

        const batchId = Number(batchIdRaw);
        let lineNumber = 1;
        let snapshotsCreated = 0;
        let totalPeriodDepreciation = 0;
        let totalOpeningNbv = 0;
        let totalClosingNbv = 0;

        const insertSnapshotSql = `
          INSERT INTO financial_close_snapshots (
            company_id, financial_book_id, close_id, period_start, period_end, asset_id, profile_id,
            method, engine_version, opening_cost, opening_nbv, period_depreciation, adjustment_amount,
            accumulated_depreciation, closing_nbv, currency_code, snapshot_hash, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;

        const insertPostingLineSql = `
          INSERT INTO posting_batch_lines (
            company_id, financial_book_id, close_id, posting_batch_id, line_number,
            asset_id, account_code, account_name, description, debit_amount, credit_amount, currency_code
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;

        for (const a of companyAssets) {
          const aid = Number(a.id);
          const bookProfiles = (valuationCtx.profilesByAssetId.get(aid) ?? []).filter(
            (p) => Number(p.financial_book_id ?? close.financial_book_id) === Number(close.financial_book_id)
          );
          const prevSnapshot = prevSnapshotByAssetId.get(aid) ?? null;

          const bookAdjustments = (valuationCtx.adjustmentsByAssetId.get(aid) ?? []).filter(
            (adj) => Number(adj.financial_book_id ?? close.financial_book_id) === Number(close.financial_book_id)
          );

          const snapVal = resolveCloseAssetSnapshotValuation({
            asset: a,
            periodStart: String(close.period_start).slice(0, 10),
            periodEnd: String(close.period_end).slice(0, 10),
            prevClosePeriodEnd: prevApprovedClose ? String(prevApprovedClose.period_end).slice(0, 10) : null,
            prevSnapshot,
            profiles: bookProfiles,
            disposal: valuationCtx.disposalsByAssetId.get(aid) ?? null,
            adjustments: bookAdjustments,
            financialBookId: Number(close.financial_book_id),
          });

          if (!snapVal.included) {
            continue;
          }

          const hashPayload = `${closeId}-${aid}-${snapVal.profileId}-${snapVal.openingNbv.toFixed(2)}-${snapVal.periodDepreciation.toFixed(2)}-${snapVal.adjustmentAmount.toFixed(2)}-${snapVal.accumulatedDepreciation.toFixed(2)}-${snapVal.closingNbv.toFixed(2)}-${now}`;
          const snapshotHash = crypto.createHash('sha256').update(hashPayload).digest('hex');

          await tx.execute(insertSnapshotSql, [
            close.company_id,
            close.financial_book_id,
            closeId,
            close.period_start,
            close.period_end,
            aid,
            snapVal.profileId,
            snapVal.method,
            snapVal.engineVersion,
            snapVal.openingCost.toFixed(2),
            snapVal.openingNbv.toFixed(2),
            snapVal.periodDepreciation.toFixed(2),
            snapVal.adjustmentAmount.toFixed(2),
            snapVal.accumulatedDepreciation.toFixed(2),
            snapVal.closingNbv.toFixed(2),
            snapVal.currencyCode,
            snapshotHash,
            now,
          ]);

          snapshotsCreated++;
          totalOpeningNbv = roundToMinor(totalOpeningNbv + snapVal.openingNbv);
          totalPeriodDepreciation = roundToMinor(totalPeriodDepreciation + snapVal.periodDepreciation);
          totalClosingNbv = roundToMinor(totalClosingNbv + snapVal.closingNbv);

          // Generate balanced Journal Entries directly from approved snapshot depreciation
          // Resolve company-specific GL mapping (book/class/category specific first) with safe fallback
          if (snapVal.periodDepreciation > 0) {
            const mappedGl = await tx.queryOne<{
              debit_code: string;
              debit_name: string;
              credit_code: string;
              credit_name: string;
            }>(
              `SELECT dg.account_code AS debit_code, dg.account_name AS debit_name,
                      cg.account_code AS credit_code, cg.account_name AS credit_name
               FROM company_gl_mappings m
               JOIN gl_accounts dg ON dg.id = m.debit_gl_account_id
               JOIN gl_accounts cg ON cg.id = m.credit_gl_account_id
               WHERE m.company_id = ?
                 AND m.event_type = 'DEPRECIATION'
                 AND m.is_active = 1
                 AND (m.financial_book_id IS NULL OR m.financial_book_id = ?)
                 AND (m.asset_class_id IS NULL OR m.asset_class_id = ?)
                 AND (m.category_id IS NULL OR m.category_id = ?)
               ORDER BY
                 CASE WHEN m.financial_book_id = ? THEN 0 ELSE 1 END ASC,
                 CASE WHEN m.asset_class_id = ? THEN 0 ELSE 1 END ASC,
                 CASE WHEN m.category_id = ? THEN 0 ELSE 1 END ASC,
                 m.id ASC
               LIMIT 1`,
              [
                close.company_id,
                close.financial_book_id,
                a.asset_class_id ?? -1,
                a.category_id ?? -1,
                close.financial_book_id,
                a.asset_class_id ?? -1,
                a.category_id ?? -1,
              ]
            );
            const depDebitCode = mappedGl?.debit_code || 'GL-6100-DEP';
            const depDebitName = mappedGl?.debit_name || 'Depreciation Expense';
            const depCreditCode = mappedGl?.credit_code || 'GL-1820-ACCDEP';
            const depCreditName = mappedGl?.credit_name || 'Accumulated Depreciation';

            const depAmtStr = snapVal.periodDepreciation.toFixed(2);
            await tx.execute(insertPostingLineSql, [
              close.company_id,
              close.financial_book_id,
              closeId,
              batchId,
              lineNumber++,
              aid,
              depDebitCode,
              depDebitName,
              `FY ${close.fiscal_year} Depreciation for ${a.asset_number}`,
              depAmtStr,
              '0.00',
              snapVal.currencyCode,
            ]);

            await tx.execute(insertPostingLineSql, [
              close.company_id,
              close.financial_book_id,
              closeId,
              batchId,
              lineNumber++,
              aid,
              depCreditCode,
              depCreditName,
              `FY ${close.fiscal_year} Acc Depreciation for ${a.asset_number}`,
              '0.00',
              depAmtStr,
              snapVal.currencyCode,
            ]);
          }
        }

        // 5. Verify Snapshot-to-GL reconciliation inside transaction before commit
        // Use DECIMAL(18, 4) instead of REAL to avoid 32-bit float precision loss on SQL Server
        const glTotals = (await tx.queryOne<{ total_debit: number; total_credit: number }>(
          `SELECT COALESCE(SUM(CAST(debit_amount AS DECIMAL(18, 4))), 0) as total_debit,
                  COALESCE(SUM(CAST(credit_amount AS DECIMAL(18, 4))), 0) as total_credit
           FROM posting_batch_lines
           WHERE posting_batch_id = ?`,
          [batchId]
        )) || { total_debit: 0, total_credit: 0 };

        const roundedGlDebit = roundToMinor(Number(glTotals.total_debit) || 0);
        const roundedGlCredit = roundToMinor(Number(glTotals.total_credit) || 0);
        if (
          roundedGlDebit !== roundedGlCredit ||
          roundedGlDebit !== totalPeriodDepreciation
        ) {
          throw new Error(
            `GL reconciliation mismatch: debit=${roundedGlDebit}, credit=${roundedGlCredit}, snapshotDep=${totalPeriodDepreciation}`
          );
        }

        const nextEventNum = await getNextCloseEventNumber(tx, closeId);
        await tx.execute(
          `INSERT INTO financial_close_events (close_id, event_number, event_type, from_status, to_status, actor_user_id, reason, occurred_at)
           VALUES (?, ?, 'APPROVED', 'SUBMITTED', 'APPROVED', ?, 'Approved with maker-checker sign-off & snapshots locked', ?)`,
          [closeId, nextEventNum, currentUser.id, now]
        );

        return {
          snapshotsCreated,
          batchNumber,
          totalOpeningNbv,
          totalPeriodDepreciation,
          totalClosingNbv,
          totalGlDebit: roundedGlDebit,
          totalGlCredit: roundedGlCredit,
        };
      });

        return {
          status: 200,
          body: {
            success: true,
            status: 'APPROVED',
            ...approvalResult,
          },
        };
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to approve financial close');
    }
  });

  // Reopen Approved Close (FR-I-003, creates reversal batch)
  app.post('/api/closes/:id/reopen', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const closeId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      const close = await activeDb.queryOne<any>('SELECT * FROM financial_year_closes WHERE id = ?', [closeId]);
      if (!close) return res.status(404).json({ error: 'Close not found' });
      assertTenantAccess(currentUser, close.company_id, 'financial close');
      assertPermissionInScope(currentUser, 'financial.close.reopen', {
        companyId: close.company_id,
        requiresCompanyWide: true,
      });
      if (close.status !== 'APPROVED') {
        return res.status(400).json({ error: 'Only APPROVED closes can be reopened' });
      }

      const now = new Date().toISOString();
      const reopenResult = await activeDb.withTransaction(async (tx) => {
        // 1. Atomically mark existing close as REOPENED (only if still APPROVED)
        const reopenUpd = await tx.execute(
          "UPDATE financial_year_closes SET status = 'REOPENED', updated_at = ? WHERE id = ? AND status = 'APPROVED'",
          [now, closeId]
        );
        if (Number(reopenUpd.rowsAffected) !== 1) {
          throw new HttpError(409, 'Financial year close is no longer in APPROVED status (concurrently reopened).');
        }

        // 2. Mark active posting batches as REVERSED
        await tx.execute(
          "UPDATE posting_batches SET status = 'REVERSED' WHERE close_id = ? AND status = 'RECORDED'",
          [closeId]
        );

        // 3. Create new DRAFT revision for the same FY
        const nextRev = Number(close.revision_number) + 1;
        const newCloseIdRaw = await tx.executeInsert(
          `INSERT INTO financial_year_closes (
            company_id, financial_book_id, period_start, period_end, fiscal_year, revision_number,
            status, prepared_by_user_id, notes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?)`,
          [
            close.company_id,
            close.financial_book_id,
            close.period_start,
            close.period_end,
            close.fiscal_year,
            nextRev,
            currentUser.id,
            `Reopened revision following adjustment by ${currentUser.display_name}`,
            now,
            now,
          ]
        );

        const newCloseId = Number(newCloseIdRaw);

        const nextEventNum = await getNextCloseEventNumber(tx, closeId);
        await tx.execute(
          `INSERT INTO financial_close_events (close_id, event_number, event_type, from_status, to_status, actor_user_id, reason, occurred_at)
           VALUES (?, ?, 'REOPENED', 'APPROVED', 'REOPENED', ?, 'Close reopened for adjustment', ?)`,
          [closeId, nextEventNum, currentUser.id, now]
        );

        await tx.execute(
          `INSERT INTO financial_close_events (close_id, event_number, event_type, from_status, to_status, actor_user_id, reason, occurred_at)
           VALUES (?, 1, 'CREATED', NULL, 'DRAFT', ?, ?, ?)`,
          [newCloseId, currentUser.id, `Reopened revision ${nextRev} initiated from close #${closeId}`, now]
        );

        return { newCloseId, revision: nextRev };
      });

      res.json({ success: true, ...reopenResult });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to reopen financial close');
    }
  });

  // Add Signed Financial Adjustment to Draft Close
  app.post('/api/closes/:id/adjustments', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const closeId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      const { asset_id, adjustment_type, signed_amount, reason } = req.body;

      const close = await activeDb.queryOne<any>('SELECT * FROM financial_year_closes WHERE id = ?', [closeId]);
      if (!close) return res.status(404).json({ error: 'Close not found' });
      assertTenantAccess(currentUser, close.company_id, 'financial close');
      assertPermissionInScope(currentUser, 'financial.adjustments.create', {
        companyId: close.company_id,
        requiresCompanyWide: true,
      });
      if (close.status !== 'DRAFT') {
        return res.status(400).json({ error: 'Adjustments can only be added to a DRAFT close' });
      }

      const assetRow = await activeDb.queryOne<{ company_id: number }>(
        'SELECT company_id FROM assets WHERE id = ?',
        [Number(asset_id)]
      );
      if (!assetRow || assetRow.company_id !== close.company_id) {
        return res.status(403).json({ error: 'Asset does not belong to close legal entity' });
      }

      const profile =
        (await activeDb.queryOne<any>(
          `SELECT id
           FROM asset_financial_profiles
           WHERE asset_id = ?
             AND financial_book_id = ?
             AND effective_from <= ?
           ORDER BY effective_from DESC, profile_revision DESC
           LIMIT 1`,
          [asset_id, close.financial_book_id, close.period_end]
        )) ||
        (await activeDb.queryOne<any>(
          `SELECT id
           FROM asset_financial_profiles
           WHERE asset_id = ?
             AND financial_book_id = ?
           ORDER BY effective_from ASC, profile_revision ASC
           LIMIT 1`,
          [asset_id, close.financial_book_id]
        ));

      if (!profile) {
        return res.status(404).json({
          error: `Asset financial profile not found for financial book #${close.financial_book_id}`,
        });
      }

      const now = new Date().toISOString();
      await activeDb.execute(
        `INSERT INTO financial_adjustments (
          company_id, financial_book_id, close_id, asset_id, profile_id,
          adjustment_type, signed_amount, currency_code, status, reason, created_by_user_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'INR', 'DRAFT', ?, ?, ?)`,
        [
          close.company_id,
          close.financial_book_id,
          closeId,
          asset_id,
          profile.id,
          adjustment_type,
          String(signed_amount),
          reason,
          currentUser.id,
          now,
        ]
      );

      res.json({ success: true });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to record financial adjustment');
    }
  });
}
