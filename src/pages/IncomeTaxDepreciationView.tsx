import React, { useState, useEffect, useMemo } from 'react';
import { fetchJson, downloadAuthenticatedFile } from '../lib/api.ts';
import { exportToCsv } from '../lib/exportService.ts';
import { AssetCategory, Company, Site } from '../types/inasset.ts';
import {
  Calculator,
  Layers,
  CheckCircle2,
  Download,
  Printer,
  Building2,
  MapPin,
  Tag,
  Info,
  ChevronRight,
  ExternalLink,
  FileSpreadsheet,
} from 'lucide-react';
import { TaxAnalyticsCharts } from '../components/finance/TaxAnalyticsCharts.tsx';
import { StatutoryRuleTrigger } from '../components/help/StatutoryRuleTrigger.tsx';

interface TaxAssetRow {
  asset_id: number;
  asset_number: string;
  name: string;
  company_id: number;
  company_code?: string;
  company_name?: string;
  site_id?: number | null;
  site_name?: string;
  department_id?: number | null;
  department_name?: string;
  category_id?: number;
  category_name?: string;
  block_id?: number;
  block_code?: string;
  block_name?: string;
  acquisition_date: string;
  date_put_to_use?: string;
  is_current_fy_addition?: boolean;
  tax_opening_wdv?: number;
  addition_gt_180?: number;
  addition_lt_180?: number;
  cost: number;
  days_in_service_fy: number;
  half_year_rule_applied: boolean;
  is_dep_applicable?: boolean;
  statutory_rate: number;
  effective_tax_rate: number;
  tax_depreciation: number;
  tax_closing_wdv: number;
  book_nbv: number;
  timing_difference: number;
  deferred_tax_impact: number;
}

interface TaxBlock {
  block_id: number;
  block_code: string;
  block_name: string;
  statutory_rate: number;
  statutory_rate_percent: string;
  opening_wdv?: number;
  additions_gt_180?: number;
  additions_lt_180?: number;
  disposals_moneys_payable?: number;
  block_ceased_sec50_2?: boolean;
  short_term_capital_gain_sec50?: number;
  short_term_capital_loss_sec50?: number;
  additional_depreciation_32_1_iia?: number;
  total_cost: number;
  total_tax_depreciation: number;
  closing_tax_wdv: number;
  total_book_nbv: number;
  book_vs_tax_diff: number;
  estimated_deferred_tax?: number;
  asset_count: number;
  assets: TaxAssetRow[];
}

interface TaxDepreciationData {
  asOfDate: string;
  fiscalYear: string;
  fyStartDate: string;
  fyEndDate: string;
  grandTotals: {
    totalCost: number;
    disposalsMoneysPayable?: number;
    taxDepreciation: number;
    additionalDepreciation32_1_iia?: number;
    taxWdv: number;
    bookNbv: number;
    timingDifference: number;
    shortTermCapitalGainSec50?: number;
    shortTermCapitalLossSec50?: number;
    estimatedDeferredTaxLiability: number;
    effectiveTaxRatePct?: number;
    taxRegime?: string;
  };
  blocks: TaxBlock[];
}

type TaxViewTab = 'BLOCKS' | 'COMPANY' | 'SITE' | 'CATEGORY';

interface DimensionGroupRow {
  key: string;
  label: string;
  sublabel: string;
  assetCount: number;
  openingWdv: number;
  additionsGt180: number;
  additionsLt180: number;
  totalCost: number;
  taxDepreciation: number;
  closingTaxWdv: number;
  bookNbv: number;
  timingDiff: number;
  deferredTax: number;
  assets: TaxAssetRow[];
}

interface IncomeTaxDepreciationViewProps {
  companyId?: number | null;
  companies?: Company[];
  sites?: Site[];
  categories?: AssetCategory[];
  asOfDate: string;
  onSelectAsset?: (assetId: number) => void;
}

