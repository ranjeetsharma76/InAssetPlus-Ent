import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Asset, InAssetAppId, InAssetWorkspace } from '../types/inasset.ts';
import { HUB_APP_MAP } from '../lib/hubApps.ts';
import {
  Search,
  X,
  Boxes,
  Landmark,
  ShieldCheck,
  UserCheck,
  Home,
  ChevronRight,
  CornerDownLeft,
  Laptop,
  Factory,
} from 'lucide-react';

interface CommandPaletteModalProps {
  isOpen: boolean;
  onClose: () => void;
  allowedApps: InAssetAppId[];
  assets: Asset[];
  onSelectWorkspace: (workspace: InAssetWorkspace) => void;
  onOpenApp: (appId: InAssetAppId, targetTab?: string) => void;
  onSelectAsset: (assetId: number) => void;
}

interface PaletteItem {
  id: string;
  group: 'Workspaces' | 'Modules' | 'Assets';
  title: string;
  subtitle: string;
  meta?: string;
  appId?: InAssetAppId;
  onSelect: () => void;
}

const APP_ICONS: Record<InAssetAppId, React.ComponentType<{ className?: string }>> = {
  itam: Laptop,
  eam: Factory,
  operations: Boxes,
  finance: Landmark,
  admin: ShieldCheck,
  portal: UserCheck,
};

