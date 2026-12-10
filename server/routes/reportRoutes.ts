import { Express, Request, Response } from 'express';
import { getActiveDb } from '../database/providerRegistry.ts';
import {
  AuthenticatedUser,
  HttpError,
  handleRouteError,
  hasAnyAppAccess,
  isGlobalAdmin,
  resolveTenantCompanyId,
} from '../authHelpers.ts';

function resolveAllowedReportDomains(
  user: AuthenticatedUser,
  requestedDomain: 'ITAM' | 'EAM' | null
): string[] | null {
  const isUnrestricted =
    isGlobalAdmin(user) || hasAnyAppAccess(user, ['admin', 'finance']);

  if (isUnrestricted) {
    return requestedDomain ? [requestedDomain] : null;
  }

  const hasItam = hasAnyAppAccess(user, ['itam']);
  const hasEam = hasAnyAppAccess(user, ['eam']);
  const hasOperations = hasAnyAppAccess(user, ['operations']);

  if (requestedDomain === 'ITAM') {
    if (!hasItam) {
      throw new HttpError(403, 'Forbidden: ITAM domain report/export access requires ITAM or Finance entitlement.');
    }
    return ['ITAM'];
  }

  if (requestedDomain === 'EAM') {
    if (!hasEam) {
      throw new HttpError(403, 'Forbidden: EAM domain report/export access requires EAM or Finance entitlement.');
    }
    return ['EAM'];
  }

  // Unfiltered report/export: strictly constrain single-domain users so unauthorized ITAM/EAM rows are never disclosed
  if (hasItam && hasEam) {
    return null;
  }
  if (hasItam) {
    return ['ITAM', 'GENERAL'];
  }
  if (hasEam) {
    return ['EAM', 'GENERAL'];
  }
  if (hasOperations) {
    return ['GENERAL'];
  }

  throw new HttpError(403, 'Forbidden: Your account is not entitled to asset reporting or exports.');
}

function appendDomainFilterClause(
  clauses: string[],
  params: any[],
  allowedDomains: string[] | null
): void {
  if (!allowedDomains) return;
  if (allowedDomains.length === 1) {
    clauses.push('a.asset_domain = ?');
    params.push(allowedDomains[0]);
  } else if (allowedDomains.length > 1) {
    clauses.push(`a.asset_domain IN (${allowedDomains.map(() => '?').join(', ')})`);
    params.push(...allowedDomains);
  }
}

function appendDomainFilterSql(
  allowedDomains: string[] | null,
  params: any[]
): string {
  if (!allowedDomains) return '';
  if (allowedDomains.length === 1) {
    params.push(allowedDomains[0]);
    return ' AND a.asset_domain = ?';
  }
  if (allowedDomains.length > 1) {
    params.push(...allowedDomains);
    return ` AND a.asset_domain IN (${allowedDomains.map(() => '?').join(', ')})`;
  }
  return '';
}

import {
  escapeCsv,
  sendExcelWorkbook,
  sendCsvFile,
} from '../utils/exportHelpers.ts';
import { roundToMinor } from '../depreciationEngine.ts';

interface PoFilterParams {
  scopedCompanyId: number | null;
  domainFilter: 'ITAM' | 'EAM' | null;
  allowedDomains: string[] | null;
  search: string;
  vendorId: number | null;
  hasPo: 'ALL' | 'WITH_PO' | 'DIRECT_ONLY';
  dateFrom: string;
  dateTo: string;
  sortBy: 'po_number' | 'vendor_name' | 'earliest_date' | 'asset_count' | 'total_acquisition_cost';
  sortDir: 'asc' | 'desc';
}

function parsePoFilters(req: Request, currentUser: AuthenticatedUser): PoFilterParams {
  const {
    company_id,
    asset_domain,
    search,
    vendor_id,
    has_po,
    date_from,
    date_to,
    sort_by,
    sort_dir,
  } = req.query;

  const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
  const domainFilter =
    asset_domain === 'ITAM' || asset_domain === 'EAM' ? (asset_domain as 'ITAM' | 'EAM') : null;
  const allowedDomains = resolveAllowedReportDomains(currentUser, domainFilter);
  const searchStr = typeof search === 'string' ? search.trim() : '';
  const parsedVendorId =
    vendor_id !== undefined && vendor_id !== '' && vendor_id !== 'ALL' && !Number.isNaN(Number(vendor_id))
      ? Number(vendor_id)
      : null;
  const hasPoVal: 'ALL' | 'WITH_PO' | 'DIRECT_ONLY' =
    has_po === 'WITH_PO' || has_po === 'DIRECT_ONLY' ? has_po : 'ALL';
  const dateFromStr = typeof date_from === 'string' ? date_from.trim() : '';
  const dateToStr = typeof date_to === 'string' ? date_to.trim() : '';
  const allowedSort = new Set([
    'po_number',
    'vendor_name',
    'earliest_date',
    'asset_count',
    'total_acquisition_cost',
  ]);
  const sortByVal = (
    typeof sort_by === 'string' && allowedSort.has(sort_by) ? sort_by : 'earliest_date'
  ) as PoFilterParams['sortBy'];
  const sortDirVal: 'asc' | 'desc' = sort_dir === 'asc' ? 'asc' : 'desc';

  return {
    scopedCompanyId,
    domainFilter,
    allowedDomains,
    search: searchStr,
    vendorId: parsedVendorId,
    hasPo: hasPoVal,
    dateFrom: dateFromStr,
    dateTo: dateToStr,
    sortBy: sortByVal,
    sortDir: sortDirVal,
  };
}

