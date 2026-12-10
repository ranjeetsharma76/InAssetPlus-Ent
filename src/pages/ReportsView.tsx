import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Employee, Asset, User, Company, AssetCategory, Site } from '../types/inasset.ts';
import { fetchJson, downloadAuthenticatedFile } from '../lib/api.ts';
import { formatCurrency, resolveCompanyCurrency } from '../lib/currency.ts';
import { appConfirm, appToast } from '../components/ui/FeedbackProvider.tsx';
import {
  Receipt,
  Hourglass,
  MapPin,
  UserCheck,
  Download,
  Filter,
  ArrowRightLeft,
  RotateCcw,
  Boxes,
  ChevronDown,
  Clock,
  Briefcase,
  ClipboardList,
  FileSpreadsheet,
  FileText,
  FileCheck2,
  ShieldCheck,
  CalendarClock,
  Printer,
} from 'lucide-react';
import { VerificationReportsSection } from '../components/VerificationReportsSection.tsx';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../components/grid/InAssetDataGrid.tsx';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import {
  PoReportPanel,
  PoReportFilterState,
  DEFAULT_PO_FILTERS,
  buildPoQueryParams,
} from '../components/reports/PoReportPanel.tsx';
import { SignOffDocumentsPanel } from '../components/reports/SignOffDocumentsPanel.tsx';
import { AuditEvidencePackPanel } from '../components/reports/AuditEvidencePackPanel.tsx';
import { ScheduledReportsPanel } from '../components/reports/ScheduledReportsPanel.tsx';
import { isCategoryAllowedInDomain } from '../../shared/assetDomainPolicy.ts';

interface ReportsViewProps {
  currentUser: User | null;
  employees: Employee[];
  companies: Company[];
  categories: AssetCategory[];
  sites: Site[];
  selectedCompanyId: number | null;
  onSelectAsset: (assetId: number) => void;
  onOpenCustodyModal: (asset: Asset) => void;
  asOfDate: string;
  refreshTrigger?: number;
  domain?: 'ITAM' | 'EAM' | 'ALL';
}

interface ExportActionItem {
  label: string;
  description: string;
  format: 'csv' | 'xlsx';
  onClick: () => void;
}

