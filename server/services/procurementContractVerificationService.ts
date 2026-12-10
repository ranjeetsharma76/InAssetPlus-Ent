/**
 * AssetPlus Enterprise Edition — Wave 6F Procurement, Contracts, Warranties & Physical Verification Governance Service
 *
 * Provider-independent (SQLite + Microsoft SQL Server) service implementing:
 *  - Procurement-to-Asset Capitalization: GRN receipts (`procurement_receipts`), partial/full receiving,
 *    exact-BigInt 3-way match variance hold & override, financial period lock enforcement, real asset minting
 *    with primary-book financial profiles, balanced GL capitalization entries, and live budget actualization.
 *  - Warranty Claims & Contract SLA Governance (`asset_warranty_claims`, `contract_sla_logs`), coverage window
 *    validation, claim lifecycle state machine, and uncovered high-value / expiring coverage analytics.
 *  - Physical Verification Governance: unrecorded/found ghost assets (`verification_found_assets`), batch
 *    barcode/QR scan reconciliation, and maker-checker campaign closure with SHA-256 sign-off certificate hash.
 */

import crypto from 'crypto';
import { HttpError } from '../authHelpers.ts';
import { buildUpsertSql } from '../database/dialectSql.ts';
import { IDatabaseProvider, ITransactionContext } from '../database/types.ts';
import { recordMasterAudit } from './enterpriseMasterDataService.ts';
import {
  deriveFiscalYearFromDate,
  paiseToFixed,
  paiseToNumber,
  syncProcurementBudgetCommitmentTx,
  toPaise,
} from './capexBudgetControlService.ts';

async function nextSequenceCodeTx(
  tx: ITransactionContext,
  companyId: number,
  seqName: string,
  prefix: string,
  defaultSeed = 0,
  padWidth = 4
): Promise<{ code: string; value: number }> {
  const now = new Date().toISOString();
  const row = await tx.queryOne<{ last_value: number }>(
    `SELECT last_value FROM asset_number_sequences WHERE company_id = ? AND sequence_name = ?`,
    [companyId, seqName]
  );
  const nextVal = (Number(row?.last_value) || defaultSeed) + 1;
  const upsert = buildUpsertSql(tx.dialect, {
    table: 'asset_number_sequences',
    columns: ['company_id', 'sequence_name', 'last_value', 'updated_at'],
    conflictColumns: ['company_id', 'sequence_name'],
  });
  await tx.execute(
    upsert.sql,
    upsert.buildParams({
      company_id: companyId,
      sequence_name: seqName,
      last_value: nextVal,
      updated_at: now,
    })
  );
  return { code: `${prefix}-${String(nextVal).padStart(padWidth, '0')}`, value: nextVal };
}

// =========================================================================
// 1. PROCUREMENT GRN RECEIPTS, 3-WAY MATCH & CONTROLLED CAPITALIZATION
// =========================================================================

export async function recordProcurementReceipt(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    procurementRequestId: number;
    receivedDate?: string;
    receivedQuantity: number;
    acceptedQuantity: number;
    rejectedQuantity?: number;
    unitCost?: number;
    invoiceNumber?: string | null;
    invoiceDate?: string | null;
    invoiceAmount?: number | null;
    inspectionNotes?: string | null;
    actorUserId: number;
  }
) {
  const { companyId, procurementRequestId, actorUserId } = params;
  const receivedQty = Math.floor(Number(params.receivedQuantity));
  const acceptedQty = Math.floor(Number(params.acceptedQuantity));
  const rejectedQty = Math.floor(Number(params.rejectedQuantity ?? receivedQty - acceptedQty));

  if (!Number.isFinite(receivedQty) || receivedQty <= 0) {
    throw new HttpError(400, 'received_quantity must be a positive integer.');
  }
  if (acceptedQty < 0 || rejectedQty < 0 || acceptedQty + rejectedQty !== receivedQty) {
    throw new HttpError(400, 'accepted_quantity + rejected_quantity must equal received_quantity.');
  }

  return db.withTransaction(async (tx) => {
    const pr = await tx.queryOne<any>(
      `SELECT * FROM procurement_requests WHERE id = ? AND company_id = ?`,
      [procurementRequestId, companyId]
    );
    if (!pr) throw new HttpError(404, 'Procurement request not found in this company.');
    if (pr.status !== 'ORDERED') {
      throw new HttpError(
        409,
        `GRN receipt can only be recorded for ORDERED purchase orders (current status: ${pr.status}).`
      );
    }

    const alreadyReceived = Number(pr.received_quantity || 0);
    const orderedQty = Number(pr.quantity || 1);
    if (alreadyReceived + receivedQty > orderedQty) {
      throw new HttpError(
        409,
        `Over-receipt blocked: ordered ${orderedQty}, already received ${alreadyReceived}, attempted ${receivedQty}.`
      );
    }

    const unitCostPaise = toPaise(
      params.unitCost !== undefined && params.unitCost !== null
        ? params.unitCost
        : pr.estimated_unit_cost
    );
    const expectedInvoicePaise = unitCostPaise * BigInt(acceptedQty);
    const hasInvoice = params.invoiceAmount !== undefined && params.invoiceAmount !== null;
    const invoicePaise = hasInvoice ? toPaise(params.invoiceAmount) : expectedInvoicePaise;
    const variancePaise = invoicePaise - expectedInvoicePaise;
    const absVariance = variancePaise < 0n ? -variancePaise : variancePaise;

    // Tolerance: <= 0.5% (50 bps) or <= 1.00 currency unit
    const tolerancePaise = expectedInvoicePaise / 200n > 100n ? expectedInvoicePaise / 200n : 100n;
    const threeWayStatus: 'MATCHED' | 'VARIANCE_HOLD' =
      hasInvoice && absVariance > tolerancePaise ? 'VARIANCE_HOLD' : 'MATCHED';

    const now = new Date().toISOString();
    const receivedDate = String(params.receivedDate || now.slice(0, 10)).slice(0, 10);
    const grnSeq = await nextSequenceCodeTx(tx, companyId, 'PROC_GRN', `GRN-${receivedDate.slice(0, 4)}`, 0, 5);

    const receiptId = Number(
      await tx.executeInsert(
        `INSERT INTO procurement_receipts (
          company_id, procurement_request_id, grn_number, po_number, received_date,
          received_quantity, accepted_quantity, rejected_quantity, unit_cost,
          invoice_number, invoice_date, invoice_amount, variance_amount,
          three_way_match_status, capitalization_status, capitalized_count,
          inspection_notes, received_by_user_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?, ?, ?)`,
        [
          companyId,
          procurementRequestId,
          grnSeq.code,
          pr.po_number || pr.request_number,
          receivedDate,
          receivedQty,
          acceptedQty,
          rejectedQty,
          paiseToNumber(unitCostPaise),
          params.invoiceNumber ? String(params.invoiceNumber).trim() : null,
          params.invoiceDate ? String(params.invoiceDate).slice(0, 10) : null,
          paiseToNumber(invoicePaise),
          paiseToNumber(variancePaise),
          threeWayStatus,
          params.inspectionNotes ? String(params.inspectionNotes).trim() : null,
          actorUserId,
          now,
          now,
        ]
      )
    );

    const nextTotalReceived = alreadyReceived + receivedQty;
    const nextPrStatus = nextTotalReceived >= orderedQty ? 'RECEIVED' : 'ORDERED';
    await tx.execute(
      `UPDATE procurement_requests
       SET received_quantity = ?,
           status = ?,
           received_at = CASE WHEN ? = 'RECEIVED' THEN ? ELSE received_at END,
           updated_at = ?
       WHERE id = ?`,
      [nextTotalReceived, nextPrStatus, nextPrStatus, now, now, procurementRequestId]
    );

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'PROCUREMENT_RECEIPT',
      targetId: receiptId,
      eventType: 'PROCUREMENT_GRN_RECORDED',
      actorUserId,
      reason: `${grnSeq.code} for ${pr.request_number}: accepted=${acceptedQty}, rejected=${rejectedQty}, 3-way=${threeWayStatus}`,
      after: {
        grn_number: grnSeq.code,
        three_way_match_status: threeWayStatus,
        variance_exact: paiseToFixed(variancePaise),
      },
    });

    const receipt = await tx.queryOne<any>(`SELECT * FROM procurement_receipts WHERE id = ?`, [receiptId]);
    return {
      ...receipt,
      variance_exact: paiseToFixed(variancePaise),
      pr_status: nextPrStatus,
      pr_received_quantity: nextTotalReceived,
    };
  });
}

