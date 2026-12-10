/**
 * AssetPlus Enterprise Edition — Wave 6C Fixed Asset Lifecycle Service
 *
 * Implements enterprise fixed-asset lifecycle governance:
 *  - Controlled Intra-Company & Inter-Company Transfers (maker-checker approval, dispatch/gatepass,
 *    receiving inspection, partial bulk transfer, balanced inter-company GL postings & destination
 *    opening-balance continuity).
 *  - Custody Chain Governance & Digital Handover Acknowledgement.
 *  - Exact-BigInt Asset Split (Quantity & Value), Asset Merge, and Component Attachment/Detachment
 *    with circular-hierarchy prevention and immutable restructure lineage.
 *  - Maker-Checker Pre-Disposal Retirement & Buyback Approval Requests.
 */

import crypto from 'crypto';
import { HttpError } from '../authHelpers.ts';
import { buildUpsertSql } from '../database/dialectSql.ts';
import { IDatabaseProvider, ITransactionContext, SqlParam } from '../database/types.ts';
import { loadValuationContextForAssetsAsync, resolveAssetValuationAsOf } from '../valuationService.ts';
import { recordMasterAudit } from './enterpriseMasterDataService.ts';
import {
  assertBalancedGlLines,
  assertDateInOpenFinancialPeriod,
  formatScaled4,
  parseDecimalToScaled4,
} from './enterpriseFinanceTaxService.ts';

const TERMINAL_ASSET_STATUSES = new Set(['DISPOSED', 'MERGED', 'SPLIT', 'TRANSFERRED_OUT', 'RETIRED']);

function makeDocCode(prefix: string): string {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${datePart}-${rand}`;
}

function assertValidIsoDate(val: string, fieldName: string): string {
  const clean = String(val || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean) || Number.isNaN(Date.parse(`${clean}T00:00:00Z`))) {
    throw new HttpError(400, `Invalid ${fieldName} '${val}'. Expected YYYY-MM-DD.`);
  }
  return clean;
}

async function allocateNextAssetNumber(
  tx: ITransactionContext,
  companyId: number,
  companyCode: string,
  now: string
): Promise<string> {
  const seqRow = await tx.queryOne<{ last_value: number }>(
    "SELECT last_value FROM asset_number_sequences WHERE company_id = ? AND sequence_name = 'ASSET'",
    [companyId]
  );
  let nextVal = (seqRow ? Number(seqRow.last_value) : 0) + 1;
  let candidate = `INA-${companyCode}-${String(nextVal).padStart(6, '0')}`;
  while (await tx.queryOne<{ id: number }>('SELECT id FROM assets WHERE asset_number = ?', [candidate])) {
    nextVal++;
    candidate = `INA-${companyCode}-${String(nextVal).padStart(6, '0')}`;
  }
  const seqUpsert = buildUpsertSql(tx.dialect, {
    table: 'asset_number_sequences',
    columns: ['company_id', 'sequence_name', 'last_value', 'updated_at'],
    conflictColumns: ['company_id', 'sequence_name'],
    updateColumns: ['last_value', 'updated_at'],
  });
  await tx.execute(
    seqUpsert.sql,
    seqUpsert.buildParams({
      company_id: companyId,
      sequence_name: 'ASSET',
      last_value: nextVal,
      updated_at: now,
    })
  );
  return candidate;
}

async function resolvePrimaryBookId(
  db: IDatabaseProvider | ITransactionContext,
  companyId: number
): Promise<number | null> {
  const primary = await db.queryOne<{ id: number }>(
    `SELECT id FROM financial_books
     WHERE company_id = ? AND is_active = 1
     ORDER BY is_primary DESC, id ASC`,
    [companyId]
  );
  return primary ? Number(primary.id) : null;
}

async function snapshotAssetPrimaryValuation(
  db: IDatabaseProvider,
  asset: any,
  asOfDate: string
): Promise<{
  financialBookId: number | null;
  grossScaled: bigint;
  accDepScaled: bigint;
  nbvScaled: bigint;
  residualScaled: bigint;
  usefulLifeMonths: number;
  remainingLifeMonths: number;
  bookMethod: 'SLM' | 'WDV';
  bookWdvRate: string | null;
  currencyCode: string;
}> {
  const primaryBookId = await resolvePrimaryBookId(db, Number(asset.company_id));
  const valCtx = await loadValuationContextForAssetsAsync([Number(asset.id)], db, {
    companyId: Number(asset.company_id),
    financialBookId: primaryBookId ?? undefined,
  });
  const profiles = valCtx.profilesByAssetId.get(Number(asset.id)) ?? [];
  const filteredProfiles = primaryBookId
    ? profiles.filter((p) => Number(p.financial_book_id) === primaryBookId)
    : profiles;

  if (filteredProfiles.length === 0) {
    const grossScaled = parseDecimalToScaled4(asset.acquisition_cost);
    return {
      financialBookId: primaryBookId,
      grossScaled,
      accDepScaled: 0n,
      nbvScaled: grossScaled,
      residualScaled: 0n,
      usefulLifeMonths: Number(asset.operational_useful_life_months) || 60,
      remainingLifeMonths: Number(asset.operational_useful_life_months) || 60,
      bookMethod: 'SLM',
      bookWdvRate: null,
      currencyCode: asset.currency_code || 'INR',
    };
  }

  const val = resolveAssetValuationAsOf(asset, asOfDate, {
    profiles: filteredProfiles,
    disposal: valCtx.disposalsByAssetId.get(Number(asset.id)) ?? null,
    adjustments: valCtx.adjustmentsByAssetId.get(Number(asset.id)) ?? [],
    financialBookId: primaryBookId ?? undefined,
  });

  const grossScaled = parseDecimalToScaled4(val.depreciableCost);
  const accDepScaled = parseDecimalToScaled4(val.accumulatedDepreciation);
  const nbvScaled = parseDecimalToScaled4(val.netBookValue);
  const residualScaled = parseDecimalToScaled4(val.residualValue);
  const latestProfile = filteredProfiles[filteredProfiles.length - 1];

  return {
    financialBookId: primaryBookId,
    grossScaled,
    accDepScaled,
    nbvScaled,
    residualScaled,
    usefulLifeMonths: Number(val.usefulLifeMonths || latestProfile?.useful_life_months || 60),
    remainingLifeMonths: Math.max(1, Number(val.remainingLifeMonths || 1)),
    bookMethod: val.bookMethod === 'WDV' ? 'WDV' : 'SLM',
    bookWdvRate: latestProfile?.book_wdv_rate ? String(latestProfile.book_wdv_rate) : null,
    currencyCode: latestProfile?.currency_code || asset.currency_code || 'INR',
  };
}

/**
 * Exact BigInt proportional allocation across integer weights.
 * Guarantees sum(allocated) === totalScaled with zero penny/paisa drift.
 */
export function allocateBigIntProportionally(totalScaled: bigint, weights: bigint[]): bigint[] {
  if (weights.length === 0) return [];
  const totalWeight = weights.reduce((acc, w) => acc + w, 0n);
  if (totalWeight <= 0n) {
    throw new HttpError(400, 'Allocation weights must sum to a positive value.');
  }
  const results: bigint[] = [];
  let runningSum = 0n;
  for (let i = 0; i < weights.length; i++) {
    if (i === weights.length - 1) {
      results.push(totalScaled - runningSum);
    } else {
      // Round to nearest 0.01 (100n units of 4dp scale) cleanly
      const raw = (totalScaled * weights[i]) / totalWeight;
      const roundedTo2dp = ((raw + 50n) / 100n) * 100n;
      results.push(roundedTo2dp);
      runningSum += roundedTo2dp;
    }
  }
  return results;
}

// =========================================================================
// 1. ASSET PARENT-CHILD HIERARCHY CYCLE GUARD
// =========================================================================

export async function assertNoAssetParentCycle(
  tx: ITransactionContext | IDatabaseProvider,
  assetId: number,
  proposedParentId: number | null
): Promise<void> {
  if (!proposedParentId) return;
  if (assetId === proposedParentId) {
    throw new HttpError(400, 'ASSET_HIERARCHY_CYCLE: An asset cannot be its own parent component.');
  }
  const visited = new Set<number>([assetId]);
  let cursor: number | null = proposedParentId;
  let depth = 0;
  while (cursor !== null && depth < 32) {
    if (visited.has(cursor)) {
      throw new HttpError(400, 'ASSET_HIERARCHY_CYCLE: Circular parent-child asset component hierarchy detected.');
    }
    visited.add(cursor);
    const row: { id: number; parent_asset_id: number | null } | undefined = await tx.queryOne(
      'SELECT id, parent_asset_id FROM assets WHERE id = ?',
      [cursor]
    );
    if (!row) {
      throw new HttpError(404, `Referenced parent asset #${cursor} not found.`);
    }
    cursor = row.parent_asset_id !== null && row.parent_asset_id !== undefined ? Number(row.parent_asset_id) : null;
    depth++;
  }
}

// =========================================================================
// 2. CONTROLLED INTRA-COMPANY & INTER-COMPANY TRANSFER WORKFLOWS
// =========================================================================

