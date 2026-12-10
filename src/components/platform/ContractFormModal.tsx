/**
 * ContractFormModal — Create or Edit Commercial Contracts
 * Supports:
 * - WAN_LINK (Basic non-technical ISP/WAN link details only — no IPs, BGP, VLANs, or router links)
 * - CLOUD_IAAS (Usage/account-based Cloud Infrastructure OpEx separate from SAM SaaS seats)
 * - LEASE (Rented/Leased IT & EAM Equipment with Return Notice Period)
 * - AMC (Master Annual Maintenance Contract supporting multi-asset coverage)
 * - SOFTWARE_EA / WARRANTY / SLA
 */
import React, { useState, useMemo, useEffect } from 'react';
import { fetchJson } from '../../lib/api.ts';
import { Site, Vendor, Department } from '../../types/inasset.ts';
import {
  VendorContract,
  ContractType,
  BillingCycle,
  AssetDomain,
} from '../../types/itamEam.ts';
import {
  X,
  FileText,
  Wifi,
  Cloud,
  ShieldCheck,
  Repeat,
  Save,
  Info,
} from 'lucide-react';
import { formatINR } from '../../lib/currency.ts';
import { CurrencyInput, CurrencyContextBadge } from '../ui/CurrencyInput.tsx';

interface ContractFormModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSaved: (contract: VendorContract, isEdit: boolean) => void;
  editingContract?: VendorContract | null;
  selectedCompanyId: number | null;
  domainFilter?: AssetDomain | 'ALL';
  sites: Site[];
  vendors: Vendor[];
  departments: Department[];
}

function computeAnnualPreview(cost: number, cycle: BillingCycle): number {
  const n = Math.max(0, Number(cost) || 0);
  if (cycle === 'MONTHLY') return n * 12;
  if (cycle === 'QUARTERLY') return n * 4;
  return n;
}

const CONTRACT_TYPE_META: Record<
  ContractType,
  { label: string; short: string; defaultCycle: BillingCycle; defaultNotice: number; hint: string }
> = {
  WAN_LINK: {
    label: 'ISP / WAN Link',
    short: 'WAN Link',
    defaultCycle: 'MONTHLY',
    defaultNotice: 30,
    hint: 'Track commercial ISP/WAN link details: Provider, Bandwidth, Site & Location #, Account/Circuit Ref, Primary/Backup role, and recurring billing.',
  },
  CLOUD_IAAS: {
    label: 'Cloud Infrastructure (IaaS / PaaS)',
    short: 'Cloud IaaS',
    defaultCycle: 'MONTHLY',
    defaultNotice: 30,
    hint: 'Usage/account-based Cloud OpEx (AWS, Azure, GCP) tracked by Account ID, Monthly Budget Cap, and Cost Center — kept separate from user-based SaaS in SAM.',
  },
  AMC: {
    label: 'Master AMC (Hardware / Plant)',
    short: 'Master AMC',
    defaultCycle: 'QUARTERLY',
    defaultNotice: 45,
    hint: 'Master Annual Maintenance Contract covering one or more assets. Covered devices pull OpEx strictly from this contract (no double-counting).',
  },
  LEASE: {
    label: 'Rented / Leased Equipment',
    short: 'Equipment Lease',
    defaultCycle: 'MONTHLY',
    defaultNotice: 60,
    hint: 'Rental/lease contract for printers, desktops, laptops, or equipment. Linked assets are marked Leased/Rented and flagged for Lease Return / Renewal on expiry.',
  },
  SOFTWARE_EA: {
    label: 'Software Enterprise Agreement',
    short: 'Software EA',
    defaultCycle: 'ANNUAL',
    defaultNotice: 45,
    hint: 'Commercial master agreement linked to software entitlement pools.',
  },
  SLA: {
    label: 'Vendor Support SLA',
    short: 'Support SLA',
    defaultCycle: 'ANNUAL',
    defaultNotice: 30,
    hint: 'Hardware or platform vendor response & replacement SLA.',
  },
  WARRANTY: {
    label: 'Extended Warranty',
    short: 'Warranty',
    defaultCycle: 'ANNUAL',
    defaultNotice: 30,
    hint: 'Extended OEM warranty coverage agreement.',
  },
};