export async function overrideReceiptVariance(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    receiptId: number;
    reason: string;
    actorUserId: number;
    overrideMakerChecker?: boolean;
  }
) {
  const { companyId, receiptId, actorUserId } = params;
  const reason = String(params.reason || '').trim();
  if (reason.length < 5) {
    throw new HttpError(400, 'Variance override requires a justification reason of at least 5 characters.');
  }

  return db.withTransaction(async (tx) => {
    const receipt = await tx.queryOne<any>(
      `SELECT * FROM procurement_receipts WHERE id = ? AND company_id = ?`,
      [receiptId, companyId]
    );
    if (!receipt) throw new HttpError(404, 'GRN receipt not found.');
    if (receipt.three_way_match_status !== 'VARIANCE_HOLD') {
      throw new HttpError(
        409,
        `Receipt ${receipt.grn_number} is not on VARIANCE_HOLD (current: ${receipt.three_way_match_status}).`
      );
    }
    if (
      Number(receipt.received_by_user_id) === Number(actorUserId) &&
      !params.overrideMakerChecker
    ) {
      throw new HttpError(
        403,
        'Maker-Checker separation violated: the user who logged the GRN cannot override its 3-way match variance hold.'
      );
    }

    const now = new Date().toISOString();
    await tx.execute(
      `UPDATE procurement_receipts
       SET three_way_match_status = 'OVERRIDE_APPROVED',
           variance_override_by_user_id = ?,
           variance_override_reason = ?,
           updated_at = ?
       WHERE id = ?`,
      [actorUserId, reason, now, receiptId]
    );

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'PROCUREMENT_RECEIPT',
      targetId: receiptId,
      eventType: 'PROCUREMENT_VARIANCE_OVERRIDDEN',
      actorUserId,
      reason: `Overrode 3-way match hold on ${receipt.grn_number}: ${reason}`,
    });

    return tx.queryOne<any>(`SELECT * FROM procurement_receipts WHERE id = ?`, [receiptId]);
  });
}