export async function createTransferRequest(
  db: IDatabaseProvider,
  params: {
    assetId: number;
    toCompanyId?: number | null;
    toSiteId: number;
    toLocationId?: number | null;
    toLocationText?: string | null;
    toDepartmentId?: number | null;
    toCostCenterId?: number | null;
    toEmployeeId?: number | null;
    transferQuantity?: number;
    effectiveDate: string;
    reason: string;
    actorUserId: number;
  }
): Promise<any> {
  const effectiveDate = assertValidIsoDate(params.effectiveDate, 'effectiveDate');
  const reason = String(params.reason || '').trim();
  if (reason.length < 3) {
    throw new HttpError(400, 'Transfer reason is required (minimum 3 characters).');
  }

  const asset = await db.queryOne<any>('SELECT * FROM assets WHERE id = ?', [params.assetId]);
  if (!asset) throw new HttpError(404, 'Asset not found.');
  if (TERMINAL_ASSET_STATUSES.has(String(asset.status || '').toUpperCase())) {
    throw new HttpError(400, `Cannot transfer asset in terminal status '${asset.status}'.`);
  }

  const fromCompanyId = Number(asset.company_id);
  const toCompanyId = params.toCompanyId ? Number(params.toCompanyId) : fromCompanyId;
  const transferScope = fromCompanyId === toCompanyId ? 'INTRA_COMPANY' : 'INTER_COMPANY';

  const currentQty = Math.max(1, Number(asset.quantity ?? 1));
  const transferQty = params.transferQuantity !== undefined ? Number(params.transferQuantity) : currentQty;
  if (!Number.isInteger(transferQty) || transferQty < 1 || transferQty > currentQty) {
    throw new HttpError(400, `Invalid transferQuantity (${transferQty}); available quantity is ${currentQty}.`);
  }
  if (transferScope === 'INTER_COMPANY' && transferQty !== currentQty) {
    throw new HttpError(400, 'Split bulk quantity first before initiating an inter-company transfer.');
  }

  // Block duplicate open transfer on same asset
  const openTransfer = await db.queryOne<{ transfer_number: string; status: string }>(
    `SELECT transfer_number, status FROM asset_transfer_requests
     WHERE asset_id = ? AND status IN ('PENDING_APPROVAL', 'APPROVED', 'IN_TRANSIT')`,
    [params.assetId]
  );
  if (openTransfer) {
    throw new HttpError(
      409,
      `OPEN_TRANSFER_EXISTS: Asset already has active transfer request ${openTransfer.transfer_number} (${openTransfer.status}).`
    );
  }

  // Validate destination masters strictly belong to toCompanyId
  const toSite = await db.queryOne<any>('SELECT id, company_id, name FROM sites WHERE id = ? AND is_active = 1', [
    params.toSiteId,
  ]);
  if (!toSite || Number(toSite.company_id) !== toCompanyId) {
    throw new HttpError(400, 'Destination site does not exist or does not belong to target company.');
  }

  let resolvedLocText = params.toLocationText ? String(params.toLocationText).trim() : null;
  if (params.toLocationId) {
    const loc = await db.queryOne<any>(
      'SELECT id, company_id, site_id, name FROM locations WHERE id = ? AND is_active = 1',
      [params.toLocationId]
    );
    if (!loc || Number(loc.company_id) !== toCompanyId || Number(loc.site_id) !== Number(params.toSiteId)) {
      throw new HttpError(400, 'Destination location does not belong to target company and site.');
    }
    if (!resolvedLocText) resolvedLocText = loc.name;
  }

  if (params.toDepartmentId) {
    const dept = await db.queryOne<any>('SELECT id, company_id FROM departments WHERE id = ? AND is_active = 1', [
      params.toDepartmentId,
    ]);
    if (!dept || Number(dept.company_id) !== toCompanyId) {
      throw new HttpError(400, 'Destination department does not belong to target company.');
    }
  }
  if (params.toCostCenterId) {
    const cc = await db.queryOne<any>('SELECT id, company_id FROM cost_centers WHERE id = ? AND is_active = 1', [
      params.toCostCenterId,
    ]);
    if (!cc || Number(cc.company_id) !== toCompanyId) {
      throw new HttpError(400, 'Destination cost centre does not belong to target company.');
    }
  }
  if (params.toEmployeeId) {
    const emp = await db.queryOne<any>('SELECT id, company_id FROM employees WHERE id = ?', [params.toEmployeeId]);
    if (!emp || Number(emp.company_id) !== toCompanyId) {
      throw new HttpError(400, 'Destination custodian does not belong to target company.');
    }
  }

  if (transferScope === 'INTER_COMPANY') {
    const srcBookId = await resolvePrimaryBookId(db, fromCompanyId);
    const dstBookId = await resolvePrimaryBookId(db, toCompanyId);
    if (srcBookId) {
      await assertDateInOpenFinancialPeriod(db, fromCompanyId, srcBookId, effectiveDate);
    }
    if (dstBookId) {
      await assertDateInOpenFinancialPeriod(db, toCompanyId, dstBookId, effectiveDate);
    }
  }

  const valSnap = await snapshotAssetPrimaryValuation(db, asset, effectiveDate);
  const now = new Date().toISOString();
  const transferNumber = makeDocCode(transferScope === 'INTER_COMPANY' ? 'ICTRF' : 'TRF');

  let createdId = 0;
  await db.withTransaction(async (tx) => {
    createdId = Number(
      await tx.executeInsert(
        `INSERT INTO asset_transfer_requests (
           transfer_number, transfer_scope, asset_id, from_company_id, to_company_id,
           from_site_id, to_site_id, from_location_id, to_location_id, to_location_text,
           from_department_id, to_department_id, from_cost_center_id, to_cost_center_id,
           from_employee_id, to_employee_id, transfer_quantity, effective_date, reason,
           carrying_gross_cost, carrying_accumulated_depreciation, carrying_nbv, currency_code,
           status, requested_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?, ?)`,
        [
          transferNumber,
          transferScope,
          params.assetId,
          fromCompanyId,
          toCompanyId,
          asset.site_id,
          params.toSiteId,
          asset.location_id ?? null,
          params.toLocationId ?? null,
          resolvedLocText,
          asset.department_id ?? null,
          params.toDepartmentId ?? null,
          asset.cost_center_id ?? null,
          params.toCostCenterId ?? null,
          asset.assigned_employee_id ?? null,
          params.toEmployeeId ?? null,
          transferQty,
          effectiveDate,
          reason,
          formatScaled4(valSnap.grossScaled, 2),
          formatScaled4(valSnap.accDepScaled, 2),
          formatScaled4(valSnap.nbvScaled, 2),
          valSnap.currencyCode,
          params.actorUserId,
          now,
          now,
        ]
      )
    );

    await recordMasterAudit(tx, {
      companyId: fromCompanyId,
      targetType: 'ASSET_TRANSFER_REQUEST',
      targetId: createdId,
      eventType: 'TRANSFER_REQUESTED',
      actorUserId: params.actorUserId,
      after: { transferNumber, transferScope, assetId: params.assetId, toCompanyId, toSiteId: params.toSiteId },
      reason,
    });
  });

  return db.queryOne<any>('SELECT * FROM asset_transfer_requests WHERE id = ?', [createdId]);
}

export async function reviewTransferRequest(
  db: IDatabaseProvider,
  params: {
    transferId: number;
    decision: 'APPROVE' | 'REJECT';
    approverUserId: number;
    rejectionReason?: string | null;
  }
): Promise<any> {
  const reqRow = await db.queryOne<any>('SELECT * FROM asset_transfer_requests WHERE id = ?', [params.transferId]);
  if (!reqRow) throw new HttpError(404, 'Transfer request not found.');
  if (reqRow.status !== 'PENDING_APPROVAL') {
    throw new HttpError(400, `Cannot review transfer request in status '${reqRow.status}'.`);
  }
  if (Number(reqRow.requested_by_user_id) === Number(params.approverUserId)) {
    throw new HttpError(400, 'MAKER_CHECKER_VIOLATION: Transfer requester cannot approve or reject their own request.');
  }

  const now = new Date().toISOString();
  const nextStatus = params.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
  if (nextStatus === 'REJECTED' && !String(params.rejectionReason || '').trim()) {
    throw new HttpError(400, 'Rejection reason is required when rejecting a transfer request.');
  }

  await db.withTransaction(async (tx) => {
    await tx.execute(
      `UPDATE asset_transfer_requests
       SET status = ?, approved_by_user_id = ?, approved_at = ?, rejection_reason = ?, updated_at = ?
       WHERE id = ?`,
      [
        nextStatus,
        params.approverUserId,
        now,
        nextStatus === 'REJECTED' ? String(params.rejectionReason).trim() : null,
        now,
        params.transferId,
      ]
    );

    await recordMasterAudit(tx, {
      companyId: Number(reqRow.from_company_id),
      targetType: 'ASSET_TRANSFER_REQUEST',
      targetId: params.transferId,
      eventType: nextStatus === 'APPROVED' ? 'TRANSFER_APPROVED' : 'TRANSFER_REJECTED',
      actorUserId: params.approverUserId,
      before: { status: reqRow.status },
      after: { status: nextStatus },
      reason: params.rejectionReason || `Transfer ${reqRow.transfer_number} ${nextStatus.toLowerCase()}`,
    });
  });

  return db.queryOne<any>('SELECT * FROM asset_transfer_requests WHERE id = ?', [params.transferId]);
}

export async function dispatchTransferRequest(
  db: IDatabaseProvider,
  params: {
    transferId: number;
    gatepassNumber?: string | null;
    dispatchNotes?: string | null;
    actorUserId: number;
  }
): Promise<any> {
  const reqRow = await db.queryOne<any>('SELECT * FROM asset_transfer_requests WHERE id = ?', [params.transferId]);
  if (!reqRow) throw new HttpError(404, 'Transfer request not found.');
  if (reqRow.status !== 'APPROVED') {
    throw new HttpError(400, `Only APPROVED transfers can be dispatched (current status: '${reqRow.status}').`);
  }

  const asset = await db.queryOne<any>('SELECT * FROM assets WHERE id = ?', [reqRow.asset_id]);
  if (!asset) throw new HttpError(404, 'Source asset not found.');

  const gatepass = String(params.gatepassNumber || '').trim() || makeDocCode('GP');
  const now = new Date().toISOString();
  const isFullTransfer = Number(reqRow.transfer_quantity) >= Math.max(1, Number(asset.quantity ?? 1));

  await db.withTransaction(async (tx) => {
    await tx.execute(
      `UPDATE asset_transfer_requests
       SET status = 'IN_TRANSIT', gatepass_number = ?, dispatch_notes = ?,
           dispatched_by_user_id = ?, dispatched_at = ?, updated_at = ?
       WHERE id = ?`,
      [gatepass, params.dispatchNotes || null, params.actorUserId, now, now, params.transferId]
    );

    if (isFullTransfer) {
      await tx.execute(
        `UPDATE assets SET status = 'IN_TRANSIT', updated_at = ?, updated_by_user_id = ? WHERE id = ?`,
        [now, params.actorUserId, asset.id]
      );
    }

    await recordMasterAudit(tx, {
      companyId: Number(reqRow.from_company_id),
      targetType: 'ASSET_TRANSFER_REQUEST',
      targetId: params.transferId,
      eventType: 'TRANSFER_DISPATCHED',
      actorUserId: params.actorUserId,
      after: { status: 'IN_TRANSIT', gatepassNumber: gatepass },
      reason: params.dispatchNotes || `Dispatched with gatepass ${gatepass}`,
    });
  });

  return db.queryOne<any>('SELECT * FROM asset_transfer_requests WHERE id = ?', [params.transferId]);
}