const MODULE_INDEX: Array<{ appId: InAssetAppId; tab: string; label: string; keywords: string }> = [
  { appId: 'operations', tab: 'action-centre', label: 'Action Centre — Approvals, Alerts & Queues', keywords: 'action centre approvals alerts reminders eol amc warranty overdue critical' },
  { appId: 'operations', tab: 'assets', label: 'Asset Register — Unified Asset Register', keywords: 'register inventory serial custody list unified' },
  { appId: 'operations', tab: 'dashboard', label: 'Operations Overview', keywords: 'fleet kpi charts overview unified' },
  { appId: 'operations', tab: 'lifecycle', label: 'Asset Lifecycle', keywords: 'lifecycle age vintage eol cohorts refresh' },
  { appId: 'operations', tab: 'catalog', label: 'Asset Catalog', keywords: 'models specs standard hardware stock' },
  { appId: 'operations', tab: 'procurement', label: 'Procurement — Asset Procurement Management', keywords: 'procurement purchase requisition po receipt grn vendor quote' },
  { appId: 'operations', tab: 'contracts', label: 'Contracts — Contracts, Warranty & AMC', keywords: 'contracts amc wan cloud iaas lease sla warranty' },
  { appId: 'operations', tab: 'physical-verification', label: 'Verification — Physical Asset Verification', keywords: 'physical verification audit campaign discrepancy verify' },
  { appId: 'operations', tab: 'budget-forecast', label: 'CAPEX & Budget — CAPEX Planning & Forecasting', keywords: 'budget forecast capex opex cashflow refresh renewal lease variance' },
  { appId: 'operations', tab: 'reports', label: 'Reports & Analytics — Enterprise Reporting & Analytics', keywords: 'reports analytics po clearance site export' },
  { appId: 'finance', tab: 'fin-overview', label: 'Finance — Asset Finance & Accounting', keywords: 'finance capitalization valuation nbv four way gate' },
  { appId: 'finance', tab: 'fin-schedules', label: 'Book Schedules (SLM vs WDV)', keywords: 'depreciation slm wdv companies act schedules' },
  { appId: 'finance', tab: 'fin-tax', label: 'Income Tax Blocks (Sec 32)', keywords: 'tax block wdv half year 180 days sec 32' },
  { appId: 'finance', tab: 'fin-close', label: 'Financial Year Close', keywords: 'fy close maker checker lock period' },
  { appId: 'finance', tab: 'fin-reconciliation', label: 'Finance Reconciliation', keywords: 'reconciliation discrepancy book value nbv physical verification audit mismatch' },
  { appId: 'finance', tab: 'fin-disposals', label: 'Disposal P&L & Buyback', keywords: 'disposal writeoff salvage buyback laptop' },
  { appId: 'finance', tab: 'fin-register', label: 'Valuation Register', keywords: 'nbv book value valuation register' },
  { appId: 'finance', tab: 'fin-books', label: 'Financial Books (Multi-Book Ledgers)', keywords: 'financial books statutory ifrs gaap management ledger' },
  { appId: 'itam', tab: 'itam-overview', label: 'ITAM — IT & Software Asset Management', keywords: 'it assets hardware software compliance renewal dashboard' },
  { appId: 'itam', tab: 'itam-hardware', label: 'IT Hardware (HAM)', keywords: 'laptop server os firmware ip mac hostname mdm register' },
  { appId: 'itam', tab: 'itam-software', label: 'Software & Licenses (SAM)', keywords: 'sam seats license key renewal reclaim idle' },
  { appId: 'itam', tab: 'itam-operations', label: 'CMDB & IT Ops', keywords: 'cmdb discovery drift incidents true up software' },
  { appId: 'itam', tab: 'itam-lifecycle', label: 'IT Lifecycle & Buyback', keywords: 'itam age refresh alerts repairs disposal buyback' },
  { appId: 'itam', tab: 'itam-catalog', label: 'IT Hardware Catalog', keywords: 'itam catalog standard laptops servers specs' },
  { appId: 'itam', tab: 'itam-platform', label: 'IT Contracts & AMCs', keywords: 'itam contract amc wan cloud iaas lease' },
  { appId: 'itam', tab: 'itam-reports', label: 'ITAM Reports & Custody', keywords: 'itam reports po age location custody clearance' },
  { appId: 'eam', tab: 'eam-overview', label: 'EAM — Enterprise Asset & Maintenance Management', keywords: 'facilities machinery vehicles equipment safety dashboard' },
  { appId: 'eam', tab: 'eam-hierarchy', label: 'Equipment & Hierarchy', keywords: 'building floor hvac tree hierarchy machinery register' },
  { appId: 'eam', tab: 'eam-maintenance', label: 'Maintenance & Reliability', keywords: 'maintenance work order pm mtbf mttr reliability recall' },
  { appId: 'eam', tab: 'eam-meters', label: 'PM, Meters & Calibration', keywords: 'pm meter hours km cycles calibration safety inspection' },
  { appId: 'eam', tab: 'eam-spare-parts', label: 'Spare Parts Inventory (MRO)', keywords: 'spare parts storeroom stockroom reorder mro' },
  { appId: 'eam', tab: 'eam-lifecycle', label: 'EAM Lifecycle & Audits', keywords: 'eam age useful life alerts workshop repairs disposal' },
  { appId: 'eam', tab: 'eam-catalog', label: 'Equipment Catalog', keywords: 'eam catalog hvac machinery vehicle equipment standards' },
  { appId: 'eam', tab: 'eam-reports', label: 'EAM Reports & Rollups', keywords: 'eam reports po age plant site rollup' },
  { appId: 'admin', tab: 'admin-security', label: 'Governance — Risk, Compliance & Audit', keywords: 'governance risk compliance audit merkle sessions lockout' },
  { appId: 'admin', tab: 'master-data', label: 'Master Data — Enterprise Master Data', keywords: 'master data companies sites buildings floors rooms storerooms departments cost centres employees vendors categories gl' },
  { appId: 'admin', tab: 'admin-users', label: 'Administration — Users & Access', keywords: 'users roles permissions sso ad access rbac' },
  { appId: 'admin', tab: 'admin-appearance', label: 'Appearance & Branding', keywords: 'appearance theme palette dark light branding logo' },
  { appId: 'admin', tab: 'admin-setup', label: 'Platform Setup & Infrastructure', keywords: 'platform setup infrastructure sso iis entra adfs sql migration secrets' },
  { appId: 'admin', tab: 'admin-sso', label: 'Directory & SSO Federation (IIS / Entra / AD FS)', keywords: 'sso iis windows auth entra oidc adfs active directory ldap' },
  { appId: 'admin', tab: 'admin-secrets', label: 'Secret Management (Vault)', keywords: 'secret vault rmk dek dpapi azure key vault rotation' },
  { appId: 'admin', tab: 'admin-backup', label: 'Backup & Restore', keywords: 'backup snapshot restore upload archive wal' },
  { appId: 'admin', tab: 'admin-db-migration', label: 'Database Migration', keywords: 'sql server mssql sqlite migration ddl cutover rollback database' },
  { appId: 'admin', tab: 'admin-automation', label: 'Notifications & Integrations', keywords: 'notifications webhooks integrations erp jobs scheduler dlq automation' },
  { appId: 'portal', tab: 'my-verification', label: 'My Physical Verification', keywords: 'self audit verify custody' },
  { appId: 'portal', tab: 'my-assets', label: 'My Assigned Assets', keywords: 'personal custody clearance' },
];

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

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  isOpen,
  onClose,
  allowedApps,
  assets,
  onSelectWorkspace,
  onOpenApp,
  onSelectAsset,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isOpen) {
      setQuery('');
      setActiveIndex(0);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [isOpen]);

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();
    const list: PaletteItem[] = [];

    if (allowedApps.length > 1 && (!q || 'assetplus hub home enterprise asset hub'.includes(q))) {
      list.push({
        id: 'app-hub',
        group: 'Workspaces',
        title: 'Home — Enterprise Asset Hub',
        subtitle: 'Enterprise asset overview and quick navigation',
        onSelect: () => {
          onSelectWorkspace('hub');
          onClose();
        },
      });
    }

    const moduleMatches = MODULE_INDEX.filter((m) => {
      if (!allowedApps.includes(m.appId)) return false;
      if (!q) return true;
      const appName = HUB_APP_MAP[m.appId]?.name.toLowerCase() || '';
      return (
        m.label.toLowerCase().includes(q) ||
        m.keywords.includes(q) ||
        appName.includes(q)
      );
    }).slice(0, q ? 10 : 8);

    for (const m of moduleMatches) {
      list.push({
        id: `mod-${m.appId}-${m.tab}`,
        group: 'Modules',
        title: m.label,
        subtitle: HUB_APP_MAP[m.appId]?.name || m.appId,
        appId: m.appId,
        onSelect: () => {
          onOpenApp(m.appId, m.tab);
          onClose();
        },
      });
    }

    if (q.length >= 2) {
      const assetMatches = assets
        .filter((a) => {
          return (
            (a.name || '').toLowerCase().includes(q) ||
            (a.asset_number || '').toLowerCase().includes(q) ||
            (a.asset_tag || '').toLowerCase().includes(q) ||
            (a.serial_number || '').toLowerCase().includes(q) ||
            (a.category_name || '').toLowerCase().includes(q) ||
            (a.assigned_employee_name || '').toLowerCase().includes(q)
          );
        })
        .slice(0, 6);

      for (const a of assetMatches) {
        list.push({
          id: `asset-${a.id}`,
          group: 'Assets',
          title: a.name,
          subtitle: `${a.asset_number}${a.category_name ? ` · ${a.category_name}` : ''}${
            a.assigned_employee_name ? ` · ${a.assigned_employee_name}` : ''
          }`,
          meta: formatCompactINR(Number(a.netBookValue ?? a.acquisition_cost) || 0),
          onSelect: () => {
            onSelectAsset(a.id);
            onClose();
          },
        });
      }
    }

    return list;
  }, [query, allowedApps, assets, onSelectWorkspace, onOpenApp, onSelectAsset, onClose]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!isOpen) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (items.length ? (prev + 1) % items.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (items.length ? (prev - 1 + items.length) % items.length : 0));
    } else if (e.key === 'Enter' && items[activeIndex]) {
      e.preventDefault();
      items[activeIndex].onSelect();
    }
  };

  return (
    <div
      style={{ backgroundColor: 'var(--ap-overlay-backdrop)' }}
      className="fixed inset-0 z-50 backdrop-blur-xs flex items-start justify-center pt-16 sm:pt-24 px-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Global command search"
    >
      <div
        className="w-full max-w-xl ap-surface-elevated border rounded-lg shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-3 px-4 py-3 border-b ap-divider">
          <Search className="w-4 h-4 ap-text-muted shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to a module (Procurement, Finance, ITAM, Governance) or search asset tag..."
            className="flex-1 bg-transparent text-xs sm:text-sm ap-text placeholder:text-[var(--ap-input-placeholder)] focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="p-1 ap-text-muted hover:text-[var(--ap-text)] cursor-pointer"
              aria-label="Clear search"
            >
              <X className="w-4 h-4" />
            </button>
          )}
          <kbd className="hidden sm:inline-block px-1.5 py-0.5 text-[10px] font-mono ap-text-subtle border ap-divider rounded">
            ESC
          </kbd>
        </div>

        <div className="max-h-96 overflow-y-auto p-2 space-y-0.5">
          {items.length === 0 ? (
            <div className="py-10 text-center text-xs ap-text-muted">
              No matching workspaces, modules, or assets found for &ldquo;{query}&rdquo;.
            </div>
          ) : (
            items.map((item, idx) => {
              const showGroupHeader = idx === 0 || items[idx - 1].group !== item.group;
              const isSelected = idx === activeIndex;
              const AppIcon = item.appId ? APP_ICONS[item.appId] : item.id === 'app-hub' ? Home : Boxes;

              return (
                <React.Fragment key={item.id}>
                  {showGroupHeader && (
                    <div className="px-2.5 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider ap-text-subtle">
                      {item.group}
                    </div>
                  )}
                  <button
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={item.onSelect}
                    style={
                      isSelected
                        ? {
                            backgroundColor: 'var(--ap-primary-soft)',
                            color: 'var(--ap-text)',
                          }
                        : undefined
                    }
                    className={`w-full flex items-center justify-between gap-3 px-2.5 py-2 rounded-md text-left transition-colors cursor-pointer ${
                      isSelected ? '' : 'ap-text hover:bg-[var(--ap-surface-hover)]'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <AppIcon
                        className="w-4 h-4 shrink-0"
                        style={isSelected ? { color: 'var(--ap-primary)' } : undefined}
                      />
                      <div className="min-w-0">
                        <div className="text-xs font-semibold truncate">{item.title}</div>
                        <div className="text-[11px] ap-text-muted truncate">{item.subtitle}</div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {item.meta && (
                        <span
                          className="text-xs font-mono tabular-nums font-semibold"
                          style={{ color: 'var(--ap-success-text)' }}
                        >
                          {item.meta}
                        </span>
                      )}
                      {isSelected ? (
                        <CornerDownLeft
                          className="w-3.5 h-3.5"
                          style={{ color: 'var(--ap-primary)' }}
                        />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 ap-text-subtle" />
                      )}
                    </div>
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="px-4 py-2 border-t ap-divider ap-surface-subtle flex items-center justify-between text-[11px] ap-text-subtle">
          <span>Use ↑↓ to navigate, Enter to open</span>
          <span>Type 2+ characters to search live assets</span>
        </div>
      </div>
    </div>
  );
};