export async function capitalizeProcurementReceipt(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    receiptId: number;
    capitalizationDate?: string;
    serialNumbers?: string[];
    warrantyMonths?: number;
    depreciationMethod?: 'SLM' | 'WDV';
    usefulLifeMonths?: number;
    actorUserId: number;
  }
) {
  const { companyId, receiptId, actorUserId } = params;

  return db.withTransaction(async (tx) => {
    const receipt = await tx.queryOne<any>(
      `SELECT * FROM procurement_receipts WHERE id = ? AND company_id = ?`,
      [receiptId, companyId]
    );
    if (!receipt) throw new HttpError(404, 'GRN receipt not found in this company.');

    if (receipt.capitalization_status === 'CAPITALIZED') {
      throw new HttpError(409, `GRN ${receipt.grn_number} has already been capitalized.`);
    }
    if (receipt.three_way_match_status === 'VARIANCE_HOLD') {
      throw new HttpError(
        409,
        `Cannot capitalize GRN ${receipt.grn_number} while 3-way invoice match is on VARIANCE_HOLD.`
      );
    }
    const acceptedQty = Number(receipt.accepted_quantity || 0);
    if (acceptedQty <= 0) {
      throw new HttpError(400, 'GRN has zero accepted quantity to capitalize.');
    }

    const pr = await tx.queryOne<any>(
      `SELECT * FROM procurement_requests WHERE id = ? AND company_id = ?`,
      [receipt.procurement_request_id, companyId]
    );
    if (!pr) throw new HttpError(404, 'Parent procurement request not found.');

    const now = new Date().toISOString();
    const capDate = String(params.capitalizationDate || receipt.received_date || now.slice(0, 10)).slice(0, 10);

    // Check closed financial period lock
    const closedPeriod = await tx.queryOne<{ id: number; period_code: string }>(
      `SELECT id, period_code FROM financial_periods
       WHERE company_id = ? AND status = 'CLOSED'
         AND period_start <= ? AND period_end >= ?
       LIMIT 1`,
      [companyId, capDate, capDate]
    );
    if (closedPeriod) {
      throw new HttpError(
        409,
        `Capitalization date ${capDate} falls inside closed financial period ${closedPeriod.period_code}.`
      );
    }

    // Resolve site & category
    const stockroom = pr.target_stockroom_id
      ? await tx.queryOne<{ site_id: number }>(
          `SELECT site_id FROM stockrooms WHERE id = ? AND company_id = ?`,
          [pr.target_stockroom_id, companyId]
        )
      : undefined;
    const fallbackSite = await tx.queryOne<{ id: number }>(
      `SELECT id FROM sites WHERE company_id = ? ORDER BY id ASC LIMIT 1`,
      [companyId]
    );
    const siteId = stockroom?.site_id || fallbackSite?.id;
    if (!siteId) throw new HttpError(400, 'No site available in company for asset capitalization.');

    const fallbackCat = await tx.queryOne<{ id: number }>(
      `SELECT id FROM asset_categories ORDER BY id ASC LIMIT 1`
    );
    const categoryId = pr.category_id || fallbackCat?.id;
    if (!categoryId) throw new HttpError(400, 'No asset category configured.');

    // Resolve primary financial book (optional if company has one configured)
    const primaryBook = await tx.queryOne<{ id: number }>(
      `SELECT id FROM financial_books WHERE company_id = ? ORDER BY is_primary DESC, id ASC LIMIT 1`,
      [companyId]
    );

    const warrantyMonths = Math.max(0, Math.floor(Number(params.warrantyMonths ?? 12)));
    let warrantyEndDate: string | null = null;
    if (warrantyMonths > 0) {
      const wd = new Date(`${capDate}T00:00:00Z`);
      if (!Number.isNaN(wd.getTime())) {
        wd.setUTCMonth(wd.getUTCMonth() + warrantyMonths);
        warrantyEndDate = wd.toISOString().slice(0, 10);
      }
    }

    const totalInvoicePaise = toPaise(
      receipt.invoice_amount !== null && receipt.invoice_amount !== undefined
        ? receipt.invoice_amount
        : Number(receipt.unit_cost) * acceptedQty
    );
    // Allocate total exact cost evenly across acceptedQty, putting remainder paise on first asset
    const baseUnitPaise = totalInvoicePaise / BigInt(acceptedQty);
    const remainderPaise = totalInvoicePaise - baseUnitPaise * BigInt(acceptedQty);

    const serials = Array.isArray(params.serialNumbers) ? params.serialNumbers : [];
    const mintedAssetIds: number[] = [];
    const lifeMonths = Math.max(
      12,
      Math.floor(Number(params.usefulLifeMonths ?? (pr.asset_domain === 'EAM' ? 120 : 48)))
    );
    const depMethod = params.depreciationMethod === 'WDV' ? 'WDV' : 'SLM';

    for (let i = 0; i < acceptedQty; i++) {
      const assetCostPaise = baseUnitPaise + (i === 0 ? remainderPaise : 0n);
      const prefix = pr.asset_domain === 'EAM' ? 'EAM-CAP' : 'INA-CAP';
      const seq = await nextSequenceCodeTx(tx, companyId, 'ASSET', prefix, 100, 6);
      const assetTag = `TAG-${String(seq.value).padStart(5, '0')}`;
      const serial = serials[i] ? String(serials[i]).trim() : `SN-${receipt.grn_number}-${i + 1}`;
      const subType = pr.asset_domain === 'EAM' ? 'EQUIPMENT' : 'HARDWARE';

      const newAssetId = Number(
        await tx.executeInsert(
          `INSERT INTO assets (
            company_id, asset_number, asset_tag, name, description, category_id, serial_number,
            site_id, department_id, cost_center_id, acquisition_vendor_id,
            purchase_order_number, po_date, received_date, invoice_number, invoice_date,
            acquisition_date, acquisition_cost, currency_code, capitalization_type, ownership_type,
            status, condition_code, warranty_end_date, asset_domain, asset_sub_type, stockroom_id,
            created_at, created_by_user_id, updated_at, updated_by_user_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 'CAPITALIZED', 'OWNED', 'IN_STOCK', 'EXCELLENT', ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            companyId,
            seq.code,
            assetTag,
            acceptedQty > 1 ? `${pr.title} #${i + 1}` : pr.title,
            `Capitalized via ${receipt.grn_number} (${pr.request_number})`,
            categoryId,
            serial,
            siteId,
            pr.department_id || null,
            pr.cost_center_id || null,
            pr.vendor_id || null,
            receipt.po_number || pr.po_number || pr.request_number,
            pr.po_date || null,
            receipt.received_date,
            receipt.invoice_number || null,
            receipt.invoice_date || null,
            capDate,
            paiseToFixed(assetCostPaise),
            warrantyEndDate,
            pr.asset_domain,
            subType,
            pr.target_stockroom_id || null,
            now,
            actorUserId,
            now,
            actorUserId,
          ]
        )
      );
      mintedAssetIds.push(newAssetId);

      if (pr.asset_domain === 'EAM') {
        await tx.execute(
          `INSERT INTO eam_asset_profiles (asset_id, eam_class, criticality, meter_type, current_meter_reading, meter_unit, pm_frequency_days, safety_compliance_status, updated_at)
           VALUES (?, 'MACHINERY', 'MEDIUM', 'HOURS', 0, 'hrs', 90, 'CERTIFIED', ?)`,
          [newAssetId, now]
        );
      } else {
        await tx.execute(
          `INSERT INTO itam_hardware_profiles (asset_id, os_name, compliance_status, mdm_enrolled, last_discovery_at, updated_at)
           VALUES (?, 'Pending Provisioning', 'COMPLIANT', 1, ?, ?)`,
          [newAssetId, now, now]
        );
      }

      if (primaryBook) {
        const residualPaise = (assetCostPaise * 5n) / 100n;
        await tx.execute(
          `INSERT INTO asset_financial_profiles (
            company_id, asset_id, financial_book_id, profile_revision,
            capitalization_date, in_service_date, capitalization_basis,
            depreciable_cost, currency_code, residual_value, useful_life_months,
            book_method, depreciation_start_convention, effective_from,
            change_reason, created_by_user_id, created_at
          ) VALUES (?, ?, ?, 1, ?, ?, 'CAPITALIZED', ?, 'INR', ?, ?, ?, 'NEXT_MONTH', ?, ?, ?, ?)`,
          [
            companyId,
            newAssetId,
            primaryBook.id,
            capDate,
            capDate,
            paiseToFixed(assetCostPaise),
            paiseToFixed(residualPaise),
            lifeMonths,
            depMethod,
            capDate,
            `Procurement GRN capitalization (${receipt.grn_number})`,
            actorUserId,
            now,
          ]
        );
      }
    }

    // Post balanced double-entry capitalization GL transaction if primary book exists
    let glTransactionId: number | null = null;
    if (primaryBook && totalInvoicePaise > 0n) {
      const fy = pr.fiscal_year || deriveFiscalYearFromDate(capDate);
      const txNum = `CAP-${receipt.grn_number}`;
      const postingKey = `PROC-GRN-CAP-${companyId}-${receiptId}`;
      glTransactionId = Number(
        await tx.executeInsert(
          `INSERT INTO asset_financial_transactions (
            company_id, financial_book_id, asset_id, transaction_number, posting_key,
            transaction_type, effective_date, fiscal_year, amount, currency_code, status,
            supporting_doc_ref, reason, prepared_by_user_id, approved_by_user_id, approved_at,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'ADDITIONAL_CAPITALIZATION', ?, ?, ?, 'INR', 'POSTED', ?, ?, ?, ?, ?, ?, ?)`,
          [
            companyId,
            primaryBook.id,
            mintedAssetIds[0],
            txNum,
            postingKey,
            capDate,
            fy,
            paiseToFixed(totalInvoicePaise),
            receipt.grn_number,
            `Capitalized ${acceptedQty} asset(s) from ${pr.request_number} / ${receipt.grn_number}`,
            actorUserId,
            actorUserId,
            now,
            now,
            now,
          ]
        )
      );

      await tx.execute(
        `INSERT INTO asset_financial_gl_entries (
          company_id, financial_book_id, transaction_id, line_number,
          account_code, account_name, cost_center_id, description,
          debit_amount, credit_amount, currency_code, created_at
        ) VALUES (?, ?, ?, 1, '150000', 'Fixed Assets Gross Block', ?, ?, ?, '0.00', 'INR', ?)`,
        [
          companyId,
          primaryBook.id,
          glTransactionId,
          pr.cost_center_id || null,
          `Capitalize ${acceptedQty}x ${pr.title} (${receipt.grn_number})`,
          paiseToFixed(totalInvoicePaise),
          now,
        ]
      );
      await tx.execute(
        `INSERT INTO asset_financial_gl_entries (
          company_id, financial_book_id, transaction_id, line_number,
          account_code, account_name, cost_center_id, description,
          debit_amount, credit_amount, currency_code, created_at
        ) VALUES (?, ?, ?, 2, '211000', 'GRNI / AP Capital Clearing', ?, ?, '0.00', ?, 'INR', ?)`,
        [
          companyId,
          primaryBook.id,
          glTransactionId,
          pr.cost_center_id || null,
          `GRN clearing for ${receipt.invoice_number || receipt.grn_number}`,
          paiseToFixed(totalInvoicePaise),
          now,
        ]
      );
    }

    await tx.execute(
      `UPDATE procurement_receipts
       SET capitalization_status = 'CAPITALIZED',
           capitalized_count = ?,
           capitalized_at = ?,
           capitalized_by_user_id = ?,
           updated_at = ?
       WHERE id = ?`,
      [mintedAssetIds.length, now, actorUserId, now, receiptId]
    );

    await tx.execute(
      `UPDATE procurement_requests
       SET capitalized_quantity = COALESCE(capitalized_quantity, 0) + ?, updated_at = ?
       WHERE id = ?`,
      [mintedAssetIds.length, now, pr.id]
    );

    // Sync Wave 6G budget commitments to ACTUALIZED
    const expenseType: 'CAPEX' | 'OPEX' =
      pr.item_type === 'SPARE_PART' || pr.item_type === 'SOFTWARE' ? 'OPEX' : 'CAPEX';
    await syncProcurementBudgetCommitmentTx(tx, {
      companyId,
      procurementRequestId: pr.id,
      requestNumber: pr.request_number,
      fiscalYear: pr.fiscal_year || deriveFiscalYearFromDate(capDate),
      assetDomain: pr.asset_domain === 'EAM' ? 'EAM' : 'ITAM',
      expenseType,
      departmentId: pr.department_id || null,
      costCenterId: pr.cost_center_id || null,
      capexPlanId: pr.capex_plan_id || null,
      targetStage: 'ACTUALIZED',
      amountPaise: totalInvoicePaise,
      receiptId,
      actorUserId,
      notes: `Actualized via GRN ${receipt.grn_number}`,
    });

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'PROCUREMENT_RECEIPT',
      targetId: receiptId,
      eventType: 'PROCUREMENT_GRN_CAPITALIZED',
      actorUserId,
      reason: `Capitalized ${mintedAssetIds.length} asset(s) from ${receipt.grn_number} (${paiseToFixed(
        totalInvoicePaise
      )})`,
      after: {
        minted_asset_ids: mintedAssetIds,
        gl_transaction_id: glTransactionId,
        total_capitalized_exact: paiseToFixed(totalInvoicePaise),
      },
    });

    return {
      receipt_id: receiptId,
      grn_number: receipt.grn_number,
      minted_asset_ids: mintedAssetIds,
      gl_transaction_id: glTransactionId,
      total_capitalized: paiseToNumber(totalInvoicePaise),
      total_capitalized_exact: paiseToFixed(totalInvoicePaise),
    };
  });
}

