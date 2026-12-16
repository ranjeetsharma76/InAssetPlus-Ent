// Routes 03-financials-depreciation-summary of registerFinancialRoutes (moved unchanged from financialRoutes.ts; audit A-14).

import { Express, Request, Response } from 'express';
import ExcelJS from 'exceljs';
import { getActiveDb } from '../../database/providerRegistry.ts';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../../authHelpers.ts';
import { requireAuth } from '../../middleware/authMiddleware.ts';
import {
  escapeCsv,
  appendAutoSizedExcelSheet,
  recordDataExportAuditEvent,
  sendExcelWorkbook,
  sendCsvFile,
} from '../../utils/exportHelpers.ts';
import { runGoldenFixturesTest, roundToMinor } from '../../depreciationEngine.ts';
import {
  PRIMARY_BOOK_PROFILE_JOIN_SQL,
  loadValuationContextForAssetsAsync,
  resolveAssetValuationAsOf,
} from '../../valuationService.ts';
import { assertPermissionInScope } from '../../rbac/authorizationEngine.ts';
import { appendAuditLog } from '../../services/auditLedgerService.ts';
import {
  VALID_BOOK_TYPES,
  loadFinancialBookUsageCounts,
  computeIncomeTaxDepreciationReport,
  getFinancialRegisterExportData,
  getScheduleExportData,
} from './helpers.ts';

