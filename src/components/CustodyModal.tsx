import React, { useState, useRef } from 'react';
import { Asset, Employee } from '../types/inasset.ts';
import { X, ArrowRightLeft, CheckCircle2, AlertTriangle } from 'lucide-react';
import { fetchJson, createIdempotencyKey } from '../lib/api.ts';

interface CustodyModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  asset: Asset | null;
  employees: Employee[];
}

export const CustodyModal: React.FC<CustodyModalProps> = ({
  isOpen,
  onClose,
  onSuccess,
  asset,
  employees,
}) => {
  const isAssigned = !!asset?.assigned_employee_id;
  const [eventType, setEventType] = useState<'ISSUE' | 'TRANSFER' | 'RETURN'>('TRANSFER');
  const [toEmployeeId, setToEmployeeId] = useState<string>('');
  const [effectiveAt, setEffectiveAt] = useState<string>(new Date().toISOString().split('T')[0]);
  const [returnCondition, setReturnCondition] = useState<'EXCELLENT' | 'GOOD' | 'FAIR' | 'POOR' | 'DAMAGED'>('GOOD');
  const [notes, setNotes] = useState('');
  const [acknowledged, setAcknowledged] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const custodyIdempotencyKeyRef = useRef<string | null>(null);

  // Sync eventType and reset form with asset initial assignment
  React.useEffect(() => {
    if (asset) {
      setEventType(asset.assigned_employee_id ? 'TRANSFER' : 'ISSUE');
      setToEmployeeId('');
      setNotes('');
      setError(null);
      setEffectiveAt(new Date().toISOString().split('T')[0]);
    }
  }, [asset]);

  if (!isOpen || !asset) return null;

  // Filter employees belonging to the same company (FR-C-008)
  const availableEmployees = employees.filter((e) => {
    const isSameCompany = Number(e.company_id) === Number(asset.company_id);
    const isNotCurrent = Number(e.id) !== Number(asset.assigned_employee_id);
    return isSameCompany && isNotCurrent;
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if ((eventType === 'ISSUE' || eventType === 'TRANSFER') && !toEmployeeId) {
      setError('Please select the receiving custodian');
      return;
    }

    try {
      setLoading(true);
      if (!custodyIdempotencyKeyRef.current) {
        custodyIdempotencyKeyRef.current = createIdempotencyKey();
      }
      await fetchJson(`/api/assets/${asset.id}/custody`, {
        method: 'POST',
        idempotencyKey: custodyIdempotencyKeyRef.current,
        body: JSON.stringify({
          event_type: eventType,
          to_employee_id: toEmployeeId ? Number(toEmployeeId) : null,
          effective_at: effectiveAt,
          return_condition: eventType === 'RETURN' ? returnCondition : null,
          notes,
          acknowledged,
        }),
      });

      custodyIdempotencyKeyRef.current = null;
      onSuccess();
      onClose();
    } catch (err: any) {
      if (err?.status === 409) {
        custodyIdempotencyKeyRef.current = null;
      }
      setError(err.message || 'Custody action failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-3 sm:p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-lg w-full shadow-2xl flex flex-col max-h-[92vh] overflow-hidden text-xs">
        {/* Modal Header */}
        <div className="flex items-center justify-between p-4 sm:p-5 border-b border-slate-200 dark:border-slate-800 shrink-0">
          <div>
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">Custody & Assignment Lifecycle</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 font-mono">
              {asset.asset_number} • {asset.name}
            </p>
          </div>
          <button onClick={onClose} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        {error && (
          <div className="m-4 mb-0 p-3 bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 rounded-lg text-xs shrink-0">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="flex flex-col flex-1 overflow-hidden min-h-0">
          {/* Scrollable Form Body */}
          <div className="p-4 sm:p-6 overflow-y-auto space-y-4 flex-1">

        {/* Current Custodian Status Banner */}
        <div className="p-3 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-lg flex items-center justify-between">
          <div>
            <span className="text-[10px] uppercase font-bold text-slate-400">Current Status</span>
            <div className="font-bold text-slate-800 dark:text-slate-200">{asset.status}</div>
          </div>
          <div className="text-right">
            <span className="text-[10px] uppercase font-bold text-slate-400">Current Custodian</span>
            <div className="font-bold text-indigo-600 dark:text-indigo-400">
              {asset.assigned_employee_name || 'Unassigned (In Inventory)'}
            </div>
          </div>
        </div>

        {/* Workflow Action Selector */}
        <div>
          <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Select Custody Action</label>
          <div className="grid grid-cols-3 gap-2">
            {!isAssigned ? (
              <button
                type="button"
                onClick={() => setEventType('ISSUE')}
                className={`py-2 px-3 rounded-lg border font-bold text-center cursor-pointer ${
                  eventType === 'ISSUE'
                    ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-500 text-emerald-700 dark:text-emerald-300 ring-1 ring-emerald-500'
                    : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                }`}
              >
                Issue to Employee
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setEventType('TRANSFER')}
                  className={`py-2 px-3 rounded-lg border font-bold text-center cursor-pointer ${
                    eventType === 'TRANSFER'
                      ? 'bg-blue-50 dark:bg-blue-950/45 border-blue-500 text-blue-700 dark:text-blue-300 ring-1 ring-blue-500'
                      : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  Transfer Custody
                </button>
                <button
                  type="button"
                  onClick={() => setEventType('RETURN')}
                  className={`py-2 px-3 rounded-lg border font-bold text-center cursor-pointer ${
                    eventType === 'RETURN'
                      ? 'bg-amber-50 dark:bg-amber-950/45 border-amber-500 text-amber-700 dark:text-amber-300 ring-1 ring-amber-500'
                      : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  Return to Stock
                </button>
              </>
            )}
          </div>
        </div>

        <div className="space-y-4">
          {/* Target Custodian (for Issue or Transfer) */}
          {(eventType === 'ISSUE' || eventType === 'TRANSFER') && (
            <div>
              <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                Receiving Custodian (Same Company) *
              </label>
              <select
                value={toEmployeeId}
                onChange={(e) => setToEmployeeId(e.target.value)}
                className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                required
              >
                <option value="">Select receiving employee...</option>
                {availableEmployees.map((emp) => (
                  <option key={emp.id} value={emp.id}>
                    {emp.display_name} ({emp.employee_number})
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Condition on Return (FR-C-006: Mandatory on return) */}
          {eventType === 'RETURN' && (
            <div>
              <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                Asset Physical Condition on Return *
              </label>
              <select
                value={returnCondition}
                onChange={(e) => setReturnCondition(e.target.value as any)}
                className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-bold"
                required
              >
                <option value="EXCELLENT">EXCELLENT — Flawless working order</option>
                <option value="GOOD">GOOD — Normal wear & tear</option>
                <option value="FAIR">FAIR — Minor cosmetic damage</option>
                <option value="NEEDS_REPAIR">NEEDS_REPAIR — Functional defect detected</option>
                <option value="DAMAGED">DAMAGED — Severe physical damage</option>
              </select>
            </div>
          )}

          {/* Effective Date */}
          <div>
            <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Effective Date *</label>
            <input
              type="date"
              value={effectiveAt}
              onChange={(e) => setEffectiveAt(e.target.value)}
              className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono"
              required
            />
          </div>

          {/* Custody Notes */}
          <div>
            <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Handover Notes & Remarks</label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Issued with power adapter, USB-C hub, and laptop bag"
              className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg h-16"
            />
          </div>

          {/* Employee Receipt Acknowledgment (FR-C-012) */}
          {(eventType === 'ISSUE' || eventType === 'TRANSFER') && (
            <div className="flex items-center gap-2 p-2 bg-slate-50 dark:bg-slate-800/60 rounded-lg border border-slate-200 dark:border-slate-800">
              <input
                type="checkbox"
                id="ackCheck"
                checked={acknowledged}
                onChange={(e) => setAcknowledged(e.target.checked)}
                className="rounded text-indigo-600 dark:text-indigo-400 focus:ring-indigo-500"
              />
              <label htmlFor="ackCheck" className="text-slate-700 dark:text-slate-300 font-medium cursor-pointer">
                Mark receipt acknowledged by employee (FR-C-012)
              </label>
            </div>
          )}
          </div>
          </div>

          {/* Form Actions (Pinned to bottom of modal) */}
          <div className="flex items-center justify-end gap-3 p-3.5 sm:p-4 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 font-medium cursor-pointer transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading}
              className="px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 font-bold cursor-pointer transition shadow-xs"
            >
              {loading ? 'Processing...' : `Confirm ${eventType}`}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
