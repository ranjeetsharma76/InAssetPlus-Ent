import React from 'react';
import { AlertTriangle, Lock, Shield, X } from 'lucide-react';

export type MasterEntityType = 'company' | 'employee' | 'site' | 'category' | 'vendor';
export type CompanyDeleteStepUpMethod = 'TOTP' | 'PASSWORD' | 'ENTITY_CODE';

export interface DeleteTargetItem {
  type: MasterEntityType;
  id: number;
  name: string;
  code?: string;
  subtitle?: string;
}

interface MasterDeleteModalProps {
  deleteTarget: DeleteTargetItem | null;
  itemDependencies: any;
  isLoadingDependencies: boolean;
  deleteMode: 'soft' | 'force';
  isExecutingDelete: boolean;
  onChangeDeleteMode: (mode: 'soft' | 'force') => void;
  stepUpMethod?: CompanyDeleteStepUpMethod;
  stepUpValue?: string;
  onChangeStepUpValue?: (val: string) => void;
  deleteError?: string | null;
  onClose: () => void;
  onExecuteDelete: () => void;
}

export const MasterDeleteModal: React.FC<MasterDeleteModalProps> = ({
  deleteTarget,
  itemDependencies,
  isLoadingDependencies,
  deleteMode,
  isExecutingDelete,
  onChangeDeleteMode,
  stepUpMethod = 'TOTP',
  stepUpValue = '',
  onChangeStepUpValue,
  deleteError = null,
  onClose,
  onExecuteDelete,
}) => {
  if (!deleteTarget) return null;
  const requiresCompanyStepUp = deleteTarget.type === 'company';
  const stepUpReady = !requiresCompanyStepUp || Boolean(stepUpValue.trim());

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-4 text-xs border border-slate-200 dark:border-slate-800">
        {/* Modal Header */}
        <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <div className="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/45 text-rose-600 dark:text-rose-400">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                {deleteTarget.type === 'company' && `Remove Legal Entity: ${deleteTarget.name}`}
                {deleteTarget.type === 'employee' && `Remove Employee: ${deleteTarget.name}`}
                {deleteTarget.type === 'site' && `Remove Site: ${deleteTarget.name}`}
                {deleteTarget.type === 'category' && `Remove Category: ${deleteTarget.name}`}
                {deleteTarget.type === 'vendor' && `Remove Vendor: ${deleteTarget.name}`}
              </h2>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                {deleteTarget.code ? `Code: ${deleteTarget.code}` : `ID: ${deleteTarget.id}`}
                {deleteTarget.subtitle ? ` • ${deleteTarget.subtitle}` : ''}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-1 rounded-lg cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Dependency Audit Summary */}
        {isLoadingDependencies ? (
          <div className="py-8 text-center text-slate-500 dark:text-slate-400 space-y-2">
            <div className="w-6 h-6 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin mx-auto" />
            <div className="text-xs">Checking enterprise ledger, asset registers, and audit dependencies...</div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 text-center">
              {deleteTarget.type === 'company' && (
                <>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.assets ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Assets</div>
                  </div>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.employees ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Employees</div>
                  </div>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.sites ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Sites</div>
                  </div>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.departments ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Depts</div>
                  </div>
                </>
              )}

              {deleteTarget.type === 'employee' && (
                <>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.assets ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Assigned Assets</div>
                  </div>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.custody_events ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Custody Logs</div>
                  </div>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.users ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Login Users</div>
                  </div>
                </>
              )}

              {deleteTarget.type === 'site' && (
                <>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.assets ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Located Assets</div>
                  </div>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.employees ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Assigned Staff</div>
                  </div>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.movements ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Movements</div>
                  </div>
                </>
              )}

              {deleteTarget.type === 'category' && (
                <>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.assets ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Tagged Assets</div>
                  </div>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.classes ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Sub-Classes</div>
                  </div>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.catalog ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Catalog Specs</div>
                  </div>
                </>
              )}

              {deleteTarget.type === 'vendor' && (
                <>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.assets ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Total Assets</div>
                  </div>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.acquisition_assets ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">Procurements</div>
                  </div>
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl">
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">{itemDependencies?.amc_assets ?? 0}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">AMC Contracts</div>
                  </div>
                </>
              )}
            </div>

            {itemDependencies?.assets > 0 || itemDependencies?.custody_events > 0 ? (
              <div className="space-y-3">
                <div className="p-3 bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-800/70 text-amber-900 dark:text-amber-200 rounded-xl text-xs space-y-1.5">
                  <div className="font-bold flex items-center gap-1.5 text-amber-800 dark:text-amber-300">
                    <Shield className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                    <span>Corporate Asset & Audit Protection</span>
                  </div>
                  <p className="leading-relaxed text-[11px] text-amber-800 dark:text-amber-300">
                    This record is linked to operational assets or historical custody records. Under corporate audit
                    standards, permanently deleting it would break asset trails and audit continuity.
                  </p>
                </div>

                <div className="space-y-2">
                  <label className="text-xs font-semibold text-slate-700 dark:text-slate-300 block">Choose Removal Mode:</label>

                  <label
                    className={`p-3 rounded-xl border flex items-start gap-3 cursor-pointer transition ${
                      deleteMode === 'soft'
                        ? 'bg-indigo-50/50 dark:bg-indigo-950/40 border-indigo-400'
                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    <input
                      type="radio"
                      name="deleteMode"
                      value="soft"
                      checked={deleteMode === 'soft'}
                      onChange={() => onChangeDeleteMode('soft')}
                      className="mt-0.5 text-indigo-600 dark:text-indigo-400 cursor-pointer"
                    />
                    <div className="min-w-0">
                      <div className="font-bold text-slate-900 dark:text-slate-100 text-xs">
                        Deactivate & Archive Record (Recommended)
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 leading-normal mt-0.5">
                        Hides the record from active drop-downs and registers, preventing new allocations while
                        preserving all historical assets and statutory audit trails.
                      </div>
                    </div>
                  </label>

                  <label
                    className={`p-3 rounded-xl border flex items-start gap-3 cursor-pointer transition ${
                      deleteMode === 'force'
                        ? 'bg-rose-50/50 dark:bg-rose-950/35 border-rose-400'
                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    <input
                      type="radio"
                      name="deleteMode"
                      value="force"
                      checked={deleteMode === 'force'}
                      onChange={() => onChangeDeleteMode('force')}
                      className="mt-0.5 text-rose-600 dark:text-rose-400 cursor-pointer"
                    />
                    <div className="min-w-0">
                      <div className="font-bold text-rose-900 dark:text-rose-200 text-xs">
                        Force Permanent Purge (Test / Accidental Records Only)
                      </div>
                      <div className="text-[11px] text-rose-700 dark:text-rose-300 leading-normal mt-0.5">
                        Permanently deletes the master record and safely unlinks active references. Use only for accidental entries or obsolete test data.
                      </div>
                    </div>
                  </label>
                </div>
              </div>
            ) : (
              <div className="p-3 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl text-xs space-y-1">
                <div className="font-bold text-slate-800 dark:text-slate-200">Ready for Permanent Removal</div>
                <p className="text-slate-600 dark:text-slate-400 text-[11px]">
                  This record has <strong>0 active asset linkages</strong>. It can be safely deleted or archived without affecting historical registers.
                </p>
              </div>
            )}

            {requiresCompanyStepUp && (
              <div className="p-3 bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-xl space-y-2">
                <div className="flex items-center gap-1.5 font-bold text-slate-900 dark:text-slate-100 text-xs">
                  <Lock className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" />
                  <span>
                    {stepUpMethod === 'TOTP'
                      ? 'Step-Up Two-Step Verification (2FA)'
                      : stepUpMethod === 'PASSWORD'
                      ? 'Step-Up Password Verification'
                      : 'Legal Entity Confirmation Code'}
                  </span>
                </div>
                <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-snug">
                  {stepUpMethod === 'TOTP'
                    ? 'Enter your current 6-digit authenticator code (or single-use recovery code) to authorize removing this legal entity.'
                    : stepUpMethod === 'PASSWORD'
                    ? 'Re-enter your account password to authorize removing this legal entity.'
                    : `Type the entity code (${deleteTarget.code || deleteTarget.name}) to confirm removal.`}
                </p>
                <input
                  type={stepUpMethod === 'PASSWORD' ? 'password' : 'text'}
                  value={stepUpValue}
                  onChange={(e) => onChangeStepUpValue?.(e.target.value)}
                  autoComplete={
                    stepUpMethod === 'TOTP'
                      ? 'one-time-code'
                      : stepUpMethod === 'PASSWORD'
                      ? 'current-password'
                      : 'off'
                  }
                  placeholder={
                    stepUpMethod === 'TOTP'
                      ? '000000 or recovery code'
                      : stepUpMethod === 'PASSWORD'
                      ? 'Current password'
                      : deleteTarget.code || 'Entity code'
                  }
                  className={`ap-input w-full px-3 py-2 rounded-lg text-xs ${
                    stepUpMethod === 'TOTP' ? 'font-mono tracking-widest' : ''
                  }`}
                />
              </div>
            )}

            {deleteError && (
              <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs font-medium">
                {deleteError}
              </div>
            )}
          </div>
        )}

        {/* Modal Actions */}
        <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 font-medium cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isLoadingDependencies || isExecutingDelete || !stepUpReady}
            onClick={onExecuteDelete}
            className={`px-4 py-2 text-white font-bold rounded-lg cursor-pointer flex items-center gap-1.5 shadow-xs disabled:opacity-50 disabled:cursor-not-allowed ${
              deleteMode === 'force' ? 'bg-rose-600 hover:bg-rose-700' : 'bg-amber-600 hover:bg-amber-700'
            }`}
          >
            {isExecutingDelete ? (
              <>
                <div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                <span>Processing...</span>
              </>
            ) : (
              <span>
                {deleteMode === 'force' ? 'Confirm Permanent Delete' : 'Deactivate & Archive Record'}
              </span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