export async function listProcurementReceipts(
  db: IDatabaseProvider,
  companyId: number,
  procurementRequestId?: number,
  assetDomain?: string
) {
  const clauses = ['r.company_id = ?'];
  const params: any[] = [companyId];
  if (procurementRequestId) {
    clauses.push('r.procurement_request_id = ?');
    params.push(procurementRequestId);
  }
  if (assetDomain && (assetDomain === 'ITAM' || assetDomain === 'EAM')) {
    clauses.push("COALESCE(pr.asset_domain, 'ITAM') = ?");
    params.push(assetDomain);
  }
  return db.queryAll<any>(
    `SELECT r.*, pr.request_number, pr.title AS request_title, pr.asset_domain,
            u.display_name AS received_by_name
     FROM procurement_receipts r
     JOIN procurement_requests pr ON pr.id = r.procurement_request_id
     LEFT JOIN users u ON u.id = r.received_by_user_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY r.created_at DESC`,
    params
  );
}

// =========================================================================
// 2. WARRANTY CLAIMS & CONTRACT SLA GOVERNANCE
// =========================================================================

const VALID_CLAIM_TRANSITIONS: Record<string, string[]> = {
  SUBMITTED: ['VENDOR_ACKNOWLEDGED', 'IN_REPAIR', 'REPLACEMENT_APPROVED', 'REJECTED'],
  VENDOR_ACKNOWLEDGED: ['IN_REPAIR', 'REPLACEMENT_APPROVED', 'RESOLVED', 'REJECTED'],
  IN_REPAIR: ['RESOLVED', 'REPLACEMENT_APPROVED', 'REJECTED'],
  REPLACEMENT_APPROVED: ['RESOLVED', 'CLOSED'],
  RESOLVED: ['CLOSED'],
  REJECTED: ['CLOSED'],
  CLOSED: [],
};

export async function createWarrantyClaim(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    assetId: number;
    contractId?: number | null;
    vendorId?: number | null;
    coverageType?: 'OEM_WARRANTY' | 'EXTENDED_WARRANTY' | 'AMC' | 'SLA';
    claimDate?: string;
    issueSummary: string;
    failureCategory?: string | null;
    claimedAmount?: number;
    vendorTicketRef?: string | null;
    allowOutOfWindowOverride?: boolean;
    actorUserId: number;
  }
) {
  const { companyId, assetId, actorUserId } = params;
  const issueSummary = String(params.issueSummary || '').trim();
  if (!issueSummary) throw new HttpError(400, 'issue_summary is required.');

  const coverageType = String(params.coverageType || 'OEM_WARRANTY').toUpperCase();
  if (!['OEM_WARRANTY', 'EXTENDED_WARRANTY', 'AMC', 'SLA'].includes(coverageType)) {
    throw new HttpError(400, 'Invalid coverage_type.');
  }

  return db.withTransaction(async (tx) => {
    const asset = await tx.queryOne<any>(
      `SELECT id, company_id, asset_number, name, warranty_end_date, amc_end_date, contract_id, acquisition_vendor_id
       FROM assets WHERE id = ? AND company_id = ?`,
      [assetId, companyId]
    );
    if (!asset) throw new HttpError(404, 'Asset not found in this company.');

    const now = new Date().toISOString();
    const claimDate = String(params.claimDate || now.slice(0, 10)).slice(0, 10);

    let effectiveContractId = params.contractId ? Number(params.contractId) : asset.contract_id || null;
    let effectiveVendorId = params.vendorId ? Number(params.vendorId) : asset.acquisition_vendor_id || null;

    if (coverageType === 'OEM_WARRANTY') {
      if (asset.warranty_end_date && claimDate > String(asset.warranty_end_date) && !params.allowOutOfWindowOverride) {
        throw new HttpError(
          409,
          `OEM warranty expired on ${asset.warranty_end_date}. Provide allow_out_of_window_override or file under an active AMC/Extended Warranty.`
        );
      }
    } else if (effectiveContractId) {
      const contract = await tx.queryOne<any>(
        `SELECT id, company_id, vendor_id, start_date, end_date, status FROM contracts WHERE id = ?`,
        [effectiveContractId]
      );
      if (!contract || Number(contract.company_id) !== companyId) {
        throw new HttpError(400, 'Referenced contract does not belong to this company.');
      }
      if (
        (contract.status === 'TERMINATED' || (contract.end_date && claimDate > String(contract.end_date))) &&
        !params.allowOutOfWindowOverride
      ) {
        throw new HttpError(
          409,
          `Contract coverage is not active on ${claimDate} (status=${contract.status}, end_date=${contract.end_date}).`
        );
      }
      if (!effectiveVendorId && contract.vendor_id) {
        effectiveVendorId = Number(contract.vendor_id);
      }
    }

    const seq = await nextSequenceCodeTx(tx, companyId, 'WARRANTY_CLAIM', `WCL-${claimDate.slice(0, 4)}`, 0, 5);
    const claimedPaise = toPaise(params.claimedAmount ?? 0);
    if (claimedPaise < 0n) throw new HttpError(400, 'claimed_amount cannot be negative.');

    const slaDueAt = new Date(Date.now() + 48 * 3600 * 1000).toISOString();
    const claimId = Number(
      await tx.executeInsert(
        `INSERT INTO asset_warranty_claims (
          company_id, claim_number, asset_id, contract_id, vendor_id, coverage_type,
          claim_date, issue_summary, failure_category, status, claimed_amount, recovered_amount,
          vendor_ticket_ref, sla_response_due_at, created_by_user_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTED', ?, 0, ?, ?, ?, ?, ?)`,
        [
          companyId,
          seq.code,
          assetId,
          effectiveContractId,
          effectiveVendorId,
          coverageType,
          claimDate,
          issueSummary,
          params.failureCategory ? String(params.failureCategory).trim() : null,
          paiseToNumber(claimedPaise),
          params.vendorTicketRef ? String(params.vendorTicketRef).trim() : null,
          slaDueAt,
          actorUserId,
          now,
          now,
        ]
      )
    );

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'WARRANTY_CLAIM',
      targetId: claimId,
      eventType: 'WARRANTY_CLAIM_CREATED',
      actorUserId,
      reason: `${seq.code} filed for ${asset.asset_number} (${coverageType})`,
      after: { claim_number: seq.code, claimed_exact: paiseToFixed(claimedPaise) },
    });

    return tx.queryOne<any>(`SELECT * FROM asset_warranty_claims WHERE id = ?`, [claimId]);
  });
}

