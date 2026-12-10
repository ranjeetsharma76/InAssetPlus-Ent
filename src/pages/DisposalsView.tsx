import React, { useState, useEffect, useMemo } from 'react';
import { AssetDisposal, FinancialBook, User } from '../types/inasset.ts';
import { fetchJson, downloadAuthenticatedFile } from '../lib/api.ts';
import {
  Trash2,
  PlusCircle,
  FileText,
  TrendingDown,
  TrendingUp,
  DollarSign,
  Eye,
  ShieldAlert,
  Loader2,
  Printer,
  FileSpreadsheet,
} from 'lucide-react';
import { exportToCsv } from '../lib/exportService.ts';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../components/grid/InAssetDataGrid.tsx';
import { FinancialBookSelector } from '../components/FinancialBookSelector.tsx';

interface DisposalsViewProps {
  currentUser: User | null;
  selectedCompanyId?: number | null;
  onSelectAsset: (assetId: number) => void;
  onOpenDisposalModal: () => void;
  refreshTrigger?: number;
  domain?: 'ITAM' | 'EAM' | 'ALL';
}

interface CertificateValuationSnapshot {
  acquisitionCost: number;
  depreciableCost: number;
  approvedAdjustmentsTotal: number;
}

export const DisposalsView: React.FC<DisposalsViewProps> = ({
  currentUser,
  selectedCompanyId = null,
  onSelectAsset,
  onOpenDisposalModal,
  refreshTrigger = 0,
  domain = 'ALL',
}) => {
  const [disposals, setDisposals] = useState<AssetDisposal[]>([]);
  const [summary, setSummary] = useState<any>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [selectedDisposal, setSelectedDisposal] = useState<AssetDisposal | null>(null);
  const [certValuation, setCertValuation] = useState<CertificateValuationSnapshot | null>(null);
  const [certValuationLoading, setCertValuationLoading] = useState<boolean>(false);
  const [selectedBookId, setSelectedBookId] = useState<number | null>(null);
  const [selectedBook, setSelectedBook] = useState<FinancialBook | null>(null);

  const canViewOverrideAudit =
    currentUser?.role_code === 'Administrator' || currentUser?.role_code === 'Finance';

  const loadDisposals = async () => {
    try {
      setLoading(true);
      const params = new URLSearchParams();
      if (domain === 'ITAM' || domain === 'EAM') params.set('asset_domain', domain);
      if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
      if (selectedBookId) params.set('financial_book_id', String(selectedBookId));
      const qs = params.toString() ? `?${params.toString()}` : '';
      const res = await fetchJson<{ disposals: AssetDisposal[]; summary: any }>(`/api/disposals${qs}`);
      setDisposals(res.disposals || []);
      setSummary(res.summary || null);
    } catch (err) {
      console.error('Failed to load disposals', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDisposals();
  }, [refreshTrigger, domain, selectedCompanyId, selectedBookId]);

  // Fetch authoritative Original Acquisition Cost vs Depreciable Cost for the opened disposal certificate
  useEffect(() => {
    if (!selectedDisposal) {
      setCertValuation(null);
      setCertValuationLoading(false);
      return;
    }

    let cancelled = false;
    setCertValuation(null);
    setCertValuationLoading(true);

    fetchJson<{
      valuation?: {
        acquisitionCost?: number;
        depreciableCost?: number;
        approvedAdjustmentsTotal?: number;
      };
    }>(
      `/api/assets/${selectedDisposal.asset_id}?as_of_date=${encodeURIComponent(
        selectedDisposal.disposal_date
      )}`
    )
      .then((res) => {
        if (cancelled) return;
        if (res?.valuation) {
          setCertValuation({
            acquisitionCost: Number(res.valuation.acquisitionCost) || 0,
            depreciableCost: Number(res.valuation.depreciableCost) || 0,
            approvedAdjustmentsTotal: Number(res.valuation.approvedAdjustmentsTotal) || 0,
          });
        }
      })
      .catch(() => {
        if (!cancelled) setCertValuation(null);
      })
      .finally(() => {
        if (!cancelled) setCertValuationLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedDisposal?.id, selectedDisposal?.asset_id, selectedDisposal?.disposal_date]);

  const formatINR = (val: number | string | undefined) => {
    const num = Number(val) || 0;
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0,
    }).format(num);
  };

  const getTypeBadgeClass = (type: string) => {
    switch (type) {
      case 'BUYBACK':
        return 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800/70';
      case 'SALE':
        return 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70';
      case 'SCRAP':
        return 'bg-amber-50 dark:bg-amber-950/45 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/70';
      case 'WRITE_OFF':
        return 'bg-rose-50 dark:bg-rose-950/45 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800/70';
      case 'DONATION':
        return 'bg-blue-50 dark:bg-blue-950/45 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800/70';
      case 'LOST_THEFT':
        return 'bg-purple-50 dark:bg-purple-950/45 text-purple-700 dark:text-purple-300 border-purple-200 dark:border-purple-800/70';
      default:
        return 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800';
    }
  };

  const handleExportCsv = () => {
    exportToCsv(
      `Asset_Disposals_${new Date().toISOString().split('T')[0]}`,
      [
        { header: 'Disposal #', accessor: (d) => d.disposal_number },
        { header: 'Date', accessor: (d) => d.disposal_date },
        { header: 'Asset #', accessor: (d) => d.asset_number },
        { header: 'Asset Tag', accessor: (d) => d.asset_tag || '' },
        { header: 'Asset Name', accessor: (d) => d.asset_name },
        { header: 'Category', accessor: (d) => d.category_name || '' },
        { header: 'Site', accessor: (d) => d.site_name || '' },
        { header: 'Disposal Type', accessor: (d) => d.disposal_type },
        { header: 'Original Acquisition Cost (INR)', accessor: (d) => d.gross_book_value || 0 },
        { header: 'Accumulated Depreciation (INR)', accessor: (d) => d.accumulated_depreciation || 0 },
        { header: 'Net Book Value (INR)', accessor: (d) => d.net_book_value || 0 },
        {
          header: 'Calculated Offer Price (INR)',
          accessor: (d) =>
            d.disposal_type === 'BUYBACK'
              ? d.calculated_offer_price ?? d.sale_proceeds ?? 0
              : '',
        },
        { header: 'Sale Proceeds (INR)', accessor: (d) => d.sale_proceeds || 0 },
        { header: 'Price Overridden', accessor: (d) => (d.price_overridden ? 'Yes' : 'No') },
        ...(canViewOverrideAudit
          ? [
              { header: 'Override Reason', accessor: (d: AssetDisposal) => d.override_reason || '' },
              { header: 'Overridden By', accessor: (d: AssetDisposal) => d.overridden_by_name || '' },
            ]
          : []),
        { header: 'Disposal Expenses (INR)', accessor: (d) => d.disposal_expenses || 0 },
        { header: 'Net Gain / Loss (INR)', accessor: (d) => d.profit_loss_amount || 0 },
        { header: 'Buyer / Vendor', accessor: (d) => d.buyer_or_vendor_name || '' },
        { header: 'Certificate No', accessor: (d) => d.certificate_number || '' },
        { header: 'Status', accessor: (d) => d.status },
        { header: 'Reason', accessor: (d) => d.reason || '' },
      ],
      disposals
    );
  };

  // Shared InAssetDataGrid Columns
  const gridColumns = useMemo<ExtendedColumnDefinition<AssetDisposal>[]>(() => {
    return [
      {
        id: 'disposal_number',
        label: 'Disposal #',
        minWidth: 140,
        sortable: true,
        accessor: (d) => d.disposal_number,
        cell: (item) => (
          <span className="font-mono font-bold text-rose-700 dark:text-rose-300">
            {item.disposal_number}
          </span>
        ),
      },
      {
        id: 'disposal_date',
        label: 'Date',
        minWidth: 110,
        sortable: true,
        accessor: (d) => d.disposal_date,
        cell: (item) => (
          <span className="text-slate-600 dark:text-slate-400 font-mono text-[11px]">
            {item.disposal_date}
          </span>
        ),
      },
      {
        id: 'asset_name',
        label: 'Asset Information',
        minWidth: 200,
        sortable: true,
        accessor: (d) => `${d.asset_name} ${d.asset_number} ${d.asset_tag || ''}`,
        cell: (item) => (
          <div>
            <div
              className="font-bold text-slate-900 dark:text-slate-100 hover:text-indigo-600 dark:hover:text-indigo-300 cursor-pointer"
              onClick={() => onSelectAsset(item.asset_id)}
            >
              {item.asset_name}
            </div>
            <div className="text-[10px] text-slate-400 font-mono">
              {item.asset_number} {item.asset_tag ? `(${item.asset_tag})` : ''} &bull; {item.category_name}
            </div>
          </div>
        ),
      },
      {
        id: 'disposal_type',
        label: 'Type',
        minWidth: 110,
        align: 'center',
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'BUYBACK', value: 'BUYBACK' },
          { label: 'SCRAP', value: 'SCRAP' },
          { label: 'SALE', value: 'SALE' },
          { label: 'WRITE_OFF', value: 'WRITE_OFF' },
          { label: 'DONATION', value: 'DONATION' },
          { label: 'LOST_THEFT', value: 'LOST_THEFT' },
        ],
        accessor: (d) => d.disposal_type,
        cell: (item) => (
          <span
            className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${getTypeBadgeClass(
              item.disposal_type
            )}`}
          >
            {item.disposal_type}
          </span>
        ),
      },
      {
        id: 'gross_book_value',
        label: 'Orig. Acquisition Cost',
        minWidth: 145,
        align: 'right',
        sortable: true,
        accessor: (d) => d.gross_book_value,
        cell: (item) => (
          <span className="font-mono text-slate-700 dark:text-slate-300">
            {formatINR(item.gross_book_value)}
          </span>
        ),
      },
      {
        id: 'net_book_value',
        label: 'Net Book Value',
        minWidth: 120,
        align: 'right',
        sortable: true,
        accessor: (d) => d.net_book_value,
        cell: (item) => (
          <span className="font-mono text-slate-700 dark:text-slate-300">
            {formatINR(item.net_book_value)}
          </span>
        ),
      },
      {
        id: 'sale_proceeds',
        label: 'Proceeds',
        minWidth: 150,
        align: 'right',
        sortable: true,
        accessor: (d) => d.sale_proceeds,
        cell: (item) => (
          <div className="inline-flex flex-col items-end">
            <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
              {formatINR(item.sale_proceeds)}
            </span>
            {item.disposal_type === 'BUYBACK' && item.price_overridden && (
              <div className="mt-0.5 flex items-center gap-1 flex-wrap justify-end">
                <span
                  title={
                    canViewOverrideAudit && item.override_reason
                      ? item.override_reason
                      : 'Finance price override applied'
                  }
                  className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 text-amber-700 dark:text-amber-300 text-[10px] font-semibold"
                >
                  Override
                </span>
                {item.calculated_offer_price !== null && item.calculated_offer_price !== undefined && (
                  <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400">
                    Offer: {formatINR(item.calculated_offer_price)}
                  </span>
                )}
              </div>
            )}
          </div>
        ),
      },
      {
        id: 'profit_loss_amount',
        label: 'Net Gain/Loss',
        minWidth: 120,
        align: 'right',
        sortable: true,
        accessor: (d) => d.profit_loss_amount,
        cell: (item) => {
          const pnl = Number(item.profit_loss_amount) || 0;
          return (
            <span className={`font-mono font-bold ${pnl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
              {pnl >= 0 ? '+' : ''}
              {formatINR(pnl)}
            </span>
          );
        },
      },
      {
        id: 'buyer_or_vendor_name',
        label: 'Buyer / Scrap Vendor',
        minWidth: 160,
        sortable: true,
        accessor: (d) => `${d.buyer_or_vendor_name || ''} ${d.certificate_number || ''}`,
        cell: (item) => (
          <div>
            <div className="font-medium text-slate-800 dark:text-slate-200">
              {item.buyer_or_vendor_name || '—'}
            </div>
            {item.certificate_number && (
              <div className="text-[10px] text-slate-400 font-mono">
                Cert: {item.certificate_number}
              </div>
            )}
          </div>
        ),
      },
      {
        id: 'actions',
        label: 'Actions',
        minWidth: 100,
        align: 'center',
        sortable: false,
        cell: (item) => (
          <div className="flex items-center justify-center gap-1">
            <button
              onClick={() => onSelectAsset(item.asset_id)}
              className="p-1.5 text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 rounded hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
              title="View Asset Details"
            >
              <Eye className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => setSelectedDisposal(item)}
              className="p-1.5 text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 rounded hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
              title="View Decommissioning Certificate"
            >
              <FileText className="w-3.5 h-3.5" />
            </button>
          </div>
        ),
      },
    ];
  }, [canViewOverrideAudit]);

  return (
    <div className="space-y-6">
      {/* Section Heading */}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-600 dark:text-rose-400 flex items-center justify-center">
            <Trash2 className="w-4 h-4" />
          </div>
          <div>
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100 tracking-tight">
              Asset Disposals & Decommissioning
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Statutory asset retirements, scrap e-waste certificates, sale proceeds, and P&L reconciliation
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <FinancialBookSelector
            companyId={selectedCompanyId}
            selectedBookId={selectedBookId}
            onChange={(id, book) => {
              setSelectedBookId(id);
              setSelectedBook(book);
            }}
            includeAllOption
            allOptionLabel="Primary Default Book"
            compact
          />

          <button
            type="button"
            onClick={() => {
              const params = new URLSearchParams();
              if (domain === 'ITAM' || domain === 'EAM') params.set('asset_domain', domain);
              if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
              if (selectedBookId) params.set('financial_book_id', String(selectedBookId));
              const qs = params.toString() ? `?${params.toString()}` : '';
              const suffix = selectedBook?.book_code ? `_${selectedBook.book_code}` : '';
              downloadAuthenticatedFile(
                `/api/disposals/export.xlsx${qs}`,
                `Asset_Disposals${suffix}.xlsx`
              ).catch(() => {});
            }}
            className="flex items-center gap-1.5 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg transition font-semibold text-xs shadow-2xs cursor-pointer print:hidden"
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
            <span>Export Excel</span>
          </button>

          <button
            type="button"
            onClick={() => window.print()}
            className="flex items-center gap-1.5 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg transition font-semibold text-xs shadow-2xs cursor-pointer print:hidden"
          >
            <Printer className="w-3.5 h-3.5 text-slate-500" />
            <span>Print Register</span>
          </button>

          {currentUser?.role_code !== 'Viewer' && (
            <button
              type="button"
              onClick={onOpenDisposalModal}
              className="flex items-center gap-2 px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg transition font-medium text-xs shadow-sm cursor-pointer"
            >
              <PlusCircle className="w-4 h-4" />
              <span>Record Asset Disposal</span>
            </button>
          )}
        </div>
      </div>

      {/* KPI Cards Summary Strip */}
      {summary && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Total Retired Assets</span>
              <Trash2 className="w-4 h-4 text-slate-400" />
            </div>
            <div className="text-2xl font-extrabold text-slate-900 dark:text-slate-100 mt-2 tabular-nums">
              {summary.count ?? summary.total_disposals ?? 0}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">Full write-offs, sales & buybacks</div>
          </div>

          <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Retired Acquisition Cost</span>
              <DollarSign className="w-4 h-4 text-slate-400" />
            </div>
            <div className="text-2xl font-extrabold text-slate-900 dark:text-slate-100 mt-2 font-mono tabular-nums">
              {formatINR(summary.totalGrossValue ?? summary.total_gross_book_value)}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">Original acquisition cost</div>
          </div>

          <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Gross Proceeds Realized</span>
              <TrendingUp className="w-4 h-4 text-emerald-500" />
            </div>
            <div className="text-2xl font-extrabold text-emerald-700 dark:text-emerald-300 mt-2 font-mono tabular-nums">
              {formatINR(summary.totalSaleProceeds ?? summary.total_sale_proceeds)}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">Auction, buyback & scrap cash</div>
          </div>

          <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Net Profit / (Loss)</span>
              {(summary.totalProfitLoss ?? summary.net_profit_loss ?? 0) >= 0 ? (
                <TrendingUp className="w-4 h-4 text-emerald-500" />
              ) : (
                <TrendingDown className="w-4 h-4 text-rose-500" />
              )}
            </div>
            <div
              className={`text-2xl font-extrabold mt-2 font-mono tabular-nums ${
                (summary.totalProfitLoss ?? summary.net_profit_loss ?? 0) >= 0 ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300'
              }`}
            >
              {(summary.totalProfitLoss ?? summary.net_profit_loss ?? 0) >= 0 ? '+' : ''}
              {formatINR(summary.totalProfitLoss ?? summary.net_profit_loss)}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">Statutory P&L variance</div>
          </div>
        </div>
      )}

      {/* Shared InAssetDataGrid with embedded column funnels, column resizing & user preferences */}
      <InAssetDataGrid<AssetDisposal>
        moduleKey="asset_disposals"
        userId={currentUser?.id}
        data={disposals}
        columns={gridColumns}
        keyField="id"
        defaultSortField="disposal_date"
        defaultSortDirection="desc"
        pageSize={25}
        onExportCsv={handleExportCsv}
        searchPlaceholder="Quick search disposal #, asset name, tag, buyer, or certificate..."
        emptyMessage="No asset disposal records found."
      />

      {/* Statutory Decommissioning / Disposal Certificate Modal */}
      {selectedDisposal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-xl w-full max-h-[92vh] flex flex-col p-6 shadow-2xl border border-slate-200 dark:border-slate-800 space-y-4 overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3 shrink-0">
              <div className="flex items-center gap-2">
                <FileText className="w-5 h-5 text-rose-600 dark:text-rose-400" />
                <h3 className="font-bold text-base text-slate-900 dark:text-slate-100">
                  Decommissioning &amp; Write-off Certificate
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedDisposal(null)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div className="bg-slate-50 dark:bg-slate-800/60 p-4 rounded-xl border border-slate-200 dark:border-slate-800 grid grid-cols-2 gap-3">
                <div>
                  <span className="text-slate-400 block text-[10px] uppercase font-semibold">
                    Disposal Number
                  </span>
                  <span className="font-mono font-bold text-rose-700 dark:text-rose-300 text-sm">
                    {selectedDisposal.disposal_number}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block text-[10px] uppercase font-semibold">
                    Disposal Date
                  </span>
                  <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                    {selectedDisposal.disposal_date}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block text-[10px] uppercase font-semibold">
                    Asset Identifier
                  </span>
                  <span className="font-bold text-slate-800 dark:text-slate-200">{selectedDisposal.asset_name}</span>
                  <span className="block text-[11px] font-mono text-slate-500 dark:text-slate-400">
                    {selectedDisposal.asset_number}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block text-[10px] uppercase font-semibold">
                    Disposal Nature
                  </span>
                  <span
                    className={`inline-block px-2 py-0.5 rounded text-[10px] font-bold border mt-0.5 ${getTypeBadgeClass(
                      selectedDisposal.disposal_type
                    )}`}
                  >
                    {selectedDisposal.disposal_type}
                  </span>
                </div>
              </div>

              {/* Financial Calculation */}
              <div className="p-3.5 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2">
                <div className="flex justify-between">
                  <span className="text-slate-600 dark:text-slate-400">Original Acquisition Cost:</span>
                  <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                    {formatINR(certValuation?.acquisitionCost ?? selectedDisposal.gross_book_value)}
                  </span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-slate-600 dark:text-slate-400">Depreciable Cost (Book Policy):</span>
                  <span className="font-mono font-medium text-indigo-700 dark:text-indigo-300 inline-flex items-center gap-1.5">
                    {certValuationLoading ? (
                      <>
                        <Loader2 className="w-3 h-3 animate-spin" />
                        <span>Loading...</span>
                      </>
                    ) : certValuation ? (
                      formatINR(certValuation.depreciableCost)
                    ) : (
                      '—'
                    )}
                  </span>
                </div>
                {certValuation && certValuation.approvedAdjustmentsTotal !== 0 && (
                  <div className="flex justify-between">
                    <span className="text-slate-600 dark:text-slate-400">Approved Financial Adjustments:</span>
                    <span className="font-mono font-medium text-slate-800 dark:text-slate-200">
                      {certValuation.approvedAdjustmentsTotal > 0 ? '+' : ''}
                      {formatINR(certValuation.approvedAdjustmentsTotal)}
                    </span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-slate-600 dark:text-slate-400">Accumulated Statutory Depreciation:</span>
                  <span className="font-mono font-medium text-amber-700 dark:text-amber-300">
                    {formatINR(selectedDisposal.accumulated_depreciation)}
                  </span>
                </div>
                <div className="flex justify-between border-t border-slate-200 dark:border-slate-800 pt-1.5 font-semibold">
                  <span className="text-slate-800 dark:text-slate-200">Net Book Value (At Disposal):</span>
                  <span className="font-mono text-slate-900 dark:text-slate-100">
                    {formatINR(selectedDisposal.net_book_value)}
                  </span>
                </div>

                {selectedDisposal.disposal_type === 'BUYBACK' && (
                  <div className="flex justify-between">
                    <span className="text-slate-600 dark:text-slate-400">System-Calculated Buyback Offer:</span>
                    <span className="font-mono font-medium text-slate-800 dark:text-slate-200">
                      {selectedDisposal.calculated_offer_price !== null &&
                      selectedDisposal.calculated_offer_price !== undefined
                        ? formatINR(selectedDisposal.calculated_offer_price)
                        : formatINR(selectedDisposal.sale_proceeds)}
                    </span>
                  </div>
                )}

                <div className="flex justify-between items-center">
                  <span className="text-slate-600 dark:text-slate-400 flex items-center gap-1.5">
                    <span>
                      {selectedDisposal.disposal_type === 'BUYBACK'
                        ? 'Final Sale Proceeds Realized:'
                        : 'Realized Sale Proceeds:'}
                    </span>
                    {selectedDisposal.disposal_type === 'BUYBACK' && selectedDisposal.price_overridden && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 text-amber-700 dark:text-amber-300 text-[10px] font-semibold">
                        Finance Override Applied
                      </span>
                    )}
                  </span>
                  <span className="font-mono font-bold text-emerald-700 dark:text-emerald-300">
                    {formatINR(selectedDisposal.sale_proceeds)}
                  </span>
                </div>
                <div className="flex justify-between border-t border-slate-200 dark:border-slate-800 pt-1.5 font-bold text-sm">
                  <span>Net Statutory P&amp;L Impact:</span>
                  <span
                    className={`font-mono ${
                      (Number(selectedDisposal.profit_loss_amount) || 0) >= 0
                        ? 'text-emerald-700 dark:text-emerald-300'
                        : 'text-rose-700 dark:text-rose-300'
                    }`}
                  >
                    {(Number(selectedDisposal.profit_loss_amount) || 0) >= 0 ? '+' : ''}
                    {formatINR(selectedDisposal.profit_loss_amount)}
                  </span>
                </div>
              </div>

              {/* Multi-Book Financial Entries Breakdown */}
              {selectedDisposal.book_entries && selectedDisposal.book_entries.length > 0 && (
                <div className="p-3.5 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2">
                  <div className="text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                    Multi-Book Disposal Accounting ({selectedDisposal.book_entries.length} book{selectedDisposal.book_entries.length === 1 ? '' : 's'})
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-[11px] border-collapse">
                      <thead className="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase text-[10px]">
                        <tr>
                          <th className="pb-1.5 pr-2">Book</th>
                          <th className="pb-1.5 px-2 text-right">Accum. Dep.</th>
                          <th className="pb-1.5 px-2 text-right">NBV</th>
                          <th className="pb-1.5 px-2 text-right">Gain / (Loss)</th>
                          <th className="pb-1.5 pl-2">Posting Ref</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800 font-mono tabular-nums">
                        {selectedDisposal.book_entries.map((be) => {
                          const pnl = Number(be.profit_loss_amount) || 0;
                          return (
                            <tr key={be.id}>
                              <td className="py-1.5 pr-2 font-sans">
                                <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300">
                                  {be.book_code || `BOOK-${be.financial_book_id}`}
                                </span>
                                {Number(be.book_is_primary) === 1 && (
                                  <span className="ml-1 px-1 py-0.5 rounded text-[9px] font-bold bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300">
                                    PRIMARY
                                  </span>
                                )}
                              </td>
                              <td className="py-1.5 px-2 text-right text-amber-700 dark:text-amber-300">
                                {formatINR(be.accumulated_depreciation)}
                              </td>
                              <td className="py-1.5 px-2 text-right text-slate-800 dark:text-slate-200 font-semibold">
                                {formatINR(be.net_book_value)}
                              </td>
                              <td
                                className={`py-1.5 px-2 text-right font-bold ${
                                  pnl >= 0
                                    ? 'text-emerald-700 dark:text-emerald-300'
                                    : 'text-rose-700 dark:text-rose-300'
                                }`}
                              >
                                {pnl >= 0 ? '+' : ''}
                                {formatINR(pnl)}
                              </td>
                              <td className="py-1.5 pl-2 text-[10px] text-slate-500 dark:text-slate-400">
                                {be.posting_reference || '—'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {selectedDisposal.disposal_type === 'BUYBACK' && selectedDisposal.price_overridden && (
                <div className="p-3 bg-amber-50/70 dark:bg-amber-950/35 rounded-xl border border-amber-200 dark:border-amber-800/70 space-y-1 text-[11px]">
                  <div className="font-bold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                    <ShieldAlert className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    <span>Buyback Offer Override Audit</span>
                  </div>
                  {canViewOverrideAudit ? (
                    <>
                      <div className="text-slate-700 dark:text-slate-300">
                        <strong>Override Reason:</strong> {selectedDisposal.override_reason || 'Recorded in audit log'}
                      </div>
                      <div className="flex flex-wrap gap-3 text-slate-600 dark:text-slate-400 font-mono">
                        {selectedDisposal.overridden_by_name && (
                          <span>By: {selectedDisposal.overridden_by_name}</span>
                        )}
                        {selectedDisposal.overridden_at && (
                          <span>At: {selectedDisposal.overridden_at.replace('T', ' ').slice(0, 19)} UTC</span>
                        )}
                      </div>
                    </>
                  ) : (
                    <div className="text-slate-600 dark:text-slate-400">
                      Override audit details are restricted to Finance and Administrator roles.
                    </div>
                  )}
                </div>
              )}

              {/* Vendor & Certificate Info */}
              <div className="p-3.5 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-800 space-y-1.5">
                {selectedDisposal.disposal_type === 'BUYBACK' && (
                  <>
                    <div className="flex justify-between">
                      <span className="text-slate-500 dark:text-slate-400">Original Acquisition Cost Basis:</span>
                      <span className="font-mono font-medium text-slate-800 dark:text-slate-200">
                        {formatINR(selectedDisposal.capitalized_cost_snapshot || selectedDisposal.gross_book_value)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500 dark:text-slate-400">Buyback Policy Rate Applied:</span>
                      <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300">
                        {selectedDisposal.buyback_rate_pct !== null && selectedDisposal.buyback_rate_pct !== undefined
                          ? `${Number(selectedDisposal.buyback_rate_pct).toFixed(1)}% of Original Acquisition Cost`
                          : 'Policy Snapshot'}
                      </span>
                    </div>
                    {selectedDisposal.asset_age_years !== null && selectedDisposal.asset_age_years !== undefined && (
                      <div className="flex justify-between">
                        <span className="text-slate-500 dark:text-slate-400">Asset Age at Retirement:</span>
                        <span className="font-mono text-slate-800 dark:text-slate-200">
                          {Number(selectedDisposal.asset_age_years).toFixed(2)} yrs ({selectedDisposal.asset_age_months || 0} mos)
                        </span>
                      </div>
                    )}
                  </>
                )}
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">
                    {selectedDisposal.disposal_type === 'BUYBACK' ? 'Purchasing Employee / Ref:' : 'Scrap Vendor / Buyer:'}
                  </span>
                  <span className="font-medium text-slate-800 dark:text-slate-200">
                    {selectedDisposal.buyer_or_vendor_name || 'N/A'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">
                    {selectedDisposal.disposal_type === 'BUYBACK' ? 'External HR / Finance Approval Ref:' : 'Invoice / Commercial Reference:'}
                  </span>
                  <span className="font-mono text-slate-800 dark:text-slate-200">
                    {selectedDisposal.invoice_reference || 'N/A'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">E-Waste / Destruction Certificate:</span>
                  <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                    {selectedDisposal.certificate_number || 'N/A'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Authorized Approver:</span>
                  <span className="font-medium text-slate-800 dark:text-slate-200">
                    {selectedDisposal.recorded_by_name || 'System Administrator'}
                  </span>
                </div>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800 shrink-0 print:hidden">
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-semibold rounded-lg hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print Certificate</span>
              </button>
              <button
                type="button"
                onClick={() => setSelectedDisposal(null)}
                className="px-4 py-2 bg-indigo-600 text-white text-xs font-bold rounded-lg hover:bg-indigo-700 cursor-pointer"
              >
                Close Certificate
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