function buildPoBaseWhere(filters: PoFilterParams): { whereSql: string; params: any[] } {
  const clauses: string[] = ["a.status != 'DISPOSED'"];
  const params: any[] = [];

  if (filters.scopedCompanyId !== null) {
    clauses.push('a.company_id = ?');
    params.push(filters.scopedCompanyId);
  }
  appendDomainFilterClause(clauses, params, filters.allowedDomains);
  if (filters.vendorId !== null) {
    clauses.push('a.acquisition_vendor_id = ?');
    params.push(filters.vendorId);
  }
  if (filters.hasPo === 'WITH_PO') {
    clauses.push("a.purchase_order_number IS NOT NULL AND TRIM(a.purchase_order_number) != ''");
  } else if (filters.hasPo === 'DIRECT_ONLY') {
    clauses.push("(a.purchase_order_number IS NULL OR TRIM(a.purchase_order_number) = '')");
  }
  if (filters.dateFrom) {
    clauses.push('a.acquisition_date >= ?');
    params.push(filters.dateFrom);
  }
  if (filters.dateTo) {
    clauses.push('a.acquisition_date <= ?');
    params.push(filters.dateTo);
  }

  return { whereSql: clauses.join(' AND '), params };
}

async function queryGroupedPos(filters: PoFilterParams) {
  const { whereSql, params } = buildPoBaseWhere(filters);
  const activeDb = getActiveDb();

  // Provider-independent ANSI SQL (avoids SQLite-only GROUP_CONCAT(DISTINCT), || concatenation,
  // and SELECT-alias references in GROUP BY / HAVING that fail on Microsoft SQL Server).
  const sql = `
    SELECT
      COALESCE(NULLIF(TRIM(a.purchase_order_number), ''), 'UNASSIGNED_PO') AS raw_po,
      CASE
        WHEN a.purchase_order_number IS NULL OR TRIM(a.purchase_order_number) = '' THEN 'Direct Acquisition / No PO'
        ELSE TRIM(a.purchase_order_number)
      END AS po_number_label,
      v.name AS vendor_name,
      a.acquisition_vendor_id AS vendor_id,
      c.name AS company_name,
      c.code AS company_code,
      a.acquisition_date,
      a.acquisition_cost,
      a.currency_code,
      cat.name AS category_name,
      a.asset_number,
      a.asset_tag,
      a.name AS asset_name,
      a.serial_number
    FROM assets a
    JOIN companies c ON c.id = a.company_id
    JOIN asset_categories cat ON cat.id = a.category_id
    LEFT JOIN vendors v ON v.id = a.acquisition_vendor_id
    WHERE ${whereSql}
  `;

  const rows = await activeDb.queryAll<any>(sql, params);

  type PoAccumulator = {
    raw_po: string;
    po_number: string;
    vendor_id: number | null;
    vendor_name: string | null;
    company_name: string;
    company_code: string;
    earliest_date: string | null;
    latest_date: string | null;
    asset_count: number;
    total_acquisition_cost: number;
    currency_code: string | null;
    categories: Set<string>;
    searchableParts: string[];
  };

  const grouped = new Map<string, PoAccumulator>();
  for (const r of rows) {
    const key = String(r.raw_po);
    let acc = grouped.get(key);
    if (!acc) {
      acc = {
        raw_po: key,
        po_number: String(r.po_number_label),
        vendor_id: r.vendor_id ?? null,
        vendor_name: r.vendor_name ?? null,
        company_name: String(r.company_name || ''),
        company_code: String(r.company_code || ''),
        earliest_date: r.acquisition_date || null,
        latest_date: r.acquisition_date || null,
        asset_count: 0,
        total_acquisition_cost: 0,
        currency_code: r.currency_code || null,
        categories: new Set<string>(),
        searchableParts: [],
      };
      grouped.set(key, acc);
    }

    if (r.vendor_name && (!acc.vendor_name || r.vendor_name < acc.vendor_name)) {
      acc.vendor_name = r.vendor_name;
    }
    if (r.vendor_id !== null && r.vendor_id !== undefined && (acc.vendor_id === null || Number(r.vendor_id) < acc.vendor_id)) {
      acc.vendor_id = Number(r.vendor_id);
    }
    if (r.company_name && r.company_name < acc.company_name) acc.company_name = r.company_name;
    if (r.company_code && r.company_code < acc.company_code) acc.company_code = r.company_code;
    if (r.acquisition_date) {
      if (!acc.earliest_date || r.acquisition_date < acc.earliest_date) acc.earliest_date = r.acquisition_date;
      if (!acc.latest_date || r.acquisition_date > acc.latest_date) acc.latest_date = r.acquisition_date;
    }
    if (r.currency_code && (!acc.currency_code || r.currency_code < acc.currency_code)) {
      acc.currency_code = r.currency_code;
    }

    acc.asset_count += 1;
    acc.total_acquisition_cost += Number(r.acquisition_cost) || 0;
    if (r.category_name) acc.categories.add(String(r.category_name));
    acc.searchableParts.push(
      `${r.asset_number || ''} ${r.asset_tag || ''} ${r.asset_name || ''} ${r.serial_number || ''}`
    );
  }

  let results = Array.from(grouped.values()).map((acc) => ({
    raw_po: acc.raw_po,
    po_number: acc.po_number,
    vendor_id: acc.vendor_id,
    vendor_name: acc.vendor_name || 'Vendor Not Specified',
    company_name: acc.company_name,
    company_code: acc.company_code,
    earliest_date: acc.earliest_date,
    latest_date: acc.latest_date,
    asset_count: acc.asset_count,
    total_acquisition_cost: roundToMinor(acc.total_acquisition_cost),
    currency_code: acc.currency_code || 'INR',
    category_summary: Array.from(acc.categories).join(','),
    _searchable: acc.searchableParts.join(' | ').toLowerCase(),
  }));

  if (filters.search) {
    const q = filters.search.toLowerCase();
    results = results.filter(
      (r) =>
        r.raw_po.toLowerCase().includes(q) ||
        r.po_number.toLowerCase().includes(q) ||
        r.vendor_name.toLowerCase().includes(q) ||
        r.company_code.toLowerCase().includes(q) ||
        r._searchable.includes(q)
    );
  }

  const dirMul = filters.sortDir === 'asc' ? 1 : -1;
  results.sort((a, b) => {
    let cmp = 0;
    switch (filters.sortBy) {
      case 'po_number':
        cmp = a.po_number.localeCompare(b.po_number);
        break;
      case 'vendor_name':
        cmp = a.vendor_name.localeCompare(b.vendor_name);
        break;
      case 'asset_count':
        cmp = a.asset_count - b.asset_count;
        break;
      case 'total_acquisition_cost':
        cmp = a.total_acquisition_cost - b.total_acquisition_cost;
        break;
      case 'earliest_date':
      default:
        cmp = String(a.earliest_date || '').localeCompare(String(b.earliest_date || ''));
        break;
    }
    if (cmp !== 0) return cmp * dirMul;
    return a.raw_po.localeCompare(b.raw_po);
  });

  return results.map(({ _searchable, ...clean }) => clean);
}