export async function updateWarrantyClaim(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    claimId: number;
    nextStatus: string;
    recoveredAmount?: number;
    vendorTicketRef?: string | null;
    resolutionNotes?: string | null;
    actorUserId: number;
  }
) {
  const { companyId, claimId, actorUserId } = params;
  const nextStatus = String(params.nextStatus || '').toUpperCase();

  return db.withTransaction(async (tx) => {
    const existing = await tx.queryOne<any>(
      `SELECT * FROM asset_warranty_claims WHERE id = ? AND company_id = ?`,
      [claimId, companyId]
    );
    if (!existing) throw new HttpError(404, 'Warranty claim not found.');

    const currentStatus = String(existing.status);
    if (nextStatus !== currentStatus) {
      const allowed = VALID_CLAIM_TRANSITIONS[currentStatus] || [];
      if (!allowed.includes(nextStatus)) {
        throw new HttpError(
          409,
          `Invalid warranty claim transition: cannot move from ${currentStatus} to ${nextStatus}.`
        );
      }
    }

    const recoveredPaise =
      params.recoveredAmount !== undefined && params.recoveredAmount !== null
        ? toPaise(params.recoveredAmount)
        : toPaise(existing.recovered_amount);
    if (recoveredPaise < 0n) throw new HttpError(400, 'recovered_amount cannot be negative.');

    const now = new Date().toISOString();
    const resolvedAt =
      nextStatus === 'RESOLVED' || nextStatus === 'CLOSED'
        ? existing.resolved_at || now
        : existing.resolved_at;

    await tx.execute(
      `UPDATE asset_warranty_claims
       SET status = ?,
           recovered_amount = ?,
           vendor_ticket_ref = COALESCE(?, vendor_ticket_ref),
           resolution_notes = COALESCE(?, resolution_notes),
           resolved_at = ?,
           updated_at = ?
       WHERE id = ?`,
      [
        nextStatus,
        paiseToNumber(recoveredPaise),
        params.vendorTicketRef !== undefined ? params.vendorTicketRef : null,
        params.resolutionNotes !== undefined ? params.resolutionNotes : null,
        resolvedAt,
        now,
        claimId,
      ]
    );

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'WARRANTY_CLAIM',
      targetId: claimId,
      eventType: `WARRANTY_CLAIM_${nextStatus}`,
      actorUserId,
      reason: `${existing.claim_number}: ${currentStatus} -> ${nextStatus}`,
      after: { status: nextStatus, recovered_exact: paiseToFixed(recoveredPaise) },
    });

    return tx.queryOne<any>(`SELECT * FROM asset_warranty_claims WHERE id = ?`, [claimId]);
  });
}

export async function listWarrantyClaims(db: IDatabaseProvider, companyId: number, assetDomain?: string) {
  const clauses = ['wc.company_id = ?'];
  const params: any[] = [companyId];
  if (assetDomain && (assetDomain === 'ITAM' || assetDomain === 'EAM')) {
    clauses.push("COALESCE(a.asset_domain, 'ITAM') = ?");
    params.push(assetDomain);
  }
  return db.queryAll<any>(
    `SELECT wc.*, a.asset_number, a.name AS asset_name, a.asset_domain, c.contract_number, v.name AS vendor_name
     FROM asset_warranty_claims wc
     JOIN assets a ON a.id = wc.asset_id
     LEFT JOIN contracts c ON c.id = wc.contract_id
     LEFT JOIN vendors v ON v.id = wc.vendor_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY wc.created_at DESC`,
    params
  );
}

