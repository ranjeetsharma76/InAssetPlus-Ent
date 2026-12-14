import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Building2,
  ClipboardCheck,
  FileText,
  Landmark,
  Layers,
  LockKeyhole,
  Package,
  ShieldCheck,
  ShoppingCart,
  Users,
} from 'lucide-react';
import { fetchJson } from '../../lib/api.ts';
import { EditionProfile } from '../../../shared/editionProfile.ts';
import { EnterpriseSurface } from '../ui/EnterprisePrimitives.tsx';

export type ModuleKpiKey =
  | 'contracts'
  | 'procurement'
  | 'verification'
  | 'reports'
  | 'budget'
  | 'finance-sub'
  | 'master-data'
  | 'administration'
  | 'governance';

interface ModuleDashboardSnapshot {
  asOfDate: string;
  edition: EditionProfile;
  operations: {
    totalActiveAssets: number;
    inUseAssets: number;
    inRepairAssets: number;
    pendingDisposalAssets: number;
    openAlertsCount: number;
  };
  procurement: {
    openRequisitions: number;
    submittedForApproval: number;
    orderedAwaitingReceipt: number;
    committedSpend: number;
  };
  contracts: {
    activeContracts: number;
    expiring30Days: number;
    masterAmcCount: number;
    annualCommitment: number;
  };
  verification: {
    activeCampaigns: number;
    totalScopedAssets: number;
    verifiedAssets: number;
    openDiscrepancies: number;
  };
  finance: {
    openYearCloses: number;
    submittedCloses: number;
    activeBooks: number;
    pendingDisposals: number;
  };
  itam: {
    enabled: boolean;
    endpointsTotal: number;
    softwareLicenses: number;
    nonCompliantLicenses: number;
    openIncidents: number;
  };
  eam: {
    enabled: boolean;
    equipmentAssets: number;
    openWorkOrders: number;
    overdueWorkOrders: number;
    lowStockSpares: number;
  };
  admin: {
    activeUsers: number;
    lockedUsers: number;
    companiesCount: number;
    sitesCount: number;
    vendorsCount: number;
  };
}

interface KpiCardSpec {
  label: string;
  value: string;
  hint: string;
  tone?: 'default' | 'emerald' | 'amber' | 'rose' | 'indigo';
  icon: React.ComponentType<{ className?: string }>;
}

interface ModuleKpiRibbonProps {
  moduleKey: ModuleKpiKey;
  selectedCompanyId?: number | null;
  asOfDate: string;
  refreshTrigger?: number;
  edition?: EditionProfile;
}

function formatCompactINR(val: number): string {
  const num = Number(val) || 0;
  const abs = Math.abs(num);
  if (abs >= 1e7) return `₹${(num / 1e7).toFixed(2)} Cr`;
  if (abs >= 1e5) return `₹${(num / 1e5).toFixed(2)} L`;
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(num);
}

const TONE_VALUE_CLASS: Record<NonNullable<KpiCardSpec['tone']>, string> = {
  default: 'ap-text',
  emerald: 'text-emerald-600 dark:text-emerald-400',
  amber: 'text-amber-600 dark:text-amber-400',
  rose: 'text-rose-600 dark:text-rose-400',
  indigo: 'text-indigo-600 dark:text-indigo-400',
};