async function queryPoItemsForRawPos(filters: PoFilterParams, rawPos: string[]) {
  if (rawPos.length === 0) return [];
  const { whereSql, params } = buildPoBaseWhere(filters);
  const activeDb = getActiveDb();
  const placeholders = rawPos.map(() => '?').join(', ');

  const sql = `
    SELECT
      COALESCE(NULLIF(TRIM(a.purchase_order_number), ''), 'UNASSIGNED_PO') AS raw_po,
      CASE
        WHEN a.purchase_order_number IS NULL OR TRIM(a.purchase_order_number) = '' THEN 'Direct Acquisition / No PO'
        ELSE TRIM(a.purchase_order_number)
      END AS po_number,
      a.id, a.asset_number, a.asset_tag, a.name, a.manufacturer, a.model, a.serial_number,
      a.status, a.acquisition_cost, a.currency_code, a.acquisition_date,
      c.code AS company_code, c.name AS company_name,
      cat.name AS category_name,
      s.name AS site_name,
      v.name AS vendor_name,
      e.display_name AS custodian_name
    FROM assets a
    JOIN companies c ON c.id = a.company_id
    JOIN asset_categories cat ON cat.id = a.category_id
    JOIN sites s ON s.id = a.site_id
    LEFT JOIN vendors v ON v.id = a.acquisition_vendor_id
    LEFT JOIN employees e ON e.id = a.assigned_employee_id
    WHERE ${whereSql}
      AND COALESCE(NULLIF(TRIM(a.purchase_order_number), ''), 'UNASSIGNED_PO') IN (${placeholders})
    ORDER BY a.purchase_order_number ASC, a.acquisition_date DESC, a.asset_number ASC
  `;

  const rows = await activeDb.queryAll<any>(sql, [...params, ...rawPos]);
  return rows.map((row) => ({
    raw_po: row.raw_po,
    po_number: row.po_number,
    id: row.id,
    asset_number: row.asset_number,
    asset_tag: row.asset_tag,
    name: row.name,
    manufacturer: row.manufacturer,
    model: row.model,
    serial_number: row.serial_number,
    category_name: row.category_name,
    status: row.status,
    site_name: row.site_name,
    vendor_name: row.vendor_name || 'Vendor Not Specified',
    company_code: row.company_code,
    custodian_name: row.custodian_name,
    acquisition_cost: roundToMinor(Number(row.acquisition_cost) || 0),
    currency_code: row.currency_code || 'INR',
    acquisition_date: row.acquisition_date,
  }));
}

function classifyAgeCohort(ageYears: number): 'UNDER_1_YR' | '1_TO_3_YRS' | '3_TO_5_YRS' | 'OVER_5_YRS' {
  if (ageYears < 1) return 'UNDER_1_YR';
  if (ageYears < 3) return '1_TO_3_YRS';
  if (ageYears < 5) return '3_TO_5_YRS';
  return 'OVER_5_YRS';
}