export async function logContractSlaEvaluation(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    contractId: number;
    evaluationPeriod: string;
    slaMetric: string;
    targetValue: string;
    actualValue: string;
    status: 'MET' | 'WARNING' | 'BREACHED';
    penaltyCreditAmount?: number;
    notes?: string | null;
    actorUserId: number;
  }
) {
  const { companyId, contractId, actorUserId } = params;
  const status = String(params.status || 'MET').toUpperCase();
  if (!['MET', 'WARNING', 'BREACHED'].includes(status)) {
    throw new HttpError(400, 'status must be MET, WARNING, or BREACHED.');
  }
  const penaltyPaise = toPaise(params.penaltyCreditAmount ?? 0);
  if (penaltyPaise < 0n) throw new HttpError(400, 'penalty_credit_amount cannot be negative.');

  return db.withTransaction(async (tx) => {
    const contract = await tx.queryOne<any>(
      `SELECT id, company_id, contract_number FROM contracts WHERE id = ? AND company_id = ?`,
      [contractId, companyId]
    );
    if (!contract) throw new HttpError(404, 'Contract not found in this company.');

    const now = new Date().toISOString();
    const id = Number(
      await tx.executeInsert(
        `INSERT INTO contract_sla_logs (
          company_id, contract_id, evaluation_period, sla_metric, target_value,
          actual_value, status, penalty_credit_amount, notes, logged_by_user_id, logged_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          companyId,
          contractId,
          String(params.evaluationPeriod || '').trim() || now.slice(0, 7),
          String(params.slaMetric || '').trim() || 'Availability SLA',
          String(params.targetValue || '').trim() || '99.5%',
          String(params.actualValue || '').trim() || '99.5%',
          status,
          paiseToNumber(penaltyPaise),
          params.notes ? String(params.notes).trim() : null,
          actorUserId,
          now,
        ]
      )
    );

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'CONTRACT',
      targetId: contractId,
      eventType: `CONTRACT_SLA_${status}`,
      actorUserId,
      reason: `${contract.contract_number} SLA ${params.slaMetric}: ${status} (penalty credit ${paiseToFixed(
        penaltyPaise
      )})`,
    });

    return tx.queryOne<any>(`SELECT * FROM contract_sla_logs WHERE id = ?`, [id]);
  });
}

export async function listContractSlaLogs(
  db: IDatabaseProvider,
  companyId: number,
  contractId?: number
) {
  const clauses = ['l.company_id = ?'];
  const params: any[] = [companyId];
  if (contractId) {
    clauses.push('l.contract_id = ?');
    params.push(contractId);
  }
  return db.queryAll<any>(
    `SELECT l.*, c.contract_number, c.title AS contract_title, v.name AS vendor_name
     FROM contract_sla_logs l
     JOIN contracts c ON c.id = l.contract_id
     LEFT JOIN vendors v ON v.id = c.vendor_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY l.logged_at DESC`,
    params
  );
}

export async function getWarrantyAndContractGovernanceSummary(
  db: IDatabaseProvider,
  companyId: number
) {
  const today = new Date().toISOString().slice(0, 10);
  const in60Days = new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10);

  const [claims, slaLogs, assets] = await Promise.all([
    db.queryAll<any>(`SELECT * FROM asset_warranty_claims WHERE company_id = ?`, [companyId]),
    db.queryAll<any>(`SELECT * FROM contract_sla_logs WHERE company_id = ?`, [companyId]),
    db.queryAll<any>(
      `SELECT id, asset_number, name, acquisition_cost, warranty_end_date, amc_end_date, contract_id
       FROM assets WHERE company_id = ? AND status NOT IN ('DISPOSED','WRITTEN_OFF','RETIRED')`,
      [companyId]
    ),
  ]);

  let totalClaimedPaise = 0n;
  let totalRecoveredPaise = 0n;
  let openClaims = 0;
  for (const c of claims) {
    totalClaimedPaise += toPaise(c.claimed_amount);
    totalRecoveredPaise += toPaise(c.recovered_amount);
    if (!['RESOLVED', 'REJECTED', 'CLOSED'].includes(c.status)) openClaims++;
  }

  let slaBreaches = 0;
  let penaltyCreditsPaise = 0n;
  for (const l of slaLogs) {
    if (l.status === 'BREACHED') slaBreaches++;
    penaltyCreditsPaise += toPaise(l.penalty_credit_amount);
  }

  let uncoveredAssetsCount = 0;
  let uncoveredExposurePaise = 0n;
  let expiringWarrantiesCount = 0;

  for (const a of assets) {
    const wEnd = a.warranty_end_date ? String(a.warranty_end_date) : null;
    const amcEnd = a.amc_end_date ? String(a.amc_end_date) : null;
    const hasActiveWarranty = Boolean(wEnd && wEnd >= today);
    const hasActiveAmc = Boolean((amcEnd && amcEnd >= today) || a.contract_id);
    if (wEnd && wEnd >= today && wEnd <= in60Days) {
      expiringWarrantiesCount++;
    }
    if (!hasActiveWarranty && !hasActiveAmc) {
      uncoveredAssetsCount++;
      uncoveredExposurePaise += toPaise(a.acquisition_cost);
    }
  }

  return {
    total_claims: claims.length,
    open_claims: openClaims,
    total_claimed_amount: paiseToNumber(totalClaimedPaise),
    total_claimed_exact: paiseToFixed(totalClaimedPaise),
    total_recovered_amount: paiseToNumber(totalRecoveredPaise),
    total_recovered_exact: paiseToFixed(totalRecoveredPaise),
    sla_evaluations_count: slaLogs.length,
    sla_breaches_count: slaBreaches,
    total_penalty_credits: paiseToNumber(penaltyCreditsPaise),
    total_penalty_credits_exact: paiseToFixed(penaltyCreditsPaise),
    expiring_warranties_60d: expiringWarrantiesCount,
    uncovered_assets_count: uncoveredAssetsCount,
    uncovered_exposure_value: paiseToNumber(uncoveredExposurePaise),
    uncovered_exposure_exact: paiseToFixed(uncoveredExposurePaise),
  };
}

// =========================================================================
// 3. PHYSICAL VERIFICATION GOVERNANCE (FOUND ASSETS, BATCH SCANS, SIGN-OFF)
// =========================================================================

export async function recordFoundUnrecordedAsset(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    campaignId: number;
    foundTagOrSerial: string;
    observedName: string;
    observedCategory?: string | null;
    observedSiteId?: number | null;
    observedLocationText?: string | null;
    observedCustodianText?: string | null;
    conditionObserved?: string;
    photoUrl?: string | null;
    actorUserId: number;
  }
) {
  const { companyId, campaignId, actorUserId } = params;
  const tag = String(params.foundTagOrSerial || '').trim();
  const name = String(params.observedName || '').trim();
  if (!tag || !name) {
    throw new HttpError(400, 'found_tag_or_serial and observed_name are required.');
  }
  const cond = String(params.conditionObserved || 'GOOD').toUpperCase();
  if (!['EXCELLENT', 'GOOD', 'FAIR', 'POOR', 'DAMAGED'].includes(cond)) {
    throw new HttpError(400, 'Invalid condition_observed value.');
  }

  return db.withTransaction(async (tx) => {
    const campaign = await tx.queryOne<any>(
      `SELECT id, company_id, status FROM verification_campaigns WHERE id = ? AND company_id = ?`,
      [campaignId, companyId]
    );
    if (!campaign) throw new HttpError(404, 'Verification campaign not found in this company.');
    if (campaign.status === 'COMPLETED' || campaign.status === 'CANCELLED') {
      throw new HttpError(409, `Cannot log found assets against a ${campaign.status} campaign.`);
    }

    const now = new Date().toISOString();
    const id = Number(
      await tx.executeInsert(
        `INSERT INTO verification_found_assets (
          company_id, campaign_id, found_tag_or_serial, observed_name, observed_category,
          observed_site_id, observed_location_text, observed_custodian_text, condition_observed,
          photo_url, status, reported_by_user_id, reported_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
        [
          companyId,
          campaignId,
          tag,
          name,
          params.observedCategory ? String(params.observedCategory).trim() : null,
          params.observedSiteId ? Number(params.observedSiteId) : null,
          params.observedLocationText ? String(params.observedLocationText).trim() : null,
          params.observedCustodianText ? String(params.observedCustodianText).trim() : null,
          cond,
          params.photoUrl ? String(params.photoUrl).trim() : null,
          actorUserId,
          now,
        ]
      )
    );

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'VERIFICATION_FOUND_ASSET',
      targetId: id,
      eventType: 'FOUND_UNRECORDED_ASSET_LOGGED',
      actorUserId,
      reason: `Logged unrecorded asset ${tag} (${name}) in campaign #${campaignId}`,
    });

    return tx.queryOne<any>(`SELECT * FROM verification_found_assets WHERE id = ?`, [id]);
  });
}