export const ContractFormModal: React.FC<ContractFormModalProps> = ({
  isOpen,
  onClose,
  onSaved,
  editingContract,
  selectedCompanyId,
  domainFilter = 'ALL',
  sites,
  vendors,
  departments,
}) => {
  const defaultStart = new Date().toISOString().split('T')[0];
  const defaultEnd = (() => {
    const d = new Date();
    d.setFullYear(d.getFullYear() + 1);
    d.setDate(d.getDate() - 1);
    return d.toISOString().split('T')[0];
  })();

  const [contractType, setContractType] = useState<ContractType>(
    domainFilter === 'EAM' ? 'AMC' : 'WAN_LINK'
  );
  const [domainScope, setDomainScope] = useState<'ITAM' | 'EAM' | 'SHARED'>(
    domainFilter === 'ALL' ? 'ITAM' : domainFilter
  );
  const [title, setTitle] = useState('');
  const [contractNumber, setContractNumber] = useState('');
  const [vendorId, setVendorId] = useState<string>('');
  const [providerName, setProviderName] = useState('');
  const [bandwidth, setBandwidth] = useState('');
  const [linkRole, setLinkRole] = useState<'PRIMARY' | 'BACKUP'>('PRIMARY');
  const [accountReference, setAccountReference] = useState('');
  const [siteId, setSiteId] = useState<string>('');
  const [locationNumber, setLocationNumber] = useState('');
  const [departmentId, setDepartmentId] = useState<string>('');
  const [billingCycle, setBillingCycle] = useState<BillingCycle>('MONTHLY');
  const [recurringCost, setRecurringCost] = useState<string>('50000');
  const [startDate, setStartDate] = useState(defaultStart);
  const [endDate, setEndDate] = useState(defaultEnd);
  const [noticePeriodDays, setNoticePeriodDays] = useState<string>('30');
  const [autoRenew, setAutoRenew] = useState(true);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    if (editingContract) {
      setContractType(editingContract.contract_type);
      setDomainScope(editingContract.domain_scope);
      setTitle(editingContract.title || '');
      setContractNumber(editingContract.contract_number || '');
      setVendorId(editingContract.vendor_id ? String(editingContract.vendor_id) : '');
      setProviderName(editingContract.provider_name || '');
      setBandwidth(editingContract.bandwidth || '');
      setLinkRole(editingContract.link_role === 'BACKUP' ? 'BACKUP' : 'PRIMARY');
      setAccountReference(editingContract.account_reference || '');
      setSiteId(editingContract.site_id ? String(editingContract.site_id) : '');
      setLocationNumber(editingContract.location_number || '');
      setDepartmentId(editingContract.department_id ? String(editingContract.department_id) : '');
      setBillingCycle(editingContract.billing_cycle || 'ANNUAL');
      setRecurringCost(String(editingContract.recurring_cost ?? editingContract.annual_value ?? 0));
      setStartDate(editingContract.start_date || defaultStart);
      setEndDate(editingContract.end_date || defaultEnd);
      setNoticePeriodDays(String(editingContract.notice_period_days ?? 30));
      setAutoRenew(Boolean(editingContract.auto_renew));
      setNotes(editingContract.notes || '');
    } else {
      const initialType: ContractType = domainFilter === 'EAM' ? 'AMC' : 'WAN_LINK';
      setContractType(initialType);
      setDomainScope(domainFilter === 'ALL' ? 'ITAM' : domainFilter);
      setTitle('');
      setContractNumber('');
      setVendorId(vendors[0] ? String(vendors[0].id) : '');
      setProviderName('');
      setBandwidth('');
      setLinkRole('PRIMARY');
      setAccountReference('');
      setSiteId(sites[0] ? String(sites[0].id) : '');
      setLocationNumber('');
      setDepartmentId(departments[0] ? String(departments[0].id) : '');
      setBillingCycle(CONTRACT_TYPE_META[initialType].defaultCycle);
      setRecurringCost(initialType === 'WAN_LINK' ? '45000' : '120000');
      setStartDate(defaultStart);
      setEndDate(defaultEnd);
      setNoticePeriodDays(String(CONTRACT_TYPE_META[initialType].defaultNotice));
      setAutoRenew(true);
      setNotes('');
    }
  }, [isOpen, editingContract, domainFilter, vendors, sites, departments]);

  const handleTypeSelect = (nextType: ContractType) => {
    setContractType(nextType);
    if (!editingContract) {
      setBillingCycle(CONTRACT_TYPE_META[nextType].defaultCycle);
      setNoticePeriodDays(String(CONTRACT_TYPE_META[nextType].defaultNotice));
      if (nextType === 'LEASE') setAutoRenew(false);
      if (nextType === 'WAN_LINK' || nextType === 'CLOUD_IAAS') {
        setDomainScope('ITAM');
      }
    }
  };

  const annualizedPreview = useMemo(
    () => computeAnnualPreview(Number(recurringCost) || 0, billingCycle),
    [recurringCost, billingCycle]
  );

  if (!isOpen) return null;

  const isWan = contractType === 'WAN_LINK';
  const isCloud = contractType === 'CLOUD_IAAS';
  const isLease = contractType === 'LEASE';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!title.trim() || !startDate || !endDate) {
      setError('Title, start date, and end date are required.');
      return;
    }
    if (endDate < startDate) {
      setError('End date must be on or after start date.');
      return;
    }
    if (isWan && (!providerName.trim() || !bandwidth.trim())) {
      setError('ISP / Provider Name and Bandwidth / Speed are required for WAN Links.');
      return;
    }
    if (isCloud && (!providerName.trim() || !accountReference.trim())) {
      setError('Cloud Provider Name and Account ID are required for Cloud Infrastructure.');
      return;
    }

    try {
      setSaving(true);
      const payload = {
        company_id: selectedCompanyId || 1,
        contract_number: contractNumber.trim() || undefined,
        title: title.trim(),
        contract_type: contractType,
        domain_scope: domainScope,
        vendor_id: vendorId ? Number(vendorId) : null,
        provider_name: providerName.trim() || null,
        bandwidth: isWan ? bandwidth.trim() || null : null,
        link_role: isWan ? linkRole : null,
        account_reference: accountReference.trim() || null,
        site_id: siteId ? Number(siteId) : null,
        location_number: locationNumber.trim() || null,
        department_id: departmentId ? Number(departmentId) : null,
        billing_cycle: billingCycle,
        recurring_cost: Math.max(0, Number(recurringCost) || 0),
        start_date: startDate,
        end_date: endDate,
        notice_period_days: Math.max(0, Number(noticePeriodDays) || 0),
        auto_renew: autoRenew,
        notes: notes.trim() || null,
      };

      const saved = editingContract
        ? await fetchJson<VendorContract>(`/api/platform/contracts/${editingContract.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
        : await fetchJson<VendorContract>('/api/platform/contracts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });

      onSaved(saved, Boolean(editingContract));
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Failed to save contract');
    } finally {
      setSaving(false);
    }
  };

  const quickTypes: Array<{ id: ContractType; label: string; icon: React.ComponentType<any> }> = [
    { id: 'WAN_LINK', label: 'WAN / ISP Link', icon: Wifi },
    { id: 'CLOUD_IAAS', label: 'Cloud IaaS', icon: Cloud },
    { id: 'AMC', label: 'Master AMC', icon: ShieldCheck },
    { id: 'LEASE', label: 'Leased Equipment', icon: Repeat },
    { id: 'SOFTWARE_EA', label: 'Software EA', icon: FileText },
    { id: 'SLA', label: 'Support SLA', icon: FileText },
    { id: 'WARRANTY', label: 'Warranty', icon: FileText },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-3 sm:p-4">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl w-full max-w-3xl max-h-[92vh] flex flex-col overflow-hidden">
        {/* Modal Header (AssetFormModal standard) */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800 shrink-0 bg-white dark:bg-slate-900">
          <div>
            <div className="flex items-center gap-2">
              <FileText className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                {editingContract
                  ? `Edit Contract — ${editingContract.contract_number}`
                  : 'Register Commercial Contract / Recurring Service'}
              </h2>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Select the contract or recurring service type below to populate the relevant commercial fields.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col flex-1 overflow-hidden">
          <div className="overflow-y-auto p-5 space-y-5 text-xs">
            {error && (
              <div className="px-3.5 py-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs font-medium">
                {error}
              </div>
            )}

            {/* Contract Type Dropdown + Domain Scope + Contextual Hint */}
            <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-800 space-y-3">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="md:col-span-2">
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Contract / Recurring Service Type *
                  </label>
                  <select
                    required
                    value={contractType}
                    onChange={(e) => handleTypeSelect(e.target.value as ContractType)}
                    className="w-full p-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-semibold"
                  >
                    {quickTypes.map((t) => (
                      <option key={t.id} value={t.id}>
                        {CONTRACT_TYPE_META[t.id].label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Domain Scope *
                  </label>
                  <select
                    value={domainScope}
                    onChange={(e) => setDomainScope(e.target.value as 'ITAM' | 'EAM' | 'SHARED')}
                    className="w-full p-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-medium"
                  >
                    <option value="ITAM">ITAM (IT Assets)</option>
                    <option value="EAM">EAM (Plant / Facilities)</option>
                    <option value="SHARED">Shared (Cross-Domain)</option>
                  </select>
                </div>
              </div>

              <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-[11px] text-slate-600 dark:text-slate-300">
                <Info className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
                <span>{CONTRACT_TYPE_META[contractType].hint}</span>
              </div>
            </div>

            {/* Core Identity Row */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="md:col-span-2">
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  {isWan
                    ? 'WAN / ISP Link Title *'
                    : isCloud
                    ? 'Cloud Account / Workload Name *'
                    : isLease
                    ? 'Rented / Leased Equipment Agreement Title *'
                    : 'Contract Title *'}
                </label>
                <input
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={
                    isWan
                      ? 'e.g., Bangalore ITC Primary ILL 1 Gbps'
                      : isCloud
                      ? 'e.g., AWS Production Infrastructure Account'
                      : isLease
                      ? 'e.g., HP Managed Print & Laptop Rental Pool'
                      : 'e.g., Data Center Server Fleet Master AMC'
                  }
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Contract Number (Optional)
                </label>
                <input
                  value={contractNumber}
                  onChange={(e) => setContractNumber(e.target.value)}
                  placeholder="Auto-generated if blank"
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                />
              </div>
            </div>

            {/* Dynamic Type-Specific Commercial Fields */}
            {isWan && (
              <div className="p-4 rounded-xl bg-blue-50/50 dark:bg-blue-950/20 border border-blue-200/80 dark:border-blue-900/60 space-y-4">
                <div className="text-[11px] font-bold uppercase tracking-wider text-blue-700 dark:text-blue-300">
                  Basic Commercial WAN / ISP Details
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      ISP / Provider Name *
                    </label>
                    <input
                      required
                      value={providerName}
                      onChange={(e) => setProviderName(e.target.value)}
                      placeholder="e.g., Bharti Airtel Business"
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Bandwidth / Speed *
                    </label>
                    <input
                      required
                      value={bandwidth}
                      onChange={(e) => setBandwidth(e.target.value)}
                      placeholder="e.g., 100 Mbps, 500 Mbps, 1 Gbps"
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Link Role
                    </label>
                    <select
                      value={linkRole}
                      onChange={(e) => setLinkRole(e.target.value as 'PRIMARY' | 'BACKUP')}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    >
                      <option value="PRIMARY">Primary Link</option>
                      <option value="BACKUP">Backup / Failover Link</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Site / Location Name
                    </label>
                    <select
                      value={siteId}
                      onChange={(e) => setSiteId(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    >
                      <option value="">Select Site</option>
                      {sites.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.code} — {s.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Location Number
                    </label>
                    <input
                      value={locationNumber}
                      onChange={(e) => setLocationNumber(e.target.value)}
                      placeholder="e.g., LOC-BLR-001"
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Account / Circuit Reference #
                    </label>
                    <input
                      value={accountReference}
                      onChange={(e) => setAccountReference(e.target.value)}
                      placeholder="e.g., AIR-CIR-884210"
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                    />
                  </div>
                </div>
              </div>
            )}

            {isCloud && (
              <div className="p-4 rounded-xl bg-indigo-50/50 dark:bg-indigo-950/20 border border-indigo-200/80 dark:border-indigo-900/60 space-y-4">
                <div className="text-[11px] font-bold uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
                  Cloud Infrastructure (IaaS / PaaS) Account Details
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Cloud Provider *
                    </label>
                    <input
                      required
                      value={providerName}
                      onChange={(e) => setProviderName(e.target.value)}
                      placeholder="AWS, Microsoft Azure, Google Cloud"
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Cloud Account / Subscription ID *
                    </label>
                    <input
                      required
                      value={accountReference}
                      onChange={(e) => setAccountReference(e.target.value)}
                      placeholder="e.g., AWS-7492-1104-8821"
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Cost Center / Department
                    </label>
                    <select
                      value={departmentId}
                      onChange={(e) => setDepartmentId(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    >
                      <option value="">Select Cost Center</option>
                      {departments.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.code ? `${d.code} — ` : ''}
                          {d.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            )}

            {!isWan && !isCloud && (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    {isLease ? 'Lessor / Rental Vendor' : 'Vendor'}
                  </label>
                  <select
                    value={vendorId}
                    onChange={(e) => setVendorId(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  >
                    <option value="">Select Vendor</option>
                    {vendors.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Provider / Partner Name (Optional)
                  </label>
                  <input
                    value={providerName}
                    onChange={(e) => setProviderName(e.target.value)}
                    placeholder={isLease ? 'e.g., HP Financial Services' : 'e.g., Wipro IT Support'}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    {isLease ? 'Lease / Rental Ref #' : 'Agreement / Account Ref #'}
                  </label>
                  <input
                    value={accountReference}
                    onChange={(e) => setAccountReference(e.target.value)}
                    placeholder="e.g., HPFS-RENT-2026-77"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Site / Location
                  </label>
                  <select
                    value={siteId}
                    onChange={(e) => setSiteId(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  >
                    <option value="">All Sites / Corporate</option>
                    {sites.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.code} — {s.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Cost Center / Department
                  </label>
                  <select
                    value={departmentId}
                    onChange={(e) => setDepartmentId(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  >
                    <option value="">Shared / Corporate</option>
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.code ? `${d.code} — ` : ''}
                        {d.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Location Number (Optional)
                  </label>
                  <input
                    value={locationNumber}
                    onChange={(e) => setLocationNumber(e.target.value)}
                    placeholder="e.g., LOC-BLR-001"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                  />
                </div>
              </div>
            )}

            {/* Billing Cycle, Rate Card & Dates */}
            <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 space-y-4">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Billing Schedule, Recurring Rate &amp; Term
                  </span>
                  <CurrencyContextBadge currencyCode="INR" />
                </div>
                <div className="text-xs font-mono">
                  <span className="text-slate-500 dark:text-slate-400 mr-1.5">Annualized Run-Rate:</span>
                  <span className="font-extrabold text-emerald-700 dark:text-emerald-400">
                    {formatINR(annualizedPreview)} / yr
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1 whitespace-nowrap">
                    Billing Cycle
                  </label>
                  <select
                    value={billingCycle}
                    onChange={(e) => setBillingCycle(e.target.value as BillingCycle)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  >
                    <option value="MONTHLY">Monthly (12× / yr)</option>
                    <option value="QUARTERLY">Quarterly (4× / yr)</option>
                    <option value="ANNUAL">Annual (1× / yr)</option>
                    <option value="ONE_TIME">One-Time</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1 whitespace-nowrap">
                    {isCloud
                      ? 'Monthly Budget Cap *'
                      : isLease
                      ? `Rental Rate (${billingCycle.toLowerCase()}) *`
                      : `Recurring Cost (${billingCycle.toLowerCase()}) *`}
                  </label>
                  <CurrencyInput
                    currencyCode="INR"
                    min={0}
                    step="1"
                    required
                    value={recurringCost}
                    onChange={(e) => setRecurringCost(e.target.value)}
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    {isLease ? 'Return Notice Period (Days)' : 'Notice Period (Days)'}
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={365}
                    value={noticePeriodDays}
                    onChange={(e) => setNoticePeriodDays(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Start Date *
                  </label>
                  <input
                    type="date"
                    required
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    End Date *
                  </label>
                  <input
                    type="date"
                    required
                    value={endDate}
                    onChange={(e) => setEndDate(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                  />
                </div>
                <div className="flex items-end pb-2">
                  <label className="inline-flex items-center gap-2 font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoRenew}
                      onChange={(e) => setAutoRenew(e.target.checked)}
                      className="rounded border-slate-300"
                    />
                    <span>Auto-renew on expiry</span>
                  </label>
                </div>
              </div>
            </div>

            {/* Notes */}
            <div>
              <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Commercial Notes &amp; Terms
              </label>
              <textarea
                rows={2}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="SLA commitments, return conditions, escalation clause, or billing contact..."
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
            </div>
          </div>

          {/* Sticky Footer (AssetFormModal standard) */}
          <div className="flex items-center justify-between gap-3 px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 shrink-0">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              Recurring cash-flow automatically syncs to Budget &amp; Forecast OpEx schedules
            </div>
            <div className="flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 font-medium cursor-pointer transition whitespace-nowrap"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-1.5 px-5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-bold cursor-pointer shadow-xs transition whitespace-nowrap disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{saving ? 'Saving...' : editingContract ? 'Save Changes' : 'Register Contract'}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
