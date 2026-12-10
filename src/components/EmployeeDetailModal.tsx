import React, { useState, useEffect } from 'react';
import { Employee, Asset, User } from '../types/inasset.ts';
import { fetchJson, downloadAuthenticatedFile } from '../lib/api.ts';
import { appConfirm, appToast } from './ui/FeedbackProvider.tsx';
import {
  X,
  UserCheck,
  Briefcase,
  Building2,
  MapPin,
  Mail,
  Phone,
  Calendar,
  Boxes,
  ShieldCheck,
  ArrowRightLeft,
  RotateCcw,
  Download,
  Search,
  CheckCircle2,
  Clock,
  ChevronRight,
} from 'lucide-react';

interface EmployeeDetailModalProps {
  isOpen: boolean;
  onClose: () => void;
  employee: Employee | null;
  currentUser: User | null;
  asOfDate: string;
  onSelectAsset?: (assetId: number) => void;
  onOpenCustodyModal?: (asset: Asset) => void;
  onRefresh?: () => void;
}

export const EmployeeDetailModal: React.FC<EmployeeDetailModalProps> = ({
  isOpen,
  onClose,
  employee,
  currentUser,
  asOfDate,
  onSelectAsset,
  onOpenCustodyModal,
  onRefresh,
}) => {
  const [loading, setLoading] = useState(false);
  const [profile, setProfile] = useState<any>(null);
  const [allocatedAssets, setAllocatedAssets] = useState<Asset[]>([]);
  const [summary, setSummary] = useState<any>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  // Load employee allocated assets whenever employee changes
  useEffect(() => {
    if (!isOpen || !employee) return;

    let isMounted = true;
    setLoading(true);
    setActionSuccess(null);

    fetchJson<{ employee: any; assets: Asset[]; summary: any }>(
      `/api/employees/${employee.id}/allocated-assets?as_of_date=${asOfDate}`
    )
      .then((res) => {
        if (!isMounted) return;
        setProfile(res.employee);
        setAllocatedAssets(res.assets || []);
        setSummary(res.summary);
      })
      .catch((err) => {
        if (!isMounted) return;
        console.error('Failed to load employee details and assets', err);
        setAllocatedAssets([]);
        setSummary(null);
      })
      .finally(() => {
        if (isMounted) setLoading(false);
      });

    return () => {
      isMounted = false;
    };
  }, [isOpen, employee, asOfDate]);

  if (!isOpen || !employee) return null;

  const formatINR = (val: number | string | undefined) => {
    const num = Number(val) || 0;
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0,
    }).format(num);
  };

  // 1-Click Return Asset to Inventory Stock
  const handleReturnToStock = async (asset: Asset) => {
    const confirmed = await appConfirm({
      title: 'Return Asset to Stock',
      message: `Return ${asset.asset_tag} (${asset.name}) to inventory stock?`,
      confirmLabel: 'Return to Stock',
      variant: 'primary',
    });
    if (!confirmed) return;
    try {
      await fetchJson(`/api/assets/${asset.id}/custody`, {
        method: 'POST',
        body: JSON.stringify({
          event_type: 'RETURN',
          return_condition: asset.condition_code || 'GOOD',
          effective_at: new Date().toISOString().split('T')[0],
          notes: `Returned to stock from custodian ${employee.display_name}`,
        }),
      });
      setActionSuccess(`Asset ${asset.asset_tag} successfully returned to stock.`);
      // Reload assets
      const res = await fetchJson<{ employee: any; assets: Asset[]; summary: any }>(
        `/api/employees/${employee.id}/allocated-assets?as_of_date=${asOfDate}`
      );
      setAllocatedAssets(res.assets || []);
      setSummary(res.summary);
      if (onRefresh) onRefresh();
    } catch (err: any) {
      appToast.error(`Return failed: ${err.message}`);
    }
  };

  const filteredAssets = allocatedAssets.filter((a) => {
    if (!searchTerm.trim()) return true;
    const q = searchTerm.toLowerCase();
    return (
      a.name.toLowerCase().includes(q) ||
      a.asset_number.toLowerCase().includes(q) ||
      (a.asset_tag && a.asset_tag.toLowerCase().includes(q)) ||
      (a.category_name && a.category_name.toLowerCase().includes(q)) ||
      (a.serial_number && a.serial_number.toLowerCase().includes(q))
    );
  });

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 w-full max-w-4xl rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden flex flex-col max-h-[90vh] animate-in fade-in zoom-in-95 duration-150">
        {/* Header with profile banner */}
        <div className="bg-gradient-to-r from-slate-900 via-slate-800 to-indigo-950 p-6 text-white relative">
          <button
            onClick={onClose}
            className="absolute top-5 right-5 text-slate-400 hover:text-white p-1 rounded-lg hover:bg-white/10 transition"
          >
            <X className="w-5 h-5" />
          </button>

          <div className="flex items-start gap-4">
            <div className="w-16 h-16 rounded-2xl bg-indigo-600 text-white flex items-center justify-center font-bold text-2xl shadow-lg border border-indigo-400/30 shrink-0">
              {employee.first_name?.[0] || 'E'}
              {employee.last_name?.[0] || ''}
            </div>

            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-3 flex-wrap">
                <h2 className="text-xl font-bold text-white tracking-tight truncate">
                  {employee.first_name} {employee.last_name || ''}
                </h2>
                <span className="font-mono text-xs px-2.5 py-0.5 rounded-md bg-white/10 text-indigo-200 border border-white/10">
                  {employee.employee_number}
                </span>
                <span
                  className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ${
                    employee.employment_status === 'ACTIVE'
                      ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                      : 'bg-slate-500/20 text-slate-300 border border-slate-500/30'
                  }`}
                >
                  {employee.employment_status}
                </span>
              </div>

              {/* Distinct Job Title */}
              <div className="flex items-center gap-2 mt-1.5 text-indigo-200 text-sm font-medium">
                <Briefcase className="w-4 h-4 text-indigo-400" />
                <span className="text-white font-semibold">
                  {employee.job_title || 'Designated Employee'}
                </span>
                {employee.display_name && employee.display_name !== `${employee.first_name} ${employee.last_name || ''}`.trim() && (
                  <span className="text-xs text-slate-400">({employee.display_name})</span>
                )}
              </div>

              {/* Department & Site */}
              <div className="flex items-center gap-4 mt-2.5 text-xs text-slate-300 flex-wrap">
                <div className="flex items-center gap-1.5">
                  <Building2 className="w-3.5 h-3.5 text-slate-400" />
                  <span>{employee.department_name || profile?.department_name || 'General Department'}</span>
                </div>
                <span className="text-slate-600 dark:text-slate-400">•</span>
                <div className="flex items-center gap-1.5">
                  <MapPin className="w-3.5 h-3.5 text-slate-400" />
                  <span>{employee.site_name || profile?.site_name || 'Primary Campus'}</span>
                </div>
                {employee.email && (
                  <>
                    <span className="text-slate-600 dark:text-slate-400">•</span>
                    <div className="flex items-center gap-1.5">
                      <Mail className="w-3.5 h-3.5 text-slate-400" />
                      <a href={`mailto:${employee.email}`} className="hover:underline text-indigo-300">
                        {employee.email}
                      </a>
                    </div>
                  </>
                )}
                {employee.phone && (
                  <>
                    <span className="text-slate-600 dark:text-slate-400">•</span>
                    <div className="flex items-center gap-1.5">
                      <Phone className="w-3.5 h-3.5 text-slate-400" />
                      <span>{employee.phone}</span>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Quick Custody Stats Bar */}
        <div className="grid grid-cols-3 divide-x divide-slate-200 dark:divide-slate-800 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800">
          <div className="p-4 text-center">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-0.5">
              Assigned Assets
            </div>
            <div className="text-2xl font-extrabold text-slate-900 dark:text-slate-100 font-mono">
              {summary?.totalAssetsCount ?? allocatedAssets.length}
            </div>
          </div>
          <div className="p-4 text-center">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-0.5">
              Original Capital Spend
            </div>
            <div className="text-lg font-bold text-slate-900 dark:text-slate-100 font-mono">
              {formatINR(summary?.totalOriginalCost ?? 0)}
            </div>
          </div>
          <div className="p-4 text-center">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-0.5">
              Current Net Book Value
            </div>
            <div className="text-lg font-bold text-indigo-600 dark:text-indigo-400 font-mono">
              {formatINR(summary?.totalNetBookValue ?? 0)}
            </div>
          </div>
        </div>

        {/* Action success alert */}
        {actionSuccess && (
          <div className="mx-6 mt-4 p-3 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/70 text-emerald-800 dark:text-emerald-300 rounded-lg text-xs flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>{actionSuccess}</span>
          </div>
        )}

        {/* Allocated Assets Section */}
        <div className="p-6 flex-1 overflow-y-auto space-y-4">
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <Boxes className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                <span>Currently Allocated Assets ({allocatedAssets.length})</span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Equipment assigned to this custodian requiring return or transfer upon clearance.
              </p>
            </div>

            <div className="flex items-center gap-2">
              {/* Search */}
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
                <input
                  type="text"
                  placeholder="Filter allocated assets..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="pl-8 pr-3 py-1.5 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-indigo-500 w-48 shadow-2xs"
                />
              </div>

              {/* Clearance Sheet Download (CSV) */}
              <button
                type="button"
                onClick={() =>
                  downloadAuthenticatedFile(
                    `/api/employees/${employee.id}/clearance-sheet/export.csv`,
                    `Clearance_${employee.employee_number}.csv`
                  ).catch((err) => appToast.error(err?.message || 'Clearance export failed'))
                }
                className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold transition shadow-xs cursor-pointer"
                title="Download verified clearance sign-off sheet in UTF-8 CSV"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Clearance Sheet (CSV)</span>
              </button>
            </div>
          </div>

          {loading ? (
            <div className="py-12 flex items-center justify-center text-slate-400 text-xs">
              <Clock className="w-4 h-4 animate-spin mr-2 text-indigo-600 dark:text-indigo-400" />
              Loading allocated inventory...
            </div>
          ) : filteredAssets.length === 0 ? (
            <div className="py-12 text-center bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-dashed border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 text-xs">
              <Boxes className="w-8 h-8 text-slate-300 mx-auto mb-2" />
              {searchTerm ? 'No allocated assets match your search.' : 'No assets are currently assigned to this custodian.'}
            </div>
          ) : (
            <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-2xs">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-semibold">
                  <tr>
                    <th className="py-2.5 px-3">Asset Tag & No</th>
                    <th className="py-2.5 px-3">Asset Description</th>
                    <th className="py-2.5 px-3">Category</th>
                    <th className="py-2.5 px-3">Serial Number</th>
                    <th className="py-2.5 px-3 text-right">Cost</th>
                    <th className="py-2.5 px-3 text-center">Condition</th>
                    <th className="py-2.5 px-3 text-center">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {filteredAssets.map((asset) => (
                    <tr key={asset.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/70 transition">
                      <td className="py-2.5 px-3">
                        <span className="font-mono font-bold text-indigo-600 dark:text-indigo-400 block">
                          {asset.asset_tag || asset.asset_number}
                        </span>
                        <span className="font-mono text-[10px] text-slate-400">{asset.asset_number}</span>
                      </td>
                      <td className="py-2.5 px-3">
                        <div
                          className="font-semibold text-slate-900 dark:text-slate-100 cursor-pointer hover:text-indigo-600 dark:hover:text-indigo-300 hover:underline"
                          onClick={() => {
                            if (onSelectAsset) {
                              onSelectAsset(asset.id);
                              onClose();
                            }
                          }}
                        >
                          {asset.name}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          {asset.manufacturer} {asset.model}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">{asset.category_name}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-600 dark:text-slate-400 text-[11px]">
                        {asset.serial_number || '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold text-slate-800 dark:text-slate-200">
                        {formatINR(asset.acquisition_cost)}
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                          {asset.condition_code || 'GOOD'}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        <div className="flex items-center justify-center gap-1.5">
                          {currentUser?.role_code !== 'Viewer' && onOpenCustodyModal && (
                            <button
                              onClick={() => {
                                onOpenCustodyModal(asset);
                                onClose();
                              }}
                              className="px-2 py-1 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded text-[11px] font-medium text-slate-700 dark:text-slate-300 flex items-center gap-1 shadow-2xs"
                              title="Transfer custody to another employee"
                            >
                              <ArrowRightLeft className="w-3 h-3 text-indigo-600 dark:text-indigo-400" />
                              <span>Transfer</span>
                            </button>
                          )}
                          {currentUser?.role_code !== 'Viewer' && (
                            <button
                              onClick={() => handleReturnToStock(asset)}
                              className="px-2 py-1 bg-white dark:bg-slate-900 hover:bg-amber-50 dark:hover:bg-amber-950/60 border border-amber-300 dark:border-amber-800/70 rounded text-[11px] font-medium text-amber-700 dark:text-amber-300 flex items-center gap-1 shadow-2xs"
                              title="Return asset back to warehouse stock"
                            >
                              <RotateCcw className="w-3 h-3 text-amber-600 dark:text-amber-400" />
                              <span>Return</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <span className="text-xs text-slate-500 dark:text-slate-400">
            Valuation Date: <span className="font-mono text-slate-700 dark:text-slate-300">{asOfDate}</span>
          </span>
          <button
            onClick={onClose}
            className="px-4 py-2 bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 text-slate-800 dark:text-slate-200 font-semibold rounded-lg text-xs transition cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