export async function resolveFoundUnrecordedAsset(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    foundAssetId: number;
    resolutionStatus: 'MATCHED_TO_EXISTING' | 'REGISTERED_NEW_ASSET' | 'WRITTEN_OFF_UNOWNED';
    matchedAssetId?: number | null;
    resolutionNotes?: string | null;
    actorUserId: number;
  }
) {
  const { companyId, foundAssetId, actorUserId } = params;
  const status = String(params.resolutionStatus || '').toUpperCase();
  if (!['MATCHED_TO_EXISTING', 'REGISTERED_NEW_ASSET', 'WRITTEN_OFF_UNOWNED'].includes(status)) {
    throw new HttpError(400, 'Invalid resolution status for found asset.');
  }

  return db.withTransaction(async (tx) => {
    const found = await tx.queryOne<any>(
      `SELECT * FROM verification_found_assets WHERE id = ? AND company_id = ?`,
      [foundAssetId, companyId]
    );
    if (!found) throw new HttpError(404, 'Found asset record not found.');
    if (found.status !== 'OPEN') {
      throw new HttpError(409, `Found asset #${foundAssetId} is already resolved (${found.status}).`);
    }

    let matchedId: number | null = null;
    if (status === 'MATCHED_TO_EXISTING') {
      if (!params.matchedAssetId) {
        throw new HttpError(400, 'matched_asset_id is required when resolving as MATCHED_TO_EXISTING.');
      }
      const target = await tx.queryOne<{ id: number; company_id: number }>(
        `SELECT id, company_id FROM assets WHERE id = ?`,
        [Number(params.matchedAssetId)]
      );
      if (!target || Number(target.company_id) !== companyId) {
        throw new HttpError(400, 'Matched asset does not belong to this company.');
      }
      matchedId = target.id;
    }

    const now = new Date().toISOString();
    await tx.execute(
      `UPDATE verification_found_assets
       SET status = ?, matched_asset_id = ?, resolution_notes = ?, resolved_by_user_id = ?, resolved_at = ?
       WHERE id = ?`,
      [
        status,
        matchedId,
        params.resolutionNotes ? String(params.resolutionNotes).trim() : null,
        actorUserId,
        now,
        foundAssetId,
      ]
    );

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'VERIFICATION_FOUND_ASSET',
      targetId: foundAssetId,
      eventType: `FOUND_ASSET_${status}`,
      actorUserId,
      reason: `Resolved found asset ${found.found_tag_or_serial} as ${status}`,
    });

    return tx.queryOne<any>(`SELECT * FROM verification_found_assets WHERE id = ?`, [foundAssetId]);
  });
}

export async function listFoundUnrecordedAssets(
  db: IDatabaseProvider,
  companyId: number,
  campaignId?: number,
  assetDomain?: string
) {
  const clauses = ['f.company_id = ?'];
  const params: any[] = [companyId];
  if (campaignId) {
    clauses.push('f.campaign_id = ?');
    params.push(campaignId);
  }
  if (assetDomain && (assetDomain === 'ITAM' || assetDomain === 'EAM')) {
    clauses.push(
      `(CASE WHEN f.matched_asset_id IS NOT NULL THEN COALESCE(a.asset_domain, 'ITAM') = ? ELSE NOT EXISTS (SELECT 1 FROM verification_campaign_assets vca JOIN assets ca ON ca.id = vca.asset_id WHERE vca.campaign_id = f.campaign_id AND COALESCE(ca.asset_domain, 'ITAM') != ?) END)`
    );
    params.push(assetDomain, assetDomain);
  }
  return db.queryAll<any>(
    `SELECT f.*, c.campaign_number, s.name AS observed_site_name, a.asset_number AS matched_asset_number
     FROM verification_found_assets f
     JOIN verification_campaigns c ON c.id = f.campaign_id
     LEFT JOIN sites s ON s.id = f.observed_site_id
     LEFT JOIN assets a ON a.id = f.matched_asset_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY f.reported_at DESC`,
    params
  );
}

export interface BatchScanEntry {
  identifier: string; // asset_number, asset_tag, or serial_number
  observed_site_id?: number | null;
  condition_verified?: string;
  remarks?: string | null;
}