export const ReportsView: React.FC<ReportsViewProps> = ({
  currentUser,
  employees,
  companies,
  categories,
  sites,
  selectedCompanyId,
  onSelectAsset,
  onOpenCustodyModal,
  asOfDate,
  refreshTrigger = 0,
  domain = 'ALL',
}) => {
  const [activeReportTab, setActiveReportTab] = useState<
    'po' | 'age' | 'location' | 'custody' | 'verification' | 'signoff' | 'audit_pack' | 'schedules'
  >('po');
  const [signOffInit, setSignOffInit] = useState<{ mode: 'clearance' | 'verification'; employeeId?: number | null }>({
    mode: 'clearance',
    employeeId: null,
  });
  const domainQueryParam = domain === 'ITAM' || domain === 'EAM' ? `&asset_domain=${domain}` : '';

  const entityCurrency = useMemo(
    () => resolveCompanyCurrency(companies, selectedCompanyId ?? currentUser?.company_id ?? null),
    [companies, selectedCompanyId, currentUser?.company_id]
  );

  const fmtMoney = useCallback(
    (val: number | string | undefined, code?: string) => formatCurrency(val, code || entityCurrency.code),
    [entityCurrency.code]
  );

  // Export dropdown state
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  useEffect(() => {
    setExportMenuOpen(false);
  }, [activeReportTab]);

  // ==========================================
  // TAB 1: PO-WISE FILTER SYNC (FOR EXPORT PARITY)
  // ==========================================
  const [activePoFilters, setActivePoFilters] = useState<PoReportFilterState>(DEFAULT_PO_FILTERS);
  const handlePoFiltersChange = useCallback((next: PoReportFilterState) => {
    setActivePoFilters(next);
  }, []);

  // ==========================================
  // TAB 2: AGE-WISE COHORTS STATE
  // ==========================================
  const [ageData, setAgeData] = useState<any>(null);
  const [ageLoading, setAgeLoading] = useState(false);
  const [ageCategoryFilter, setAgeCategoryFilter] = useState<number | 'ALL'>('ALL');
  const [ageSiteFilter, setAgeSiteFilter] = useState<number | 'ALL'>('ALL');
  const [selectedAgeCohort, setSelectedAgeCohort] = useState<string | null>(null);

  const loadAgeReports = async () => {
    try {
      setAgeLoading(true);
      let url = `/api/reports/age?as_of_date=${asOfDate}${domainQueryParam}`;
      if (selectedCompanyId) url += `&company_id=${selectedCompanyId}`;
      if (ageCategoryFilter !== 'ALL') url += `&category_id=${ageCategoryFilter}`;
      if (ageSiteFilter !== 'ALL') url += `&site_id=${ageSiteFilter}`;

      const res = await fetchJson<any>(url);
      setAgeData(res);
      if (!selectedAgeCohort && res.brackets?.length > 0) {
        setSelectedAgeCohort(res.brackets[0].id);
      }
    } catch (err) {
      console.error('Failed to load age cohorts', err);
    } finally {
      setAgeLoading(false);
    }
  };

  // ==========================================
  // TAB 3: LOCATION ROLLUP STATE
  // ==========================================
  const [locationData, setLocationData] = useState<any>(null);
  const [locationLoading, setLocationLoading] = useState(false);
  const [selectedSiteId, setSelectedSiteId] = useState<number | null>(null);

  const loadLocationReports = async () => {
    try {
      setLocationLoading(true);
      const params: string[] = [];
      if (selectedCompanyId) params.push(`company_id=${selectedCompanyId}`);
      if (domain === 'ITAM' || domain === 'EAM') params.push(`asset_domain=${domain}`);
      const qs = params.length > 0 ? `?${params.join('&')}` : '';
      const res = await fetchJson<any>(`/api/reports/location${qs}`);
      setLocationData(res);
      if (res.sites?.length > 0) {
        const stillValid = res.sites.some((s: any) => s.site_id === selectedSiteId);
        if (!stillValid) {
          setSelectedSiteId(res.sites[0].site_id);
        }
      } else {
        setSelectedSiteId(null);
      }
    } catch (err) {
      console.error('Failed to load location reports', err);
    } finally {
      setLocationLoading(false);
    }
  };

  // ==========================================
  // TAB 4: CUSTODIAN & CLEARANCE STATE
  // ==========================================
  const [selectedEmpId, setSelectedEmpId] = useState<number | null>(null);
  const [custodyProfile, setCustodyProfile] = useState<any>(null);
  const [custodyAssets, setCustodyAssets] = useState<Asset[]>([]);
  const [custodySummary, setCustodySummary] = useState<any>(null);
  const [custodyLoading, setCustodyLoading] = useState(false);

  const defaultEmployee =
    employees.find((e) => {
      if (currentUser?.employee_id && e.id === currentUser.employee_id) return true;
      if (
        currentUser?.display_name &&
        e.display_name.toLowerCase().includes(currentUser.display_name.toLowerCase().split(' ')[0])
      ) {
        return true;
      }
      return false;
    }) ||
    employees[0] ||
    null;

  const effectiveEmpId = selectedEmpId || defaultEmployee?.id || null;

  const loadCustodyData = async (empId: number) => {
    try {
      setCustodyLoading(true);
      const res = await fetchJson<{ employee: any; assets: Asset[]; summary: any }>(
        `/api/employees/${empId}/allocated-assets?as_of_date=${asOfDate}`
      );
      setCustodyProfile(res.employee);
      const rawAssets = res.assets || [];
      const scopedAssets =
        domain === 'ITAM'
          ? rawAssets.filter((a) => (a.asset_domain || 'ITAM') === 'ITAM')
          : domain === 'EAM'
          ? rawAssets.filter((a) => a.asset_domain === 'EAM')
          : rawAssets;
      setCustodyAssets(scopedAssets);
      const scopedNbv = scopedAssets.reduce((sum, a) => sum + (Number(a.netBookValue) || 0), 0);
      setCustodySummary({
        totalAssetsCount: scopedAssets.length,
        totalNetBookValue: scopedNbv,
      });
    } catch (err) {
      console.error('Failed to load custody data', err);
      setCustodyAssets([]);
      setCustodySummary(null);
    } finally {
      setCustodyLoading(false);
    }
  };

  useEffect(() => {
    if (activeReportTab === 'age') loadAgeReports();
    else if (activeReportTab === 'location') loadLocationReports();
    else if (activeReportTab === 'custody' && effectiveEmpId) loadCustodyData(effectiveEmpId);
  }, [activeReportTab, selectedCompanyId, asOfDate, refreshTrigger, domain]);

  useEffect(() => {
    if (activeReportTab === 'age') {
      loadAgeReports();
    }
  }, [ageCategoryFilter, ageSiteFilter]);

  useEffect(() => {
    if (activeReportTab === 'custody' && effectiveEmpId) {
      loadCustodyData(effectiveEmpId);
    }
  }, [effectiveEmpId, domain]);

  // Handle return to stock from Custody Handover tab
  const handleReturnToStock = async (asset: Asset) => {
    const confirmed = await appConfirm({
      title: 'Return Asset to Warehouse',
      message: `Return ${asset.asset_tag} (${asset.name}) back to warehouse stock?`,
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
          notes: `Returned to warehouse from custodian ${custodyProfile?.display_name || 'employee'}`,
        }),
      });
      if (effectiveEmpId) loadCustodyData(effectiveEmpId);
      appToast.success(`${asset.asset_tag} returned to warehouse stock.`);
    } catch (err: any) {
      appToast.error(`Return failed: ${err.message}`);
    }
  };

  const reportCustodyColumns = useMemo<ExtendedColumnDefinition<Asset>[]>(
    () => [
      {
        id: 'asset_tag',
        label: 'Asset Tag',
        minWidth: 120,
        width: 140,
        sortable: true,
        filterType: 'text',
        accessor: (asset) => asset.asset_tag || asset.asset_number,
        cell: (asset) => (
          <button
            type="button"
            className="font-mono font-bold text-indigo-600 dark:text-indigo-400 cursor-pointer hover:underline text-left"
            onClick={(e) => {
              e.stopPropagation();
              onSelectAsset(asset.id);
            }}
          >
            {asset.asset_tag || asset.asset_number}
          </button>
        ),
      },
      {
        id: 'name',
        label: 'Asset Name',
        minWidth: 180,
        width: 240,
        sortable: true,
        filterType: 'text',
        accessor: (asset) => `${asset.name} ${asset.manufacturer || ''} ${asset.model || ''}`,
        cell: (asset) => (
          <div>
            <div className="font-semibold text-slate-900 dark:text-slate-100">{asset.name}</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              {asset.manufacturer} {asset.model}
            </div>
          </div>
        ),
      },
      {
        id: 'category_name',
        label: 'Category',
        minWidth: 130,
        width: 160,
        sortable: true,
        filterType: 'text',
        accessor: (asset) => asset.category_name || '',
        cell: (asset) => <span className="text-slate-600 dark:text-slate-400">{asset.category_name}</span>,
      },
      {
        id: 'serial_number',
        label: 'Serial No',
        minWidth: 120,
        width: 140,
        sortable: true,
        filterType: 'text',
        accessor: (asset) => asset.serial_number || '',
        cell: (asset) => (
          <span className="font-mono text-slate-600 dark:text-slate-400 text-[11px]">{asset.serial_number || '—'}</span>
        ),
      },
      {
        id: 'acquisition_cost',
        label: 'Original Cost',
        minWidth: 120,
        width: 140,
        sortable: true,
        filterType: 'numberRange',
        align: 'right',
        accessor: (asset) => Number(asset.acquisition_cost) || 0,
        cell: (asset) => (
          <span className="font-mono tabular-nums font-semibold text-slate-800 dark:text-slate-200">
            {fmtMoney(asset.acquisition_cost, asset.currency_code)}
          </span>
        ),
      },
      {
        id: 'netBookValue',
        label: 'Net Book Value',
        minWidth: 120,
        width: 140,
        sortable: true,
        filterType: 'numberRange',
        align: 'right',
        accessor: (asset) => Number(asset.netBookValue) || 0,
        cell: (asset) => (
          <span className="font-mono tabular-nums font-bold text-indigo-600 dark:text-indigo-400">
            {fmtMoney(asset.netBookValue, asset.currency_code)}
          </span>
        ),
      },
      {
        id: 'actions',
        label: 'Actions',
        minWidth: 160,
        width: 180,
        sortable: false,
        align: 'center',
        accessor: (asset) => asset.asset_number,
        cell: (asset) => (
          <div className="flex items-center justify-center gap-1.5" onClick={(e) => e.stopPropagation()}>
            {currentUser?.role_code !== 'Viewer' && (
              <button
                type="button"
                onClick={() => onOpenCustodyModal(asset)}
                className="px-2 py-1 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded text-[11px] font-medium text-slate-700 dark:text-slate-300 flex items-center gap-1 shadow-2xs cursor-pointer"
                title="Transfer to another custodian"
              >
                <ArrowRightLeft className="w-3 h-3 text-indigo-600 dark:text-indigo-400" />
                <span>Transfer</span>
              </button>
            )}
            {currentUser?.role_code !== 'Viewer' && (
              <button
                type="button"
                onClick={() => handleReturnToStock(asset)}
                className="px-2 py-1 bg-white dark:bg-slate-900 hover:bg-amber-50 dark:hover:bg-amber-950/60 border border-amber-300 dark:border-amber-800/70 rounded text-[11px] font-medium text-amber-700 dark:text-amber-300 flex items-center gap-1 shadow-2xs cursor-pointer"
                title="Return asset to warehouse inventory"
              >
                <RotateCcw className="w-3 h-3 text-amber-600 dark:text-amber-400" />
                <span>Return</span>
              </button>
            )}
          </div>
        ),
      },
    ],
    [currentUser, onSelectAsset, onOpenCustodyModal, fmtMoney]
  );

  const reportHeader =
    domain === 'ITAM'
      ? {
          title: 'ITAM Reports & Custody Audit',
          badge: { label: 'ITAM · PO, Refresh & Clearance', tone: 'blue' as const },
          description:
            'IT hardware purchase orders, endpoint refresh vintage cohorts, office location distribution, and employee IT clearance certificates.',
          btnCls: 'bg-blue-600 hover:bg-blue-700 text-white',
        }
      : domain === 'EAM'
      ? {
          title: 'EAM Reports & Facility Rollups',
          badge: { label: 'EAM · Plant, Age & Site Intelligence', tone: 'amber' as const },
          description:
            'Enterprise physical asset PO capitalization, equipment useful-life cohorts, plant/facility rollups, and site verification reports.',
          btnCls: 'bg-amber-600 hover:bg-amber-700 text-white',
        }
      : {
          title: 'Unified Operational Reports',
          badge: { label: 'Cross-Domain · ITAM & EAM Intelligence', tone: 'indigo' as const },
          description:
            'Aggregated cross-domain audit registers by Purchase Order, Age Cohorts, Facility Location, and Custodian Clearance Certificates.',
          btnCls: 'bg-indigo-600 hover:bg-indigo-700 text-white',
        };

  // ==========================================
  // STRICT WYSIWYG EXPORT BUILDERS
  // ==========================================
  const effectiveCompanyId = selectedCompanyId ?? currentUser?.company_id ?? null;
  const domainPrefix = domain === 'ALL' ? '' : `${domain}_`;

  const triggerDownload = (url: string, filename: string) => {
    setExportMenuOpen(false);
    downloadAuthenticatedFile(url, filename).catch((err) => appToast.error(`Export failed: ${err.message}`));
  };

  const activeSiteObj = locationData?.sites?.find((s: any) => s.site_id === selectedSiteId) || null;
  const activeCohortObj = ageData?.brackets?.find((b: any) => b.id === selectedAgeCohort) || null;

  const exportMenuItems: ExportActionItem[] = useMemo(() => {
    if (activeReportTab === 'po') {
      const makePoUrl = (ext: 'csv' | 'xlsx', view: 'summary' | 'detail') => {
        const qs = buildPoQueryParams(activePoFilters, {
          asOfDate,
          companyId: effectiveCompanyId,
          domain,
        });
        qs.set('type', 'po');
        qs.set('view', view);
        return `/api/reports/export.${ext}?${qs.toString()}`;
      };
      return [
        {
          label: 'PO Summary (CSV)',
          description: 'Grouped by PO matching visible cards & filters',
          format: 'csv',
          onClick: () => triggerDownload(makePoUrl('csv', 'summary'), `${domainPrefix}PO_Summary_${asOfDate}.csv`),
        },
        {
          label: 'PO Summary (Excel)',
          description: 'Grouped PO totals formatted as .xlsx workbook',
          format: 'xlsx',
          onClick: () => triggerDownload(makePoUrl('xlsx', 'summary'), `${domainPrefix}PO_Summary_${asOfDate}.xlsx`),
        },
        {
          label: 'PO Asset Line-Items (CSV)',
          description: 'Individual assets inside the filtered POs',
          format: 'csv',
          onClick: () => triggerDownload(makePoUrl('csv', 'detail'), `${domainPrefix}PO_Asset_Detail_${asOfDate}.csv`),
        },
        {
          label: 'PO Asset Line-Items (Excel)',
          description: 'Individual assets inside filtered POs (.xlsx)',
          format: 'xlsx',
          onClick: () => triggerDownload(makePoUrl('xlsx', 'detail'), `${domainPrefix}PO_Asset_Detail_${asOfDate}.xlsx`),
        },
      ];
    }

    if (activeReportTab === 'age') {
      const makeAgeUrl = (ext: 'csv' | 'xlsx', view: 'summary' | 'detail', cohortId?: string | null) => {
        const qs = new URLSearchParams();
        qs.set('type', 'age');
        qs.set('view', view);
        qs.set('as_of_date', asOfDate);
        if (effectiveCompanyId) qs.set('company_id', String(effectiveCompanyId));
        if (domain === 'ITAM' || domain === 'EAM') qs.set('asset_domain', domain);
        if (ageCategoryFilter !== 'ALL') qs.set('category_id', String(ageCategoryFilter));
        if (ageSiteFilter !== 'ALL') qs.set('site_id', String(ageSiteFilter));
        if (cohortId) qs.set('cohort', cohortId);
        return `/api/reports/export.${ext}?${qs.toString()}`;
      };
      const items: ExportActionItem[] = [];
      if (activeCohortObj) {
        items.push(
          {
            label: `Selected Cohort: ${activeCohortObj.label} (CSV)`,
            description: `Exports only the ${activeCohortObj.count} asset(s) currently shown`,
            format: 'csv',
            onClick: () =>
              triggerDownload(
                makeAgeUrl('csv', 'detail', activeCohortObj.id),
                `${domainPrefix}Age_${activeCohortObj.id}_${asOfDate}.csv`
              ),
          },
          {
            label: `Selected Cohort: ${activeCohortObj.label} (Excel)`,
            description: `Excel extract for active ${activeCohortObj.label} bracket`,
            format: 'xlsx',
            onClick: () =>
              triggerDownload(
                makeAgeUrl('xlsx', 'detail', activeCohortObj.id),
                `${domainPrefix}Age_${activeCohortObj.id}_${asOfDate}.xlsx`
              ),
          }
        );
      }
      items.push(
        {
          label: 'Cohort Summary Table (Excel)',
          description: '4 vintage brackets with counts & capital basis',
          format: 'xlsx',
          onClick: () => triggerDownload(makeAgeUrl('xlsx', 'summary', null), `${domainPrefix}Age_Cohort_Summary_${asOfDate}.xlsx`),
        },
        {
          label: 'All Cohorts Asset Detail (CSV)',
          description: 'All filtered assets across all 4 age brackets',
          format: 'csv',
          onClick: () => triggerDownload(makeAgeUrl('csv', 'detail', null), `${domainPrefix}Age_All_Assets_${asOfDate}.csv`),
        }
      );
      return items;
    }

    if (activeReportTab === 'location') {
      const makeLocUrl = (ext: 'csv' | 'xlsx', view: 'summary' | 'detail', siteId?: number | null) => {
        const qs = new URLSearchParams();
        qs.set('type', 'location');
        qs.set('view', view);
        qs.set('as_of_date', asOfDate);
        if (effectiveCompanyId) qs.set('company_id', String(effectiveCompanyId));
        if (domain === 'ITAM' || domain === 'EAM') qs.set('asset_domain', domain);
        if (siteId) qs.set('site_id', String(siteId));
        return `/api/reports/export.${ext}?${qs.toString()}`;
      };
      const items: ExportActionItem[] = [];
      if (activeSiteObj) {
        items.push(
          {
            label: `Selected Site: ${activeSiteObj.site_code} (CSV)`,
            description: `Exports only ${activeSiteObj.site_name} (${activeSiteObj.asset_count} assets)`,
            format: 'csv',
            onClick: () =>
              triggerDownload(
                makeLocUrl('csv', 'detail', activeSiteObj.site_id),
                `${domainPrefix}Location_${activeSiteObj.site_code}_${asOfDate}.csv`
              ),
          },
          {
            label: `Selected Site: ${activeSiteObj.site_code} (Excel)`,
            description: `Excel register strictly for ${activeSiteObj.site_name}`,
            format: 'xlsx',
            onClick: () =>
              triggerDownload(
                makeLocUrl('xlsx', 'detail', activeSiteObj.site_id),
                `${domainPrefix}Location_${activeSiteObj.site_code}_${asOfDate}.xlsx`
              ),
          }
        );
      }
      items.push(
        {
          label: 'All Sites Summary Rollup (Excel)',
          description: 'One row per facility with unit count & asset value',
          format: 'xlsx',
          onClick: () => triggerDownload(makeLocUrl('xlsx', 'summary', null), `${domainPrefix}Location_Summary_${asOfDate}.xlsx`),
        },
        {
          label: 'All Sites Asset Register (CSV)',
          description: 'Every non-disposed asset across all sites',
          format: 'csv',
          onClick: () => triggerDownload(makeLocUrl('csv', 'detail', null), `${domainPrefix}Location_All_Assets_${asOfDate}.csv`),
        }
      );
      return items;
    }

    if (activeReportTab === 'custody' && effectiveEmpId) {
      const qs = new URLSearchParams();
      qs.set('as_of_date', asOfDate);
      if (domain === 'ITAM' || domain === 'EAM') qs.set('asset_domain', domain);
      const empCode = custodyProfile?.employee_number || 'Sheet';
      return [
        {
          label: 'Clearance Sign-Off Sheet (CSV)',
          description: `Matches visible ${domain === 'ALL' ? 'all-domain' : domain} custody & NBV as of ${asOfDate}`,
          format: 'csv',
          onClick: () =>
            triggerDownload(
              `/api/employees/${effectiveEmpId}/clearance-sheet/export.csv?${qs.toString()}`,
              `Clearance_${empCode}_${domainPrefix}${asOfDate}.csv`
            ),
        },
        {
          label: 'Clearance Sign-Off Sheet (Excel)',
          description: `Excel handover register with NBV as of ${asOfDate}`,
          format: 'xlsx',
          onClick: () =>
            triggerDownload(
              `/api/employees/${effectiveEmpId}/clearance-sheet/export.xlsx?${qs.toString()}`,
              `Clearance_${empCode}_${domainPrefix}${asOfDate}.xlsx`
            ),
        },
      ];
    }

    return [];
  }, [
    activeReportTab,
    activePoFilters,
    asOfDate,
    effectiveCompanyId,
    domain,
    domainPrefix,
    ageCategoryFilter,
    ageSiteFilter,
    activeCohortObj,
    activeSiteObj,
    effectiveEmpId,
    custodyProfile?.employee_number,
  ]);

  return (
    <div className="space-y-6">
      <div className="print:hidden">
      <InAssetPageHeader
        title={reportHeader.title}
        badge={reportHeader.badge}
        description={reportHeader.description}
        asOfDate={asOfDate}
        actions={
          exportMenuItems.length > 0 ? (
            <div className="relative" ref={exportMenuRef}>
              <button
                type="button"
                onClick={() => setExportMenuOpen((o) => !o)}
                className={`flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold shadow-xs transition cursor-pointer ${reportHeader.btnCls}`}
              >
                <Download className="w-4 h-4" />
                <span>Export Report</span>
                <ChevronDown className="w-3.5 h-3.5 opacity-80" />
              </button>

              {exportMenuOpen && (
                <div className="absolute right-0 mt-1.5 w-72 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl z-40 py-1.5 overflow-hidden">
                  <div className="px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400 border-b border-slate-100 dark:border-slate-800">
                    WYSIWYG Export Options
                  </div>
                  {exportMenuItems.map((item, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={item.onClick}
                      className="w-full px-3 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800/80 transition flex items-start gap-2.5 cursor-pointer"
                    >
                      {item.format === 'xlsx' ? (
                        <FileSpreadsheet className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                      ) : (
                        <FileText className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
                      )}
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-slate-900 dark:text-slate-100 leading-tight">
                          {item.label}
                        </div>
                        <div className="text-[10.5px] text-slate-500 dark:text-slate-400 mt-0.5 leading-snug">
                          {item.description}
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : undefined
        }
        tabs={[
          { id: 'po', label: 'PO-Wise Spend', icon: Receipt },
          { id: 'age', label: 'Age & Vintage', icon: Hourglass },
          { id: 'location', label: 'Location Rollup', icon: MapPin },
          { id: 'custody', label: 'Custodian Custody', icon: UserCheck },
          { id: 'verification', label: 'Verification Reports', icon: ClipboardList },
          { id: 'signoff', label: 'Sign-Off Certificates', icon: FileCheck2 },
          { id: 'audit_pack', label: 'Audit Evidence Packs', icon: ShieldCheck },
          { id: 'schedules', label: 'Scheduled Reports', icon: CalendarClock },
        ]}
        activeTab={activeReportTab}
        onTabChange={(id) => setActiveReportTab(id as any)}
      />
      </div>

      {/* ========================================================= */}
      {/* 1. PO-WISE REPORT VIEW (SERVER PAGINATED + SAVED FILTERS) */}
      {/* ========================================================= */}
      {activeReportTab === 'po' && (
        <PoReportPanel
          selectedCompanyId={selectedCompanyId}
          asOfDate={asOfDate}
          domain={domain}
          currencyCode={entityCurrency.code}
          userId={currentUser?.id}
          refreshTrigger={refreshTrigger}
          onSelectAsset={onSelectAsset}
          onFiltersChange={handlePoFiltersChange}
        />
      )}

      {/* ========================================================= */}
      {/* 2. AGE & VINTAGE COHORTS VIEW */}
      {/* ========================================================= */}
      {activeReportTab === 'age' && (
        <div className="space-y-6">
          <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-4 shadow-2xs">
            <div className="flex items-center gap-3 flex-wrap">
              <span className="text-xs font-bold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                <Filter className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                <span>Filter Cohort Distribution:</span>
              </span>

              <select
                value={ageCategoryFilter}
                onChange={(e) =>
                  setAgeCategoryFilter(e.target.value === 'ALL' ? 'ALL' : Number(e.target.value))
                }
                className="px-3 py-1.5 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-indigo-500 font-medium"
              >
                <option value="ALL">All Categories</option>
                {categories
                  .filter((c) => domain === 'ALL' || isCategoryAllowedInDomain(c, domain))
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </select>

              <select
                value={ageSiteFilter}
                onChange={(e) =>
                  setAgeSiteFilter(e.target.value === 'ALL' ? 'ALL' : Number(e.target.value))
                }
                className="px-3 py-1.5 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-indigo-500 font-medium"
              >
                <option value="ALL">All Sites / Facilities</option>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="text-xs text-slate-500 dark:text-slate-400">
              Valuation Reference: <span className="font-mono font-bold text-slate-800 dark:text-slate-200">{asOfDate}</span>
            </div>
          </div>

          {ageLoading ? (
            <div className="py-16 text-center text-slate-400 text-xs">
              <Clock className="w-5 h-5 animate-spin mx-auto mb-2 text-indigo-600 dark:text-indigo-400" />
              Calculating asset vintage distribution...
            </div>
          ) : !ageData?.brackets ? (
            <div className="py-16 text-center text-slate-400 text-xs">No age data available.</div>
          ) : (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                {ageData.brackets.map((b: any) => {
                  const isSelected = selectedAgeCohort === b.id;
                  return (
                    <div
                      key={b.id}
                      onClick={() => setSelectedAgeCohort(b.id)}
                      className={`p-5 rounded-2xl border transition cursor-pointer flex flex-col justify-between ${
                        isSelected
                          ? 'bg-white dark:bg-slate-900 border-indigo-600 ring-2 ring-indigo-500/20 shadow-md'
                          : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-600 shadow-2xs'
                      }`}
                    >
                      <div>
                        <div className="flex items-center justify-between mb-2">
                          <span className="font-bold text-slate-900 dark:text-slate-100 text-sm">{b.label}</span>
                          <span className="w-3 h-3 rounded-full" style={{ backgroundColor: b.color }} />
                        </div>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 mb-3">{b.sublabel}</p>

                        <div className="text-3xl font-extrabold text-slate-900 dark:text-slate-100 font-mono">
                          {b.count} <span className="text-xs font-semibold text-slate-400">assets</span>
                        </div>

                        <div className="w-full h-1.5 bg-slate-100 dark:bg-slate-800 rounded-full my-2.5 overflow-hidden">
                          <div
                            className="h-full rounded-full transition-all duration-500"
                            style={{ width: `${b.percentageOfCount}%`, backgroundColor: b.color }}
                          />
                        </div>

                        <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                          <span>{b.percentageOfCount}% of Fleet</span>
                          <span>{b.percentageOfCost}% of Capital</span>
                        </div>
                      </div>

                      <div className="pt-3 mt-3 border-t border-slate-100 dark:border-slate-800 text-xs">
                        <span className="text-[10px] uppercase font-semibold text-slate-400 block">
                          Capitalized Basis
                        </span>
                        <span className="font-mono font-bold text-slate-900 dark:text-slate-100">
                          {fmtMoney(b.totalAcquisitionCost)}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>

              {activeCohortObj && (
                <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-6 space-y-4">
                  <div className="flex items-center justify-between flex-wrap gap-3">
                    <div>
                      <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                        <Hourglass className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                        <span>
                          {activeCohortObj.label} Assets ({activeCohortObj.assets.length} Units)
                        </span>
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">{activeCohortObj.sublabel}</p>
                    </div>

                    <div className="text-xs text-slate-500 dark:text-slate-400">
                      Total Cohort Value:{' '}
                      <strong className="text-slate-900 dark:text-slate-100 font-mono">
                        {fmtMoney(activeCohortObj.totalAcquisitionCost)}
                      </strong>
                    </div>
                  </div>

                  <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto shadow-2xs">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-semibold">
                        <tr>
                          <th className="py-2.5 px-3">Asset Tag</th>
                          <th className="py-2.5 px-3">Name & Model</th>
                          <th className="py-2.5 px-3">Category</th>
                          <th className="py-2.5 px-3">Acquisition Date</th>
                          <th className="py-2.5 px-3 text-center">Calculated Age</th>
                          <th className="py-2.5 px-3 text-right">Original Cost</th>
                          <th className="py-2.5 px-3">Location & Custodian</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                        {activeCohortObj.assets.map((asset: any) => (
                          <tr key={asset.id} className="hover:bg-slate-50 dark:hover:bg-slate-800 transition">
                            <td className="py-2.5 px-3 font-mono font-bold text-indigo-600 dark:text-indigo-400">
                              <button
                                type="button"
                                className="cursor-pointer hover:underline text-left"
                                onClick={() => onSelectAsset(asset.id)}
                              >
                                {asset.asset_tag || asset.asset_number}
                              </button>
                            </td>
                            <td className="py-2.5 px-3">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">{asset.name}</div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                {asset.manufacturer} {asset.model}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">{asset.category_name}</td>
                            <td className="py-2.5 px-3 font-mono text-slate-600 dark:text-slate-400">
                              {asset.acquisition_date}
                            </td>
                            <td className="py-2.5 px-3 text-center">
                              <span className="font-mono font-bold px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200">
                                {asset.ageYears} Yrs
                              </span>
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono font-semibold text-slate-900 dark:text-slate-100">
                              {fmtMoney(asset.acquisition_cost, asset.currency_code)}
                            </td>
                            <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">
                              <div className="font-medium text-slate-800 dark:text-slate-200">{asset.site_name}</div>
                              <div className="text-[11px] text-slate-400">
                                {asset.custodian_name || 'Unassigned'}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ========================================================= */}
      {/* 3. LOCATION & FACILITY ROLLUP VIEW */}
      {/* ========================================================= */}
      {activeReportTab === 'location' && (
        <div className="space-y-6">
          <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex items-center justify-between flex-wrap gap-3">
            <div>
              <h3 className="text-xs font-bold text-slate-800 dark:text-slate-200 uppercase tracking-wider">
                Geographic & Facility Campus Distribution
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Rollup of fixed assets, machinery, and IT workstations across sites, campuses, and rooms.
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs">
              <span className="font-semibold text-slate-600 dark:text-slate-400">Total Sites:</span>
              <span className="font-mono font-bold text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-900 px-2 py-0.5 rounded border border-slate-200 dark:border-slate-800">
                {locationData?.totalSites || 0}
              </span>
            </div>
          </div>

          {locationLoading ? (
            <div className="py-16 text-center text-slate-400 text-xs">
              <Clock className="w-5 h-5 animate-spin mx-auto mb-2 text-indigo-600 dark:text-indigo-400" />
              Calculating location rollup...
            </div>
          ) : !locationData?.sites ? (
            <div className="py-16 text-center text-slate-400 text-xs">No location data found.</div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              <div className="space-y-3">
                {locationData.sites.map((s: any) => {
                  const isSelected = selectedSiteId === s.site_id;
                  return (
                    <div
                      key={s.site_id}
                      onClick={() => setSelectedSiteId(s.site_id)}
                      className={`p-4 rounded-xl border transition cursor-pointer ${
                        isSelected
                          ? 'bg-white dark:bg-slate-900 border-indigo-600 ring-2 ring-indigo-500/20 shadow-xs'
                          : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-600'
                      }`}
                    >
                      <div className="flex items-start justify-between">
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-slate-900 dark:text-slate-100 text-sm">{s.site_name}</span>
                            <span className="font-mono text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                              {s.site_code}
                            </span>
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                            {s.city}, {s.state_region}
                          </div>
                        </div>
                        <div className="text-right">
                          <span className="font-mono font-bold text-indigo-600 dark:text-indigo-400 text-sm block">
                            {s.asset_count} Assets
                          </span>
                          <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
                            {fmtMoney(s.total_acquisition_cost)}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="lg:col-span-2">
                {activeSiteObj && (
                  <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-6 space-y-4">
                    <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3 flex-wrap gap-2">
                      <div>
                        <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">{activeSiteObj.site_name}</h3>
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          {activeSiteObj.city} • Total Asset Base: {fmtMoney(activeSiteObj.total_acquisition_cost)}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          const qs = new URLSearchParams();
                          qs.set('type', 'location');
                          qs.set('view', 'detail');
                          qs.set('as_of_date', asOfDate);
                          qs.set('site_id', String(activeSiteObj.site_id));
                          if (effectiveCompanyId) qs.set('company_id', String(effectiveCompanyId));
                          if (domain === 'ITAM' || domain === 'EAM') qs.set('asset_domain', domain);
                          triggerDownload(
                            `/api/reports/export.csv?${qs.toString()}`,
                            `${domainPrefix}Location_${activeSiteObj.site_code}_${asOfDate}.csv`
                          );
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                        <span>Export {activeSiteObj.site_code} CSV</span>
                      </button>
                    </div>

                    <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto shadow-2xs">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-semibold">
                          <tr>
                            <th className="py-2.5 px-3">Asset Tag</th>
                            <th className="py-2.5 px-3">Asset Name</th>
                            <th className="py-2.5 px-3">Category</th>
                            <th className="py-2.5 px-3">Room / Specific Floor</th>
                            <th className="py-2.5 px-3">Department</th>
                            <th className="py-2.5 px-3 text-right">Cost</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                          {activeSiteObj.assets.map((a: any) => (
                            <tr key={a.id} className="hover:bg-slate-50 dark:hover:bg-slate-800 transition">
                              <td className="py-2.5 px-3 font-mono font-bold text-indigo-600 dark:text-indigo-400">
                                <button
                                  type="button"
                                  className="cursor-pointer hover:underline text-left"
                                  onClick={() => onSelectAsset(a.id)}
                                >
                                  {a.asset_tag || a.asset_number}
                                </button>
                              </td>
                              <td className="py-2.5 px-3 font-semibold text-slate-800 dark:text-slate-200">{a.name}</td>
                              <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">{a.category_name}</td>
                              <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300 font-medium">
                                {a.location_text}
                              </td>
                              <td className="py-2.5 px-3 text-slate-500 dark:text-slate-400">{a.department_name}</td>
                              <td className="py-2.5 px-3 text-right font-mono font-semibold text-slate-900 dark:text-slate-100">
                                {fmtMoney(a.acquisition_cost)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ========================================================= */}
      {/* 4. CUSTODIAN HANDOVER & CLEARANCE VIEW */}
      {/* ========================================================= */}
      {activeReportTab === 'custody' && (
        <div className="space-y-6">
          <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs flex items-center justify-between flex-wrap gap-4">
            <div className="flex items-center gap-3 flex-1 min-w-[280px]">
              <span className="text-xs font-bold text-slate-700 dark:text-slate-300 whitespace-nowrap">
                Select Custodian:
              </span>
              <select
                value={effectiveEmpId || ''}
                onChange={(e) => setSelectedEmpId(Number(e.target.value))}
                className="w-full max-w-md px-3 py-2 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:outline-hidden font-medium"
              >
                {employees.map((emp) => (
                  <option key={emp.id} value={emp.id}>
                    {emp.first_name} {emp.last_name || ''} ({emp.employee_number}) — {emp.job_title || 'Employee'}
                  </option>
                ))}
              </select>
            </div>

            {custodyProfile && (
              <div className="flex items-center gap-3 text-xs">
                <div className="px-3 py-1.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-100 dark:border-indigo-800/70 text-indigo-800 dark:text-indigo-300 font-semibold flex items-center gap-2">
                  <Boxes className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                  <span>{custodySummary?.totalAssetsCount ?? custodyAssets.length} Allocated Assets</span>
                </div>
                <div className="px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 font-mono font-bold">
                  NBV: {fmtMoney(custodySummary?.totalNetBookValue ?? 0)}
                </div>
              </div>
            )}
          </div>

          {custodyLoading ? (
            <div className="py-16 text-center text-slate-400 text-xs">
              <Clock className="w-5 h-5 animate-spin mx-auto mb-2 text-indigo-600 dark:text-indigo-400" />
              Loading employee custody records...
            </div>
          ) : !custodyProfile ? (
            <div className="py-16 text-center text-slate-400 text-xs">Select an employee to view custody.</div>
          ) : (
            <>
              <div className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 rounded-xl p-5 shadow-xs border border-slate-200 dark:border-slate-800 flex items-center justify-between flex-wrap gap-4">
                <div className="flex items-center gap-4">
                  <div className="w-12 h-12 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 flex items-center justify-center font-bold text-lg border border-indigo-200 dark:border-indigo-800/70 shrink-0">
                    {custodyProfile.first_name?.[0] || 'E'}
                    {custodyProfile.last_name?.[0] || ''}
                  </div>
                  <div>
                    <div className="flex items-center gap-2.5 flex-wrap">
                      <h2 className="text-lg font-bold text-slate-900 dark:text-slate-100 tracking-tight">
                        {custodyProfile.first_name} {custodyProfile.last_name || ''}
                      </h2>
                      <span className="font-mono text-xs font-bold px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/70">
                        {custodyProfile.employee_number}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 mt-1 text-xs text-slate-500 dark:text-slate-400 flex-wrap">
                      <Briefcase className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                      <span className="text-slate-800 dark:text-slate-200 font-semibold">
                        {custodyProfile.job_title || 'Designated Custodian'}
                      </span>
                      <span className="text-slate-300">•</span>
                      <span>{custodyProfile.department_name}</span>
                      <span className="text-slate-300">•</span>
                      <span>{custodyProfile.site_name}</span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={() => {
                      setSignOffInit({ mode: 'clearance', employeeId: custodyProfile.id });
                      setActiveReportTab('signoff');
                    }}
                    className="flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold shadow-2xs transition cursor-pointer"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>Printable Sign-Off Certificate</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const qs = new URLSearchParams();
                      qs.set('as_of_date', asOfDate);
                      if (domain === 'ITAM' || domain === 'EAM') qs.set('asset_domain', domain);
                      triggerDownload(
                        `/api/employees/${custodyProfile.id}/clearance-sheet/export.csv?${qs.toString()}`,
                        `Clearance_${custodyProfile.employee_number}_${domainPrefix}${asOfDate}.csv`
                      );
                    }}
                    className="flex items-center gap-1.5 px-3.5 py-2 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 rounded-lg text-xs font-semibold shadow-2xs transition cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span>Clearance CSV</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const qs = new URLSearchParams();
                      qs.set('as_of_date', asOfDate);
                      if (domain === 'ITAM' || domain === 'EAM') qs.set('asset_domain', domain);
                      triggerDownload(
                        `/api/employees/${custodyProfile.id}/clearance-sheet/export.xlsx?${qs.toString()}`,
                        `Clearance_${custodyProfile.employee_number}_${domainPrefix}${asOfDate}.xlsx`
                      );
                    }}
                    className="flex items-center gap-1.5 px-3.5 py-2 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 rounded-lg text-xs font-semibold shadow-2xs transition cursor-pointer"
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                    <span>Clearance Excel</span>
                  </button>
                </div>
              </div>

              <InAssetDataGrid<Asset>
                moduleKey="reports_custody"
                userId={currentUser?.id}
                data={custodyAssets}
                columns={reportCustodyColumns}
                loading={custodyLoading}
                emptyMessage="No assets allocated to this employee."
              />
            </>
          )}
        </div>
      )}

      {/* ========================================================= */}
      {/* 5. PHYSICAL ASSET VERIFICATION REPORTS (SERVER AGGREGATED) */}
      {/* ========================================================= */}
      {activeReportTab === 'verification' && (
        <VerificationReportsSection
          selectedCompanyId={selectedCompanyId}
          companies={companies}
          sites={sites}
          categories={categories}
          asOfDate={asOfDate}
          userId={currentUser?.id}
          domain={domain}
        />
      )}

      {/* ========================================================= */}
      {/* 6. FORMAL SIGN-OFF CERTIFICATES (PRINTABLE A4 + SHA-256) */}
      {/* ========================================================= */}
      {activeReportTab === 'signoff' && (
        <SignOffDocumentsPanel
          employees={employees}
          selectedCompanyId={selectedCompanyId}
          asOfDate={asOfDate}
          domain={domain}
          currencyCode={entityCurrency.code}
          initialMode={signOffInit.mode}
          initialEmployeeId={signOffInit.employeeId ?? effectiveEmpId}
        />
      )}

      {/* ========================================================= */}
      {/* 7. AUDIT EVIDENCE PACKS (7-SCHEDULE WORKBOOK + MANIFEST) */}
      {/* ========================================================= */}
      {activeReportTab === 'audit_pack' && (
        <AuditEvidencePackPanel
          selectedCompanyId={selectedCompanyId}
          asOfDate={asOfDate}
          domain={domain}
        />
      )}

      {/* ========================================================= */}
      {/* 8. SCHEDULED REPORTS & RECURRING DELIVERY DEFINITIONS */}
      {/* ========================================================= */}
      {activeReportTab === 'schedules' && (
        <ScheduledReportsPanel
          currentUser={currentUser}
          companies={companies}
          selectedCompanyId={selectedCompanyId}
          asOfDate={asOfDate}
          domain={domain}
        />
      )}
    </div>
  );
};