export const ModuleKpiRibbon: React.FC<ModuleKpiRibbonProps> = ({
  moduleKey,
  selectedCompanyId,
  asOfDate,
  refreshTrigger = 0,
  edition,
}) => {
  const [snapshot, setSnapshot] = useState<ModuleDashboardSnapshot | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams();
    if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
    if (asOfDate) params.set('as_of_date', asOfDate);

    fetchJson<ModuleDashboardSnapshot>(`/api/alerts/module-dashboards?${params.toString()}`)
      .then((res) => {
        if (active) setSnapshot(res);
      })
      .catch(() => {
        if (active) setLoadFailed(true);
      });
    return () => {
      active = false;
    };
  }, [selectedCompanyId, asOfDate, refreshTrigger]);

  const cards = useMemo<KpiCardSpec[]>(() => {
    if (!snapshot) return [];
    const activeEd = snapshot.edition || edition;
    switch (moduleKey) {
      case 'contracts':
        return [
          {
            label: 'Active Contracts',
            value: String(snapshot.contracts.activeContracts),
            hint: `${snapshot.contracts.masterAmcCount} Master AMC(s)`,
            tone: 'indigo',
            icon: FileText,
          },
          {
            label: 'Expiring <= 30 Days',
            value: String(snapshot.contracts.expiring30Days),
            hint: snapshot.contracts.expiring30Days > 0 ? 'Renewal review due' : 'No urgent expiries',
            tone: snapshot.contracts.expiring30Days > 0 ? 'amber' : 'emerald',
            icon: AlertTriangle,
          },
          {
            label: 'Annual Commitment',
            value: formatCompactINR(snapshot.contracts.annualCommitment),
            hint: 'Active recurring portfolio',
            tone: 'default',
            icon: Landmark,
          },
          {
            label: 'Covered Asset Fleet',
            value: String(snapshot.operations.totalActiveAssets),
            hint: `${snapshot.operations.inRepairAssets} currently in repair`,
            tone: 'default',
            icon: Layers,
          },
        ];
      case 'procurement':
        return [
          {
            label: 'Open Requisitions',
            value: String(snapshot.procurement.openRequisitions),
            hint: `${snapshot.procurement.submittedForApproval} awaiting approval`,
            tone: snapshot.procurement.submittedForApproval > 0 ? 'amber' : 'indigo',
            icon: ShoppingCart,
          },
          {
            label: 'Ordered / Awaiting Receipt',
            value: String(snapshot.procurement.orderedAwaitingReceipt),
            hint: 'Pending GRN capitalization',
            tone: 'default',
            icon: Package,
          },
          {
            label: 'Committed Spend',
            value: formatCompactINR(snapshot.procurement.committedSpend),
            hint: activeEd?.name || 'Approved & ordered',
            tone: 'emerald',
            icon: Landmark,
          },
          {
            label: 'Active Open Alerts',
            value: String(snapshot.operations.openAlertsCount),
            hint: 'Tracked via Action Centre',
            tone: snapshot.operations.openAlertsCount > 0 ? 'rose' : 'default',
            icon: AlertTriangle,
          },
        ];
      case 'verification': {
        const pct =
          snapshot.verification.totalScopedAssets > 0
            ? Math.round(
                (snapshot.verification.verifiedAssets / snapshot.verification.totalScopedAssets) * 100
              )
            : 0;
        return [
          {
            label: 'Active Campaigns',
            value: String(snapshot.verification.activeCampaigns),
            hint: 'In-flight physical audits',
            tone: 'indigo',
            icon: ClipboardCheck,
          },
          {
            label: 'Verification Coverage',
            value: `${pct}%`,
            hint: `${snapshot.verification.verifiedAssets} / ${snapshot.verification.totalScopedAssets} assets`,
            tone: pct >= 85 ? 'emerald' : 'amber',
            icon: ShieldCheck,
          },
          {
            label: 'Open Discrepancies',
            value: String(snapshot.verification.openDiscrepancies),
            hint: 'Requires custody reconciliation',
            tone: snapshot.verification.openDiscrepancies > 0 ? 'rose' : 'emerald',
            icon: AlertTriangle,
          },
          {
            label: 'Total Active Fleet',
            value: String(snapshot.operations.totalActiveAssets),
            hint: `${snapshot.operations.inUseAssets} in active custody`,
            tone: 'default',
            icon: Layers,
          },
        ];
      }
      case 'budget':
        return [
          {
            label: 'Open Requisitions',
            value: String(snapshot.procurement.openRequisitions),
            hint: formatCompactINR(snapshot.procurement.committedSpend) + ' committed',
            tone: 'indigo',
            icon: ShoppingCart,
          },
          {
            label: 'Contract Commitments',
            value: formatCompactINR(snapshot.contracts.annualCommitment),
            hint: `${snapshot.contracts.activeContracts} active agreements`,
            tone: 'default',
            icon: FileText,
          },
          {
            label: 'ITAM Coverage',
            value: snapshot.itam.enabled ? `${snapshot.itam.endpointsTotal} IT` : 'Disabled',
            hint: snapshot.itam.enabled
              ? `${snapshot.itam.softwareLicenses} license pool(s)`
              : 'Not active in edition',
            tone: snapshot.itam.enabled ? 'default' : 'amber',
            icon: Activity,
          },
          {
            label: 'EAM Plant Fleet',
            value: snapshot.eam.enabled ? `${snapshot.eam.equipmentAssets} EAM` : 'Excluded',
            hint: snapshot.eam.enabled
              ? `${snapshot.eam.openWorkOrders} open work orders`
              : `${activeEd?.name || 'Current edition'}`,
            tone: snapshot.eam.enabled ? 'default' : 'amber',
            icon: Layers,
          },
        ];
      case 'finance-sub':
        return [
          {
            label: 'Active Financial Books',
            value: String(snapshot.finance.activeBooks),
            hint: 'Statutory & tax books',
            tone: 'indigo',
            icon: Landmark,
          },
          {
            label: 'Open Year Closes',
            value: String(snapshot.finance.openYearCloses),
            hint: `${snapshot.finance.submittedCloses} submitted for Checker`,
            tone: snapshot.finance.submittedCloses > 0 ? 'amber' : 'default',
            icon: LockKeyhole,
          },
          {
            label: 'Pending Disposals',
            value: String(snapshot.finance.pendingDisposals),
            hint: 'Awaiting derecognition / P&L',
            tone: snapshot.finance.pendingDisposals > 0 ? 'amber' : 'emerald',
            icon: AlertTriangle,
          },
          {
            label: 'Active Capital Base',
            value: String(snapshot.operations.totalActiveAssets),
            hint: `${snapshot.operations.inUseAssets} in active service`,
            tone: 'default',
            icon: Layers,
          },
        ];
      case 'master-data':
        return [
          {
            label: 'Legal Entities',
            value: String(snapshot.admin.companiesCount),
            hint: activeEd?.id === 'ENTERPRISE'
              ? 'Multi-entity enabled'
              : 'Single-company profile',
            tone: 'indigo',
            icon: Building2,
          },
          {
            label: 'Active Sites',
            value: String(snapshot.admin.sitesCount),
            hint: 'Plants, offices & locations',
            tone: 'default',
            icon: Layers,
          },
          {
            label: 'Approved Vendors',
            value: String(snapshot.admin.vendorsCount),
            hint: `${snapshot.contracts.activeContracts} active vendor contracts`,
            tone: 'emerald',
            icon: Package,
          },
          {
            label: 'Managed Assets',
            value: String(snapshot.operations.totalActiveAssets),
            hint: `${snapshot.operations.inUseAssets} assigned`,
            tone: 'default',
            icon: Activity,
          },
        ];
      case 'reports':
        return [
          {
            label: 'Active Portfolio',
            value: String(snapshot.operations.totalActiveAssets),
            hint: `${snapshot.operations.inUseAssets} active · ${snapshot.operations.inRepairAssets} repair`,
            tone: 'indigo',
            icon: Layers,
          },
          {
            label: 'Compliance Coverage',
            value: `${snapshot.verification.activeCampaigns} Audit(s)`,
            hint: `${snapshot.verification.openDiscrepancies} discrepancy findings`,
            tone: snapshot.verification.openDiscrepancies > 0 ? 'amber' : 'emerald',
            icon: ShieldCheck,
          },
          {
            label: 'Open Action Items',
            value: String(snapshot.operations.openAlertsCount),
            hint: `${snapshot.contracts.expiring30Days} contracts expiring <= 30d`,
            tone: snapshot.operations.openAlertsCount > 0 ? 'rose' : 'default',
            icon: AlertTriangle,
          },
          {
            label: 'Edition Scope',
            value: activeEd?.id || 'ENTERPRISE',
            hint:
              [snapshot.itam.enabled ? 'ITAM' : '', snapshot.eam.enabled ? 'EAM' : '']
                .filter(Boolean)
                .join(' + ') || 'Core Fixed Assets',
            tone: 'default',
            icon: Activity,
          },
        ];
      case 'administration':
      case 'governance':
      default:
        return [
          {
            label: 'Active Identities',
            value: String(snapshot.admin.activeUsers),
            hint:
              snapshot.admin.lockedUsers > 0
                ? `${snapshot.admin.lockedUsers} currently locked out`
                : '0 locked accounts',
            tone: snapshot.admin.lockedUsers > 0 ? 'amber' : 'emerald',
            icon: Users,
          },
          {
            label: 'Entities & Sites',
            value: `${snapshot.admin.companiesCount} / ${snapshot.admin.sitesCount}`,
            hint: 'Active companies / sites',
            tone: 'indigo',
            icon: Building2,
          },
          {
            label: 'Open Governance Alerts',
            value: String(snapshot.operations.openAlertsCount),
            hint: `${snapshot.finance.submittedCloses} closes awaiting sign-off`,
            tone: snapshot.operations.openAlertsCount > 0 ? 'rose' : 'default',
            icon: ShieldCheck,
          },
          {
            label: 'Active Edition',
            value: activeEd?.id || 'ENTERPRISE',
            hint: activeEd?.name || 'Enterprise Edition',
            tone: 'default',
            icon: LockKeyhole,
          },
        ];
    }
  }, [snapshot, moduleKey, edition]);

  if (!snapshot) {
    return (
      <div className={`ap-kpi-grid gap-3 mb-5 ${loadFailed ? 'invisible' : ''}`} aria-hidden="true">
        {Array.from({ length: 4 }, (_, index) => (
          <EnterpriseSurface key={index} subtle className="min-w-0">
            <div className="h-[69px] flex flex-col justify-between py-1">
              <span className="ap-table-skeleton-cell" style={{ maxWidth: '6rem' }} />
              <span className="ap-table-skeleton-cell" style={{ maxWidth: '3.5rem', height: '1.25rem' }} />
              <span className="ap-table-skeleton-cell" />
            </div>
          </EnterpriseSurface>
        ))}
      </div>
    );
  }

  return (
    <div className="ap-kpi-grid gap-3 mb-5">
      {cards.map((card) => {
        const Icon = card.icon;
        return (
          <EnterpriseSurface key={card.label} subtle padded className="min-w-0">
            <div className="min-h-[69px] flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-[11px] font-semibold uppercase tracking-wider ap-text-muted truncate">
                  {card.label}
                </p>
                <p
                  className={`mt-1 text-xl font-bold font-mono tabular-nums truncate ${
                    TONE_VALUE_CLASS[card.tone || 'default']
                  }`}
                >
                  {card.value}
                </p>
                <p className="mt-1 text-[11px] ap-text-muted truncate">{card.hint}</p>
              </div>
              <div className="p-2 rounded-lg ap-surface border ap-divider ap-text-muted shrink-0">
                <Icon className="w-4 h-4" />
              </div>
            </div>
          </EnterpriseSurface>
        );
      })}
    </div>
  );
};