function formatINR(val: number): string {
  return `₹${(Number(val) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export const IncomeTaxDepreciationView: React.FC<IncomeTaxDepreciationViewProps> = ({
  companyId = null,
  asOfDate,
  onSelectAsset,
}) => {
  const [data, setData] = useState<TaxDepreciationData | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeView, setActiveView] = useState<TaxViewTab>('BLOCKS');
  const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null);

  useEffect(() => {
    const loadTaxDepreciation = async () => {
      try {
        setLoading(true);
        const compParam = companyId ? `&company_id=${companyId}` : '';
        const res = await fetchJson<TaxDepreciationData>(
          `/api/financials/tax-depreciation?as_of_date=${asOfDate}${compParam}`
        );
        setData(res);
      } catch (err) {
        console.error('Failed to load tax depreciation:', err);
      } finally {
        setLoading(false);
      }
    };
    loadTaxDepreciation();
  }, [companyId, asOfDate]);

  // All assets flattened with block context
  const allAssets = useMemo<TaxAssetRow[]>(() => {
    if (!data) return [];
    const list: TaxAssetRow[] = [];
    for (const block of data.blocks) {
      for (const a of block.assets || []) {
        list.push({
          ...a,
          block_id: a.block_id ?? block.block_id,
          block_code: a.block_code ?? block.block_code,
          block_name: a.block_name ?? block.block_name,
        });
      }
    }
    return list;
  }, [data]);

  const blocks = useMemo<TaxBlock[]>(() => {
    if (!data) return [];
    return data.blocks.map((b) => {
      const assetsInBlock = allAssets.filter((a) => a.block_id === b.block_id);
      const openingWdv = assetsInBlock.reduce(
        (s, a) => s + Number(a.tax_opening_wdv ?? (a.is_current_fy_addition ? 0 : a.cost)),
        0
      );
      const addGt180 = assetsInBlock.reduce(
        (s, a) => s + Number(a.addition_gt_180 ?? (a.is_current_fy_addition && !a.half_year_rule_applied ? a.cost : 0)),
        0
      );
      const addLt180 = assetsInBlock.reduce(
        (s, a) => s + Number(a.addition_lt_180 ?? (a.is_current_fy_addition && a.half_year_rule_applied ? a.cost : 0)),
        0
      );
      return {
        ...b,
        opening_wdv: b.opening_wdv ?? openingWdv,
        additions_gt_180: b.additions_gt_180 ?? addGt180,
        additions_lt_180: b.additions_lt_180 ?? addLt180,
        assets: assetsInBlock,
      };
    });
  }, [data, allAssets]);

  const effectiveTaxRatePct = data?.grandTotals?.effectiveTaxRatePct ?? 25.17;
  const effectiveTaxMultiplier = effectiveTaxRatePct / 100;

  // Grand Totals
  const totals = useMemo(() => {
    const openingWdv = blocks.reduce((s, b) => s + (b.opening_wdv || 0), 0);
    const additionsGt180 = blocks.reduce((s, b) => s + (b.additions_gt_180 || 0), 0);
    const additionsLt180 = blocks.reduce((s, b) => s + (b.additions_lt_180 || 0), 0);
    const disposalsMoneysPayable = blocks.reduce((s, b) => s + (b.disposals_moneys_payable || 0), 0);
    const stcgSec50 = blocks.reduce((s, b) => s + (b.short_term_capital_gain_sec50 || 0), 0);
    const stclSec50 = blocks.reduce((s, b) => s + (b.short_term_capital_loss_sec50 || 0), 0);
    const addDep32_1_iia = blocks.reduce((s, b) => s + (b.additional_depreciation_32_1_iia || 0), 0);
    const totalCost = blocks.reduce((s, b) => s + b.total_cost, 0);
    const taxDepreciation = blocks.reduce((s, b) => s + b.total_tax_depreciation, 0);
    const taxWdv = blocks.reduce((s, b) => s + b.closing_tax_wdv, 0);
    const bookNbv = blocks.reduce((s, b) => s + b.total_book_nbv, 0);
    const timingDifference = bookNbv - taxWdv;
    const estDtl = blocks.reduce((s, b) => s + (b.estimated_deferred_tax ?? b.book_vs_tax_diff * effectiveTaxMultiplier), 0);
    return {
      assetCount: allAssets.length,
      openingWdv,
      additionsGt180,
      additionsLt180,
      disposalsMoneysPayable,
      stcgSec50,
      stclSec50,
      addDep32_1_iia,
      totalCost,
      taxDepreciation,
      taxWdv,
      bookNbv,
      timingDifference,
      estimatedDeferredTaxLiability: data?.grandTotals?.estimatedDeferredTaxLiability ?? estDtl,
    };
  }, [blocks, allAssets.length, data?.grandTotals?.estimatedDeferredTaxLiability, effectiveTaxMultiplier]);

  // Dimension Rollups (By Company, By Site, By Category) — carrying nested assets for instant drill-down
  const dimensionRollup = useMemo<DimensionGroupRow[]>(() => {
    if (activeView === 'BLOCKS') return [];
    const map = new Map<string, DimensionGroupRow>();

    for (const a of allAssets) {
      let key = '';
      let label = '';
      let sublabel = '';
      if (activeView === 'COMPANY') {
        key = `COMP_${a.company_id || 'default'}`;
        label = a.company_code ? `${a.company_code} — ${a.company_name}` : a.company_name || `Company #${a.company_id}`;
        sublabel = 'Legal Entity (PAN-level Sec 32 Filing)';
      } else if (activeView === 'SITE') {
        key = `SITE_${a.site_id || 'unassigned'}`;
        label = a.site_name || 'Unassigned Site';
        sublabel = a.company_name || 'Operating Entity';
      } else {
        key = `CAT_${a.category_id || 'uncat'}_${a.block_id || 0}`;
        label = a.category_name || 'Uncategorized';
        sublabel = `${a.block_name || 'Tax Block'} (${Math.round((a.statutory_rate || 0) * 100)}%)`;
      }

      const existing = map.get(key) || {
        key,
        label,
        sublabel,
        assetCount: 0,
        openingWdv: 0,
        additionsGt180: 0,
        additionsLt180: 0,
        totalCost: 0,
        taxDepreciation: 0,
        closingTaxWdv: 0,
        bookNbv: 0,
        timingDiff: 0,
        deferredTax: 0,
        assets: [],
      };

      existing.assetCount += 1;
      existing.openingWdv += Number(a.tax_opening_wdv ?? (a.is_current_fy_addition ? 0 : a.cost));
      existing.additionsGt180 += Number(
        a.addition_gt_180 ?? (a.is_current_fy_addition && !a.half_year_rule_applied ? a.cost : 0)
      );
      existing.additionsLt180 += Number(
        a.addition_lt_180 ?? (a.is_current_fy_addition && a.half_year_rule_applied ? a.cost : 0)
      );
      existing.totalCost += Number(a.cost || 0);
      existing.taxDepreciation += Number(a.tax_depreciation || 0);
      existing.closingTaxWdv += Number(a.tax_closing_wdv || 0);
      existing.bookNbv += Number(a.book_nbv || 0);
      existing.timingDiff += Number(a.timing_difference || 0);
      existing.deferredTax += Number(a.deferred_tax_impact || 0);
      existing.assets.push(a);
      map.set(key, existing);
    }

    return Array.from(map.values()).sort((a, b) => b.closingTaxWdv - a.closingTaxWdv);
  }, [activeView, allAssets]);

  // Keep selectedRowKey valid whenever tab or dataset changes
  useEffect(() => {
    if (activeView === 'BLOCKS') {
      if (blocks.length === 0) {
        setSelectedRowKey(null);
      } else {
        setSelectedRowKey((prev) =>
          prev && blocks.some((b) => `BLK_${b.block_id}` === prev) ? prev : `BLK_${blocks[0].block_id}`
        );
      }
    } else {
      if (dimensionRollup.length === 0) {
        setSelectedRowKey(null);
      } else {
        setSelectedRowKey((prev) =>
          prev && dimensionRollup.some((r) => r.key === prev) ? prev : dimensionRollup[0].key
        );
      }
    }
  }, [activeView, blocks, dimensionRollup]);

  // Active drill-down group across ALL 4 tabs
  const activeDrilldown = useMemo(() => {
    if (activeView === 'BLOCKS') {
      const blk = blocks.find((b) => `BLK_${b.block_id}` === selectedRowKey) || blocks[0];
      if (!blk) return null;
      return {
        key: `BLK_${blk.block_id}`,
        dimensionLabel: 'Tax Block (Sec 32)',
        title: `${blk.block_name} (${blk.statutory_rate_percent} Statutory Rate)`,
        subtitle: blk.block_code,
        assets: blk.assets,
        totalCost: blk.total_cost,
        taxDepreciation: blk.total_tax_depreciation,
        closingTaxWdv: blk.closing_tax_wdv,
        bookNbv: blk.total_book_nbv,
        timingDiff: blk.book_vs_tax_diff,
      };
    }

    const grp = dimensionRollup.find((r) => r.key === selectedRowKey) || dimensionRollup[0];
    if (!grp) return null;
    return {
      key: grp.key,
      dimensionLabel:
        activeView === 'COMPANY'
          ? 'Legal Entity (PAN Filing)'
          : activeView === 'SITE'
          ? 'Site / Plant (MIS Allocation)'
          : 'Asset Category',
      title: grp.label,
      subtitle: grp.sublabel,
      assets: grp.assets,
      totalCost: grp.totalCost,
      taxDepreciation: grp.taxDepreciation,
      closingTaxWdv: grp.closingTaxWdv,
      bookNbv: grp.bookNbv,
      timingDiff: grp.timingDiff,
    };
  }, [activeView, blocks, dimensionRollup, selectedRowKey]);

  // Shared Asset Proof CSV helper
  const exportAssetTaxProof = (rows: TaxAssetRow[], filename: string) => {
    exportToCsv({
      filename,
      data: rows,
      columns: [
        { header: 'Asset #', accessor: (a) => a.asset_number },
        { header: 'Asset Name', accessor: (a) => a.name },
        { header: 'Company', accessor: (a) => a.company_name || '' },
        { header: 'Site / Plant', accessor: (a) => a.site_name || 'Unassigned' },
        { header: 'Asset Category', accessor: (a) => a.category_name || '' },
        { header: 'Income Tax Block', accessor: (a) => `${a.block_code || ''} ${a.block_name || ''}`.trim() },
        { header: 'Date Put To Use', accessor: (a) => a.date_put_to_use || a.acquisition_date },
        { header: 'Days in Service (FY)', accessor: (a) => a.days_in_service_fy },
        { header: 'Sec 32 Rule', accessor: (a) => (a.half_year_rule_applied ? '< 180 Days (50% Rate)' : 'Full Year (100% Rate)') },
        { header: 'Statutory Rate (%)', accessor: (a) => (a.statutory_rate * 100).toFixed(1) },
        { header: 'Effective Rate (%)', accessor: (a) => (a.effective_tax_rate * 100).toFixed(1) },
        { header: 'Tax Base / Cost (INR)', accessor: (a) => a.cost.toFixed(2) },
        { header: 'Tax Depreciation (INR)', accessor: (a) => a.tax_depreciation.toFixed(2) },
        { header: 'Closing Tax WDV (INR)', accessor: (a) => a.tax_closing_wdv.toFixed(2) },
        { header: 'Book NBV (Sch II) (INR)', accessor: (a) => a.book_nbv.toFixed(2) },
        { header: 'Timing Difference (INR)', accessor: (a) => a.timing_difference.toFixed(2) },
        { header: 'Est. Deferred Tax @ 25.17% (INR)', accessor: (a) => a.deferred_tax_impact.toFixed(2) },
      ],
    });
  };

  // Exports
  const handleExportSummaryCsv = () => {
    if (!data) return;

    if (activeView === 'BLOCKS') {
      const rows = [
        ...blocks.map((b) => ({
          block_code: b.block_code,
          block_name: b.block_name,
          rate: b.statutory_rate_percent,
          assets: b.asset_count,
          opening_wdv: b.opening_wdv || 0,
          additions_gt_180: b.additions_gt_180 || 0,
          additions_lt_180: b.additions_lt_180 || 0,
          tax_dep: b.total_tax_depreciation,
          closing_wdv: b.closing_tax_wdv,
          book_nbv: b.total_book_nbv,
          timing_diff: b.book_vs_tax_diff,
          dtl: b.book_vs_tax_diff * 0.2517,
        })),
        {
          block_code: 'TOTAL',
          block_name: `GRAND TOTAL (FY ${data.fiscalYear})`,
          rate: '—',
          assets: totals.assetCount,
          opening_wdv: totals.openingWdv,
          additions_gt_180: totals.additionsGt180,
          additions_lt_180: totals.additionsLt180,
          tax_dep: totals.taxDepreciation,
          closing_wdv: totals.taxWdv,
          book_nbv: totals.bookNbv,
          timing_diff: totals.timingDifference,
          dtl: totals.estimatedDeferredTaxLiability,
        },
      ];
      exportToCsv({
        filename: `InAsset_IncomeTax_Sec32_Blocks_FY${data.fiscalYear}_${asOfDate}`,
        data: rows,
        columns: [
          { header: 'Block Code', accessor: (r) => r.block_code },
          { header: 'Income Tax Block Name', accessor: (r) => r.block_name },
          { header: 'Statutory Rate', accessor: (r) => r.rate },
          { header: 'Asset Count', accessor: (r) => r.assets },
          { header: 'Opening Tax WDV (INR)', accessor: (r) => r.opening_wdv.toFixed(2) },
          { header: 'Additions >= 180 Days (INR)', accessor: (r) => r.additions_gt_180.toFixed(2) },
          { header: 'Additions < 180 Days (INR)', accessor: (r) => r.additions_lt_180.toFixed(2) },
          { header: 'Allowable Tax Depreciation (INR)', accessor: (r) => r.tax_dep.toFixed(2) },
          { header: 'Closing Tax WDV (INR)', accessor: (r) => r.closing_wdv.toFixed(2) },
          { header: 'Companies Act Book NBV (INR)', accessor: (r) => r.book_nbv.toFixed(2) },
          { header: 'Book vs Tax Timing Diff (INR)', accessor: (r) => r.timing_diff.toFixed(2) },
          { header: 'Est. DTL / (DTA) @ 25.17% (INR)', accessor: (r) => r.dtl.toFixed(2) },
        ],
      });
      return;
    }

    const headerLabel =
      activeView === 'COMPANY'
        ? 'Legal Entity / Company'
        : activeView === 'SITE'
        ? 'Site / Plant (MIS Allocation)'
        : 'Asset Category';

    const rows = [
      ...dimensionRollup,
      {
        key: 'TOTAL',
        label: `GRAND TOTAL (FY ${data.fiscalYear})`,
        sublabel: `As of ${asOfDate}`,
        assetCount: totals.assetCount,
        openingWdv: totals.openingWdv,
        additionsGt180: totals.additionsGt180,
        additionsLt180: totals.additionsLt180,
        totalCost: totals.totalCost,
        taxDepreciation: totals.taxDepreciation,
        closingTaxWdv: totals.taxWdv,
        bookNbv: totals.bookNbv,
        timingDiff: totals.timingDifference,
        deferredTax: totals.estimatedDeferredTaxLiability,
        assets: [],
      },
    ];

    exportToCsv({
      filename: `InAsset_IncomeTax_Sec32_By_${activeView}_FY${data.fiscalYear}_${asOfDate}`,
      data: rows,
      columns: [
        { header: headerLabel, accessor: (r) => r.label },
        { header: 'Tax Mapping / Entity', accessor: (r) => r.sublabel },
        { header: 'Assets', accessor: (r) => r.assetCount },
        { header: 'Opening Tax WDV (INR)', accessor: (r) => r.openingWdv.toFixed(2) },
        { header: 'Additions >= 180 Days (INR)', accessor: (r) => r.additionsGt180.toFixed(2) },
        { header: 'Additions < 180 Days (INR)', accessor: (r) => r.additionsLt180.toFixed(2) },
        { header: 'Tax Depreciation (INR)', accessor: (r) => r.taxDepreciation.toFixed(2) },
        { header: 'Closing Tax WDV (INR)', accessor: (r) => r.closingTaxWdv.toFixed(2) },
        { header: 'Book NBV (INR)', accessor: (r) => r.bookNbv.toFixed(2) },
        { header: 'Timing Diff (INR)', accessor: (r) => r.timingDiff.toFixed(2) },
        { header: 'Est. DTL / DTA @ 25.17% (INR)', accessor: (r) => r.deferredTax.toFixed(2) },
      ],
    });
  };

  const handleExportAssetProofCsv = () => {
    if (!data) return;
    exportAssetTaxProof(allAssets, `InAsset_Form3CD_Asset_Tax_Proof_FY${data.fiscalYear}_${asOfDate}`);
  };

  const handleExportActiveGroupProofCsv = () => {
    if (!data || !activeDrilldown) return;
    exportAssetTaxProof(
      activeDrilldown.assets,
      `InAsset_Form3CD_${activeView}_${activeDrilldown.title}_FY${data.fiscalYear}_${asOfDate}`
    );
  };

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center py-16 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800">
        <div className="flex items-center gap-2 text-slate-500 dark:text-slate-400 font-medium text-xs">
          <Calculator className="w-5 h-5 animate-pulse text-indigo-600 dark:text-indigo-400" />
          <span>Computing Income Tax Act Section 32 block depreciation schedules...</span>
        </div>
      </div>
    );
  }

  if (!data) return null;

  return (
    <div className="space-y-5">
      {/* Compact Statutory Bar + Export Controls (No redundant Tax Scope filter row) */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3.5 shadow-2xs flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 flex-wrap">
            <span className="font-semibold text-indigo-700 dark:text-indigo-300">
              Income Tax Act, 1961 — Section 32
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">
              FY {data.fiscalYear}
            </span>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-300">
              <CheckCircle2 className="w-3.5 h-3.5" />
              Strict Book/Tax Separation
            </span>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
            Block-wise WDV driven by Date Put To Use (&lt;180 days @ 50% rate), Sec 43(6)(c) Disposals, Sec 50 STCG/STCL, and Ind AS 12 / AS 22 Deferred Tax (@ {effectiveTaxRatePct}%{data.grandTotals?.taxRegime ? ` · ${data.grandTotals.taxRegime}` : ''}).
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <StatutoryRuleTrigger
            category="INCOME_TAX"
            label="Tax Rule Book"
            ruleBookRef="IT Act Sec 32/43(6)/50 · Form 3CD"
            pageTitleHint="Income Tax Act Section 32, 43(6), 32(1)(iia) & Section 50"
          />
          <button
            type="button"
            onClick={handleExportSummaryCsv}
            title="Block-by-block Sec 32 / 43(6) / 50 tax depreciation schedule summary CSV for the active view"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white shadow-2xs transition cursor-pointer whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export Sec 32 Schedule CSV</span>
          </button>

          <button
            type="button"
            onClick={handleExportAssetProofCsv}
            title="Asset-by-asset Income Tax Form 3CD working proof CSV (Put-to-Use date, 180-day split, Tax WDV vs Book NBV)"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition cursor-pointer whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5 text-indigo-500" />
            <span>Export Full 3CD Proof CSV</span>
          </button>

          <button
            type="button"
            title="5-Sheet Indian Auditor Pack (.xlsx): Schedule III PPE, IT Act Sec 32 & 50, CWIP Ageing, CARO 2020 Materiality & GST Sec 18(6) Disposals"
            onClick={() => {
              const params = new URLSearchParams({ as_of_date: asOfDate });
              if (companyId) params.set('company_id', String(companyId));
              downloadAuthenticatedFile(
                `/api/financials/export-statutory-pack.xlsx?${params.toString()}`,
                `AssetPlus_Statutory_Audit_Pack_${asOfDate}.xlsx`
              ).catch((err) => alert(err?.message || 'Failed to download statutory audit pack'));
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/45 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 transition cursor-pointer whitespace-nowrap"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>Statutory Pack (.xlsx)</span>
          </button>

          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition cursor-pointer print:hidden whitespace-nowrap"
          >
            <Printer className="w-3.5 h-3.5 text-slate-500" />
            <span>Print</span>
          </button>
        </div>
      </div>

      {/* KPI Cards: Grand Totals & Deferred Tax Impact */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs min-w-0">
          <div className="text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
            Total Tax Base (Cost)
          </div>
          <div className="text-xl font-bold text-slate-900 dark:text-slate-100 mt-1.5 font-mono tabular-nums whitespace-nowrap">
            {formatINR(totals.totalCost)}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5 font-mono">
            {totals.assetCount} active assets in scope
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs min-w-0">
          <div className="text-[11px] font-bold text-indigo-600 dark:text-indigo-400 uppercase tracking-wider">
            Income Tax Depreciation
          </div>
          <div className="text-xl font-bold text-indigo-900 dark:text-indigo-200 mt-1.5 font-mono tabular-nums whitespace-nowrap">
            {formatINR(totals.taxDepreciation)}
          </div>
          <div className="text-[11px] text-indigo-600 dark:text-indigo-400 mt-0.5 font-mono">
            Closing WDV: {formatINR(totals.taxWdv)}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs min-w-0">
          <div className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400 uppercase tracking-wider">
            Companies Act Book NBV
          </div>
          <div className="text-xl font-bold text-emerald-900 dark:text-emerald-200 mt-1.5 font-mono tabular-nums whitespace-nowrap">
            {formatINR(totals.bookNbv)}
          </div>
          <div className="text-[11px] text-emerald-600 dark:text-emerald-400 mt-0.5">
            Schedule II Financial Net Value
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs min-w-0">
          <div className="text-[11px] font-bold text-amber-600 dark:text-amber-400 uppercase tracking-wider">
            Timing Diff / Deferred Tax
          </div>
          <div className="text-xl font-bold text-amber-900 dark:text-amber-200 mt-1.5 font-mono tabular-nums whitespace-nowrap">
            {formatINR(Math.abs(totals.timingDifference))}
          </div>
          <div className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5 font-mono tabular-nums">
            Est. {totals.timingDifference >= 0 ? 'DTL' : 'DTA'} @ {effectiveTaxRatePct}%: {formatINR(Math.abs(totals.estimatedDeferredTaxLiability))}
          </div>
        </div>
      </div>

      {/* Book vs Tax Analytics & Divergence Charts */}
      <TaxAnalyticsCharts
        blocks={blocks}
        fiscalYear={data.fiscalYear}
        onSelectBlock={(blockId) => {
          setActiveView('BLOCKS');
          setSelectedRowKey(`BLK_${blockId}`);
        }}
      />

      {/* Main Tax Schedule Card with Dimension Switcher in Table Header */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-2xs">
        <div className="px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              <h3 className="font-bold text-sm text-slate-800 dark:text-slate-200">
                {activeView === 'BLOCKS'
                  ? 'Statutory Asset Blocks (Income Tax Act Sec 32)'
                  : activeView === 'COMPANY'
                  ? 'Entity-Wise Tax Depreciation & Deferred Tax Rollup'
                  : activeView === 'SITE'
                  ? 'Site / Plant-Wise Tax Provisioning Allocation (MIS)'
                  : 'Category-to-Tax-Block Mapping Schedule'}
              </h3>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 flex items-center gap-1.5 flex-wrap">
              <span>Click any item in the first column to drill down to individual assets below.</span>
              {(activeView === 'SITE' || !companyId) && (
                <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-300 font-medium">
                  <Info className="w-3 h-3 shrink-0" />
                  <span>Sec 32 filing is entity/PAN-level; Consolidated &amp; Site views serve MIS &amp; tax provisioning.</span>
                </span>
              )}
            </p>
          </div>

          <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 flex-wrap shrink-0 self-start lg:self-center">
            {[
              { id: 'BLOCKS' as TaxViewTab, label: 'Tax Blocks (Sec 32)', icon: Layers },
              { id: 'COMPANY' as TaxViewTab, label: 'By Company', icon: Building2 },
              { id: 'SITE' as TaxViewTab, label: 'By Site (MIS)', icon: MapPin },
              { id: 'CATEGORY' as TaxViewTab, label: 'By Category', icon: Tag },
            ].map((tab) => {
              const Icon = tab.icon;
              const active = activeView === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveView(tab.id)}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold transition cursor-pointer whitespace-nowrap ${
                    active
                      ? 'bg-indigo-600 text-white shadow-2xs'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <Icon className="w-3 h-3" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* TABLE 1: STATUTORY TAX BLOCKS */}
        {activeView === 'BLOCKS' ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-100/70 dark:bg-slate-800/70 text-slate-600 dark:text-slate-400 font-semibold border-b border-slate-200 dark:border-slate-800 uppercase text-[10px]">
                <tr>
                  <th className="px-4 py-2.5 whitespace-nowrap">Block Code &amp; Name (Click to Drill Down)</th>
                  <th className="px-3 py-2.5 text-center whitespace-nowrap">Rate</th>
                  <th className="px-3 py-2.5 text-center whitespace-nowrap">Assets</th>
                  <th className="px-4 py-2.5 text-right whitespace-nowrap">Opening WDV</th>
                  <th className="px-4 py-2.5 text-right whitespace-nowrap">Add (&ge;180d / &lt;180d)</th>
                  <th className="px-4 py-2.5 text-right whitespace-nowrap">Disposals (43(6))</th>
                  <th className="px-4 py-2.5 text-right text-indigo-700 dark:text-indigo-300 whitespace-nowrap">Tax Depreciation</th>
                  <th className="px-4 py-2.5 text-right text-indigo-900 dark:text-indigo-200 whitespace-nowrap">Closing Tax WDV</th>
                  <th className="px-4 py-2.5 text-right whitespace-nowrap">Sec 50 STCG / STCL</th>
                  <th className="px-4 py-2.5 text-right text-emerald-800 dark:text-emerald-300 whitespace-nowrap">Book NBV</th>
                  <th className="px-4 py-2.5 text-right text-amber-700 dark:text-amber-300 whitespace-nowrap">Timing Diff</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
                {blocks.map((block) => {
                  const rowKey = `BLK_${block.block_id}`;
                  const isSelected = activeDrilldown?.key === rowKey;
                  return (
                    <tr
                      key={block.block_id}
                      onClick={() => setSelectedRowKey(rowKey)}
                      className={`cursor-pointer transition ${
                        isSelected
                          ? 'bg-indigo-50/70 dark:bg-indigo-950/40'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'
                      }`}
                    >
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedRowKey(rowKey);
                          }}
                          className="group text-left inline-flex items-start gap-1.5 cursor-pointer"
                        >
                          <ChevronRight
                            className={`w-3.5 h-3.5 mt-0.5 shrink-0 transition-transform ${
                              isSelected
                                ? 'text-indigo-600 dark:text-indigo-400 rotate-90'
                                : 'text-slate-400 group-hover:text-indigo-600 group-hover:translate-x-0.5'
                            }`}
                          />
                          <div>
                            <div
                              className={`font-semibold transition ${
                                isSelected
                                  ? 'text-indigo-700 dark:text-indigo-300 underline decoration-indigo-400/70 underline-offset-2'
                                  : 'text-indigo-700 dark:text-indigo-300 group-hover:underline underline-offset-2'
                              }`}
                            >
                              {block.block_name}
                            </div>
                            <div className="text-[10px] text-slate-400 font-mono">{block.block_code}</div>
                          </div>
                        </button>
                      </td>
                      <td className="px-3 py-3 text-center">
                        <span className="px-2 py-0.5 rounded text-[11px] font-bold font-mono bg-indigo-50 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-300">
                          {block.statutory_rate_percent}
                        </span>
                      </td>
                      <td className="px-3 py-3 text-center font-mono font-semibold text-slate-700 dark:text-slate-300">
                        {block.asset_count}
                      </td>
                      <td className="px-4 py-3 text-right font-mono whitespace-nowrap">
                        {formatINR(block.opening_wdv ?? 0)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono whitespace-nowrap text-[11px]">
                        <div>{formatINR(block.additions_gt_180 ?? 0)}</div>
                        {(block.additions_lt_180 ?? 0) > 0 && (
                          <div className="text-amber-700 dark:text-amber-300">
                            +{formatINR(block.additions_lt_180 ?? 0)} (&lt;180d)
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right font-mono whitespace-nowrap text-rose-700 dark:text-rose-300">
                        {(block.disposals_moneys_payable ?? 0) > 0 ? formatINR(block.disposals_moneys_payable ?? 0) : '—'}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-indigo-700 dark:text-indigo-300 font-semibold whitespace-nowrap">
                        <div>{formatINR(block.total_tax_depreciation)}</div>
                        {(block.additional_depreciation_32_1_iia ?? 0) > 0 && (
                          <div className="text-[10px] text-emerald-700 dark:text-emerald-300">
                            +{formatINR(block.additional_depreciation_32_1_iia ?? 0)} (32(1)(iia))
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-indigo-950 dark:text-indigo-200 font-bold whitespace-nowrap">
                        {formatINR(block.closing_tax_wdv)}
                        {block.block_ceased_sec50_2 && (
                          <div className="text-[9px] font-bold uppercase text-amber-700 dark:text-amber-300">Ceased u/s 50(2)</div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right font-mono whitespace-nowrap text-[11px]">
                        {(block.short_term_capital_gain_sec50 ?? 0) > 0 ? (
                          <span className="text-rose-700 dark:text-rose-300 font-semibold">+{formatINR(block.short_term_capital_gain_sec50 ?? 0)} Gain</span>
                        ) : (block.short_term_capital_loss_sec50 ?? 0) > 0 ? (
                          <span className="text-emerald-700 dark:text-emerald-300 font-semibold">-{formatINR(block.short_term_capital_loss_sec50 ?? 0)} Loss</span>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-emerald-800 dark:text-emerald-300 whitespace-nowrap">
                        {formatINR(block.total_book_nbv)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-amber-800 dark:text-amber-300 whitespace-nowrap">
                        {formatINR(Math.abs(block.book_vs_tax_diff))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot className="bg-slate-100/90 dark:bg-slate-800/90 border-t-2 border-slate-300 dark:border-slate-700 font-bold tabular-nums">
                <tr>
                  <td colSpan={2} className="px-4 py-3 text-slate-900 dark:text-white uppercase text-[11px]">
                    Grand Total ({blocks.length} Blocks)
                  </td>
                  <td className="px-3 py-3 text-center font-mono text-slate-900 dark:text-white">{totals.assetCount}</td>
                  <td className="px-4 py-3 text-right font-mono whitespace-nowrap">{formatINR(totals.openingWdv)}</td>
                  <td className="px-4 py-3 text-right font-mono whitespace-nowrap text-[11px]">
                    <div>{formatINR(totals.additionsGt180)}</div>
                    {totals.additionsLt180 > 0 && (
                      <div className="text-amber-700 dark:text-amber-300">+{formatINR(totals.additionsLt180)} (&lt;180d)</div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right font-mono text-rose-700 dark:text-rose-300 whitespace-nowrap">
                    {totals.disposalsMoneysPayable > 0 ? formatINR(totals.disposalsMoneysPayable) : '—'}
                  </td>
                  <td className="px-4 py-3 text-right font-mono text-indigo-700 dark:text-indigo-300 whitespace-nowrap">
                    {formatINR(totals.taxDepreciation)}
                    {totals.addDep32_1_iia > 0 && (
                      <div className="text-[10px] text-emerald-700 dark:text-emerald-300">+{formatINR(totals.addDep32_1_iia)} (Addl)</div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right font-mono text-indigo-950 dark:text-indigo-200 whitespace-nowrap">
                    {formatINR(totals.taxWdv)}
                  </td>
                  <td className="px-4 py-3 text-right font-mono whitespace-nowrap text-[11px]">
                    {totals.stcgSec50 > 0 || totals.stclSec50 > 0
                      ? `+${formatINR(totals.stcgSec50)} / -${formatINR(totals.stclSec50)}`
                      : '—'}
                  </td>
                  <td className="px-4 py-3 text-right font-mono text-emerald-800 dark:text-emerald-300 whitespace-nowrap">
                    {formatINR(totals.bookNbv)}
                  </td>
                  <td className="px-4 py-3 text-right font-mono text-amber-800 dark:text-amber-300 whitespace-nowrap">
                    {formatINR(Math.abs(totals.timingDifference))}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        ) : (
          /* TABLE 2: COMPANY / SITE / CATEGORY ROLLUP WITH CLICKABLE FIRST COLUMN */
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-100/70 dark:bg-slate-800/70 text-slate-600 dark:text-slate-400 font-semibold border-b border-slate-200 dark:border-slate-800 uppercase text-[10px]">
                <tr>
                  <th className="px-4 py-2.5 whitespace-nowrap">
                    {activeView === 'COMPANY'
                      ? 'Legal Entity (Click to Drill Down)'
                      : activeView === 'SITE'
                      ? 'Site / Plant (Click to Drill Down)'
                      : 'Asset Category (Click to Drill Down)'}
                  </th>
                  <th className="px-3 py-2.5 text-center whitespace-nowrap">Assets</th>
                  <th className="px-4 py-2.5 text-right whitespace-nowrap">Opening WDV</th>
                  <th className="px-4 py-2.5 text-right whitespace-nowrap">Add (&ge;180d / &lt;180d)</th>
                  <th className="px-4 py-2.5 text-right text-indigo-700 dark:text-indigo-300 whitespace-nowrap">Tax Dep.</th>
                  <th className="px-4 py-2.5 text-right text-indigo-900 dark:text-indigo-200 whitespace-nowrap">Closing Tax WDV</th>
                  <th className="px-4 py-2.5 text-right text-emerald-800 dark:text-emerald-300 whitespace-nowrap">Book NBV</th>
                  <th className="px-4 py-2.5 text-right text-amber-700 dark:text-amber-300 whitespace-nowrap">Timing Diff</th>
                  <th className="px-4 py-2.5 text-right whitespace-nowrap">DTL/DTA (25.17%)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
                {dimensionRollup.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="px-4 py-10 text-center text-slate-400">
                      No taxable assets found for the selected company scope.
                    </td>
                  </tr>
                ) : (
                  dimensionRollup.map((row) => {
                    const isSelected = activeDrilldown?.key === row.key;
                    return (
                      <tr
                        key={row.key}
                        onClick={() => setSelectedRowKey(row.key)}
                        className={`cursor-pointer transition ${
                          isSelected
                            ? 'bg-indigo-50/70 dark:bg-indigo-950/40'
                            : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/60'
                        }`}
                      >
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedRowKey(row.key);
                            }}
                            className="group text-left inline-flex items-start gap-1.5 cursor-pointer"
                          >
                            <ChevronRight
                              className={`w-3.5 h-3.5 mt-0.5 shrink-0 transition-transform ${
                                isSelected
                                  ? 'text-indigo-600 dark:text-indigo-400 rotate-90'
                                  : 'text-slate-400 group-hover:text-indigo-600 group-hover:translate-x-0.5'
                              }`}
                            />
                            <div>
                              <div
                                className={`font-semibold transition ${
                                  isSelected
                                    ? 'text-indigo-700 dark:text-indigo-300 underline decoration-indigo-400/70 underline-offset-2'
                                    : 'text-indigo-700 dark:text-indigo-300 group-hover:underline underline-offset-2'
                                }`}
                              >
                                {row.label}
                              </div>
                              <div className="text-[10px] text-slate-400">{row.sublabel}</div>
                            </div>
                          </button>
                        </td>
                        <td className="px-3 py-3 text-center font-mono font-semibold text-slate-700 dark:text-slate-300">
                          {row.assetCount}
                        </td>
                        <td className="px-4 py-3 text-right font-mono whitespace-nowrap">{formatINR(row.openingWdv)}</td>
                        <td className="px-4 py-3 text-right font-mono whitespace-nowrap text-[11px]">
                          <div>{formatINR(row.additionsGt180)}</div>
                          {row.additionsLt180 > 0 && (
                            <div className="text-amber-700 dark:text-amber-300">+{formatINR(row.additionsLt180)} (&lt;180d)</div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right font-mono font-semibold text-indigo-700 dark:text-indigo-300 whitespace-nowrap">
                          {formatINR(row.taxDepreciation)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono font-bold text-indigo-950 dark:text-indigo-200 whitespace-nowrap">
                          {formatINR(row.closingTaxWdv)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-emerald-800 dark:text-emerald-300 whitespace-nowrap">
                          {formatINR(row.bookNbv)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-amber-800 dark:text-amber-300 whitespace-nowrap">
                          {formatINR(Math.abs(row.timingDiff))}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-slate-700 dark:text-slate-300 whitespace-nowrap">
                          {formatINR(Math.abs(row.deferredTax))}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
              {dimensionRollup.length > 0 && (
                <tfoot className="bg-slate-100/90 dark:bg-slate-800/90 border-t-2 border-slate-300 dark:border-slate-700 font-bold tabular-nums">
                  <tr>
                    <td className="px-4 py-3 text-slate-900 dark:text-white uppercase text-[11px]">
                      Grand Total ({dimensionRollup.length} groups)
                    </td>
                    <td className="px-3 py-3 text-center font-mono text-slate-900 dark:text-white">{totals.assetCount}</td>
                    <td className="px-4 py-3 text-right font-mono whitespace-nowrap">{formatINR(totals.openingWdv)}</td>
                    <td className="px-4 py-3 text-right font-mono whitespace-nowrap text-[11px]">
                      <div>{formatINR(totals.additionsGt180)}</div>
                      {totals.additionsLt180 > 0 && (
                        <div className="text-amber-700 dark:text-amber-300">+{formatINR(totals.additionsLt180)} (&lt;180d)</div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-indigo-700 dark:text-indigo-300 whitespace-nowrap">
                      {formatINR(totals.taxDepreciation)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-indigo-950 dark:text-indigo-200 whitespace-nowrap">
                      {formatINR(totals.taxWdv)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-emerald-800 dark:text-emerald-300 whitespace-nowrap">
                      {formatINR(totals.bookNbv)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-amber-800 dark:text-amber-300 whitespace-nowrap">
                      {formatINR(Math.abs(totals.timingDifference))}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-slate-900 dark:text-white whitespace-nowrap">
                      {formatINR(Math.abs(totals.estimatedDeferredTaxLiability))}
                    </td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
      </div>

      {/* Unified Individual Asset Breakdown & Form 3CD Put-To-Use Proof (Works for ALL 4 Tabs) */}
      {activeDrilldown && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-2xs">
          <div className="px-5 py-4 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div className="text-[11px] font-bold text-indigo-600 dark:text-indigo-400 uppercase tracking-wider">
                Individual Asset Breakdown &amp; Form 3CD Proof · {activeDrilldown.dimensionLabel}
              </div>
              <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                {activeDrilldown.title}{' '}
                <span className="text-xs font-normal text-slate-500 dark:text-slate-400">
                  ({activeDrilldown.assets.length} asset{activeDrilldown.assets.length === 1 ? '' : 's'})
                </span>
              </h3>
            </div>
            <button
              type="button"
              onClick={handleExportActiveGroupProofCsv}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer whitespace-nowrap self-start sm:self-center"
            >
              <Download className="w-3.5 h-3.5 text-indigo-500" />
              <span>Export Group (3CD) CSV</span>
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-100/70 dark:bg-slate-800/70 text-slate-600 dark:text-slate-400 font-semibold border-b border-slate-200 dark:border-slate-800 uppercase text-[10px]">
                <tr>
                  <th className="px-4 py-2.5 whitespace-nowrap">Asset # &amp; Name</th>
                  <th className="px-3 py-2.5 whitespace-nowrap">
                    {activeView === 'BLOCKS' ? 'Site / Category' : 'Tax Block & Site'}
                  </th>
                  <th className="px-3 py-2.5 whitespace-nowrap">Date Put To Use</th>
                  <th className="px-3 py-2.5 text-center whitespace-nowrap">Days</th>
                  <th className="px-3 py-2.5 text-center whitespace-nowrap">Sec. 32 Rule</th>
                  <th className="px-3 py-2.5 text-center whitespace-nowrap">Eff. Rate</th>
                  <th className="px-4 py-2.5 text-right whitespace-nowrap">Tax Base</th>
                  <th className="px-4 py-2.5 text-right text-indigo-700 dark:text-indigo-300 whitespace-nowrap">Tax Dep.</th>
                  <th className="px-4 py-2.5 text-right text-indigo-900 dark:text-indigo-200 whitespace-nowrap">Tax Closing WDV</th>
                  <th className="px-4 py-2.5 text-right text-emerald-800 dark:text-emerald-300 whitespace-nowrap">Book NBV</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
                {activeDrilldown.assets.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="px-4 py-8 text-center text-slate-400">
                      No assets mapped under this selection.
                    </td>
                  </tr>
                ) : (
                  activeDrilldown.assets.map((asset) => (
                    <tr key={asset.asset_id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/70">
                      <td className="px-4 py-3">
                        {onSelectAsset ? (
                          <button
                            type="button"
                            onClick={() => onSelectAsset(asset.asset_id)}
                            className="font-mono text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer inline-flex items-center gap-1"
                          >
                            <span>{asset.asset_number}</span>
                            <ExternalLink className="w-3 h-3 opacity-60" />
                          </button>
                        ) : (
                          <div className="text-[11px] text-slate-400 font-mono">{asset.asset_number}</div>
                        )}
                        <div className="font-semibold text-slate-900 dark:text-slate-100">{asset.name}</div>
                      </td>
                      <td className="px-3 py-3">
                        {activeView === 'BLOCKS' ? (
                          <>
                            <div className="text-slate-800 dark:text-slate-200">{asset.site_name || 'Unassigned'}</div>
                            <div className="text-[10px] text-slate-400">{asset.category_name || '—'}</div>
                          </>
                        ) : (
                          <>
                            <div className="text-slate-800 dark:text-slate-200">{asset.block_name || '—'}</div>
                            <div className="text-[10px] text-slate-400">
                              {asset.site_name || 'Unassigned'} · {asset.category_name || '—'}
                            </div>
                          </>
                        )}
                      </td>
                      <td className="px-3 py-3 font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
                        {asset.date_put_to_use || asset.acquisition_date}
                      </td>
                      <td className="px-3 py-3 text-center font-mono text-slate-700 dark:text-slate-300 whitespace-nowrap">
                        {asset.days_in_service_fy}d
                      </td>
                      <td className="px-3 py-3 text-center whitespace-nowrap">
                        {asset.is_dep_applicable === false ? (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300">
                            Exempt (0%)
                          </span>
                        ) : asset.half_year_rule_applied ? (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70">
                            &lt;180d (50%)
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400">
                            Full (100%)
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-3 text-center font-bold text-indigo-900 dark:text-indigo-200 font-mono whitespace-nowrap">
                        {(asset.effective_tax_rate * 100).toFixed(1)}%
                      </td>
                      <td className="px-4 py-3 text-right font-mono whitespace-nowrap">{formatINR(asset.cost)}</td>
                      <td className="px-4 py-3 text-right font-mono text-indigo-700 dark:text-indigo-300 font-semibold whitespace-nowrap">
                        {formatINR(asset.tax_depreciation)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-indigo-950 dark:text-indigo-200 font-bold whitespace-nowrap">
                        {formatINR(asset.tax_closing_wdv)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-emerald-800 dark:text-emerald-300 whitespace-nowrap">
                        {formatINR(asset.book_nbv)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
              {activeDrilldown.assets.length > 0 && (
                <tfoot className="bg-slate-100/80 dark:bg-slate-800/80 border-t-2 border-slate-300 dark:border-slate-700 font-bold tabular-nums">
                  <tr>
                    <td colSpan={6} className="px-4 py-2.5 text-slate-900 dark:text-white uppercase text-[11px]">
                      Group Subtotal — {activeDrilldown.title}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono whitespace-nowrap">
                      {formatINR(activeDrilldown.totalCost)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-indigo-700 dark:text-indigo-300 whitespace-nowrap">
                      {formatINR(activeDrilldown.taxDepreciation)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-indigo-950 dark:text-indigo-200 whitespace-nowrap">
                      {formatINR(activeDrilldown.closingTaxWdv)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-emerald-800 dark:text-emerald-300 whitespace-nowrap">
                      {formatINR(activeDrilldown.bookNbv)}
                    </td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