export async function receiveTransferRequest(
  db: IDatabaseProvider,
  params: {
    transferId: number;
    receivingCondition?: string | null;
    receivingNotes?: string | null;
    actorUserId: number;
  }
): Promise<{ transfer: any; destinationAssetId: number; financialTransactionId: number | null }> {
  const reqRow = await db.queryOne<any>('SELECT * FROM asset_transfer_requests WHERE id = ?', [params.transferId]);
  if (!reqRow) throw new HttpError(404, 'Transfer request not found.');
  if (reqRow.status !== 'APPROVED' && reqRow.status !== 'IN_TRANSIT') {
    throw new HttpError(400, `Transfer must be APPROVED or IN_TRANSIT before receiving (current: '${reqRow.status}').`);
  }

  const asset = await db.queryOne<any>('SELECT * FROM assets WHERE id = ?', [reqRow.asset_id]);
  if (!asset) throw new HttpError(404, 'Source asset not found.');

  const fromCompanyId = Number(reqRow.from_company_id);
  const toCompanyId = Number(reqRow.to_company_id);
  const effectiveDate = String(reqRow.effective_date).slice(0, 10);
  const now = new Date().toISOString();
  const receivingCondition = String(params.receivingCondition || asset.condition_code || 'GOOD').toUpperCase();

  // Re-evaluate valuation at effectiveDate for exact carrying figures
  const valSnap = await snapshotAssetPrimaryValuation(db, asset, effectiveDate);

  if (reqRow.transfer_scope === 'INTER_COMPANY') {
    if (valSnap.financialBookId) {
      await assertDateInOpenFinancialPeriod(db, fromCompanyId, valSnap.financialBookId, effectiveDate);
    }
    const destBookId = await resolvePrimaryBookId(db, toCompanyId);
    if (!destBookId) {
      throw new HttpError(400, 'Destination company does not have an active primary financial book configured.');
    }
    await assertDateInOpenFinancialPeriod(db, toCompanyId, destBookId, effectiveDate);

    const destCompany = await db.queryOne<{ code: string; name: string }>('SELECT code, name FROM companies WHERE id = ?', [
      toCompanyId,
    ]);
    if (!destCompany) throw new HttpError(404, 'Destination company not found.');

    // Validate exact balanced GL lines before touching DB
    const intercoGlLines = [
      ...(valSnap.accDepScaled > 0n
        ? [
            {
              accountCode: 'GL-1820-ACCDEP',
              accountName: 'Accumulated Depreciation',
              description: `Inter-company transfer out ${reqRow.transfer_number} (${asset.asset_number})`,
              debitAmount: formatScaled4(valSnap.accDepScaled, 2),
              creditAmount: '0.00',
            },
          ]
        : []),
      ...(valSnap.nbvScaled > 0n
        ? [
            {
              accountCode: 'GL-1990-INTERCO',
              accountName: 'Inter-Company Fixed Asset Clearing',
              description: `Inter-company transfer receivable ${reqRow.transfer_number} -> ${destCompany.code}`,
              debitAmount: formatScaled4(valSnap.nbvScaled, 2),
              creditAmount: '0.00',
            },
          ]
        : []),
      {
        accountCode: 'GL-1500-FA-GROSS',
        accountName: 'Fixed Assets Gross Block',
        description: `Derecognize gross block on inter-company transfer ${reqRow.transfer_number}`,
        debitAmount: '0.00',
        creditAmount: formatScaled4(valSnap.grossScaled, 2),
      },
    ];
    if (valSnap.grossScaled > 0n) {
      assertBalancedGlLines(intercoGlLines);
    }

    let destinationAssetId = 0;
    let financialTxId: number | null = null;

    await db.withTransaction(async (tx) => {
      const newAssetNumber = await allocateNextAssetNumber(tx, toCompanyId, destCompany.code, now);
      const nextStatus = reqRow.to_employee_id ? 'IN_USE' : 'IN_STOCK';

      destinationAssetId = Number(
        await tx.executeInsert(
          `INSERT INTO assets (
             company_id, asset_number, asset_tag, customer_asset_number, barcode_option,
             name, description, category_id, asset_class_id,
             serial_number, manufacturer, model, hostname,
             site_id, location_id, department_id, cost_center_id, profit_center_id,
             assigned_employee_id, acquisition_vendor_id, purchase_order_number,
             po_date, received_date, invoice_number, invoice_date,
             acquisition_date, acquisition_cost, currency_code,
             capitalization_type, ownership_type, status, condition_code,
             warranty_start_date, warranty_end_date, amc_start_date, amc_end_date,
             operational_useful_life_months, current_location_text,
             tracking_mode, quantity, capacity_value, capacity_unit, year_of_manufacture,
             transferred_from_asset_id, asset_domain, asset_sub_type, notes,
             created_at, created_by_user_id, updated_at, updated_by_user_id
           ) VALUES (
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?
           )`,
          [
            toCompanyId,
            newAssetNumber,
            newAssetNumber,
            asset.customer_asset_number ?? null,
            'ASSET_CODE',
            asset.name,
            asset.description ?? null,
            asset.category_id,
            asset.asset_class_id ?? null,
            asset.serial_number ?? null,
            asset.manufacturer ?? null,
            asset.model ?? null,
            asset.hostname ?? null,
            reqRow.to_site_id,
            reqRow.to_location_id ?? null,
            reqRow.to_department_id ?? null,
            reqRow.to_cost_center_id ?? null,
            null,
            reqRow.to_employee_id ?? null,
            asset.acquisition_vendor_id ?? null,
            asset.purchase_order_number ?? null,
            asset.po_date ?? null,
            effectiveDate,
            asset.invoice_number ?? null,
            asset.invoice_date ?? null,
            asset.acquisition_date,
            formatScaled4(valSnap.grossScaled, 2),
            valSnap.currencyCode,
            asset.capitalization_type || 'CAPITALIZED',
            asset.ownership_type || 'OWNED',
            nextStatus,
            receivingCondition,
            asset.warranty_start_date ?? null,
            asset.warranty_end_date ?? null,
            asset.amc_start_date ?? null,
            asset.amc_end_date ?? null,
            valSnap.usefulLifeMonths,
            reqRow.to_location_text || asset.current_location_text || null,
            asset.tracking_mode || 'INDIVIDUAL',
            Number(reqRow.transfer_quantity) || 1,
            asset.capacity_value ?? null,
            asset.capacity_unit ?? null,
            asset.year_of_manufacture ?? null,
            asset.id,
            asset.asset_domain || 'ITAM',
            asset.asset_sub_type ?? null,
            `Inter-company transfer ${reqRow.transfer_number} from asset ${asset.asset_number}`,
            now,
            params.actorUserId,
            now,
            params.actorUserId,
          ]
        )
      );

      // Carry forward approved opening balance into destination company book (zero double depreciation)
      await tx.execute(
        `INSERT INTO asset_financial_profiles (
           company_id, asset_id, financial_book_id, profile_revision,
           capitalization_date, in_service_date, capitalization_basis,
           depreciable_cost, currency_code, residual_value, useful_life_months,
           book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
           effective_from, change_reason,
           original_acquisition_cost, opening_accumulated_depreciation, opening_net_book_value,
           opening_balance_effective_date, historical_capitalization_date, remaining_useful_life_months,
           is_dep_applicable, opening_balance_doc_ref, opening_balance_status,
           opening_balance_approved_by_user_id, opening_balance_approved_at,
           created_by_user_id, created_at, approved_by_user_id, approved_at
         ) VALUES (
           ?, ?, ?, 1,
           ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?, 'NEXT_MONTH', 'PER_PERIOD',
           ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           1, ?, 'APPROVED',
           ?, ?,
           ?, ?, ?, ?
         )`,
        [
          toCompanyId,
          destinationAssetId,
          destBookId,
          effectiveDate,
          effectiveDate,
          asset.capitalization_type || 'CAPITALIZED',
          formatScaled4(valSnap.grossScaled, 2),
          valSnap.currencyCode,
          formatScaled4(valSnap.residualScaled, 2),
          valSnap.usefulLifeMonths,
          valSnap.bookMethod,
          valSnap.bookWdvRate,
          valSnap.bookMethod === 'WDV' ? 'NOMINAL_ANNUAL_DIV_12' : null,
          `${effectiveDate.slice(0, 7)}-01`,
          `Inter-company transfer ${reqRow.transfer_number}`,
          formatScaled4(valSnap.grossScaled, 2),
          formatScaled4(valSnap.accDepScaled, 2),
          formatScaled4(valSnap.nbvScaled, 2),
          effectiveDate,
          asset.acquisition_date,
          valSnap.remainingLifeMonths,
          reqRow.transfer_number,
          reqRow.approved_by_user_id ?? params.actorUserId,
          now,
          params.actorUserId,
          now,
          reqRow.approved_by_user_id ?? params.actorUserId,
          now,
        ]
      );

      // Post balanced source-company inter-company derecognition GL transaction
      if (valSnap.financialBookId && valSnap.grossScaled > 0n) {
        const srcTxNumber = makeDocCode('FTX-ICOUT');
        financialTxId = Number(
          await tx.executeInsert(
            `INSERT INTO asset_financial_transactions (
               company_id, financial_book_id, asset_id, transaction_number, posting_key, transaction_type,
               effective_date, amount, currency_code, status, supporting_doc_ref, reason,
               prepared_by_user_id, approved_by_user_id, approved_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'DISPOSAL_POSTING', ?, ?, ?, 'POSTED', ?, ?, ?, ?, ?, ?, ?)`,
            [
              fromCompanyId,
              valSnap.financialBookId,
              asset.id,
              srcTxNumber,
              `ICTRF-OUT-${reqRow.transfer_number}`,
              effectiveDate,
              formatScaled4(valSnap.nbvScaled, 2),
              valSnap.currencyCode,
              reqRow.transfer_number,
              `Inter-company transfer out to ${destCompany.code} (Asset ${newAssetNumber})`,
              reqRow.requested_by_user_id,
              reqRow.approved_by_user_id ?? params.actorUserId,
              now,
              now,
              now,
            ]
          )
        );

        for (let idx = 0; idx < intercoGlLines.length; idx++) {
          const ln = intercoGlLines[idx];
          await tx.execute(
            `INSERT INTO asset_financial_gl_entries (
               company_id, financial_book_id, transaction_id, line_number,
               account_code, account_name, cost_center_id, description,
               debit_amount, credit_amount, currency_code, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              fromCompanyId,
              valSnap.financialBookId,
              financialTxId,
              idx + 1,
              ln.accountCode,
              ln.accountName,
              asset.cost_center_id ?? null,
              ln.description,
              ln.debitAmount,
              ln.creditAmount,
              valSnap.currencyCode,
              now,
            ]
          );
        }
      }

      // Post balanced destination-company inter-company recognition GL transaction
      if (destBookId && valSnap.grossScaled > 0n) {
        const destGlLines: Array<{
          accountCode: string;
          accountName: string;
          description: string;
          debitAmount: string;
          creditAmount: string;
        }> = [
          {
            accountCode: '150000',
            accountName: 'Fixed Assets Gross Block',
            description: `Inter-company transfer in gross cost (${reqRow.transfer_number})`,
            debitAmount: formatScaled4(valSnap.grossScaled, 2),
            creditAmount: '0.00',
          },
        ];
        if (valSnap.accDepScaled > 0n) {
          destGlLines.push({
            accountCode: '159000',
            accountName: 'Accumulated Depreciation',
            description: `Inter-company transfer in accumulated depreciation continuity (${reqRow.transfer_number})`,
            debitAmount: '0.00',
            creditAmount: formatScaled4(valSnap.accDepScaled, 2),
          });
        }
        if (valSnap.nbvScaled > 0n) {
          destGlLines.push({
            accountCode: '219000',
            accountName: 'Inter-Company Clearing Payable',
            description: `Inter-company NBV payable (${reqRow.transfer_number})`,
            debitAmount: '0.00',
            creditAmount: formatScaled4(valSnap.nbvScaled, 2),
          });
        }
        assertBalancedGlLines(destGlLines);

        const dstTxNumber = makeDocCode('FTX-ICIN');
        const dstTxId = Number(
          await tx.executeInsert(
            `INSERT INTO asset_financial_transactions (
               company_id, financial_book_id, asset_id, transaction_number, posting_key, transaction_type,
               effective_date, amount, currency_code, status, supporting_doc_ref, reason,
               prepared_by_user_id, approved_by_user_id, approved_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'OPENING_BALANCE', ?, ?, ?, 'POSTED', ?, ?, ?, ?, ?, ?, ?)`,
            [
              toCompanyId,
              destBookId,
              destinationAssetId,
              dstTxNumber,
              `ICTRF-IN-${reqRow.transfer_number}`,
              effectiveDate,
              formatScaled4(valSnap.nbvScaled, 2),
              valSnap.currencyCode,
              reqRow.transfer_number,
              `Inter-company transfer in from company #${fromCompanyId} (${reqRow.transfer_number})`,
              reqRow.requested_by_user_id,
              reqRow.approved_by_user_id ?? params.actorUserId,
              now,
              now,
              now,
            ]
          )
        );

        for (let idx = 0; idx < destGlLines.length; idx++) {
          const ln = destGlLines[idx];
          await tx.execute(
            `INSERT INTO asset_financial_gl_entries (
               company_id, financial_book_id, transaction_id, line_number,
               account_code, account_name, cost_center_id, description,
               debit_amount, credit_amount, currency_code, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              toCompanyId,
              destBookId,
              dstTxId,
              idx + 1,
              ln.accountCode,
              ln.accountName,
              reqRow.to_cost_center_id ?? null,
              ln.description,
              ln.debitAmount,
              ln.creditAmount,
              valSnap.currencyCode,
              now,
            ]
          );
        }
      }

      // Mark source asset TRANSFERRED_OUT
      await tx.execute(
        `UPDATE assets
         SET status = 'TRANSFERRED_OUT', assigned_employee_id = NULL, updated_at = ?, updated_by_user_id = ?
         WHERE id = ?`,
        [now, params.actorUserId, asset.id]
      );

      if (reqRow.to_employee_id) {
        await tx.execute(
          `INSERT INTO asset_custody_events (
             company_id, asset_id, event_type, from_employee_id, to_employee_id,
             effective_at, return_condition, notes, actor_user_id, created_at
           ) VALUES (?, ?, 'ISSUE', NULL, ?, ?, ?, ?, ?, ?)`,
          [
            toCompanyId,
            destinationAssetId,
            reqRow.to_employee_id,
            effectiveDate,
            receivingCondition,
            `Custody issued on receipt of inter-company transfer ${reqRow.transfer_number}`,
            params.actorUserId,
            now,
          ]
        );
      }

      await tx.execute(
        `UPDATE asset_transfer_requests
         SET status = 'RECEIVED', receiving_condition = ?, receiving_notes = ?,
             received_by_user_id = ?, received_at = ?,
             carrying_gross_cost = ?, carrying_accumulated_depreciation = ?, carrying_nbv = ?,
             destination_asset_id = ?, financial_transaction_id = ?, updated_at = ?
         WHERE id = ?`,
        [
          receivingCondition,
          params.receivingNotes || null,
          params.actorUserId,
          now,
          formatScaled4(valSnap.grossScaled, 2),
          formatScaled4(valSnap.accDepScaled, 2),
          formatScaled4(valSnap.nbvScaled, 2),
          destinationAssetId,
          financialTxId,
          now,
          params.transferId,
        ]
      );

      await recordMasterAudit(tx, {
        companyId: fromCompanyId,
        targetType: 'ASSET_TRANSFER_REQUEST',
        targetId: params.transferId,
        eventType: 'INTER_COMPANY_TRANSFER_COMPLETED',
        actorUserId: params.actorUserId,
        after: { sourceAssetId: asset.id, destinationAssetId, newAssetNumber, nbv: formatScaled4(valSnap.nbvScaled, 2) },
        reason: params.receivingNotes || `Received in ${destCompany.code}`,
      });
      await recordMasterAudit(tx, {
        companyId: toCompanyId,
        targetType: 'ASSET',
        targetId: destinationAssetId,
        eventType: 'ASSET_RECEIVED_INTER_COMPANY',
        actorUserId: params.actorUserId,
        after: { transferNumber: reqRow.transfer_number, fromAssetId: asset.id, assetNumber: newAssetNumber },
        reason: params.receivingNotes || `Inter-company receipt ${reqRow.transfer_number}`,
      });
    });

    const updated = await db.queryOne<any>('SELECT * FROM asset_transfer_requests WHERE id = ?', [params.transferId]);
    return { transfer: updated, destinationAssetId, financialTransactionId: financialTxId };
  }

  // INTRA_COMPANY receipt (supports full transfer OR partial bulk transfer)
  const currentQty = Math.max(1, Number(asset.quantity ?? 1));
  const transferQty = Math.min(currentQty, Math.max(1, Number(reqRow.transfer_quantity ?? 1)));
  let destinationAssetId = Number(asset.id);

  await db.withTransaction(async (tx) => {
    if (transferQty < currentQty) {
      // Partial bulk intra-company transfer -> split destination lot
      const comp = await tx.queryOne<{ code: string }>('SELECT code FROM companies WHERE id = ?', [fromCompanyId]);
      const newAssetNumber = await allocateNextAssetNumber(tx, fromCompanyId, comp?.code || 'CMP', now);
      const weights = [BigInt(currentQty - transferQty), BigInt(transferQty)];
      const [remGross, moveGross] = allocateBigIntProportionally(valSnap.grossScaled, weights);
      const [remRes, moveRes] = allocateBigIntProportionally(valSnap.residualScaled, weights);
      const [remAcc, moveAcc] = allocateBigIntProportionally(valSnap.accDepScaled, weights);

      const newQty = currentQty - transferQty;
      await tx.execute(
        `UPDATE assets SET quantity = ?, acquisition_cost = ?, updated_at = ?, updated_by_user_id = ? WHERE id = ?`,
        [newQty, formatScaled4(remGross, 2), now, params.actorUserId, asset.id]
      );

      destinationAssetId = Number(
        await tx.executeInsert(
          `INSERT INTO assets (
             company_id, asset_number, asset_tag, name, description, category_id, asset_class_id,
             manufacturer, model, site_id, location_id, department_id, cost_center_id,
             assigned_employee_id, acquisition_vendor_id, acquisition_date, acquisition_cost,
             currency_code, capitalization_type, ownership_type, status, condition_code,
             operational_useful_life_months, current_location_text, tracking_mode, quantity,
             transferred_from_asset_id, asset_domain, notes,
             created_at, created_by_user_id, updated_at, updated_by_user_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            fromCompanyId,
            newAssetNumber,
            newAssetNumber,
            asset.name,
            asset.description ?? null,
            asset.category_id,
            asset.asset_class_id ?? null,
            asset.manufacturer ?? null,
            asset.model ?? null,
            reqRow.to_site_id,
            reqRow.to_location_id ?? null,
            reqRow.to_department_id ?? asset.department_id ?? null,
            reqRow.to_cost_center_id ?? asset.cost_center_id ?? null,
            reqRow.to_employee_id ?? null,
            asset.acquisition_vendor_id ?? null,
            asset.acquisition_date,
            formatScaled4(moveGross, 2),
            valSnap.currencyCode,
            asset.capitalization_type || 'CAPITALIZED',
            asset.ownership_type || 'OWNED',
            reqRow.to_employee_id ? 'IN_USE' : 'IN_STOCK',
            receivingCondition,
            valSnap.usefulLifeMonths,
            reqRow.to_location_text || asset.current_location_text || null,
            transferQty > 1 ? 'BULK' : 'INDIVIDUAL',
            transferQty,
            asset.id,
            asset.asset_domain || 'ITAM',
            `Partial bulk transfer (${transferQty} of ${currentQty}) via ${reqRow.transfer_number}`,
            now,
            params.actorUserId,
            now,
            params.actorUserId,
          ]
        )
      );

      if (valSnap.financialBookId) {
        await tx.execute(
          `UPDATE asset_financial_profiles
           SET depreciable_cost = ?, residual_value = ?
           WHERE asset_id = ? AND financial_book_id = ?`,
          [formatScaled4(remGross, 2), formatScaled4(remRes, 2), asset.id, valSnap.financialBookId]
        );
        await tx.execute(
          `INSERT INTO asset_financial_profiles (
             company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
             capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
             book_method, book_wdv_rate, depreciation_start_convention, depreciation_rounding,
             effective_from, change_reason, original_acquisition_cost, opening_accumulated_depreciation,
             opening_net_book_value, opening_balance_effective_date, remaining_useful_life_months,
             is_dep_applicable, opening_balance_status, created_by_user_id, created_at
           ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NEXT_MONTH', 'PER_PERIOD', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
          [
            fromCompanyId,
            destinationAssetId,
            valSnap.financialBookId,
            asset.acquisition_date,
            asset.acquisition_date,
            asset.capitalization_type || 'CAPITALIZED',
            formatScaled4(moveGross, 2),
            valSnap.currencyCode,
            formatScaled4(moveRes, 2),
            valSnap.usefulLifeMonths,
            valSnap.bookMethod,
            valSnap.bookWdvRate,
            `${effectiveDate.slice(0, 7)}-01`,
            `Partial transfer ${reqRow.transfer_number}`,
            formatScaled4(moveGross, 2),
            formatScaled4(moveAcc, 2),
            formatScaled4(moveGross - moveAcc, 2),
            moveAcc > 0n ? effectiveDate : null,
            valSnap.remainingLifeMonths,
            moveAcc > 0n ? 'APPROVED' : 'NONE',
            params.actorUserId,
            now,
          ]
        );
      }

      await tx.execute(
        `INSERT INTO asset_quantity_movements (
           company_id, asset_id, movement_type, quantity_delta, balance_after,
           related_asset_id, reference_code, effective_date, notes, actor_user_id, created_at
         ) VALUES (?, ?, 'PARTIAL_TRANSFER_OUT', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          fromCompanyId,
          asset.id,
          -transferQty,
          newQty,
          destinationAssetId,
          reqRow.transfer_number,
          effectiveDate,
          `Transferred ${transferQty} units to ${newAssetNumber}`,
          params.actorUserId,
          now,
        ]
      );
      await tx.execute(
        `INSERT INTO asset_quantity_movements (
           company_id, asset_id, movement_type, quantity_delta, balance_after,
           related_asset_id, reference_code, effective_date, notes, actor_user_id, created_at
         ) VALUES (?, ?, 'PARTIAL_TRANSFER_IN', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          fromCompanyId,
          destinationAssetId,
          transferQty,
          transferQty,
          asset.id,
          reqRow.transfer_number,
          effectiveDate,
          `Received ${transferQty} units from ${asset.asset_number}`,
          params.actorUserId,
          now,
        ]
      );
    } else {
      // Full intra-company relocation / handover
      const nextEmployeeId =
        reqRow.to_employee_id !== null && reqRow.to_employee_id !== undefined
          ? Number(reqRow.to_employee_id)
          : asset.assigned_employee_id;
      const nextStatus = nextEmployeeId ? 'IN_USE' : 'IN_STOCK';

      await tx.execute(
        `UPDATE assets
         SET site_id = ?, location_id = ?, current_location_text = ?,
             department_id = ?, cost_center_id = ?, assigned_employee_id = ?,
             condition_code = ?, status = ?, updated_at = ?, updated_by_user_id = ?
         WHERE id = ?`,
        [
          reqRow.to_site_id,
          reqRow.to_location_id ?? asset.location_id ?? null,
          reqRow.to_location_text ?? asset.current_location_text ?? null,
          reqRow.to_department_id ?? asset.department_id ?? null,
          reqRow.to_cost_center_id ?? asset.cost_center_id ?? null,
          nextEmployeeId ?? null,
          receivingCondition,
          nextStatus,
          now,
          params.actorUserId,
          asset.id,
        ]
      );

      await tx.execute(
        `INSERT INTO asset_movement_history (
           company_id, asset_id, from_site_id, to_site_id, from_location_text, to_location_text,
           effective_at, reason, notes, performed_by_user_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          fromCompanyId,
          asset.id,
          asset.site_id,
          reqRow.to_site_id,
          asset.current_location_text ?? null,
          reqRow.to_location_text ?? asset.current_location_text ?? null,
          effectiveDate,
          reqRow.reason,
          params.receivingNotes || `Transfer ${reqRow.transfer_number} received`,
          params.actorUserId,
          now,
        ]
      );

      if (
        reqRow.to_employee_id !== null &&
        reqRow.to_employee_id !== undefined &&
        Number(reqRow.to_employee_id) !== Number(asset.assigned_employee_id || 0)
      ) {
        const custType = asset.assigned_employee_id ? 'TRANSFER' : 'ISSUE';
        await tx.execute(
          `INSERT INTO asset_custody_events (
             company_id, asset_id, event_type, from_employee_id, to_employee_id,
             effective_at, return_condition, notes, actor_user_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            fromCompanyId,
            asset.id,
            custType,
            asset.assigned_employee_id ?? null,
            Number(reqRow.to_employee_id),
            effectiveDate,
            receivingCondition,
            `Custody handover via transfer ${reqRow.transfer_number}`,
            params.actorUserId,
            now,
          ]
        );
      }
    }

    await tx.execute(
      `UPDATE asset_transfer_requests
       SET status = 'RECEIVED', receiving_condition = ?, receiving_notes = ?,
           received_by_user_id = ?, received_at = ?, destination_asset_id = ?, updated_at = ?
       WHERE id = ?`,
      [
        receivingCondition,
        params.receivingNotes || null,
        params.actorUserId,
        now,
        destinationAssetId,
        now,
        params.transferId,
      ]
    );

    await recordMasterAudit(tx, {
      companyId: fromCompanyId,
      targetType: 'ASSET_TRANSFER_REQUEST',
      targetId: params.transferId,
      eventType: 'TRANSFER_RECEIVED',
      actorUserId: params.actorUserId,
      after: { status: 'RECEIVED', destinationAssetId, transferQuantity: transferQty },
      reason: params.receivingNotes || `Transfer ${reqRow.transfer_number} completed`,
    });
  });

  const updated = await db.queryOne<any>('SELECT * FROM asset_transfer_requests WHERE id = ?', [params.transferId]);
  return { transfer: updated, destinationAssetId, financialTransactionId: null };
}

// =========================================================================
// 3. CUSTODY CHAIN HANDOVER ACKNOWLEDGEMENT
// =========================================================================

export async function acknowledgeCustodyEvent(
  db: IDatabaseProvider,
  params: {
    eventId: number;
    companyId: number | null;
    employeeId?: number | null;
    actorUserId: number;
    notes?: string | null;
  }
): Promise<any> {
  const evt = await db.queryOne<any>('SELECT * FROM asset_custody_events WHERE id = ?', [params.eventId]);
  if (!evt) throw new HttpError(404, 'Custody event not found.');
  if (params.companyId !== null && Number(evt.company_id) !== params.companyId) {
    throw new HttpError(403, 'Access denied to custody event outside your company scope.');
  }
  if (evt.acknowledged_at) {
    throw new HttpError(409, 'Custody event has already been acknowledged.');
  }
  const ackEmpId = params.employeeId ?? evt.to_employee_id ?? evt.from_employee_id ?? null;
  if (ackEmpId !== null) {
    const empRow = await db.queryOne<{ company_id: number }>('SELECT company_id FROM employees WHERE id = ?', [
      Number(ackEmpId),
    ]);
    if (!empRow || Number(empRow.company_id) !== Number(evt.company_id)) {
      throw new HttpError(403, 'Acknowledging employee does not belong to the custody event company.');
    }
  }
  const now = new Date().toISOString();
  const ackSuffix = params.notes ? ` | Ack: ${String(params.notes).trim()}` : '';
  const nextNotes = `${String(evt.notes || '')}${ackSuffix}`;

  await db.withTransaction(async (tx) => {
    const upd = await tx.execute(
      `UPDATE asset_custody_events
       SET acknowledged_by_employee_id = ?, acknowledged_at = ?, notes = ?
       WHERE id = ? AND acknowledged_at IS NULL`,
      [ackEmpId, now, nextNotes, params.eventId]
    );
    if (Number(upd.rowsAffected) !== 1) {
      throw new HttpError(409, 'Custody event was concurrently acknowledged.');
    }

    await recordMasterAudit(tx, {
      companyId: Number(evt.company_id),
      targetType: 'ASSET_CUSTODY_EVENT',
      targetId: params.eventId,
      eventType: 'CUSTODY_ACKNOWLEDGED',
      actorUserId: params.actorUserId,
      after: { acknowledgedByEmployeeId: ackEmpId, acknowledgedAt: now },
      reason: params.notes || 'Custody handover digitally acknowledged',
    });
  });

  return db.queryOne<any>('SELECT * FROM asset_custody_events WHERE id = ?', [params.eventId]);
}

// =========================================================================
// 4. ASSET SPLIT (QUANTITY & VALUE), MERGE & COMPONENTIZATION
// =========================================================================

export async function splitAssetQuantity(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    assetId: number;
    splitLots: Array<{ quantity: number; name?: string; serialNumber?: string | null; siteId?: number | null }>;
    effectiveDate: string;
    reason: string;
    actorUserId: number;
  }
): Promise<{ restructure: any; sourceAsset: any; createdAssets: any[] }> {
  const effectiveDate = assertValidIsoDate(params.effectiveDate, 'effectiveDate');
  const reason = String(params.reason || '').trim();
  if (reason.length < 3) throw new HttpError(400, 'Split reason is required.');
  if (!Array.isArray(params.splitLots) || params.splitLots.length === 0) {
    throw new HttpError(400, 'At least one split lot must be specified.');
  }

  const asset = await db.queryOne<any>('SELECT * FROM assets WHERE id = ? AND company_id = ?', [
    params.assetId,
    params.companyId,
  ]);
  if (!asset) throw new HttpError(404, 'Asset not found.');
  if (TERMINAL_ASSET_STATUSES.has(String(asset.status || '').toUpperCase())) {
    throw new HttpError(400, `Cannot split asset in status '${asset.status}'.`);
  }

  const originalQty = Number(asset.quantity ?? 1);
  if (originalQty < 2) {
    throw new HttpError(400, 'BULK_QUANTITY_REQUIRED: Quantity split requires an asset with quantity >= 2.');
  }

  let totalSplitOut = 0;
  for (const lot of params.splitLots) {
    const q = Number(lot.quantity);
    if (!Number.isInteger(q) || q < 1) {
      throw new HttpError(400, `Invalid split lot quantity '${lot.quantity}'.`);
    }
    if (q > 1 && lot.serialNumber) {
      throw new HttpError(400, 'Serial number can only be assigned to a lot with quantity = 1.');
    }
    totalSplitOut += q;
  }
  if (totalSplitOut >= originalQty) {
    throw new HttpError(
      400,
      `Split-out quantity (${totalSplitOut}) must leave at least 1 unit on the source asset (current quantity: ${originalQty}).`
    );
  }

  const valSnap = await snapshotAssetPrimaryValuation(db, asset, effectiveDate);
  if (valSnap.financialBookId) {
    await assertDateInOpenFinancialPeriod(db, params.companyId, valSnap.financialBookId, effectiveDate);
  }

  const comp = await db.queryOne<{ code: string }>('SELECT code FROM companies WHERE id = ?', [params.companyId]);
  const remainQty = originalQty - totalSplitOut;
  const weights = [BigInt(remainQty), ...params.splitLots.map((l) => BigInt(l.quantity))];
  const grossParts = allocateBigIntProportionally(valSnap.grossScaled, weights);
  const resParts = allocateBigIntProportionally(valSnap.residualScaled, weights);
  const accParts = allocateBigIntProportionally(valSnap.accDepScaled, weights);

  const now = new Date().toISOString();
  const restructureNumber = makeDocCode('SPLQ');
  const createdIds: number[] = [];
  let restructureId = 0;

  await db.withTransaction(async (tx) => {
    // Update source asset with remaining qty and exact proportional cost
    await tx.execute(
      `UPDATE assets
       SET quantity = ?, tracking_mode = ?, acquisition_cost = ?, updated_at = ?, updated_by_user_id = ?
       WHERE id = ?`,
      [remainQty, remainQty > 1 ? 'BULK' : 'INDIVIDUAL', formatScaled4(grossParts[0], 2), now, params.actorUserId, asset.id]
    );
    if (valSnap.financialBookId) {
      await tx.execute(
        `UPDATE asset_financial_profiles
         SET depreciable_cost = ?, residual_value = ?,
             original_acquisition_cost = COALESCE(original_acquisition_cost, ?),
             opening_accumulated_depreciation = CASE WHEN opening_accumulated_depreciation IS NOT NULL THEN ? ELSE opening_accumulated_depreciation END
         WHERE asset_id = ? AND financial_book_id = ?`,
        [
          formatScaled4(grossParts[0], 2),
          formatScaled4(resParts[0], 2),
          formatScaled4(grossParts[0], 2),
          formatScaled4(accParts[0], 2),
          asset.id,
          valSnap.financialBookId,
        ]
      );
    }

    for (let i = 0; i < params.splitLots.length; i++) {
      const lot = params.splitLots[i];
      const lotGross = grossParts[i + 1];
      const lotRes = resParts[i + 1];
      const lotAcc = accParts[i + 1];
      const newAssetNumber = await allocateNextAssetNumber(tx, params.companyId, comp?.code || 'CMP', now);
      const lotSiteId = lot.siteId ? Number(lot.siteId) : Number(asset.site_id);

      const childId = Number(
        await tx.executeInsert(
          `INSERT INTO assets (
             company_id, asset_number, asset_tag, name, description, category_id, asset_class_id,
             serial_number, manufacturer, model, site_id, location_id, department_id, cost_center_id,
             acquisition_vendor_id, acquisition_date, acquisition_cost, currency_code,
             capitalization_type, ownership_type, status, condition_code,
             operational_useful_life_months, current_location_text, tracking_mode, quantity,
             transferred_from_asset_id, asset_domain, notes,
             created_at, created_by_user_id, updated_at, updated_by_user_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'IN_STOCK', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            params.companyId,
            newAssetNumber,
            newAssetNumber,
            lot.name?.trim() || `${asset.name} (Lot ${i + 1})`,
            asset.description ?? null,
            asset.category_id,
            asset.asset_class_id ?? null,
            lot.serialNumber?.trim() || null,
            asset.manufacturer ?? null,
            asset.model ?? null,
            lotSiteId,
            asset.location_id ?? null,
            asset.department_id ?? null,
            asset.cost_center_id ?? null,
            asset.acquisition_vendor_id ?? null,
            asset.acquisition_date,
            formatScaled4(lotGross, 2),
            valSnap.currencyCode,
            asset.capitalization_type || 'CAPITALIZED',
            asset.ownership_type || 'OWNED',
            asset.condition_code || 'GOOD',
            valSnap.usefulLifeMonths,
            asset.current_location_text ?? null,
            lot.quantity > 1 ? 'BULK' : 'INDIVIDUAL',
            lot.quantity,
            asset.id,
            asset.asset_domain || 'ITAM',
            `Quantity split ${restructureNumber} from ${asset.asset_number}`,
            now,
            params.actorUserId,
            now,
            params.actorUserId,
          ]
        )
      );
      createdIds.push(childId);

      if (valSnap.financialBookId) {
        await tx.execute(
          `INSERT INTO asset_financial_profiles (
             company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
             capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
             book_method, book_wdv_rate, depreciation_start_convention, depreciation_rounding,
             effective_from, change_reason, original_acquisition_cost, opening_accumulated_depreciation,
             opening_net_book_value, opening_balance_effective_date, remaining_useful_life_months,
             is_dep_applicable, opening_balance_status, created_by_user_id, created_at
           ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NEXT_MONTH', 'PER_PERIOD', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
          [
            params.companyId,
            childId,
            valSnap.financialBookId,
            asset.acquisition_date,
            asset.acquisition_date,
            asset.capitalization_type || 'CAPITALIZED',
            formatScaled4(lotGross, 2),
            valSnap.currencyCode,
            formatScaled4(lotRes, 2),
            valSnap.usefulLifeMonths,
            valSnap.bookMethod,
            valSnap.bookWdvRate,
            `${effectiveDate.slice(0, 7)}-01`,
            `Quantity split ${restructureNumber}`,
            formatScaled4(lotGross, 2),
            formatScaled4(lotAcc, 2),
            formatScaled4(lotGross - lotAcc, 2),
            lotAcc > 0n ? effectiveDate : null,
            valSnap.remainingLifeMonths,
            lotAcc > 0n ? 'APPROVED' : 'NONE',
            params.actorUserId,
            now,
          ]
        );
      }

      await tx.execute(
        `INSERT INTO asset_quantity_movements (
           company_id, asset_id, movement_type, quantity_delta, balance_after,
           related_asset_id, reference_code, effective_date, notes, actor_user_id, created_at
         ) VALUES (?, ?, 'SPLIT_IN', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          params.companyId,
          childId,
          lot.quantity,
          lot.quantity,
          asset.id,
          restructureNumber,
          effectiveDate,
          `Split lot from ${asset.asset_number}`,
          params.actorUserId,
          now,
        ]
      );
    }

    await tx.execute(
      `INSERT INTO asset_quantity_movements (
         company_id, asset_id, movement_type, quantity_delta, balance_after,
         related_asset_id, reference_code, effective_date, notes, actor_user_id, created_at
       ) VALUES (?, ?, 'SPLIT_OUT', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        params.companyId,
        asset.id,
        -totalSplitOut,
        remainQty,
        createdIds[0] ?? null,
        restructureNumber,
        effectiveDate,
        `Split out ${totalSplitOut} units into ${createdIds.length} asset(s)`,
        params.actorUserId,
        now,
      ]
    );

    restructureId = Number(
      await tx.executeInsert(
        `INSERT INTO asset_lifecycle_restructures (
           restructure_number, company_id, operation_type, primary_asset_id,
           effective_date, reason, before_snapshot_json, after_snapshot_json,
           resulting_asset_ids_json, actor_user_id, created_at
         ) VALUES (?, ?, 'SPLIT_QUANTITY', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          restructureNumber,
          params.companyId,
          asset.id,
          effectiveDate,
          reason,
          JSON.stringify({ quantity: originalQty, grossCost: formatScaled4(valSnap.grossScaled, 2) }),
          JSON.stringify({
            remainingQuantity: remainQty,
            remainingGrossCost: formatScaled4(grossParts[0], 2),
            splitLots: params.splitLots.map((l, idx) => ({
              assetId: createdIds[idx],
              quantity: l.quantity,
              grossCost: formatScaled4(grossParts[idx + 1], 2),
            })),
          }),
          JSON.stringify([asset.id, ...createdIds]),
          params.actorUserId,
          now,
        ]
      )
    );
  });

  const restructure = await db.queryOne<any>('SELECT * FROM asset_lifecycle_restructures WHERE id = ?', [restructureId]);
  const sourceAsset = await db.queryOne<any>('SELECT * FROM assets WHERE id = ?', [asset.id]);
  const placeholders = createdIds.map(() => '?').join(',');
  const createdAssets = await db.queryAll<any>(`SELECT * FROM assets WHERE id IN (${placeholders})`, createdIds);
  return { restructure, sourceAsset, createdAssets };
}

export async function splitAssetByValue(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    assetId: number;
    components: Array<{ name: string; grossCost: string | number; usefulLifeMonths?: number }>;
    linkAsChildComponents?: boolean;
    effectiveDate: string;
    reason: string;
    actorUserId: number;
  }
): Promise<{ restructure: any; createdAssets: any[] }> {
  const effectiveDate = assertValidIsoDate(params.effectiveDate, 'effectiveDate');
  const reason = String(params.reason || '').trim();
  if (reason.length < 3) throw new HttpError(400, 'Split reason is required.');
  if (!Array.isArray(params.components) || params.components.length < 2) {
    throw new HttpError(400, 'Value split requires at least 2 target components.');
  }

  const asset = await db.queryOne<any>('SELECT * FROM assets WHERE id = ? AND company_id = ?', [
    params.assetId,
    params.companyId,
  ]);
  if (!asset) throw new HttpError(404, 'Asset not found.');
  if (TERMINAL_ASSET_STATUSES.has(String(asset.status || '').toUpperCase())) {
    throw new HttpError(400, `Cannot split asset in status '${asset.status}'.`);
  }

  const valSnap = await snapshotAssetPrimaryValuation(db, asset, effectiveDate);
  if (valSnap.financialBookId) {
    await assertDateInOpenFinancialPeriod(db, params.companyId, valSnap.financialBookId, effectiveDate);
  }

  const compCosts: bigint[] = [];
  let sumCompCosts = 0n;
  for (const c of params.components) {
    if (!String(c.name || '').trim()) throw new HttpError(400, 'Every split component must have a name.');
    const sc = parseDecimalToScaled4(c.grossCost);
    if (sc <= 0n) throw new HttpError(400, `Component '${c.name}' grossCost must be positive.`);
    compCosts.push(sc);
    sumCompCosts += sc;
  }
  if (sumCompCosts !== valSnap.grossScaled) {
    throw new HttpError(
      400,
      `VALUE_SPLIT_MISMATCH: Sum of component gross costs (${formatScaled4(sumCompCosts, 2)}) must exactly equal source asset gross cost (${formatScaled4(valSnap.grossScaled, 2)}).`
    );
  }

  const resParts = allocateBigIntProportionally(valSnap.residualScaled, compCosts);
  const accParts = allocateBigIntProportionally(valSnap.accDepScaled, compCosts);
  const comp = await db.queryOne<{ code: string }>('SELECT code FROM companies WHERE id = ?', [params.companyId]);
  const now = new Date().toISOString();
  const restructureNumber = makeDocCode('SPLV');
  const createdIds: number[] = [];
  let restructureId = 0;

  await db.withTransaction(async (tx) => {
    for (let i = 0; i < params.components.length; i++) {
      const part = params.components[i];
      const partGross = compCosts[i];
      const partRes = resParts[i];
      const partAcc = accParts[i];
      const newAssetNumber = await allocateNextAssetNumber(tx, params.companyId, comp?.code || 'CMP', now);
      const lifeMonths = part.usefulLifeMonths ? Math.max(1, Number(part.usefulLifeMonths)) : valSnap.usefulLifeMonths;

      const childId = Number(
        await tx.executeInsert(
          `INSERT INTO assets (
             company_id, asset_number, asset_tag, name, description, category_id, asset_class_id,
             manufacturer, model, site_id, location_id, department_id, cost_center_id,
             assigned_employee_id, acquisition_vendor_id, acquisition_date, acquisition_cost,
             currency_code, capitalization_type, ownership_type, status, condition_code,
             operational_useful_life_months, current_location_text, parent_asset_id,
             transferred_from_asset_id, asset_domain, notes,
             created_at, created_by_user_id, updated_at, updated_by_user_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            params.companyId,
            newAssetNumber,
            newAssetNumber,
            part.name.trim(),
            asset.description ?? null,
            asset.category_id,
            asset.asset_class_id ?? null,
            asset.manufacturer ?? null,
            asset.model ?? null,
            asset.site_id,
            asset.location_id ?? null,
            asset.department_id ?? null,
            asset.cost_center_id ?? null,
            asset.assigned_employee_id ?? null,
            asset.acquisition_vendor_id ?? null,
            asset.acquisition_date,
            formatScaled4(partGross, 2),
            valSnap.currencyCode,
            asset.capitalization_type || 'CAPITALIZED',
            asset.ownership_type || 'OWNED',
            asset.assigned_employee_id ? 'IN_USE' : 'IN_STOCK',
            asset.condition_code || 'GOOD',
            lifeMonths,
            asset.current_location_text ?? null,
            params.linkAsChildComponents ? asset.id : null,
            asset.id,
            asset.asset_domain || 'ITAM',
            `Component value split ${restructureNumber} from ${asset.asset_number}`,
            now,
            params.actorUserId,
            now,
            params.actorUserId,
          ]
        )
      );
      createdIds.push(childId);

      if (valSnap.financialBookId) {
        await tx.execute(
          `INSERT INTO asset_financial_profiles (
             company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
             capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
             book_method, book_wdv_rate, depreciation_start_convention, depreciation_rounding,
             effective_from, change_reason, original_acquisition_cost, opening_accumulated_depreciation,
             opening_net_book_value, opening_balance_effective_date, remaining_useful_life_months,
             is_dep_applicable, opening_balance_status, created_by_user_id, created_at
           ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NEXT_MONTH', 'PER_PERIOD', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
          [
            params.companyId,
            childId,
            valSnap.financialBookId,
            asset.acquisition_date,
            asset.acquisition_date,
            asset.capitalization_type || 'CAPITALIZED',
            formatScaled4(partGross, 2),
            valSnap.currencyCode,
            formatScaled4(partRes, 2),
            lifeMonths,
            valSnap.bookMethod,
            valSnap.bookWdvRate,
            `${effectiveDate.slice(0, 7)}-01`,
            `Component split ${restructureNumber}`,
            formatScaled4(partGross, 2),
            formatScaled4(partAcc, 2),
            formatScaled4(partGross - partAcc, 2),
            partAcc > 0n ? effectiveDate : null,
            valSnap.remainingLifeMonths,
            partAcc > 0n ? 'APPROVED' : 'NONE',
            params.actorUserId,
            now,
          ]
        );
      }
    }

    await tx.execute(
      `UPDATE assets SET status = 'SPLIT', updated_at = ?, updated_by_user_id = ? WHERE id = ?`,
      [now, params.actorUserId, asset.id]
    );

    restructureId = Number(
      await tx.executeInsert(
        `INSERT INTO asset_lifecycle_restructures (
           restructure_number, company_id, operation_type, primary_asset_id,
           effective_date, reason, before_snapshot_json, after_snapshot_json,
           resulting_asset_ids_json, actor_user_id, created_at
         ) VALUES (?, ?, 'SPLIT_VALUE', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          restructureNumber,
          params.companyId,
          asset.id,
          effectiveDate,
          reason,
          JSON.stringify({
            sourceAssetId: asset.id,
            grossCost: formatScaled4(valSnap.grossScaled, 2),
            accumulatedDepreciation: formatScaled4(valSnap.accDepScaled, 2),
          }),
          JSON.stringify(
            params.components.map((c, idx) => ({
              assetId: createdIds[idx],
              name: c.name,
              grossCost: formatScaled4(compCosts[idx], 2),
              accumulatedDepreciation: formatScaled4(accParts[idx], 2),
            }))
          ),
          JSON.stringify(createdIds),
          params.actorUserId,
          now,
        ]
      )
    );
  });

  const restructure = await db.queryOne<any>('SELECT * FROM asset_lifecycle_restructures WHERE id = ?', [restructureId]);
  const placeholders = createdIds.map(() => '?').join(',');
  const createdAssets = await db.queryAll<any>(`SELECT * FROM assets WHERE id IN (${placeholders})`, createdIds);
  return { restructure, createdAssets };
}

export async function mergeAssets(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    survivingAssetId: number;
    sourceAssetIds: number[];
    effectiveDate: string;
    reason: string;
    actorUserId: number;
  }
): Promise<{ restructure: any; survivingAsset: any }> {
  const effectiveDate = assertValidIsoDate(params.effectiveDate, 'effectiveDate');
  const reason = String(params.reason || '').trim();
  if (reason.length < 3) throw new HttpError(400, 'Merge reason is required.');

  const uniqueSourceIds = Array.from(
    new Set(params.sourceAssetIds.map(Number).filter((id) => Number.isInteger(id) && id > 0 && id !== params.survivingAssetId))
  );
  if (uniqueSourceIds.length === 0) {
    throw new HttpError(400, 'At least one distinct source asset is required to merge into the surviving asset.');
  }

  const allIds = [params.survivingAssetId, ...uniqueSourceIds];
  const ph = allIds.map(() => '?').join(',');
  const rows = await db.queryAll<any>(`SELECT * FROM assets WHERE company_id = ? AND id IN (${ph})`, [
    params.companyId,
    ...allIds,
  ]);
  if (rows.length !== allIds.length) {
    throw new HttpError(404, 'One or more specified assets were not found in the target company.');
  }

  const surviving = rows.find((r) => Number(r.id) === params.survivingAssetId)!;
  const sources = rows.filter((r) => Number(r.id) !== params.survivingAssetId);

  for (const r of rows) {
    if (TERMINAL_ASSET_STATUSES.has(String(r.status || '').toUpperCase())) {
      throw new HttpError(400, `Cannot merge asset ${r.asset_number} in terminal status '${r.status}'.`);
    }
    if ((r.currency_code || 'INR') !== (surviving.currency_code || 'INR')) {
      throw new HttpError(400, 'CURRENCY_MISMATCH: All merged assets must share the same currency.');
    }
  }

  const primaryBookId = await resolvePrimaryBookId(db, params.companyId);
  if (primaryBookId) {
    await assertDateInOpenFinancialPeriod(db, params.companyId, primaryBookId, effectiveDate);
  }

  let totalGross = 0n;
  let totalRes = 0n;
  let totalAcc = 0n;
  let totalQty = 0;
  const beforeSnapshots: any[] = [];

  for (const r of rows) {
    const snap = await snapshotAssetPrimaryValuation(db, r, effectiveDate);
    totalGross += snap.grossScaled;
    totalRes += snap.residualScaled;
    totalAcc += snap.accDepScaled;
    totalQty += Math.max(1, Number(r.quantity ?? 1));
    beforeSnapshots.push({
      assetId: r.id,
      assetNumber: r.asset_number,
      quantity: Number(r.quantity ?? 1),
      grossCost: formatScaled4(snap.grossScaled, 2),
      accumulatedDepreciation: formatScaled4(snap.accDepScaled, 2),
    });
  }

  const now = new Date().toISOString();
  const restructureNumber = makeDocCode('MRG');
  let restructureId = 0;

  await db.withTransaction(async (tx) => {
    await tx.execute(
      `UPDATE assets
       SET acquisition_cost = ?, quantity = ?, tracking_mode = ?, updated_at = ?, updated_by_user_id = ?
       WHERE id = ?`,
      [
        formatScaled4(totalGross, 2),
        totalQty,
        totalQty > 1 ? 'BULK' : 'INDIVIDUAL',
        now,
        params.actorUserId,
        surviving.id,
      ]
    );

    if (primaryBookId) {
      await tx.execute(
        `UPDATE asset_financial_profiles
         SET depreciable_cost = ?, residual_value = ?,
             original_acquisition_cost = ?, opening_accumulated_depreciation = ?,
             opening_net_book_value = ?, opening_balance_effective_date = ?,
             opening_balance_status = CASE WHEN ? > 0 THEN 'APPROVED' ELSE opening_balance_status END
         WHERE asset_id = ? AND financial_book_id = ?`,
        [
          formatScaled4(totalGross, 2),
          formatScaled4(totalRes, 2),
          formatScaled4(totalGross, 2),
          formatScaled4(totalAcc, 2),
          formatScaled4(totalGross - totalAcc, 2),
          totalAcc > 0n ? effectiveDate : null,
          totalAcc > 0n ? 1 : 0,
          surviving.id,
          primaryBookId,
        ]
      );
    }

    for (const src of sources) {
      const srcQty = Math.max(1, Number(src.quantity ?? 1));
      await tx.execute(
        `UPDATE assets
         SET status = 'MERGED', parent_asset_id = ?, quantity = 0, assigned_employee_id = NULL,
             updated_at = ?, updated_by_user_id = ?
         WHERE id = ?`,
        [surviving.id, now, params.actorUserId, src.id]
      );
      await tx.execute(
        `INSERT INTO asset_quantity_movements (
           company_id, asset_id, movement_type, quantity_delta, balance_after,
           related_asset_id, reference_code, effective_date, notes, actor_user_id, created_at
         ) VALUES (?, ?, 'MERGE_OUT', ?, 0, ?, ?, ?, ?, ?, ?)`,
        [
          params.companyId,
          src.id,
          -srcQty,
          surviving.id,
          restructureNumber,
          effectiveDate,
          `Merged into ${surviving.asset_number}`,
          params.actorUserId,
          now,
        ]
      );
    }

    await tx.execute(
      `INSERT INTO asset_quantity_movements (
         company_id, asset_id, movement_type, quantity_delta, balance_after,
         related_asset_id, reference_code, effective_date, notes, actor_user_id, created_at
       ) VALUES (?, ?, 'MERGE_IN', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        params.companyId,
        surviving.id,
        totalQty - Math.max(1, Number(surviving.quantity ?? 1)),
        totalQty,
        sources[0].id,
        restructureNumber,
        effectiveDate,
        `Consolidated ${sources.length} asset(s)`,
        params.actorUserId,
        now,
      ]
    );

    restructureId = Number(
      await tx.executeInsert(
        `INSERT INTO asset_lifecycle_restructures (
           restructure_number, company_id, operation_type, primary_asset_id,
           effective_date, reason, before_snapshot_json, after_snapshot_json,
           resulting_asset_ids_json, actor_user_id, created_at
         ) VALUES (?, ?, 'MERGE', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          restructureNumber,
          params.companyId,
          surviving.id,
          effectiveDate,
          reason,
          JSON.stringify(beforeSnapshots),
          JSON.stringify({
            survivingAssetId: surviving.id,
            mergedGrossCost: formatScaled4(totalGross, 2),
            mergedAccumulatedDepreciation: formatScaled4(totalAcc, 2),
            mergedQuantity: totalQty,
          }),
          JSON.stringify([surviving.id]),
          params.actorUserId,
          now,
        ]
      )
    );
  });

  const restructure = await db.queryOne<any>('SELECT * FROM asset_lifecycle_restructures WHERE id = ?', [restructureId]);
  const survivingAsset = await db.queryOne<any>('SELECT * FROM assets WHERE id = ?', [surviving.id]);
  return { restructure, survivingAsset };
}

export async function updateAssetComponentLink(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    action: 'ATTACH_COMPONENT' | 'DETACH_COMPONENT';
    childAssetId: number;
    parentAssetId?: number | null;
    effectiveDate: string;
    reason: string;
    actorUserId: number;
  }
): Promise<{ restructure: any; asset: any }> {
  const effectiveDate = assertValidIsoDate(params.effectiveDate, 'effectiveDate');
  const reason = String(params.reason || '').trim();
  if (reason.length < 3) throw new HttpError(400, 'Reason is required for component hierarchy change.');

  const child = await db.queryOne<any>('SELECT * FROM assets WHERE id = ? AND company_id = ?', [
    params.childAssetId,
    params.companyId,
  ]);
  if (!child) throw new HttpError(404, 'Component asset not found.');

  let nextParentId: number | null = null;
  if (params.action === 'ATTACH_COMPONENT') {
    if (!params.parentAssetId) throw new HttpError(400, 'parentAssetId is required when attaching a component.');
    const parent = await db.queryOne<any>('SELECT * FROM assets WHERE id = ? AND company_id = ?', [
      params.parentAssetId,
      params.companyId,
    ]);
    if (!parent) throw new HttpError(404, 'Parent asset not found in target company.');
    await assertNoAssetParentCycle(db, child.id, parent.id);
    nextParentId = parent.id;
  }

  const now = new Date().toISOString();
  const restructureNumber = makeDocCode('CMP');
  let restructureId = 0;

  await db.withTransaction(async (tx) => {
    await tx.execute(
      'UPDATE assets SET parent_asset_id = ?, updated_at = ?, updated_by_user_id = ? WHERE id = ?',
      [nextParentId, now, params.actorUserId, child.id]
    );

    restructureId = Number(
      await tx.executeInsert(
        `INSERT INTO asset_lifecycle_restructures (
           restructure_number, company_id, operation_type, primary_asset_id,
           effective_date, reason, before_snapshot_json, after_snapshot_json,
           resulting_asset_ids_json, actor_user_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          restructureNumber,
          params.companyId,
          params.action,
          child.id,
          effectiveDate,
          reason,
          JSON.stringify({ parentAssetId: child.parent_asset_id ?? null }),
          JSON.stringify({ parentAssetId: nextParentId }),
          JSON.stringify([child.id]),
          params.actorUserId,
          now,
        ]
      )
    );
  });

  const restructure = await db.queryOne<any>('SELECT * FROM asset_lifecycle_restructures WHERE id = ?', [restructureId]);
  const updatedAsset = await db.queryOne<any>('SELECT * FROM assets WHERE id = ?', [child.id]);
  return { restructure, asset: updatedAsset };
}

// =========================================================================
// 5. MAKER-CHECKER PRE-DISPOSAL RETIREMENT & BUYBACK APPROVAL REQUESTS
// =========================================================================

export async function createRetirementRequest(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    assetId: number;
    retirementType: 'SCRAP' | 'SALE' | 'WRITE_OFF' | 'DONATION' | 'THEFT_LOSS' | 'BUYBACK';
    proposedDisposalDate: string;
    estimatedProceeds?: string | number;
    buyerOrRecipient?: string | null;
    committeeDocRef?: string | null;
    reason: string;
    actorUserId: number;
  }
): Promise<any> {
  const proposedDate = assertValidIsoDate(params.proposedDisposalDate, 'proposedDisposalDate');
  const reason = String(params.reason || '').trim();
  if (reason.length < 3) throw new HttpError(400, 'Retirement reason is required.');

  const allowedTypes = new Set(['SCRAP', 'SALE', 'WRITE_OFF', 'DONATION', 'THEFT_LOSS', 'BUYBACK']);
  const rType = String(params.retirementType || '').toUpperCase();
  if (!allowedTypes.has(rType)) {
    throw new HttpError(400, `Unsupported retirementType '${params.retirementType}'.`);
  }

  const asset = await db.queryOne<any>('SELECT * FROM assets WHERE id = ? AND company_id = ?', [
    params.assetId,
    params.companyId,
  ]);
  if (!asset) throw new HttpError(404, 'Asset not found.');
  if (TERMINAL_ASSET_STATUSES.has(String(asset.status || '').toUpperCase())) {
    throw new HttpError(400, `Cannot request retirement for asset in status '${asset.status}'.`);
  }

  const existingOpen = await db.queryOne<{ request_number: string }>(
    `SELECT request_number FROM asset_retirement_requests
     WHERE asset_id = ? AND status IN ('PENDING_APPROVAL', 'APPROVED')`,
    [params.assetId]
  );
  if (existingOpen) {
    throw new HttpError(409, `OPEN_RETIREMENT_REQUEST: Asset already has open retirement request ${existingOpen.request_number}.`);
  }

  const valSnap = await snapshotAssetPrimaryValuation(db, asset, proposedDate);
  if (valSnap.financialBookId) {
    await assertDateInOpenFinancialPeriod(db, params.companyId, valSnap.financialBookId, proposedDate);
  }

  const proceedsScaled = parseDecimalToScaled4(params.estimatedProceeds ?? '0.00');
  if (proceedsScaled < 0n) throw new HttpError(400, 'Estimated proceeds cannot be negative.');

  const requestNumber = makeDocCode('RET');
  const now = new Date().toISOString();
  let createdId = 0;

  await db.withTransaction(async (tx) => {
    createdId = Number(
      await tx.executeInsert(
        `INSERT INTO asset_retirement_requests (
           request_number, company_id, asset_id, retirement_type, proposed_disposal_date,
           estimated_proceeds, carrying_gross_cost, carrying_accumulated_depreciation, carrying_nbv,
           currency_code, buyer_or_recipient, committee_doc_ref, reason,
           status, requested_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?, ?)`,
        [
          requestNumber,
          params.companyId,
          params.assetId,
          rType,
          proposedDate,
          formatScaled4(proceedsScaled, 2),
          formatScaled4(valSnap.grossScaled, 2),
          formatScaled4(valSnap.accDepScaled, 2),
          formatScaled4(valSnap.nbvScaled, 2),
          valSnap.currencyCode,
          params.buyerOrRecipient?.trim() || null,
          params.committeeDocRef?.trim() || null,
          reason,
          params.actorUserId,
          now,
          now,
        ]
      )
    );

    await recordMasterAudit(tx, {
      companyId: params.companyId,
      targetType: 'ASSET_RETIREMENT_REQUEST',
      targetId: createdId,
      eventType: 'RETIREMENT_REQUESTED',
      actorUserId: params.actorUserId,
      after: { requestNumber, retirementType: rType, carryingNbv: formatScaled4(valSnap.nbvScaled, 2) },
      reason,
    });
  });

  return db.queryOne<any>('SELECT * FROM asset_retirement_requests WHERE id = ?', [createdId]);
}

export async function reviewRetirementRequest(
  db: IDatabaseProvider,
  params: {
    requestId: number;
    companyId: number | null;
    decision: 'APPROVE' | 'REJECT';
    approverUserId: number;
    rejectionReason?: string | null;
  }
): Promise<any> {
  const reqRow = await db.queryOne<any>('SELECT * FROM asset_retirement_requests WHERE id = ?', [params.requestId]);
  if (!reqRow) throw new HttpError(404, 'Retirement request not found.');
  if (params.companyId !== null && Number(reqRow.company_id) !== params.companyId) {
    throw new HttpError(403, 'Access denied to retirement request outside your company scope.');
  }
  if (reqRow.status !== 'PENDING_APPROVAL') {
    throw new HttpError(400, `Cannot review retirement request in status '${reqRow.status}'.`);
  }
  if (Number(reqRow.requested_by_user_id) === Number(params.approverUserId)) {
    throw new HttpError(400, 'MAKER_CHECKER_VIOLATION: Retirement requester cannot approve or reject their own request.');
  }

  const nextStatus = params.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
  if (nextStatus === 'REJECTED' && !String(params.rejectionReason || '').trim()) {
    throw new HttpError(400, 'Rejection reason is required when rejecting a retirement request.');
  }
  const now = new Date().toISOString();

  await db.withTransaction(async (tx) => {
    await tx.execute(
      `UPDATE asset_retirement_requests
       SET status = ?, approved_by_user_id = ?, approved_at = ?, rejection_reason = ?, updated_at = ?
       WHERE id = ?`,
      [
        nextStatus,
        params.approverUserId,
        now,
        nextStatus === 'REJECTED' ? String(params.rejectionReason).trim() : null,
        now,
        params.requestId,
      ]
    );

    await recordMasterAudit(tx, {
      companyId: Number(reqRow.company_id),
      targetType: 'ASSET_RETIREMENT_REQUEST',
      targetId: params.requestId,
      eventType: nextStatus === 'APPROVED' ? 'RETIREMENT_APPROVED' : 'RETIREMENT_REJECTED',
      actorUserId: params.approverUserId,
      before: { status: reqRow.status },
      after: { status: nextStatus },
      reason: params.rejectionReason || `Retirement ${reqRow.request_number} ${nextStatus.toLowerCase()}`,
    });
  });

  return db.queryOne<any>('SELECT * FROM asset_retirement_requests WHERE id = ?', [params.requestId]);
}

export async function listTransferRequests(
  db: IDatabaseProvider,
  scopedCompanyId: number | null,
  statusFilter?: string | null,
  assetDomain?: string | null
): Promise<any[]> {
  let sql = `
    SELECT tr.*, a.asset_number, a.name AS asset_name, COALESCE(a.asset_domain, 'ITAM') AS asset_domain,
           fc.code AS from_company_code, fc.name AS from_company_name,
           tc.code AS to_company_code, tc.name AS to_company_name,
           fs.name AS from_site_name, ts.name AS to_site_name,
           ru.display_name AS requested_by_name, au.display_name AS approved_by_name
    FROM asset_transfer_requests tr
    JOIN assets a ON a.id = tr.asset_id
    JOIN companies fc ON fc.id = tr.from_company_id
    JOIN companies tc ON tc.id = tr.to_company_id
    JOIN sites fs ON fs.id = tr.from_site_id
    JOIN sites ts ON ts.id = tr.to_site_id
    LEFT JOIN users ru ON ru.id = tr.requested_by_user_id
    LEFT JOIN users au ON au.id = tr.approved_by_user_id
    WHERE 1=1
  `;
  const params: SqlParam[] = [];
  if (scopedCompanyId !== null) {
    sql += ' AND (tr.from_company_id = ? OR tr.to_company_id = ?)';
    params.push(scopedCompanyId, scopedCompanyId);
  }
  if (statusFilter) {
    sql += ' AND tr.status = ?';
    params.push(statusFilter.toUpperCase());
  }
  if (assetDomain && (assetDomain === 'ITAM' || assetDomain === 'EAM')) {
    sql += " AND COALESCE(a.asset_domain, 'ITAM') = ?";
    params.push(assetDomain);
  }
  sql += ' ORDER BY tr.id DESC';
  return db.queryAll<any>(sql, params);
}
