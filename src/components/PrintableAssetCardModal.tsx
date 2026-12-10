import React, { useState, useEffect, useMemo } from 'react';
import { Asset } from '../types/inasset.ts';
import { X, Printer, CheckCircle2 } from 'lucide-react';
import { fetchJson } from '../lib/api.ts';
import { generateCode128SvgDataUrl } from '../lib/barcode.ts';
import { AssetPlusBrandLockup, TenantBrandLogo } from './ui/EnterprisePrimitives.tsx';

interface PrintableAssetCardModalProps {
  isOpen: boolean;
  onClose: () => void;
  asset: Asset | null;
}

export const PrintableAssetCardModal: React.FC<PrintableAssetCardModalProps> = ({
  isOpen,
  onClose,
  asset,
}) => {
  const [cardData, setCardData] = useState<any>(null);
  const [showPrintToast, setShowPrintToast] = useState(false);

  useEffect(() => {
    if (asset?.id) {
      fetchJson<any>(`/api/assets/${asset.id}/card`)
        .then((data) => setCardData(data))
        .catch((err) => console.error('Failed to load card data', err));
    }
  }, [asset?.id]);

  const a = cardData?.asset || asset;
  const barcodeValue = useMemo(() => {
    if (!a) return 'INA-000001';
    if (a.barcode_option === 'CUSTOMER_ASSET_NO' && a.customer_asset_number) {
      return a.customer_asset_number;
    }
    return a.asset_tag || a.asset_number;
  }, [a]);

  const barcodeSvgUrl = useMemo(() => generateCode128SvgDataUrl(barcodeValue, { height: 36, barWidth: 1.5 }), [barcodeValue]);

  if (!isOpen || !asset) return null;

  const handlePrint = () => {
    setShowPrintToast(true);
    setTimeout(() => {
      window.print();
    }, 150);
    setTimeout(() => setShowPrintToast(false), 5000);
  };

  const qrUrl = cardData?.qrDataUrl;

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4 overflow-y-auto">
      {showPrintToast && (
        <div className="fixed top-6 right-6 z-[9999] bg-slate-900 text-white px-4 py-3 rounded-xl shadow-2xl border border-emerald-500/40 flex items-center gap-3 print:hidden">
          <div className="p-1.5 bg-emerald-500/20 text-emerald-400 rounded-lg shrink-0">
            <CheckCircle2 className="w-5 h-5" />
          </div>
          <div>
            <div className="text-xs font-bold text-white">Print Action Initiated</div>
            <div className="text-[11px] text-slate-300">
              Asset Card for <span className="font-mono font-bold text-emerald-400">{asset.asset_number}</span> ({asset.name}) sent to printer.
            </div>
          </div>
          <button
            onClick={() => setShowPrintToast(false)}
            className="text-slate-400 hover:text-white text-xs font-bold ml-2 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-2xl w-full p-6 shadow-2xl space-y-4 my-8">
        <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800 print:hidden">
          <div className="flex items-center gap-2">
            <Printer className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">Printable Asset Card (A4 Formatted)</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">Dual QR & Code-128 Barcode identification label for physical audits</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={handlePrint}
              className="px-4 py-1.5 bg-indigo-600 text-white rounded-lg text-xs font-bold hover:bg-indigo-700 flex items-center gap-1.5 shadow-xs cursor-pointer whitespace-nowrap"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print Card</span>
            </button>
            <button onClick={onClose} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* PRINTABLE CARD SECTION */}
        <div className="printable-asset-card border-2 border-slate-800 rounded-xl p-7 bg-white text-slate-900 space-y-5">
          {/* Header */}
          <div className="flex items-center justify-between pb-4 border-b-2 border-slate-800">
            <div className="flex items-center gap-4">
              {a.company_logo_url ? (
                <TenantBrandLogo
                  src={a.company_logo_url}
                  alt={a.company_name || 'Entity Logo'}
                  surface="light"
                  imgClassName="h-9 w-auto object-contain"
                />
              ) : (
                <AssetPlusBrandLockup
                  layout="horizontal"
                  surface="light"
                  size="md"
                  editionLabel="Enterprise"
                />
              )}
              <div className="h-9 w-px bg-slate-300" />
              <div>
                <h1 className="text-lg font-black tracking-tight uppercase">AssetPlus Identification Card</h1>
                <p className="text-xs font-bold text-slate-600 uppercase tracking-wider">
                  {a.company_name || 'Enterprise Asset Management'}
                </p>
              </div>
            </div>

            <div className="text-right">
              <span className="text-[10px] uppercase font-bold text-slate-400 block">Registration Code</span>
              <span className="font-mono text-base font-black text-slate-900 tabular-nums">{a.asset_number}</span>
              {a.asset_tag && <div className="text-[11px] font-mono text-slate-600">Tag: {a.asset_tag}</div>}
              {a.customer_asset_number && (
                <div className="text-[11px] font-mono text-slate-600">Cust Ref: {a.customer_asset_number}</div>
              )}
            </div>
          </div>

          {/* QR Code, Code-128 Barcode & Primary Identity */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 bg-slate-50 border border-slate-300 rounded-xl">
            <div className="flex items-center gap-4">
              {qrUrl ? (
                <img src={qrUrl} alt="QR Code" className="w-24 h-24 rounded-lg border border-slate-300 p-1 bg-white shrink-0" />
              ) : (
                <div className="w-24 h-24 bg-slate-200 rounded-lg flex items-center justify-center text-[10px] font-mono shrink-0">
                  QR Loading
                </div>
              )}

              <div className="space-y-1">
                <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-slate-200 text-slate-800">
                  {a.parent_category_name ? `${a.parent_category_name} › ${a.category_name}` : a.category_name} • {a.ownership_type || 'OWNED'}
                </span>
                <h2 className="text-base font-extrabold text-slate-900">{a.name}</h2>
                <p className="text-xs text-slate-600">
                  {a.manufacturer} {a.model} {a.serial_number && `• SN: ${a.serial_number}`}
                </p>
                <div className="text-[11px] font-mono text-slate-600 flex items-center gap-2 flex-wrap">
                  <span>Status: {a.working_status || 'WORKING'}</span>
                  {a.hostname && <span className="text-indigo-700">• Host: {a.hostname}</span>}
                  {Number(a.quantity || 1) > 1 && <span>• Qty: {a.quantity}</span>}
                </div>
              </div>
            </div>

            <div className="bg-white border border-slate-300 rounded-lg p-2 flex flex-col items-center shrink-0">
              <img src={barcodeSvgUrl} alt={`Barcode ${barcodeValue}`} className="h-12 w-auto" />
            </div>
          </div>

          {/* Detailed Property Grid */}
          <div className="grid grid-cols-2 gap-4 text-xs">
            <div className="space-y-1 p-3 border border-slate-200 rounded-lg">
              <span className="text-[10px] uppercase font-bold text-slate-400 block">Assigned Custodian</span>
              <div className="font-bold text-slate-900 text-sm">{a.assigned_employee_name || 'Unassigned (Central Stock)'}</div>
              <div className="text-slate-500">{a.department_name || 'General Operations'}</div>
            </div>

            <div className="space-y-1 p-3 border border-slate-200 rounded-lg">
              <span className="text-[10px] uppercase font-bold text-slate-400 block">Commissioning Site</span>
              <div className="font-bold text-slate-900 text-sm">{a.site_name}</div>
              <div className="text-slate-500">{a.current_location_text || 'Standard Premises'}</div>
            </div>

            <div className="space-y-1 p-3 border border-slate-200 rounded-lg">
              <span className="text-[10px] uppercase font-bold text-slate-400 block">Acquisition & Commercial Reference</span>
              <div className="font-bold font-mono text-slate-900 tabular-nums">
                {new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(Number(a.acquisition_cost) || 0)}
              </div>
              <div className="text-slate-500 font-mono tabular-nums">
                Put to Use: {a.in_service_date || a.acquisition_date || 'N/A'} • PO: {a.purchase_order_number || 'N/A'}
              </div>
              {a.invoice_number && (
                <div className="text-slate-500 font-mono">Bill: {a.invoice_number}</div>
              )}
            </div>

            <div className="space-y-1 p-3 border border-slate-200 rounded-lg">
              <span className="text-[10px] uppercase font-bold text-slate-400 block">Warranty & Support Coverage</span>
              <div className="font-bold text-slate-900">
                {a.warranty_end_date ? `Warranty through ${a.warranty_end_date}` : 'Standard Policy'}
              </div>
              <div className="text-slate-500 font-mono">
                Book: {a.book_method || 'SLM'} {a.amc_end_date ? `• AMC: ${a.amc_end_date}` : ''}
              </div>
            </div>
          </div>

          {/* Verification Sign-Off Blocks */}
          <div className="pt-4 border-t-2 border-dashed border-slate-300 grid grid-cols-3 gap-4 text-[11px] text-slate-500">
            <div>
              <span className="block mb-6 font-semibold">Physical Tag Affixed By:</span>
              <div className="border-b border-slate-400"></div>
              <span className="text-[9px] text-slate-400 block mt-1">Signature / Date</span>
            </div>

            <div>
              <span className="block mb-6 font-semibold">Custodian Acknowledgment:</span>
              <div className="border-b border-slate-400"></div>
              <span className="text-[9px] text-slate-400 block mt-1">Custodian Signature</span>
            </div>

            <div>
              <span className="block mb-6 font-semibold">Asset Officer Sign-off:</span>
              <div className="border-b border-slate-400"></div>
              <span className="text-[9px] text-slate-400 block mt-1">Verification Stamp</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
