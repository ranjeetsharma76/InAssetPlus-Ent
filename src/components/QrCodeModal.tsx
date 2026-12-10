import React, { useState, useEffect, useMemo } from 'react';
import { Asset } from '../types/inasset.ts';
import { X, QrCode as QrIcon, Download, Copy, Check, Printer, CheckCircle2 } from 'lucide-react';
import { fetchJson } from '../lib/api.ts';
import { generateCode128SvgDataUrl } from '../lib/barcode.ts';

interface QrCodeModalProps {
  isOpen: boolean;
  onClose: () => void;
  asset: Asset | null;
}

export const QrCodeModal: React.FC<QrCodeModalProps> = ({ isOpen, onClose, asset }) => {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showPrintToast, setShowPrintToast] = useState(false);

  useEffect(() => {
    if (asset?.id) {
      fetchJson<{ qrDataUrl: string }>(`/api/assets/${asset.id}/qr`)
        .then((data) => setQrDataUrl(data.qrDataUrl))
        .catch((err) => console.error('Failed to load QR', err));
    }
  }, [asset?.id]);

  const barcodeValue = useMemo(() => {
    if (!asset) return 'INA-000001';
    return asset.asset_tag || asset.asset_number;
  }, [asset]);

  const barcodeDataUrl = useMemo(() => generateCode128SvgDataUrl(barcodeValue), [barcodeValue]);

  if (!isOpen || !asset) return null;

  const handleCopy = () => {
    navigator.clipboard.writeText(barcodeValue || asset.asset_number);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handlePrintQr = () => {
    setShowPrintToast(true);
    setTimeout(() => {
      window.print();
    }, 150);
    setTimeout(() => setShowPrintToast(false), 5000);
  };

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
      {showPrintToast && (
        <div className="fixed top-6 right-6 z-[9999] bg-slate-900 text-white px-4 py-3 rounded-xl shadow-2xl border border-emerald-500/40 flex items-center gap-3 print:hidden">
          <div className="p-1.5 bg-emerald-500/20 text-emerald-400 rounded-lg shrink-0">
            <CheckCircle2 className="w-5 h-5" />
          </div>
          <div>
            <div className="text-xs font-bold text-white">Print Action Initiated</div>
            <div className="text-[11px] text-slate-300">
              Label for <span className="font-mono font-bold text-emerald-400">{barcodeValue}</span> sent to printer.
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

      <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full p-5 sm:p-6 shadow-2xl space-y-4 text-center max-h-[92vh] overflow-y-auto border border-slate-200 dark:border-slate-800">
        <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800 print:hidden shrink-0">
          <div className="flex items-center gap-2">
            <QrIcon className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">Asset QR & Code-128 Barcode Label</h2>
          </div>
          <button onClick={onClose} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div>
          <div className="font-mono text-base font-black text-indigo-700 dark:text-indigo-300 tabular-nums">{asset.asset_number}</div>
          <p className="text-xs font-semibold text-slate-800 dark:text-slate-200 mt-0.5">{asset.name}</p>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono flex items-center justify-center gap-2 flex-wrap mt-0.5">
            <span>SN: {asset.serial_number || 'N/A'}</span>
          </div>
        </div>

        <div className="p-4 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-xl flex flex-col items-center justify-center gap-3">
          {qrDataUrl ? (
            <img src={qrDataUrl} alt={`QR Code for ${asset.asset_number}`} className="w-44 h-44 rounded-lg shadow-xs bg-white p-1 border border-slate-200" />
          ) : (
            <div className="w-44 h-44 flex items-center justify-center text-xs text-slate-400 font-mono">
              Generating QR...
            </div>
          )}

          <div className="w-full pt-2 border-t border-slate-200/80 dark:border-slate-700 flex flex-col items-center">
            <img
              src={barcodeDataUrl}
              alt={`Code-128 Barcode for ${barcodeValue}`}
              className="max-w-full h-auto rounded border border-slate-200 bg-white px-2 py-1"
            />
          </div>
        </div>

        <div className="text-[11px] text-slate-500 dark:text-slate-400">
          Scan QR or 1D Code-128 barcode to pull up asset custody, serial details, and live depreciation status.
        </div>

        <div className="flex items-center justify-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800 print:hidden flex-wrap">
          <button
            onClick={handlePrintQr}
            className="px-3 py-1.5 bg-slate-900 dark:bg-slate-700 text-white rounded-lg text-xs font-semibold hover:bg-slate-800 dark:hover:bg-slate-600 flex items-center gap-1.5 shadow-xs cursor-pointer whitespace-nowrap"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>Print Label</span>
          </button>

          {qrDataUrl && (
            <a
              href={qrDataUrl}
              download={`${asset.asset_number}_QR.png`}
              className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-xs font-semibold hover:bg-indigo-700 flex items-center gap-1.5 shadow-xs whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Save QR PNG</span>
            </a>
          )}

          <button
            onClick={handleCopy}
            className="px-3 py-1.5 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded-lg text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? 'Copied' : 'Copy Code'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
