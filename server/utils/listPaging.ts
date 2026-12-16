/**
 * AssetPlus Enterprise Edition — Audit A-09: paging for list endpoints
 *
 * Every GET list endpoint that returns a JSON array accepts optional `page` and `page_size`
 * query parameters (the same names /api/assets uses). Without them a list behaves exactly as
 * before, so existing screens are unchanged. With them:
 *
 *   - the body is still an array (just one page of it);
 *   - headers X-Total-Count, X-Page, X-Page-Size and X-Total-Pages describe the whole list.
 *
 * The heaviest registers (ITAM hardware, EAM work orders, contracts, verification discrepancies,
 * CWIP projects) page inside SQL with queryListPage(). All other array endpoints are paged by
 * listPagingMiddleware after the query, which still keeps payloads and browser memory bounded.
 */

import type { NextFunction, Request, Response } from 'express';
import type { IDatabaseProvider } from '../database/types.ts';
import { paginateQuery } from '../database/dialectSql.ts';

export const MAX_PAGE_SIZE = 500;
export const DEFAULT_PAGE_SIZE = 50;

export interface ListPage {
  page: number;
  pageSize: number;
  offset: number;
}

const HANDLED = Symbol.for('assetplus.listPaging.handled');

/** Returns null when the caller did not ask for paging (legacy full list). */
export function readListPage(query: Request['query']): ListPage | null {
  const rawPage = query?.page;
  const rawSize = query?.page_size;
  if (rawPage === undefined && rawSize === undefined) return null;
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(rawSize)) || DEFAULT_PAGE_SIZE));
  const page = Math.max(1, Math.floor(Number(rawPage)) || 1);
  return { page, pageSize, offset: (page - 1) * pageSize };
}

export function setListPageHeaders(res: Response, page: ListPage, total: number): void {
  res.setHeader('X-Total-Count', String(total));
  res.setHeader('X-Page', String(page.page));
  res.setHeader('X-Page-Size', String(page.pageSize));
  res.setHeader('X-Total-Pages', String(Math.max(1, Math.ceil(total / page.pageSize))));
  (res as any)[HANDLED] = true;
}

/**
 * Runs `selectSql` (no ORDER BY) either in full, or as one page plus a COUNT(*), using
 * dialect-correct LIMIT/OFFSET or OFFSET/FETCH. Sets the paging headers when paged.
 */
export async function queryListPage<T = any>(
  db: Pick<IDatabaseProvider, 'dialect' | 'queryAll' | 'queryOne'>,
  res: Response,
  page: ListPage | null,
  spec: { selectSql: string; params: any[]; orderBy: string }
): Promise<T[]> {
  const base = spec.selectSql.trim().replace(/;+$/, '');
  if (!page) {
    return db.queryAll<T>(`${base} ORDER BY ${spec.orderBy}`, spec.params);
  }
  const countRow = await db.queryOne<{ total: number }>(
    `SELECT COUNT(*) AS total FROM (${base}) _paged_count`,
    spec.params
  );
  const total = Number(countRow?.total || 0);
  const paged = paginateQuery(db.dialect, base, {
    orderBy: spec.orderBy,
    limit: page.pageSize,
    offset: page.offset,
    existingParams: spec.params,
  });
  const rows = await db.queryAll<T>(paged.sql, paged.params);
  setListPageHeaders(res, page, total);
  return rows;
}

/**
 * Generic fallback: for GET /api requests that ask for a page, slice any JSON array body that the
 * route did not already page itself. Object bodies (e.g. /api/assets?page=…) pass through untouched.
 */
export function listPagingMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== 'GET') return next();
  const page = readListPage(req.query);
  if (!page) return next();
  const originalJson = res.json.bind(res);
  res.json = ((body: any) => {
    if (Array.isArray(body) && !(res as any)[HANDLED] && res.statusCode < 300) {
      setListPageHeaders(res, page, body.length);
      return originalJson(body.slice(page.offset, page.offset + page.pageSize));
    }
    return originalJson(body);
  }) as Response['json'];
  next();
}