export async function executeBatchVerificationScans(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    campaignId: number;
    scans: BatchScanEntry[];
    recordUnknownAsFound?: boolean;
    actorUserId: number;
  }
) {
  const { companyId, campaignId, scans, actorUserId } = params;
  if (!Array.isArray(scans) || scans.length === 0) {
    throw new HttpError(400, 'At least one scan entry is required.');
  }
  if (scans.length > 500) {
    throw new HttpError(400, 'Maximum 500 scans per batch reconciliation request.');
  }

  return db.withTransaction(async (tx) => {
    const campaign = await tx.queryOne<any>(
      `SELECT * FROM verification_campaigns WHERE id = ? AND company_id = ?`,
      [campaignId, companyId]
    );
    if (!campaign) throw new HttpError(404, 'Verification campaign not found.');
    if (campaign.status === 'COMPLETED' || campaign.status === 'CANCELLED') {
      throw new HttpError(409, `Cannot scan into a ${campaign.status} campaign.`);
    }

    const now = new Date().toISOString();
    let verifiedCount = 0;
    let discrepancyCount = 0;
    let unknownFoundCount = 0;
    const unmatchedIdentifiers: string[] = [];

    for (const scan of scans) {
      const ident = String(scan.identifier || '').trim();
      if (!ident) continue;

      const asset = await tx.queryOne<any>(
        `SELECT a.*
         FROM assets a
         JOIN verification_campaign_assets vca ON vca.asset_id = a.id AND vca.campaign_id = ?
         WHERE a.company_id = ? AND (a.asset_number = ? OR a.asset_tag = ? OR a.serial_number = ?)
         LIMIT 1`,
        [campaignId, companyId, ident, ident, ident]
      );

      if (!asset) {
        unmatchedIdentifiers.push(ident);
        if (params.recordUnknownAsFound !== false) {
          await tx.execute(
            `INSERT INTO verification_found_assets (
              company_id, campaign_id, found_tag_or_serial, observed_name,
              observed_site_id, condition_observed, status, reported_by_user_id, reported_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
            [
              companyId,
              campaignId,
              ident,
              `Unrecorded Scanned Item (${ident})`,
              scan.observed_site_id ? Number(scan.observed_site_id) : campaign.site_id || null,
              ['EXCELLENT', 'GOOD', 'FAIR', 'POOR', 'DAMAGED'].includes(
                String(scan.condition_verified || 'GOOD').toUpperCase()
              )
                ? String(scan.condition_verified || 'GOOD').toUpperCase()
                : 'GOOD',
              actorUserId,
              now,
            ]
          );
          unknownFoundCount++;
        }
        continue;
      }

      const cond = ['EXCELLENT', 'GOOD', 'FAIR', 'POOR', 'DAMAGED'].includes(
        String(scan.condition_verified || 'GOOD').toUpperCase()
      )
        ? String(scan.condition_verified || 'GOOD').toUpperCase()
        : 'GOOD';
      const locMatch =
        !scan.observed_site_id || Number(scan.observed_site_id) === Number(asset.site_id);
      const isDamaged = cond === 'DAMAGED' || cond === 'POOR';
      const outcome: 'MATCHED' | 'DISCREPANCY' = locMatch && !isDamaged ? 'MATCHED' : 'DISCREPANCY';

      await tx.execute(
        `INSERT INTO physical_verifications (
          asset_id, campaign_id, verification_type, verifier_user_id, verified_at,
          location_id, location_verified, custodian_verified, condition_verified, is_damaged,
          outcome, remarks, created_at
        ) VALUES (?, ?, 'BARCODE_SCAN', ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
        [
          asset.id,
          campaignId,
          actorUserId,
          now,
          scan.observed_site_id ? Number(scan.observed_site_id) : asset.site_id,
          locMatch ? 1 : 0,
          cond,
          isDamaged ? 1 : 0,
          outcome,
          scan.remarks || 'Batch barcode reconciliation scan',
          now,
        ]
      );

      await tx.execute(
        `UPDATE verification_campaign_assets
         SET status = ?, verified_at = ?, verified_by_user_id = ?, notes = ?
         WHERE campaign_id = ? AND asset_id = ?`,
        [
          outcome === 'MATCHED' ? 'VERIFIED' : 'DISCREPANCY',
          now,
          actorUserId,
          scan.remarks || null,
          campaignId,
          asset.id,
        ]
      );

      if (outcome === 'MATCHED') {
        verifiedCount++;
      } else {
        discrepancyCount++;
        const discType = !locMatch ? 'LOCATION_MISMATCH' : 'CONDITION_MISMATCH';
        const existingDisc = await tx.queryOne<{ id: number }>(
          `SELECT id FROM verification_discrepancies
           WHERE campaign_id = ? AND asset_id = ? AND discrepancy_type = ? AND status IN ('OPEN','INVESTIGATING')
           LIMIT 1`,
          [campaignId, asset.id, discType]
        );
        if (!existingDisc) {
          const discSeq = await nextSequenceCodeTx(tx, companyId, 'VER_DISC', 'DISC', 100, 6);
          await tx.execute(
            `INSERT INTO verification_discrepancies (
              asset_id, campaign_id, discrepancy_number, discrepancy_type, severity,
              description, expected_value, found_value, status, assigned_to_user_id,
              created_at, created_by_user_id
            ) VALUES (?, ?, ?, ?, 'MAJOR', ?, ?, ?, 'OPEN', ?, ?, ?)`,
            [
              asset.id,
              campaignId,
              discSeq.code,
              discType,
              `Batch scan detected ${discType}`,
              !locMatch ? `Site ${asset.site_id}` : asset.condition_code,
              !locMatch ? `Site ${scan.observed_site_id}` : cond,
              actorUserId,
              now,
              actorUserId,
            ]
          );
        }
      }
    }

    const vRow = await tx.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM verification_campaign_assets WHERE campaign_id = ? AND status = 'VERIFIED'`,
      [campaignId]
    );
    const dRow = await tx.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM verification_campaign_assets WHERE campaign_id = ? AND status = 'DISCREPANCY'`,
      [campaignId]
    );
    const pRow = await tx.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM verification_campaign_assets WHERE campaign_id = ? AND status = 'PENDING'`,
      [campaignId]
    );

    await tx.execute(
      `UPDATE verification_campaigns SET verified_count = ?, discrepancies_count = ?, updated_at = ? WHERE id = ?`,
      [Number(vRow?.cnt || 0), Number(dRow?.cnt || 0), now, campaignId]
    );

    return {
      campaign_id: campaignId,
      processed_scans: scans.length,
      verified_in_batch: verifiedCount,
      discrepancies_in_batch: discrepancyCount,
      unknown_logged_as_found: unknownFoundCount,
      unmatched_identifiers: unmatchedIdentifiers,
      campaign_totals: {
        verified: Number(vRow?.cnt || 0),
        discrepancy: Number(dRow?.cnt || 0),
        pending_missing_candidates: Number(pRow?.cnt || 0),
      },
    };
  });
}

export async function closeVerificationCampaignWithSignoff(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    campaignId: number;
    signoffNotes?: string | null;
    allowVarianceSignoff?: boolean;
    actorUserId: number;
    overrideMakerChecker?: boolean;
    overrideReason?: string | null;
  }
) {
  const { companyId, campaignId, actorUserId } = params;

  return db.withTransaction(async (tx) => {
    const campaign = await tx.queryOne<any>(
      `SELECT * FROM verification_campaigns WHERE id = ? AND company_id = ?`,
      [campaignId, companyId]
    );
    if (!campaign) throw new HttpError(404, 'Verification campaign not found.');
    if (campaign.status === 'COMPLETED') {
      throw new HttpError(409, 'Verification campaign is already completed and signed off.');
    }

    // Maker-checker check against campaign creator
    if (Number(campaign.created_by_user_id) === Number(actorUserId)) {
      const hasOverride =
        Boolean(params.overrideMakerChecker) && String(params.overrideReason || '').trim().length >= 5;
      if (!hasOverride) {
        throw new HttpError(
          403,
          'Maker-Checker separation violated: the campaign creator cannot perform final audit sign-off without authorized override.'
        );
      }
    }

    const openDiscRow = await tx.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM verification_discrepancies WHERE campaign_id = ? AND status IN ('OPEN','INVESTIGATING')`,
      [campaignId]
    );
    const openFoundRow = await tx.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM verification_found_assets WHERE campaign_id = ? AND status = 'OPEN'`,
      [campaignId]
    );
    const pendingAssetRow = await tx.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM verification_campaign_assets WHERE campaign_id = ? AND status = 'PENDING'`,
      [campaignId]
    );

    const openDisc = Number(openDiscRow?.cnt || 0);
    const openFound = Number(openFoundRow?.cnt || 0);
    const pendingAssets = Number(pendingAssetRow?.cnt || 0);
    const hasUnresolved = openDisc > 0 || openFound > 0 || pendingAssets > 0;

    if (hasUnresolved) {
      if (!params.allowVarianceSignoff || String(params.signoffNotes || '').trim().length < 5) {
        throw new HttpError(
          409,
          `Cannot close campaign with unresolved exceptions (open discrepancies=${openDisc}, open found assets=${openFound}, pending assets=${pendingAssets}). Resolve all exceptions or provide allow_variance_signoff with signoff_notes.`
        );
      }
    }

    const now = new Date().toISOString();
    const signoffPayload = JSON.stringify({
      campaign_id: campaignId,
      campaign_number: campaign.campaign_number,
      company_id: companyId,
      total_assets: campaign.total_assets,
      verified_count: campaign.verified_count,
      open_discrepancies: openDisc,
      open_found_assets: openFound,
      pending_assets: pendingAssets,
      signoff_user_id: actorUserId,
      signoff_at: now,
    });
    const signoffHash = crypto.createHash('sha256').update(signoffPayload).digest('hex');

    await tx.execute(
      `UPDATE verification_campaigns
       SET status = 'COMPLETED',
           closed_at = ?,
           closed_by_user_id = ?,
           signoff_user_id = ?,
           signoff_at = ?,
           signoff_notes = ?,
           signoff_hash = ?,
           updated_at = ?
       WHERE id = ?`,
      [
        now,
        actorUserId,
        actorUserId,
        now,
        params.signoffNotes ? String(params.signoffNotes).trim() : 'Signed off with zero unresolved variances.',
        signoffHash,
        now,
        campaignId,
      ]
    );

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'CAMPAIGN',
      targetId: campaignId,
      eventType: 'VERIFICATION_CAMPAIGN_SIGNED_OFF',
      actorUserId,
      reason: `Closed ${campaign.campaign_number} with SHA-256 sign-off ${signoffHash.slice(0, 12)}`,
      after: {
        signoff_hash: signoffHash,
        open_discrepancies: openDisc,
        open_found_assets: openFound,
        pending_assets: pendingAssets,
      },
    });

    return {
      campaign_id: campaignId,
      campaign_number: campaign.campaign_number,
      status: 'COMPLETED',
      signoff_at: now,
      signoff_hash: signoffHash,
      unresolved_summary: {
        open_discrepancies: openDisc,
        open_found_assets: openFound,
        pending_assets: pendingAssets,
      },
    };
  });
}