export function registerFinancialPart3(app: Express) {
  // Enterprise Finance Dashboard Summary (FR-H-001 - FR-H-005)
  app.get('/api/financials/depreciation-summary', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const { company_id, as_of_date, financial_book_id } = req.query;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
      const activeDb = getActiveDb();

      let requestedBookId: number | null = null;
      let selectedBook: any = null;
      if (financial_book_id !== undefined && String(financial_book_id).trim() !== '') {
        const parsedBook = Number(financial_book_id);
        if (!Number.isInteger(parsedBook) || parsedBook <= 0) {
          return res.status(400).json({ error: 'Invalid financial_book_id parameter.' });
        }
        const bookRow = await activeDb.queryOne<any>(
          'SELECT id, company_id, book_code, book_name, book_type, currency_code, is_primary FROM financial_books WHERE id = ?',
          [parsedBook]
        );
        if (!bookRow) {
          return res.status(404).json({ error: 'Financial book not found.' });
        }
        assertTenantAccess(currentUser, bookRow.company_id, 'financial book');
        if (scopedCompanyId !== null && Number(bookRow.company_id) !== scopedCompanyId) {
          return res.status(403).json({ error: 'Financial book does not belong to requested company.' });
        }
        requestedBookId = parsedBook;
        selectedBook = bookRow;
      } else if (scopedCompanyId !== null) {
        selectedBook = await activeDb.queryOne<any>(
          `SELECT id, company_id, book_code, book_name, book_type, currency_code, is_primary
           FROM financial_books
           WHERE company_id = ? AND is_active = 1
           ORDER BY CASE WHEN is_primary = 1 THEN 0 ELSE 1 END ASC, id ASC
           LIMIT 1`,
          [scopedCompanyId]
        );
      }

      const asOf =
        typeof as_of_date === 'string' && as_of_date.trim()
          ? as_of_date.trim().slice(0, 10)
          : new Date().toISOString().split('T')[0];

      let query = `
        SELECT a.id, a.company_id, a.name, a.asset_number, a.category_id, a.site_id, a.department_id,
               a.status, a.acquisition_cost, a.capitalization_type, a.currency_code,
               c.name as company_name, cat.name as category_name, s.name as site_name, d.name as department_name,
               p.book_method, p.book_wdv_rate, p.depreciable_cost, p.residual_value, p.useful_life_months,
               p.capitalization_date, p.in_service_date, p.capitalization_basis,
               p.depreciation_start_convention, p.depreciation_rounding
        FROM assets a
        JOIN companies c ON c.id = a.company_id
        JOIN asset_categories cat ON cat.id = a.category_id
        JOIN sites s ON s.id = a.site_id
        LEFT JOIN departments d ON d.id = a.department_id
        ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
        WHERE 1=1
      `;

      const params: any[] = [];
      if (scopedCompanyId !== null) {
        query += ' AND a.company_id = ?';
        params.push(scopedCompanyId);
      }

      const rows = await activeDb.queryAll<any>(query, params);
      const valuationCtx = await loadValuationContextForAssetsAsync(
        rows.map((r) => Number(r.id)),
        activeDb,
        { companyId: scopedCompanyId, financialBookId: requestedBookId }
      );

      let activeCount = 0;
      let totalGrossAcquisition = 0;
      let totalDepreciableBasis = 0;
      let totalBookDepreciation = 0;
      let totalBookNbv = 0;
      let totalSlmDepreciation = 0;
      let totalSlmNbv = 0;
      let totalWdvDepreciation = 0;
      let totalWdvNbv = 0;

      let disposedCount = 0;
      let disposedGrossAcquisition = 0;
      let disposedDepreciableBasis = 0;
      let disposedAccDep = 0;
      let disposedNbvAtDisposal = 0;

      const categoryTotals = new Map<
        string,
        { grossAcquisition: number; acquisition: number; depreciation: number; nbv: number }
      >();
      const siteTotals = new Map<
        string,
        { grossAcquisition: number; acquisition: number; depreciation: number; nbv: number }
      >();

      for (const row of rows) {
        const assetProfiles = requestedBookId
          ? valuationCtx.profilesByAssetId.get(Number(row.id)) ?? []
          : valuationCtx.profilesByAssetId.get(Number(row.id)) ??
            (row.capitalization_date && row.useful_life_months ? [row] : []);
        if (requestedBookId && assetProfiles.length === 0) {
          continue;
        }
        const valuation = resolveAssetValuationAsOf(row, asOf, {
          profiles: assetProfiles,
          disposal: valuationCtx.disposalsByAssetId.get(Number(row.id)) ?? null,
          adjustments: valuationCtx.adjustmentsByAssetId.get(Number(row.id)) ?? [],
          financialBookId: requestedBookId,
          includeComparisons: true,
        });

        if (valuation.isDisposedAsOf) {
          disposedCount += 1;
          disposedGrossAcquisition += valuation.acquisitionCost;
          disposedDepreciableBasis += valuation.depreciableCost;
          disposedAccDep += valuation.accumulatedDepreciation;
          disposedNbvAtDisposal += valuation.netBookValueAtDisposal ?? 0;
          continue;
        }

        activeCount += 1;
        totalGrossAcquisition += valuation.acquisitionCost;
        totalDepreciableBasis += valuation.depreciableCost;
        totalBookDepreciation += valuation.accumulatedDepreciation;
        totalBookNbv += valuation.netBookValue;

        const slmCalc = valuation.slmResult;
        const wdvCalc = valuation.wdvResult;
        totalSlmDepreciation += slmCalc ? slmCalc.accumulatedDepreciation : 0;
        totalSlmNbv += slmCalc ? slmCalc.netBookValue : valuation.netBookValue;

        totalWdvDepreciation += wdvCalc ? wdvCalc.accumulatedDepreciation : 0;
        totalWdvNbv += wdvCalc ? wdvCalc.netBookValue : valuation.netBookValue;

        // Category breakdown
        const catName = row.category_name;
        const catEntry = categoryTotals.get(catName) || {
          grossAcquisition: 0,
          acquisition: 0,
          depreciation: 0,
          nbv: 0,
        };
        catEntry.grossAcquisition += valuation.acquisitionCost;
        catEntry.acquisition += valuation.depreciableCost;
        catEntry.depreciation += valuation.accumulatedDepreciation;
        catEntry.nbv += valuation.netBookValue;
        categoryTotals.set(catName, catEntry);

        // Site breakdown
        const siteName = row.site_name;
        const siteEntry = siteTotals.get(siteName) || {
          grossAcquisition: 0,
          acquisition: 0,
          depreciation: 0,
          nbv: 0,
        };
        siteEntry.grossAcquisition += valuation.acquisitionCost;
        siteEntry.acquisition += valuation.depreciableCost;
        siteEntry.depreciation += valuation.accumulatedDepreciation;
        siteEntry.nbv += valuation.netBookValue;
        siteTotals.set(siteName, siteEntry);
      }

      res.json({
        asOfDate: asOf,
        selectedBook: selectedBook
          ? {
              id: Number(selectedBook.id),
              book_code: selectedBook.book_code,
              book_name: selectedBook.book_name,
              book_type: selectedBook.book_type,
              currency_code: selectedBook.currency_code,
              is_primary: Number(selectedBook.is_primary) === 1,
            }
          : null,
        totalAssets: activeCount,
        totals: {
          grossAcquisitionCost: roundToMinor(totalGrossAcquisition),
          depreciableCostBasis: roundToMinor(totalDepreciableBasis),
          acquisitionValue: roundToMinor(totalDepreciableBasis),
          accumulatedDepreciation: roundToMinor(totalBookDepreciation),
          netBookValue: roundToMinor(totalBookNbv),
          slm: {
            accumulatedDepreciation: roundToMinor(totalSlmDepreciation),
            netBookValue: roundToMinor(totalSlmNbv),
          },
          wdv: {
            accumulatedDepreciation: roundToMinor(totalWdvDepreciation),
            netBookValue: roundToMinor(totalWdvNbv),
          },
        },
        disposedSummary: {
          count: disposedCount,
          grossAcquisitionCost: roundToMinor(disposedGrossAcquisition),
          depreciableCostBasis: roundToMinor(disposedDepreciableBasis),
          accumulatedDepreciation: roundToMinor(disposedAccDep),
          netBookValueAtDisposal: roundToMinor(disposedNbvAtDisposal),
        },
        categoryBreakdown: Array.from(categoryTotals.entries()).map(([category, val]) => ({
          category,
          grossAcquisition: roundToMinor(val.grossAcquisition),
          acquisition: roundToMinor(val.acquisition),
          depreciation: roundToMinor(val.depreciation),
          nbv: roundToMinor(val.nbv),
        })),
        siteBreakdown: Array.from(siteTotals.entries()).map(([site, val]) => ({
          site,
          grossAcquisition: roundToMinor(val.grossAcquisition),
          acquisition: roundToMinor(val.acquisition),
          depreciation: roundToMinor(val.depreciation),
          nbv: roundToMinor(val.nbv),
        })),
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to generate depreciation summary');
    }
  });

  // Income Tax Act Depreciation Reference Blocks (Section 32)
  app.get('/api/financials/tax-blocks', requireAuth, async (_req: Request, res: Response) => {
    try {
      const blocks = await getActiveDb().queryAll<any>(
        'SELECT * FROM income_tax_blocks WHERE is_active = 1 ORDER BY statutory_rate DESC, block_name ASC'
      );
      res.json(blocks);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch income tax blocks');
    }
  });

  // Income Tax Act Block-Wise Depreciation & Book vs. Tax Reconciliation Engine (Section 32 & Section 43(6)(c) — DEF-16 remediated)
  app.get('/api/financials/tax-depreciation', requireAuth, async (req: Request, res: Response) => {
    try {
      const payload = await computeIncomeTaxDepreciationReport(req);
      res.json(payload);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to compute tax depreciation');
    }
  });

  // Run Four-Way Reconciliation Gate Test across Golden Fixtures TV-1 to TV-6 (FR-F-015)
  app.get('/api/financials/reconciliation-test', (req: Request, res: Response) => {
    const result = runGoldenFixturesTest();
    res.json(result);
  });

  // Export Depreciation Register as Real .XLSX Excel Workbook (FR-H-006)
  app.get(['/api/financials/export-register.xlsx', '/api/financials/export-register'], async (req: Request, res: Response) => {
    try {
      const { asOf, rows } = await getFinancialRegisterExportData(req);
      await sendExcelWorkbook(res, `InAsset_Register_${asOf}.xlsx`, 'Depreciation Register', rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export depreciation register');
    }
  });

  app.get(['/api/financials/export-register.csv'], async (req: Request, res: Response) => {
    try {
      const { asOf, rows } = await getFinancialRegisterExportData(req);
      const headers = [
        'Asset Number',
        'Asset Name',
        'Category',
        'Location / Site',
        'Custodian',
        'Acquisition Date',
        'Capitalization Date',
        'Date Put To Use',
        'Book Method',
        'Acquisition Cost',
        'Depreciable Cost',
        'Residual Value',
        'Useful Life (Months)',
        'Approved Adjustments',
        'Accumulated Depreciation',
        'Net Book Value',
        'Valuation Date',
      ];
      let csv = headers.join(',') + '\n';
      for (const r of rows) {
        csv += [
          escapeCsv(r['Asset Number']),
          escapeCsv(r['Asset Name']),
          escapeCsv(r['Category']),
          escapeCsv(r['Location / Site']),
          escapeCsv(r['Custodian']),
          escapeCsv(r['Acquisition Date']),
          escapeCsv(r['Capitalization Date']),
          escapeCsv(r['Date Put To Use']),
          escapeCsv(r['Book Method']),
          escapeCsv(Number(r['Acquisition Cost']).toFixed(2)),
          escapeCsv(Number(r['Depreciable Cost']).toFixed(2)),
          escapeCsv(Number(r['Residual Value']).toFixed(2)),
          escapeCsv(r['Useful Life (Months)']),
          escapeCsv(Number(r['Approved Adjustments']).toFixed(2)),
          escapeCsv(Number(r['Accumulated Depreciation']).toFixed(2)),
          escapeCsv(Number(r['Net Book Value']).toFixed(2)),
          escapeCsv(r['Valuation Date']),
        ].join(',') + '\n';
      }

      sendCsvFile(res, `InAsset_Register_${asOf}.csv`, csv);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export depreciation register CSV');
    }
  });

  // Export single asset schedule as Excel (.xlsx)
  app.get(['/api/financials/export-schedule.xlsx', '/api/financials/export-schedule'], async (req: Request, res: Response) => {
    try {
      const { filenameBase, rows } = await getScheduleExportData(req);
      await sendExcelWorkbook(res, `${filenameBase}.xlsx`, 'Schedule', rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export schedule');
    }
  });

  // Export CSV for single asset schedule (FR-F-013)
  app.get('/api/financials/export-schedule.csv', async (req: Request, res: Response) => {
    try {
      const { filenameBase, rows } = await getScheduleExportData(req);
      if (rows.length === 0) {
        return sendCsvFile(res, `${filenameBase}.csv`, 'Period Index,Period Label,Period Start,Period End,Opening NBV,Depreciation Charge,Accumulated Depreciation,Closing NBV\n');
      }
      const headers = Object.keys(rows[0]);
      let csv = headers.join(',') + '\n';
      for (const r of rows) {
        csv += headers.map((h) => escapeCsv((r as any)[h])).join(',') + '\n';
      }
      sendCsvFile(res, `${filenameBase}.csv`, csv);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export schedule CSV');
    }
  });

  // One-Click Consolidated Statutory Audit & Compliance Pack (.xlsx)
  app.get('/api/financials/export-statutory-pack.xlsx', requireAuth, async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const activeDb = getActiveDb();
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);

      const [registerData, taxReport] = await Promise.all([
        getFinancialRegisterExportData(req),
        computeIncomeTaxDepreciationReport(req),
      ]);

      const asOf = registerData.asOf;
      const asOfMs = Date.parse(`${asOf}T00:00:00Z`) || Date.now();
      const compSql = scopedCompanyId !== null ? ' WHERE company_id = ?' : '';
      const compAliasSql = scopedCompanyId !== null ? ' WHERE a.company_id = ?' : '';
      const compParams = scopedCompanyId !== null ? [scopedCompanyId] : [];

      // Sheet 2: Income Tax Act Sec 32 & Sec 50
      const taxSheetRows = (taxReport.blocks || []).map((b: any) => ({
        'Company': b.company_name || b.company_code,
        'Tax Regime': b.tax_regime || '115BAA',
        'Block Code': b.block_code,
        'Income Tax Block': b.block_name,
        'Statutory Rate (%)': Number(((b.statutory_rate || 0) * 100).toFixed(2)),
        'Opening Tax WDV (INR)': b.opening_wdv,
        'Additions >=180 Days (INR)': b.additions_gt_180,
        'Additions <180 Days (INR)': b.additions_lt_180,
        'Disposals Moneys Payable (INR)': b.disposals_moneys_payable,
        'Normal Dep Sec 32 (INR)': b.total_tax_depreciation,
        'Addl Dep Sec 32(1)(iia) (INR)': b.additional_depreciation_32_1_iia || 0,
        'Closing Tax WDV (INR)': b.closing_tax_wdv,
        'Book NBV (INR)': b.total_book_nbv,
        'Sec 50 STCG (INR)': b.short_term_capital_gain_sec50 || 0,
        'Sec 50 STCL (INR)': b.short_term_capital_loss_sec50 || 0,
        'Deferred Tax DTL/DTA (INR)': b.estimated_deferred_tax,
      }));

      // Sheet 3: Schedule III CWIP Ageing
      const cwipRowsRaw = await activeDb.queryAll<any>(
        `SELECT * FROM asset_cwip_projects${compSql} ORDER BY id DESC`,
        compParams
      );
      const cwipSheetRows = cwipRowsRaw.map((p: any) => {
        const startIso = String(p.project_start_date || p.created_at || asOf).slice(0, 10);
        const ageDays = Math.max(0, Math.floor((asOfMs - (Date.parse(`${startIso}T00:00:00Z`) || asOfMs)) / 86400000));
        const ageBucket =
          ageDays < 365 ? 'Less than 1 year' : ageDays < 730 ? '1-2 years' : ageDays < 1095 ? '2-3 years' : 'More than 3 years';
        return {
          'Project Code': p.project_code,
          'Project Title': p.project_name || p.title || '',
          'Status': p.status,
          'Schedule III Category': Number(p.is_temporarily_suspended) ? 'Temporarily Suspended' : 'Projects In Progress',
          'Start Date': startIso,
          'Expected Completion': p.expected_completion_date || '',
          'Age Bucket': ageBucket,
          'Budgeted Cost (INR)': Number(p.budgeted_amount || 0),
          'Accumulated Cost (INR)': Number(p.accumulated_cost || 0),
          'Suspension Reason': p.suspension_reason || '',
        };
      });

      // Sheet 4: CARO 2020 Clause 3(i) Materiality
      const activeAssetsCaro = await activeDb.queryAll<any>(
        `SELECT a.id, a.acquisition_cost, cat.name as category_name
         FROM assets a
         JOIN asset_categories cat ON cat.id = a.category_id
         WHERE a.status != 'DISPOSED'${scopedCompanyId !== null ? ' AND a.company_id = ?' : ''}`,
        compParams
      );
      const openDiscCaro = await activeDb.queryAll<any>(
        `SELECT DISTINCT d.asset_id
         FROM verification_discrepancies d
         JOIN assets a ON a.id = d.asset_id
         WHERE d.status IN ('OPEN', 'INVESTIGATING')${scopedCompanyId !== null ? ' AND a.company_id = ?' : ''}`,
        compParams
      );
      const discIds = new Set(openDiscCaro.map((r) => Number(r.asset_id)));
      const caroMap = new Map<string, { totalGross: number; discGross: number; count: number; discCount: number }>();
      for (const a of activeAssetsCaro) {
        const cat = String(a.category_name || 'Unclassified');
        const cost = Number(a.acquisition_cost) || 0;
        const entry = caroMap.get(cat) || { totalGross: 0, discGross: 0, count: 0, discCount: 0 };
        entry.totalGross += cost;
        entry.count += 1;
        if (discIds.has(Number(a.id))) {
          entry.discGross += cost;
          entry.discCount += 1;
        }
        caroMap.set(cat, entry);
      }
      const caroSheetRows = Array.from(caroMap.entries()).map(([category, v]) => {
        const pct = v.totalGross > 0 ? Number(((v.discGross / v.totalGross) * 100).toFixed(2)) : 0;
        return {
          'Asset Class / Category': category,
          'Active Asset Count': v.count,
          'Discrepancy Assets': v.discCount,
          'Class Gross Value (INR)': roundToMinor(v.totalGross),
          'Discrepancy Gross Value (INR)': roundToMinor(v.discGross),
          'Discrepancy %': pct,
          'CARO >=10% Material Breach': pct >= 10 ? 'YES - REPORT UNDER CLAUSE 3(i)(b)' : 'No (<10%)',
        };
      });

      // Sheet 5: GST Sec 18(6) & Disposals
      const disposalRowsRaw = await activeDb.queryAll<any>(
        `SELECT d.*, a.asset_number, a.name as asset_name
         FROM asset_disposals d
         JOIN assets a ON a.id = d.asset_id${compAliasSql}
         ORDER BY d.disposal_date DESC, d.id DESC`,
        compParams
      );
      const disposalSheetRows = disposalRowsRaw.map((d: any) => ({
        'Disposal #': d.disposal_number,
        'Disposal Date': d.disposal_date,
        'Asset #': d.asset_number,
        'Asset Name': d.asset_name,
        'Type': d.disposal_type,
        'HSN Code': d.hsn_code || '',
        'GST Rate (%)': Number(d.gst_rate_pct ?? 18),
        'Gross Book Value (INR)': Number(d.gross_book_value || 0),
        'Net Book Value (INR)': Number(d.net_book_value || 0),
        'Sale Proceeds (INR)': Number(d.sale_proceeds || 0),
        'Book Profit / (Loss) (INR)': Number(d.profit_loss_amount || 0),
        'Output GST on Proceeds (INR)': Number(d.gst_output_amount || 0),
        'CGST Sec 18(6) ITC Reversal (INR)': Number(d.gst_itc_reversal_sec18_6 || 0),
        'Net GST Payable (INR)': Number(d.gst_payable_amount || 0),
      }));

      const workbook = new ExcelJS.Workbook();
      workbook.creator = 'AssetPlus Enterprise Edition';
      workbook.created = new Date();
      appendAutoSizedExcelSheet(workbook, 'Schedule III PPE', registerData.rows);
      appendAutoSizedExcelSheet(workbook, 'IT Act Sec 32 & 50', taxSheetRows);
      appendAutoSizedExcelSheet(workbook, 'CWIP Ageing Sch III', cwipSheetRows, 'No CWIP projects found');
      appendAutoSizedExcelSheet(workbook, 'CARO 2020 Clause 3(i)', caroSheetRows, 'No CARO asset classes found');
      appendAutoSizedExcelSheet(workbook, 'GST Sec 18(6) Disposals', disposalSheetRows, 'No capital goods disposals recorded');

      const raw = await workbook.xlsx.writeBuffer();
      const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      const packFilename = `AssetPlus_Statutory_Audit_Pack_${asOf}.xlsx`;
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${packFilename}"`);
      await recordDataExportAuditEvent(req, {
        format: 'XLSX',
        filename: packFilename,
        rowCount: registerData.rows.length,
      });
      res.send(buffer);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export statutory compliance pack');
    }
  });
}
