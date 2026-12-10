import React, { useEffect, useRef, useState } from 'react';
import { Camera, CheckCircle2, X } from 'lucide-react';

interface CameraBarcodeScannerModalProps {
  isOpen: boolean;
  title?: string;
  onDetected: (value: string) => void;
  onClose: () => void;
}

export const CameraBarcodeScannerModal: React.FC<CameraBarcodeScannerModalProps> = ({
  isOpen,
  title = 'Scan Barcode / QR Label',
  onDetected,
  onClose,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastScanned, setLastScanned] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let stopped = false;
    let stream: MediaStream | null = null;
    let timerId: number | null = null;

    const start = async () => {
      try {
        setErrorMsg(null);
        setLastScanned(null);
        if (!navigator.mediaDevices?.getUserMedia) {
          setErrorMsg(
            'Camera access is unavailable in this browser context. You can still scan directly into the input using a USB or Bluetooth barcode scanner.'
          );
          return;
        }
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
        });
        if (stopped) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => undefined);
        }

        const BarcodeDetectorCtor = (window as any).BarcodeDetector;
        if (!BarcodeDetectorCtor) {
          setErrorMsg(
            'Live camera stream started, but this browser does not support BarcodeDetector. Use Chrome/Edge or a USB/Bluetooth barcode scanner.'
          );
          return;
        }

        const detector = new BarcodeDetectorCtor({
          formats: ['qr_code', 'code_128', 'code_39', 'ean_13', 'upc_a', 'itf'],
        });

        const tick = async () => {
          if (stopped || !videoRef.current || videoRef.current.readyState < 2) {
            if (!stopped) timerId = window.setTimeout(tick, 350);
            return;
          }
          try {
            const codes = await detector.detect(videoRef.current);
            const raw = codes?.[0]?.rawValue ? String(codes[0].rawValue).trim() : '';
            if (raw) {
              setLastScanned(raw);
              stopped = true;
              onDetected(raw);
              return;
            }
          } catch {
            // ignore transient decode frame error
          }
          if (!stopped) timerId = window.setTimeout(tick, 350);
        };
        timerId = window.setTimeout(tick, 350);
      } catch (err: any) {
        setErrorMsg(err?.message || 'Unable to access camera. Check browser camera permission.');
      }
    };

    start();
    return () => {
      stopped = true;
      if (timerId !== null) window.clearTimeout(timerId);
      if (stream) stream.getTracks().forEach((t) => t.stop());
    };
  }, [isOpen, onDetected]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[70] bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="w-full max-w-md ap-surface border rounded-xl shadow-2xl overflow-hidden">
        <div className="px-4 py-3 border-b ap-divider flex items-center justify-between bg-slate-900 text-white">
          <div className="flex items-center gap-2">
            <Camera className="w-4 h-4 text-indigo-300" />
            <span className="text-xs font-bold">{title}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-white/10 text-slate-300 hover:text-white cursor-pointer"
            aria-label="Close scanner"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3">
          <div className="relative rounded-lg overflow-hidden bg-slate-950 border border-slate-700 aspect-video flex items-center justify-center">
            <video ref={videoRef} className="w-full h-full object-cover" muted playsInline />
            <div className="pointer-events-none absolute inset-6 border-2 border-indigo-400/70 rounded-lg" />
          </div>

          {lastScanned && (
            <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2 font-mono">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>Detected: {lastScanned}</span>
            </div>
          )}

          {errorMsg ? (
            <p className="text-[11px] text-amber-700 dark:text-amber-300 leading-snug">{errorMsg}</p>
          ) : (
            <p className="text-[11px] ap-text-muted leading-snug">
              Hold the physical asset barcode or QR sticker inside the frame. Capture happens automatically.
            </p>
          )}
        </div>
      </div>
    </div>
  );
};