export function registerReportRoutes(app: Express) {
  // ==========================================
  // 3.6 ENTERPRISE REPORTS ENDPOINTS (PO, AGE, LOCATION)
  // ==========================================

  // 1. PO-Wise Assets Report (Server-side search, filter, sort, pagination & optional lazy assets)
  app.get('/api/reports/po', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const filters = parsePoFilters(req, currentUser);
      const asOf =
        typeof req.query.as_of_date === 'string' && req.query.as_of_date.trim()
          ? req.query.as_of_date.trim()
          : new Date().toISOString().split('T')[0];

      const paginateFlag = req.query.paginate !== 'false';
      const hasExplicitPage = req.query.page !== undefined || req.query.page_size !== undefined;
      const page = Math.max(1, Number(req.query.page) || 1);
      const pageSize = Math.min(200, Math.max(5, Number(req.query.page_size) || 20));
      const includeAssets =
        req.query.include_assets === 'true' || (!hasExplicitPage && req.query.include_assets !== 'false');

      const allGrouped = await queryGroupedPos(filters);
      const totalItems = allGrouped.length;
      const totalAssets = allGrouped.reduce((acc, p) => acc + p.asset_count, 0);
      const totalSpend = roundToMinor(allGrouped.reduce((acc, p) => acc + p.total_acquisition_cost, 0));

      const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
      const safePage = Math.min(page, totalPages);
      const slice = paginateFlag
        ? allGrouped.slice((safePage - 1) * pageSize, safePage * pageSize)
        : allGrouped;

      let reports: any[] = slice;
      if (includeAssets && slice.length > 0) {
        const items = await queryPoItemsForRawPos(
          filters,
          slice.map((p) => p.raw_po)
        );
        const byPo = new Map<string, any[]>();
        for (const item of items) {
          const list = byPo.get(item.raw_po) || [];
          list.push(item);
          byPo.set(item.raw_po, list);
        }
        reports = slice.map((p) => ({
          ...p,
          assets: byPo.get(p.raw_po) || [],
        }));
      }

      // Distinct vendors available in current tenant + domain scope (independent of active vendor filter)
      const vendorScopeClauses = ["a.status != 'DISPOSED'", 'a.acquisition_vendor_id IS NOT NULL'];
      const vendorScopeParams: any[] = [];
      if (filters.scopedCompanyId !== null) {
        vendorScopeClauses.push('a.company_id = ?');
        vendorScopeParams.push(filters.scopedCompanyId);
      }
      appendDomainFilterClause(vendorScopeClauses, vendorScopeParams, filters.allowedDomains);
      const activeDb = getActiveDb();
      const vendors = await activeDb.queryAll<any>(
        `SELECT DISTINCT v.id, v.name, v.vendor_code
         FROM assets a
         JOIN vendors v ON v.id = a.acquisition_vendor_id
         WHERE ${vendorScopeClauses.join(' AND ')}
         ORDER BY v.name ASC`,
        vendorScopeParams
      );

      res.json({
        asOfDate: asOf,
        totalPos: totalItems,
        totalAssets,
        totalSpend,
        pagination: {
          page: safePage,
          pageSize,
          totalItems,
          totalPages,
        },
        vendors,
        reports,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to generate PO report');
    }
  });

  // 1b. Lazy-load line-item assets for one or more POs (supports single-card expand and bulk page expand)
  app.get('/api/reports/po/items', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const filters = parsePoFilters(req, currentUser);
      const rawPoSingle = typeof req.query.raw_po === 'string' ? req.query.raw_po.trim() : '';
      const rawPosParam = typeof req.query.raw_pos === 'string' ? req.query.raw_pos : '';

      const rawPos = Array.from(
        new Set(
          [
            ...(rawPoSingle ? [rawPoSingle] : []),
            ...rawPosParam
              .split('||')
              .map((s) => s.trim())
              .filter(Boolean),
          ].slice(0, 200)
        )
      );

      if (rawPos.length === 0) {
        return res.json({ itemsByPo: {} });
      }

      const items = await queryPoItemsForRawPos(filters, rawPos);
      const itemsByPo: Record<string, any[]> = {};
      for (const po of rawPos) {
        itemsByPo[po] = [];
      }
      for (const item of items) {
        if (!itemsByPo[item.raw_po]) itemsByPo[item.raw_po] = [];
        itemsByPo[item.raw_po].push(item);
      }

      res.json({ itemsByPo });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch PO line items');
    }
  });

  // 2. Age-Wise Distribution & Vintage Analysis (Supports opt-in summary-only & server-paginated cohort rows)
  app.get('/api/reports/age', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const {
        company_id,
        category_id,
        site_id,
        as_of_date,
        asset_domain,
        cohort,
        include_assets,
        page,
        page_size,
      } = req.query;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
      const asOf =
        typeof as_of_date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(as_of_date.trim())
          ? as_of_date.trim().slice(0, 10)
          : new Date().toISOString().split('T')[0];
      const asOfTime = new Date(asOf).getTime();
      const domainFilter = asset_domain === 'ITAM' || asset_domain === 'EAM' ? asset_domain : null;
      const allowedDomains = resolveAllowedReportDomains(currentUser, domainFilter);
      const includeAssets = include_assets !== 'false';
      const isPaginated = page !== undefined || page_size !== undefined;

      let query = `
        SELECT a.*,
               c.name as company_name,
               cat.name as category_name,
               s.name as site_name,
               e.display_name as custodian_name, e.job_title as custodian_job_title
        FROM assets a
        JOIN companies c ON c.id = a.company_id
        JOIN asset_categories cat ON cat.id = a.category_id
        JOIN sites s ON s.id = a.site_id
        LEFT JOIN employees e ON e.id = a.assigned_employee_id
        WHERE a.status != 'DISPOSED'
      `;
      const params: any[] = [];
      if (scopedCompanyId !== null) {
        query += ' AND a.company_id = ?';
        params.push(scopedCompanyId);
      }
      query += appendDomainFilterSql(allowedDomains, params);
      if (category_id && !Number.isNaN(Number(category_id))) {
        query += ' AND a.category_id = ?';
        params.push(Number(category_id));
      }
      if (site_id && !Number.isNaN(Number(site_id))) {
        query += ' AND a.site_id = ?';
        params.push(Number(site_id));
      }

      query += ' ORDER BY a.acquisition_date ASC';
      const rows = await getActiveDb().queryAll<any>(query, params);

      const brackets = [
        {
          id: 'UNDER_1_YR',
          label: '< 1 Year',
          sublabel: 'New Deployments (< 12 Months)',
          color: '#10b981',
          minYears: 0,
          maxYears: 1,
          count: 0,
          totalAcquisitionCost: 0,
          assets: [] as any[],
        },
        {
          id: '1_TO_3_YRS',
          label: '1 – 3 Years',
          sublabel: 'Prime Operational Fleet (12–36 Months)',
          color: '#3b82f6',
          minYears: 1,
          maxYears: 3,
          count: 0,
          totalAcquisitionCost: 0,
          assets: [] as any[],
        },
        {
          id: '3_TO_5_YRS',
          label: '3 – 5 Years',
          sublabel: 'Aging / Refresh Evaluation (36–60 Months)',
          color: '#f59e0b',
          minYears: 3,
          maxYears: 5,
          count: 0,
          totalAcquisitionCost: 0,
          assets: [] as any[],
        },
        {
          id: 'OVER_5_YRS',
          label: '> 5 Years',
          sublabel: 'End-of-Life / Decommission Candidates (> 60 Months)',
          color: '#ef4444',
          minYears: 5,
          maxYears: 999,
          count: 0,
          totalAcquisitionCost: 0,
          assets: [] as any[],
        },
      ];

      let totalFleetCost = 0;

      for (const asset of rows) {
        const acqDate = asset.acquisition_date || '2023-01-01';
        const acqTime = new Date(acqDate).getTime();
        const ageDays = Math.max(0, Math.floor((asOfTime - acqTime) / (1000 * 60 * 60 * 24)));
        const ageYears = ageDays / 365.25;
        const cost = Number(asset.acquisition_cost) || 0;
        totalFleetCost += cost;

        const cohortId = classifyAgeCohort(ageYears);
        const targetBracket = brackets.find((b) => b.id === cohortId)!;
        targetBracket.count++;
        targetBracket.totalAcquisitionCost += cost;

        if (includeAssets || (isPaginated && (!cohort || cohort === cohortId))) {
          targetBracket.assets.push({
            ...asset,
            ageDays,
            ageYears: Number(ageYears.toFixed(1)),
            acquisition_cost: cost,
          });
        }
      }

      let paginatedAssets: any[] | undefined;
      let paginationMeta: { page: number; pageSize: number; totalItems: number; totalPages: number } | undefined;

      if (isPaginated) {
        const cohortId =
          typeof cohort === 'string' && brackets.some((b) => b.id === cohort)
            ? cohort
            : null;
        const pool = cohortId
          ? brackets.find((b) => b.id === cohortId)?.assets || []
          : brackets.flatMap((b) => b.assets);
        const safePageSize = Math.min(200, Math.max(5, Number(page_size) || 25));
        const totalItems = pool.length;
        const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
        const safePage = Math.min(Math.max(1, Number(page) || 1), totalPages);
        const start = (safePage - 1) * safePageSize;
        paginatedAssets = pool.slice(start, start + safePageSize);
        paginationMeta = { page: safePage, pageSize: safePageSize, totalItems, totalPages };
      }

      const finalBrackets = brackets.map((b) => ({
        ...b,
        assets: includeAssets && !isPaginated ? b.assets : [],
        totalAcquisitionCost: roundToMinor(b.totalAcquisitionCost),
        percentageOfCount: rows.length > 0 ? Number(((b.count / rows.length) * 100).toFixed(1)) : 0,
        percentageOfCost: totalFleetCost > 0 ? Number(((b.totalAcquisitionCost / totalFleetCost) * 100).toFixed(1)) : 0,
      }));

      res.json({
        asOfDate: asOf,
        totalAssets: rows.length,
        totalAcquisitionCost: roundToMinor(totalFleetCost),
        brackets: finalBrackets,
        ...(isPaginated ? { assets: paginatedAssets, pagination: paginationMeta } : {}),
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to generate age report');
    }
  });

  // 3. Location & Facility Rollup Report (Supports opt-in summary-only & server-paginated site rows)
  app.get('/api/reports/location', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const { company_id, asset_domain, site_id, include_assets, page, page_size } = req.query;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
      const domainFilter = asset_domain === 'ITAM' || asset_domain === 'EAM' ? asset_domain : null;
      const allowedDomains = resolveAllowedReportDomains(currentUser, domainFilter);
      const includeAssets = include_assets !== 'false';
      const isPaginated = page !== undefined || page_size !== undefined;

      let query = `
        SELECT a.*,
               s.id as site_id, s.name as site_name, s.code as site_code, s.city, s.state_region,
               cat.name as category_name,
               d.name as department_name
        FROM assets a
        JOIN sites s ON s.id = a.site_id
        JOIN asset_categories cat ON cat.id = a.category_id
        LEFT JOIN departments d ON d.id = a.department_id
        WHERE a.status != 'DISPOSED'
      `;
      const params: any[] = [];
      if (scopedCompanyId !== null) {
        query += ' AND a.company_id = ?';
        params.push(scopedCompanyId);
      }
      query += appendDomainFilterSql(allowedDomains, params);
      if (site_id && site_id !== 'ALL' && !Number.isNaN(Number(site_id))) {
        query += ' AND a.site_id = ?';
        params.push(Number(site_id));
      }
      query += ' ORDER BY s.name ASC, a.asset_number ASC';

      const rows = await getActiveDb().queryAll<any>(query, params);

      const siteMap = new Map<number, any>();
      const flatAssets: any[] = [];
      for (const r of rows) {
        if (!siteMap.has(r.site_id)) {
          siteMap.set(r.site_id, {
            site_id: r.site_id,
            site_name: r.site_name,
            site_code: r.site_code,
            city: r.city,
            state_region: r.state_region,
            asset_count: 0,
            total_acquisition_cost: 0,
            categories: {} as Record<string, number>,
            statuses: {} as Record<string, number>,
            assets: [],
          });
        }

        const s = siteMap.get(r.site_id);
        const cost = Number(r.acquisition_cost) || 0;
        s.asset_count++;
        s.total_acquisition_cost += cost;

        s.categories[r.category_name] = (s.categories[r.category_name] || 0) + 1;
        s.statuses[r.status] = (s.statuses[r.status] || 0) + 1;

        const mappedAsset = {
          id: r.id,
          site_id: r.site_id,
          site_name: r.site_name,
          site_code: r.site_code,
          asset_number: r.asset_number,
          asset_tag: r.asset_tag,
          name: r.name,
          category_name: r.category_name,
          department_name: r.department_name || 'General Operations',
          location_text: r.current_location_text || 'Main Facility Floor',
          status: r.status,
          acquisition_cost: cost,
        };

        if (includeAssets && !isPaginated) {
          s.assets.push(mappedAsset);
        }
        if (isPaginated) {
          flatAssets.push(mappedAsset);
        }
      }

      const siteList = Array.from(siteMap.values()).map((s) => ({
        ...s,
        total_acquisition_cost: roundToMinor(s.total_acquisition_cost),
      }));

      let paginatedAssets: any[] | undefined;
      let paginationMeta: { page: number; pageSize: number; totalItems: number; totalPages: number } | undefined;
      if (isPaginated) {
        const safePageSize = Math.min(200, Math.max(5, Number(page_size) || 25));
        const totalItems = flatAssets.length;
        const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
        const safePage = Math.min(Math.max(1, Number(page) || 1), totalPages);
        const start = (safePage - 1) * safePageSize;
        paginatedAssets = flatAssets.slice(start, start + safePageSize);
        paginationMeta = { page: safePage, pageSize: safePageSize, totalItems, totalPages };
      }

      res.json({
        totalSites: siteList.length,
        totalAssets: rows.length,
        sites: siteList,
        ...(isPaginated ? { assets: paginatedAssets, pagination: paginationMeta } : {}),
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to generate location report');
    }
  });

  // 4. Unified Reports Excel & CSV Export (Strict WYSIWYG Parity with On-Screen Filters & View Mode)
  async function getReportsExportData(req: Request) {
    const currentUser: AuthenticatedUser = (req as any).user;
    const {
      type = 'po',
      view = 'summary',
      company_id,
      category_id,
      site_id,
      cohort,
      as_of_date,
      asset_domain,
    } = req.query;

    const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
    const asOf = typeof as_of_date === 'string' && as_of_date.trim() ? as_of_date.trim() : new Date().toISOString().split('T')[0];
    const domainFilter = asset_domain === 'ITAM' || asset_domain === 'EAM' ? asset_domain : null;
    const allowedDomains = resolveAllowedReportDomains(currentUser, domainFilter);
    const domainPrefix = domainFilter ? `${domainFilter}_` : '';
    const viewMode = view === 'detail' ? 'detail' : 'summary';

    if (type === 'po') {
      const poFilters = parsePoFilters(req, currentUser);
      const groupedPos = await queryGroupedPos(poFilters);

      if (viewMode === 'summary') {
        const formatted = groupedPos.map((p) => ({
          'PO Number': p.po_number,
          'Entity Code': p.company_code,
          'Legal Entity': p.company_name,
          'Vendor': p.vendor_name,
          'Earliest Acquisition Date': p.earliest_date || '',
          'Latest Acquisition Date': p.latest_date || '',
          'Assets in PO': p.asset_count,
          'Total PO Spend': p.total_acquisition_cost,
          'Currency': p.currency_code,
          'Categories': p.category_summary || '',
        }));

        return {
          filenameBase: `${domainPrefix}PO_Summary_Report_${asOf}`,
          sheetName: 'PO Summary',
          rows: formatted,
        };
      }

      // Detail mode: export line-item assets belonging strictly to the filtered & sorted POs
      const orderedRawPos = groupedPos.map((p) => p.raw_po);
      const items = await queryPoItemsForRawPos(poFilters, orderedRawPos);
      const poOrder = new Map<string, number>(orderedRawPos.map((po, idx) => [po, idx]));
      items.sort((a, b) => (poOrder.get(a.raw_po) ?? 0) - (poOrder.get(b.raw_po) ?? 0));

      const formatted = items.map((r) => ({
        'PO Number': r.po_number,
        'Entity Code': r.company_code,
        'Vendor': r.vendor_name,
        'Asset Number': r.asset_number,
        'Asset Tag': r.asset_tag || '',
        'Asset Name': r.name,
        'Category': r.category_name,
        'Manufacturer': r.manufacturer || '',
        'Model': r.model || '',
        'Serial Number': r.serial_number || '',
        'Acquisition Date': r.acquisition_date || '',
        'Acquisition Cost': r.acquisition_cost,
        'Currency': r.currency_code,
        'Status': r.status,
        'Site': r.site_name,
        'Assigned Custodian': r.custodian_name || 'Unassigned',
      }));

      return {
        filenameBase: `${domainPrefix}PO_Asset_Detail_${asOf}`,
        sheetName: 'PO Asset Detail',
        rows: formatted,
      };
    }

    if (type === 'age') {
      const asOfTime = new Date(asOf).getTime();
      const cohortFilter =
        typeof cohort === 'string' &&
        ['UNDER_1_YR', '1_TO_3_YRS', '3_TO_5_YRS', 'OVER_5_YRS'].includes(cohort)
          ? cohort
          : null;

      let query = `
        SELECT a.asset_number, a.asset_tag, a.name as asset_name,
               cat.name as category_name, a.manufacturer, a.model, a.serial_number,
               a.acquisition_date, a.acquisition_cost, a.currency_code, a.status,
               s.name as site_name, e.display_name as custodian_name
        FROM assets a
        JOIN asset_categories cat ON cat.id = a.category_id
        JOIN sites s ON s.id = a.site_id
        LEFT JOIN employees e ON e.id = a.assigned_employee_id
        WHERE a.status != 'DISPOSED'
      `;
      const params: any[] = [];
      if (scopedCompanyId !== null) {
        query += ' AND a.company_id = ?';
        params.push(scopedCompanyId);
      }
      query += appendDomainFilterSql(allowedDomains, params);
      if (category_id && category_id !== 'ALL') {
        query += ' AND a.category_id = ?';
        params.push(Number(category_id));
      }
      if (site_id && site_id !== 'ALL') {
        query += ' AND a.site_id = ?';
        params.push(Number(site_id));
      }
      query += ' ORDER BY a.acquisition_date ASC';
      const rows = await getActiveDb().queryAll<any>(query, params);

      const enriched = rows.map((r) => {
        const acqTime = new Date(r.acquisition_date || '2023-01-01').getTime();
        const ageDays = Math.max(0, Math.floor((asOfTime - acqTime) / (1000 * 60 * 60 * 24)));
        const ageYearsRaw = ageDays / 365.25;
        const cohortId = classifyAgeCohort(ageYearsRaw);
        const cohortLabelMap: Record<string, string> = {
          UNDER_1_YR: '< 1 Year',
          '1_TO_3_YRS': '1 - 3 Years (Prime)',
          '3_TO_5_YRS': '3 - 5 Years (Refresh Due)',
          OVER_5_YRS: '> 5 Years (EOL Candidate)',
        };
        return {
          ...r,
          ageYearsNum: Number(ageYearsRaw.toFixed(1)),
          cohortId,
          cohortLabel: cohortLabelMap[cohortId],
          costNum: Number(r.acquisition_cost) || 0,
        };
      });

      if (viewMode === 'summary' && !cohortFilter) {
        const totalCost = enriched.reduce((sum, r) => sum + r.costNum, 0);
        const defs = [
          { id: 'UNDER_1_YR', label: '< 1 Year' },
          { id: '1_TO_3_YRS', label: '1 - 3 Years (Prime)' },
          { id: '3_TO_5_YRS', label: '3 - 5 Years (Refresh Due)' },
          { id: 'OVER_5_YRS', label: '> 5 Years (EOL Candidate)' },
        ];
        const summaryRows = defs.map((d) => {
          const subset = enriched.filter((r) => r.cohortId === d.id);
          const cost = roundToMinor(subset.reduce((sum, r) => sum + r.costNum, 0));
          return {
            'Age Cohort': d.label,
            'Asset Count': subset.length,
            '% of Fleet': enriched.length > 0 ? Number(((subset.length / enriched.length) * 100).toFixed(1)) : 0,
            'Capitalized Basis': cost,
            '% of Capital': totalCost > 0 ? Number(((cost / totalCost) * 100).toFixed(1)) : 0,
            'As Of Date': asOf,
          };
        });
        return {
          filenameBase: `${domainPrefix}Age_Cohort_Summary_${asOf}`,
          sheetName: 'Age Cohort Summary',
          rows: summaryRows,
        };
      }

      const filteredRows = cohortFilter ? enriched.filter((r) => r.cohortId === cohortFilter) : enriched;
      const formatted = filteredRows.map((r) => ({
        'Asset Number': r.asset_number,
        'Asset Tag': r.asset_tag || '',
        'Asset Name': r.asset_name,
        'Category': r.category_name,
        'Manufacturer': r.manufacturer || '',
        'Model': r.model || '',
        'Serial Number': r.serial_number || '',
        'Acquisition Date': r.acquisition_date || '',
        'Age (Years)': r.ageYearsNum,
        'Lifecycle Cohort': r.cohortLabel,
        'Acquisition Cost': r.costNum,
        'Currency': r.currency_code,
        'Status': r.status,
        'Site': r.site_name,
        'Assigned Custodian': r.custodian_name || 'Unassigned',
      }));

      const cohortSuffix = cohortFilter ? `_${cohortFilter}` : '';
      return {
        filenameBase: `${domainPrefix}Asset_Age_Lifecycle${cohortSuffix}_${asOf}`,
        sheetName: 'Age Lifecycle',
        rows: formatted,
      };
    }

    // Location Rollup (Honors selected site_id and view=summary|detail)
    const parsedSiteId =
      site_id !== undefined && site_id !== '' && site_id !== 'ALL' && !Number.isNaN(Number(site_id))
        ? Number(site_id)
        : null;

    let query = `
      SELECT s.id as site_id, s.name as site_name, s.code as site_code, s.city, s.state_region,
             a.current_location_text, a.asset_number, a.asset_tag, a.name as asset_name,
             cat.name as category_name, d.name as department_name,
             a.acquisition_cost, a.currency_code, a.status, e.display_name as custodian_name
      FROM assets a
      JOIN sites s ON s.id = a.site_id
      JOIN asset_categories cat ON cat.id = a.category_id
      LEFT JOIN departments d ON d.id = a.department_id
      LEFT JOIN employees e ON e.id = a.assigned_employee_id
      WHERE a.status != 'DISPOSED'
    `;
    const params: any[] = [];
    if (scopedCompanyId !== null) {
      query += ' AND a.company_id = ?';
      params.push(scopedCompanyId);
    }
    query += appendDomainFilterSql(allowedDomains, params);
    if (parsedSiteId !== null) {
      query += ' AND a.site_id = ?';
      params.push(parsedSiteId);
    }
    query += ' ORDER BY s.name ASC, a.name ASC';
    const rows = await getActiveDb().queryAll<any>(query, params);

    const siteCodeSlug =
      parsedSiteId !== null && rows[0]?.site_code
        ? `_${String(rows[0].site_code).replace(/[^a-zA-Z0-9_-]/g, '_')}`
        : '';

    if (viewMode === 'summary' && parsedSiteId === null) {
      const siteRollup = new Map<number, any>();
      for (const r of rows) {
        if (!siteRollup.has(r.site_id)) {
          siteRollup.set(r.site_id, {
            site_name: r.site_name,
            site_code: r.site_code,
            city: r.city || '',
            state_region: r.state_region || '',
            asset_count: 0,
            total_cost: 0,
            currency: r.currency_code || 'INR',
          });
        }
        const entry = siteRollup.get(r.site_id);
        entry.asset_count += 1;
        entry.total_cost += Number(r.acquisition_cost) || 0;
      }
      const summaryRows = Array.from(siteRollup.values()).map((s) => ({
        'Site Code': s.site_code,
        'Site / Facility': s.site_name,
        'City': s.city,
        'State / Region': s.state_region,
        'Total Assets': s.asset_count,
        'Total Acquisition Cost': roundToMinor(s.total_cost),
        'Currency': s.currency,
      }));
      return {
        filenameBase: `${domainPrefix}Location_Summary_Report_${asOf}`,
        sheetName: 'Site Summary',
        rows: summaryRows,
      };
    }

    const formatted = rows.map((r) => ({
      'Site': r.site_name,
      'Site Code': r.site_code,
      'City': r.city || '',
      'Specific Location / Room': r.current_location_text || 'Main Floor',
      'Department': r.department_name || 'General Operations',
      'Asset Number': r.asset_number,
      'Asset Tag': r.asset_tag || '',
      'Asset Name': r.asset_name,
      'Category': r.category_name,
      'Acquisition Cost': Number(r.acquisition_cost) || 0,
      'Currency': r.currency_code,
      'Status': r.status,
      'Assigned Custodian': r.custodian_name || 'Unassigned',
    }));

    return {
      filenameBase: `${domainPrefix}Location_Assets${siteCodeSlug}_${asOf}`,
      sheetName: 'Location Assets',
      rows: formatted,
    };
  }

  // Export Reports as Excel (.xlsx)
  app.get(['/api/reports/export.xlsx', '/api/reports/export'], async (req: Request, res: Response) => {
    try {
      const { filenameBase, sheetName, rows } = await getReportsExportData(req);
      await sendExcelWorkbook(res, `${filenameBase}.xlsx`, sheetName, rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export report');
    }
  });

  // Export Reports as CSV
  app.get('/api/reports/export.csv', async (req: Request, res: Response) => {
    try {
      const { filenameBase, rows } = await getReportsExportData(req);
      if (rows.length === 0) {
        return sendCsvFile(res, `${filenameBase}.csv`, 'Notice\nNo matching records for the selected report filters.\n');
      }
      const headers = Object.keys(rows[0]);
      let csv = headers.join(',') + '\n';
      for (const r of rows) {
        csv += headers.map((h) => escapeCsv((r as any)[h])).join(',') + '\n';
      }
      sendCsvFile(res, `${filenameBase}.csv`, csv);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export report CSV');
    }
  });
}
