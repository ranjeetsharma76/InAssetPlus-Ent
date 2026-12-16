/**
 * Cross-tenant reference integrity (audit finding A-05).
 *
 * Foreign IDs taken from a request body (stockroom_id, contract_id, vendor_id, ...) must point at
 * rows that belong to the same legal entity as the record being changed. Otherwise a user can link
 * their record to another company's contract or stockroom and see that data through their views.
 */

import type { IDatabaseProvider, ITransactionContext } from '../database/types.ts';
import { assertSafeIdentifier } from '../database/dialectSql.ts';
import { HttpError } from '../authHelpers.ts';

/** Vendors may be global (scope_company_id NULL) or private to one company. */
export function assertVendorInScope(
  db: IDatabaseProvider | ITransactionContext,
  id: unknown,
  companyId: number
): Promise<number | null> {
  return assertReferenceInCompany(db, 'vendors', id, companyId, 'vendor', {
    companyColumn: 'scope_company_id',
    allowGlobal: true,
  });
}

/**
 * Throws HTTP 400 unless `id` is empty (null/undefined/''/0) or refers to a row of `table`
 * whose `company_id` equals `companyId`. Returns the numeric id, or null when empty.
 */
export async function assertReferenceInCompany(
  db: IDatabaseProvider | ITransactionContext,
  table: string,
  id: unknown,
  companyId: number,
  label: string,
  options: {
    /** Column holding the owning company (default company_id). */
    companyColumn?: 'company_id' | 'scope_company_id';
    /** Allow rows shared by all companies (company column NULL), e.g. global vendors. */
    allowGlobal?: boolean;
  } = {}
): Promise<number | null> {
  if (id === undefined || id === null || id === '' || id === 0 || id === '0') return null;
  const numericId = Number(id);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    throw new HttpError(400, `Invalid ${label} reference.`);
  }
  const safeTable = assertSafeIdentifier(table, 'table name');
  const column = options.companyColumn === 'scope_company_id' ? 'scope_company_id' : 'company_id';
  const row = await db.queryOne<{ owner_company_id: number | null }>(
    `SELECT ${column} AS owner_company_id FROM ${safeTable} WHERE id = ?`,
    [numericId]
  );
  const isGlobal = row !== null && row !== undefined && (row.owner_company_id === null || row.owner_company_id === undefined);
  if (!row || (!(isGlobal && options.allowGlobal) && Number(row.owner_company_id) !== Number(companyId))) {
    throw new HttpError(400, `The selected ${label} does not belong to this record's legal entity.`);
  }
  return numericId;
}
