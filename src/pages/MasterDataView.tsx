import React, { useState, useEffect } from 'react';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import {
  Company,
  Site,
  Department,
  Employee,
  Vendor,
  AssetCategory,
  AssetClass,
  User,
} from '../types/inasset.ts';
import {
  Building2,
  MapPin,
  Users,
  Truck,
  Tags,
  Download,
  Upload,
  PlusCircle,
  Edit,
  Trash2,
  CheckCircle2,
  AlertCircle,
  X,
  FileText,
  Eye,
  Briefcase,
  Boxes,
  UserCheck,
  ShieldCheck,
  RotateCcw,
  Globe,
  Phone,
  Mail,
  Landmark,
  Warehouse,
  Layers,
} from 'lucide-react';
import { fetchJson } from '../lib/api.ts';
import { exportToCsv } from '../lib/exportService.ts';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../components/grid/InAssetDataGrid.tsx';
import { EmployeeDetailModal } from '../components/EmployeeDetailModal.tsx';
import { appToast } from '../components/ui/FeedbackProvider.tsx';
import { TenantBrandLogo } from '../components/ui/EnterprisePrimitives.tsx';
import { MasterStoreroomsTab } from '../components/masterdata/MasterStoreroomsTab.tsx';
import { MasterCsvImportModal, ImportEntityType } from '../components/masterdata/MasterCsvImportModal.tsx';
import { CompanyMasterModal } from '../components/masterdata/CompanyMasterModal.tsx';
import {
  MasterDeleteModal,
  MasterEntityType,
  DeleteTargetItem,
  CompanyDeleteStepUpMethod,
} from '../components/masterdata/MasterDeleteModal.tsx';
import { EnterpriseMasterGovernancePanel } from '../components/master/EnterpriseMasterGovernancePanel.tsx';
import { sanitizeSafeWebsiteUrl } from '../../shared/urlSafety.ts';

interface MasterDataViewProps {
  companies: Company[];
  sites: Site[];
  departments: Department[];
  employees: Employee[];
  vendors: Vendor[];
  categories: AssetCategory[];
  classes: AssetClass[];
  currentUser: User | null;
  onRefreshMasterData: () => Promise<void>;
  selectedCompanyId: number | null;
  asOfDate?: string;
  onSelectAsset?: (assetId: number) => void;
  onOpenCustodyModal?: (asset: any) => void;
}

export const MasterDataView: React.FC<MasterDataViewProps> = ({
  companies,
  sites,
  departments,
  employees,
  vendors,
  categories,
  classes,
  currentUser,
  onRefreshMasterData,
  selectedCompanyId,
  asOfDate = new Date().toISOString().split('T')[0],
  onSelectAsset,
  onOpenCustodyModal,
}) => {
  const [subTab, setSubTab] = useState<
    'companies' | 'sites' | 'storerooms' | 'employees' | 'vendors' | 'categories' | 'enterprise'
  >('companies');
  const [storeroomCount, setStoreroomCount] = useState<number>(0);
  const [openStoreroomCreateSignal, setOpenStoreroomCreateSignal] = useState<number>(0);

  // Employee Modal state
  const [isEmployeeModalOpen, setIsEmployeeModalOpen] = useState(false);
  const [editingEmployee, setEditingEmployee] = useState<Employee | null>(null);
  const [empNumber, setEmpNumber] = useState('');
  const [empFirstName, setEmpFirstName] = useState('');
  const [empLastName, setEmpLastName] = useState('');
  const [empDisplayName, setEmpDisplayName] = useState('');
  const [empJobTitle, setEmpJobTitle] = useState('');
  const [empEmail, setEmpEmail] = useState('');
  const [empPhone, setEmpPhone] = useState('');
  const [empCompanyId, setEmpCompanyId] = useState<number>(selectedCompanyId || companies[0]?.id || 1);
  const [empDeptId, setEmpDeptId] = useState<string>('');
  const [empSiteId, setEmpSiteId] = useState<string>('');
  const [empStatus, setEmpStatus] = useState<'ACTIVE' | 'INACTIVE' | 'LEFT'>('ACTIVE');
  const [empJoinedOn, setEmpJoinedOn] = useState(new Date().toISOString().split('T')[0]);

  // Employee Detail & Allocated Assets Popup state (User Request)
  const [detailEmployee, setDetailEmployee] = useState<Employee | null>(null);
  const [isDetailModalOpen, setIsDetailModalOpen] = useState(false);

  // Unified Master Data CSV Import Modal state
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [importEntityType, setImportEntityType] = useState<ImportEntityType>('employees');
  const [importCompanyId, setImportCompanyId] = useState<number>(selectedCompanyId || companies[0]?.id || 1);

  const openImportModal = (entityType: ImportEntityType) => {
    setImportEntityType(entityType);
    setImportCompanyId(selectedCompanyId || companies[0]?.id || 1);
    setIsImportModalOpen(true);
  };

  // Site Modal state
  const [isSiteModalOpen, setIsSiteModalOpen] = useState(false);
  const [editingSite, setEditingSite] = useState<Site | null>(null);
  const [siteCode, setSiteCode] = useState('');
  const [siteName, setSiteName] = useState('');
  const [siteAddress, setSiteAddress] = useState('');
  const [siteCity, setSiteCity] = useState('');
  const [siteRegion, setSiteRegion] = useState('');
  const [siteCountry, setSiteCountry] = useState('IND');
  const [sitePostal, setSitePostal] = useState('');
  const [siteCompanyId, setSiteCompanyId] = useState<number>(selectedCompanyId || companies[0]?.id || 1);

  // Category Modal state
  const [isCategoryModalOpen, setIsCategoryModalOpen] = useState(false);
  const [editingCategory, setEditingCategory] = useState<AssetCategory | null>(null);
  const [catCode, setCatCode] = useState('');
  const [catName, setCatName] = useState('');
  const [catDesc, setCatDesc] = useState('');
  const [catParentId, setCatParentId] = useState<string>('');

  // Vendor Modal state
  const [isVendorModalOpen, setIsVendorModalOpen] = useState(false);
  const [editingVendor, setEditingVendor] = useState<Vendor | null>(null);
  const [vendorCode, setVendorCode] = useState('');
  const [vendorName, setVendorName] = useState('');
  const [vendorLegalName, setVendorLegalName] = useState('');
  const [vendorTaxNum, setVendorTaxNum] = useState('');
  const [vendorContact, setVendorContact] = useState('');
  const [vendorEmail, setVendorEmail] = useState('');
  const [vendorPhone, setVendorPhone] = useState('');
  const [vendorAddress, setVendorAddress] = useState('');

  // Company Modal state
  const [isCompanyModalOpen, setIsCompanyModalOpen] = useState(false);
  const [editingCompany, setEditingCompany] = useState<Company | null>(null);

  // Universal Master Data Deletion In-App Modal State
  const [deleteTarget, setDeleteTarget] = useState<DeleteTargetItem | null>(null);
  const [itemDependencies, setItemDependencies] = useState<any | null>(null);
  const [isLoadingDependencies, setIsLoadingDependencies] = useState(false);
  const [deleteMode, setDeleteMode] = useState<'soft' | 'force'>('soft');
  const [isExecutingDelete, setIsExecutingDelete] = useState(false);
  const [deleteStepUpMethod, setDeleteStepUpMethod] = useState<CompanyDeleteStepUpMethod>('TOTP');
  const [deleteStepUpValue, setDeleteStepUpValue] = useState('');
  const [deleteModalError, setDeleteModalError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Toggles to view active vs archived entities per module
  const [showArchivedCompanies, setShowArchivedCompanies] = useState(false);
  const [showArchivedEmployees, setShowArchivedEmployees] = useState(false);
  const [showArchivedSites, setShowArchivedSites] = useState(false);
  const [showArchivedCategories, setShowArchivedCategories] = useState(false);
  const [showArchivedVendors, setShowArchivedVendors] = useState(false);

  const [allCompaniesList, setAllCompaniesList] = useState<Company[]>(companies);
  const [allEmployeesList, setAllEmployeesList] = useState<Employee[]>(employees);
  const [allSitesList, setAllSitesList] = useState<Site[]>(sites);
  const [allCategoriesList, setAllCategoriesList] = useState<AssetCategory[]>(categories);
  const [allVendorsList, setAllVendorsList] = useState<Vendor[]>(vendors);

  // Sync archived lists with backend when toggled
  useEffect(() => {
    if (showArchivedCompanies) {
      fetchJson<Company[]>('/api/master/companies?include_archived=true')
        .then((data) => setAllCompaniesList(data || []))
        .catch(() => setAllCompaniesList(companies));
    } else {
      setAllCompaniesList(companies.filter((c) => c.is_active !== 0));
    }
  }, [showArchivedCompanies, companies]);

  useEffect(() => {
    if (showArchivedEmployees) {
      fetchJson<Employee[]>('/api/master/employees?include_archived=true')
        .then((data) => setAllEmployeesList(data || []))
        .catch(() => setAllEmployeesList(employees));
    } else {
      setAllEmployeesList(employees.filter((e) => e.employment_status !== 'LEFT'));
    }
  }, [showArchivedEmployees, employees]);

  useEffect(() => {
    if (showArchivedSites) {
      fetchJson<Site[]>('/api/master/sites?include_archived=true')
        .then((data) => setAllSitesList(data || []))
        .catch(() => setAllSitesList(sites));
    } else {
      setAllSitesList(sites.filter((s) => s.is_active !== 0));
    }
  }, [showArchivedSites, sites]);

  useEffect(() => {
    if (showArchivedCategories) {
      fetchJson<AssetCategory[]>('/api/master/categories?include_archived=true')
        .then((data) => setAllCategoriesList(data || []))
        .catch(() => setAllCategoriesList(categories));
    } else {
      setAllCategoriesList(categories.filter((c) => c.is_active !== 0));
    }
  }, [showArchivedCategories, categories]);

  useEffect(() => {
    if (showArchivedVendors) {
      fetchJson<Vendor[]>('/api/master/vendors?include_archived=true')
        .then((data) => setAllVendorsList(data || []))
        .catch(() => setAllVendorsList(vendors));
    } else {
      setAllVendorsList(vendors.filter((v) => v.is_active !== 0));
    }
  }, [showArchivedVendors, vendors]);

  const [saving, setSaving] = useState(false);

  // 1. Employee Grid Columns for InAssetDataGrid
  const employeeGridColumns = React.useMemo<ExtendedColumnDefinition<Employee>[]>(() => {
    return [
      {
        id: 'employee_number',
        label: 'Employee #',
        minWidth: 120,
        sortable: true,
        accessor: (e) => e.employee_number,
        cell: (emp) => (
          <span className="font-mono font-bold text-indigo-600 dark:text-indigo-400">
            {emp.employee_number}
          </span>
        ),
      },
      {
        id: 'display_name',
        label: 'Full Name',
        minWidth: 160,
        sortable: true,
        accessor: (e) => `${e.first_name} ${e.last_name || ''} ${e.display_name || ''}`,
        cell: (emp) => (
          <div>
            <div className="font-bold text-slate-900 dark:text-slate-100 hover:text-indigo-600 dark:hover:text-indigo-300 flex items-center gap-1.5 transition">
              <span>{emp.first_name} {emp.last_name || ''}</span>
              <Eye className="w-3.5 h-3.5 text-slate-400 opacity-60" />
            </div>
            {emp.display_name && emp.display_name !== `${emp.first_name} ${emp.last_name || ''}`.trim() && (
              <div className="text-[10px] text-slate-400">{emp.display_name}</div>
            )}
          </div>
        ),
      },
      {
        id: 'job_title',
        label: 'Job Title / Role',
        minWidth: 140,
        sortable: true,
        accessor: (e) => e.job_title || '',
        cell: (emp) => (
          <span className="font-semibold text-slate-800 dark:text-slate-200 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-800 text-[11px]">
            {emp.job_title || 'Designated Employee'}
          </span>
        ),
      },
      {
        id: 'company_name',
        label: 'Company',
        minWidth: 140,
        sortable: true,
        accessor: (e) => e.company_name || '',
        cell: (emp) => (
          <span className="text-slate-700 dark:text-slate-300 font-medium">{emp.company_name || 'Inteva Production Pvt. Ltd.'}</span>
        ),
      },
      {
        id: 'department_name',
        label: 'Department',
        minWidth: 120,
        sortable: true,
        accessor: (e) => e.department_name || '',
        cell: (emp) => <span className="text-slate-600 dark:text-slate-400">{emp.department_name || '—'}</span>,
      },
      {
        id: 'site_name',
        label: 'Site Location',
        minWidth: 120,
        sortable: true,
        accessor: (e) => e.site_name || '',
        cell: (emp) => <span className="text-slate-600 dark:text-slate-400">{emp.site_name || '—'}</span>,
      },
      {
        id: 'allocated_assets',
        label: 'Allocated Assets',
        minWidth: 110,
        align: 'center',
        sortable: false,
        cell: (emp) => {
          const allocatedCount = (emp as any).allocated_assets_count ?? 0;
          return (
            <button
              onClick={(e) => {
                e.stopPropagation();
                setDetailEmployee(emp);
                setIsDetailModalOpen(true);
              }}
              className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold font-mono transition ${
                allocatedCount > 0
                  ? 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 border border-indigo-200 dark:border-indigo-800/70'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-400'
              }`}
              title="Click to view full allocated asset register"
            >
              <Boxes className="w-3 h-3" />
              <span>{allocatedCount}</span>
            </button>
          );
        },
      },
      {
        id: 'email',
        label: 'Email & Phone',
        minWidth: 160,
        sortable: true,
        accessor: (e) => `${e.email || ''} ${e.phone || ''}`,
        cell: (emp) => (
          <div className="text-slate-500 dark:text-slate-400 font-mono text-[11px]">
            <div>{emp.email || '—'}</div>
            <div className="text-[10px] text-slate-400">{emp.phone}</div>
          </div>
        ),
      },
      {
        id: 'employment_status',
        label: 'Status',
        minWidth: 100,
        align: 'center',
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'ACTIVE', value: 'ACTIVE' },
          { label: 'INACTIVE', value: 'INACTIVE' },
          { label: 'LEFT', value: 'LEFT' },
        ],
        accessor: (e) => e.employment_status || 'ACTIVE',
        cell: (emp) => (
          <span
            className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
              emp.employment_status === 'ACTIVE'
                ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800'
            }`}
          >
            {emp.employment_status}
          </span>
        ),
      },
      {
        id: 'actions',
        label: 'Actions',
        minWidth: 100,
        align: 'center',
        sortable: false,
        cell: (emp) => (
          <div className="flex items-center justify-center gap-1" onClick={(e) => e.stopPropagation()}>
            <button
              onClick={() => {
                setDetailEmployee(emp);
                setIsDetailModalOpen(true);
              }}
              className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              title="View Employee Profile & Allocated Assets"
            >
              <Eye className="w-3.5 h-3.5" />
            </button>
            {currentUser?.role_code !== 'Viewer' && (
              <button
                onClick={() => openEditEmployee(emp)}
                className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                title="Edit Employee"
              >
                <Edit className="w-3.5 h-3.5" />
              </button>
            )}
            {currentUser?.role_code === 'Administrator' && emp.employment_status === 'LEFT' && (
              <button
                onClick={() => handleDeleteEmployee(emp)}
                className="p-1.5 text-slate-400 hover:text-rose-600 dark:hover:text-rose-300 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                title="Delete / Deactivate Employee"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        ),
      },
    ];
  }, [currentUser]);

  // 2. Site Grid Columns for InAssetDataGrid
  const siteGridColumns = React.useMemo<ExtendedColumnDefinition<Site>[]>(() => {
    return [
      {
        id: 'code',
        label: 'Site Code',
        minWidth: 110,
        sortable: true,
        accessor: (s) => s.code,
        cell: (s) => <span className="font-mono font-bold text-indigo-600 dark:text-indigo-400">{s.code}</span>,
      },
      {
        id: 'name',
        label: 'Facility Name',
        minWidth: 180,
        sortable: true,
        accessor: (s) => s.name,
        cell: (s) => <span className="font-bold text-slate-900 dark:text-slate-100">{s.name}</span>,
      },
      {
        id: 'city',
        label: 'City',
        minWidth: 120,
        sortable: true,
        accessor: (s) => s.city || '',
        cell: (s) => <span className="text-slate-600 dark:text-slate-400">{s.city || '—'}</span>,
      },
      {
        id: 'state_region',
        label: 'State / Region',
        minWidth: 130,
        sortable: true,
        accessor: (s) => s.state_region || '',
        cell: (s) => <span className="text-slate-600 dark:text-slate-400">{s.state_region || '—'}</span>,
      },
      {
        id: 'country_code',
        label: 'Country',
        minWidth: 100,
        sortable: true,
        accessor: (s) => s.country_code || 'IND',
        cell: (s) => <span className="text-slate-500 dark:text-slate-400 font-mono text-[11px]">{s.country_code || 'IND'}</span>,
      },
      {
        id: 'company_name',
        label: 'Company',
        minWidth: 160,
        sortable: true,
        accessor: (s) => s.company_name || '',
        cell: (s) => <span className="text-slate-700 dark:text-slate-300">{s.company_name}</span>,
      },
      {
        id: 'actions',
        label: 'Actions',
        minWidth: 90,
        align: 'center',
        sortable: false,
        cell: (s) => (
          <div className="flex items-center justify-center gap-1" onClick={(e) => e.stopPropagation()}>
            {currentUser?.role_code !== 'Viewer' && (
              <button
                onClick={() => openEditSite(s)}
                className="p-1.5 text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                title="Edit Site"
              >
                <Edit className="w-3.5 h-3.5" />
              </button>
            )}
            {currentUser?.role_code === 'Administrator' && s.is_active === 0 && (
              <button
                onClick={() => handleRestore('site', s.id, s.name)}
                className="p-1.5 text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 rounded hover:bg-emerald-50 dark:hover:bg-emerald-950/60 cursor-pointer"
                title="Restore Archived Site"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            )}
            {currentUser?.role_code === 'Administrator' && (
              <button
                onClick={() => handleDeleteSite(s)}
                className="p-1.5 text-slate-400 hover:text-rose-600 dark:hover:text-rose-300 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                title="Delete Site"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        ),
      },
    ];
  }, [currentUser]);

  // 3. Category Grid Columns for InAssetDataGrid
  const categoryGridColumns = React.useMemo<ExtendedColumnDefinition<AssetCategory>[]>(() => {
    return [
      {
        id: 'code',
        label: 'Category Code',
        minWidth: 120,
        sortable: true,
        accessor: (c) => c.code,
        cell: (c) => <span className="font-mono font-bold text-indigo-600 dark:text-indigo-400">{c.code}</span>,
      },
      {
        id: 'name',
        label: 'Category Name',
        minWidth: 220,
        sortable: true,
        accessor: (c) => (c.parent_category_name ? `${c.parent_category_name} ${c.name}` : c.name),
        cell: (c) => (
          <div>
            <span className="font-bold text-slate-900 dark:text-slate-100">{c.name}</span>
            {c.parent_category_name && (
              <span className="block text-[10px] font-semibold text-indigo-600 dark:text-indigo-400">
                Level 2 under {c.parent_category_name} ({c.parent_category_code})
              </span>
            )}
          </div>
        ),
      },
      {
        id: 'description',
        label: 'Description & Scope',
        minWidth: 260,
        sortable: true,
        accessor: (c) => c.description || '',
        cell: (c) => <span className="text-slate-500 dark:text-slate-400">{c.description || '—'}</span>,
      },
      {
        id: 'actions',
        label: 'Actions',
        minWidth: 90,
        align: 'center',
        sortable: false,
        cell: (c) => (
          <div className="flex items-center justify-center gap-1" onClick={(e) => e.stopPropagation()}>
            {currentUser?.role_code !== 'Viewer' && (
              <button
                onClick={() => openEditCategory(c)}
                className="p-1.5 text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                title="Edit Category"
              >
                <Edit className="w-3.5 h-3.5" />
              </button>
            )}
            {currentUser?.role_code === 'Administrator' && c.is_active === 0 && (
              <button
                onClick={() => handleRestore('category', c.id, c.name)}
                className="p-1.5 text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 rounded hover:bg-emerald-50 dark:hover:bg-emerald-950/60 cursor-pointer"
                title="Restore Archived Category"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            )}
            {currentUser?.role_code === 'Administrator' && (
              <button
                onClick={() => handleDeleteCategory(c)}
                className="p-1.5 text-slate-400 hover:text-rose-600 dark:hover:text-rose-300 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                title="Delete Category"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        ),
      },
    ];
  }, [currentUser]);

  // 4. Vendor Grid Columns for InAssetDataGrid
  const vendorGridColumns = React.useMemo<ExtendedColumnDefinition<Vendor>[]>(() => {
    return [
      {
        id: 'vendor_code',
        label: 'Vendor Code',
        minWidth: 120,
        sortable: true,
        accessor: (v) => v.vendor_code,
        cell: (v) => <span className="font-mono font-bold text-indigo-600 dark:text-indigo-400">{v.vendor_code}</span>,
      },
      {
        id: 'name',
        label: 'Vendor Name',
        minWidth: 180,
        sortable: true,
        accessor: (v) => `${v.name} ${v.legal_name || ''}`,
        cell: (v) => (
          <div>
            <div className="font-bold text-slate-900 dark:text-slate-100">{v.name}</div>
            <div className="text-[10px] text-slate-400">{v.legal_name}</div>
          </div>
        ),
      },
      {
        id: 'tax_registration_number',
        label: 'GST / Tax Registration',
        minWidth: 160,
        sortable: true,
        accessor: (v) => v.tax_registration_number || '',
        cell: (v) => <span className="font-mono text-slate-700 dark:text-slate-300">{v.tax_registration_number || '—'}</span>,
      },
      {
        id: 'contact_name',
        label: 'Contact Person',
        minWidth: 140,
        sortable: true,
        accessor: (v) => v.contact_name || '',
        cell: (v) => <span className="font-medium text-slate-800 dark:text-slate-200">{v.contact_name || '—'}</span>,
      },
      {
        id: 'email',
        label: 'Email & Phone',
        minWidth: 160,
        sortable: true,
        accessor: (v) => `${v.email || ''} ${v.phone || ''}`,
        cell: (v) => (
          <div className="text-slate-500 dark:text-slate-400 font-mono text-[11px]">
            <div>{v.email}</div>
            <div className="text-[10px] text-slate-400">{v.phone}</div>
          </div>
        ),
      },
      {
        id: 'actions',
        label: 'Actions',
        minWidth: 90,
        align: 'center',
        sortable: false,
        cell: (v) => (
          <div className="flex items-center justify-center gap-1" onClick={(e) => e.stopPropagation()}>
            {currentUser?.role_code !== 'Viewer' && (
              <button
                onClick={() => openEditVendor(v)}
                className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                title="Edit Vendor"
              >
                <Edit className="w-3.5 h-3.5" />
              </button>
            )}
            {currentUser?.role_code === 'Administrator' && v.is_active === 0 && (
              <button
                onClick={() => handleRestore('vendor', v.id, v.name)}
                className="p-1.5 text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 rounded hover:bg-emerald-50 dark:hover:bg-emerald-950/60 cursor-pointer"
                title="Restore Archived Vendor"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            )}
            {currentUser?.role_code === 'Administrator' && (
              <button
                onClick={() => handleDeleteVendor(v)}
                className="p-1.5 text-slate-400 hover:text-rose-600 dark:hover:text-rose-300 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                title="Delete Vendor"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        ),
      },
    ];
  }, [currentUser]);

  // 5. Company Grid Columns for InAssetDataGrid
  const companyGridColumns = React.useMemo<ExtendedColumnDefinition<Company>[]>(() => {
    return [
      {
        id: 'name',
        label: 'Entity & Branding',
        minWidth: 200,
        sortable: true,
        accessor: (c) => `${c.name} ${c.industry || ''}`,
        cell: (c) => (
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-1 flex items-center justify-center shrink-0 shadow-2xs overflow-hidden">
              {c.logo_url ? (
                <TenantBrandLogo
                  src={c.logo_url}
                  alt={c.name}
                  surface="light"
                  className="w-full h-full"
                  imgClassName="w-full h-full object-contain"
                />
              ) : (
                <Building2 className="w-4 h-4 text-indigo-500" />
              )}
            </div>
            <div className="min-w-0">
              <div className="font-bold text-slate-900 dark:text-slate-100 text-xs truncate">{c.name}</div>
              <div className="text-[10px] text-slate-400 truncate">
                {c.industry || 'Enterprise Operating Entity'}
              </div>
            </div>
          </div>
        ),
      },
      {
        id: 'code',
        label: 'Entity Code',
        minWidth: 100,
        sortable: true,
        accessor: (c) => c.code,
        cell: (c) => (
          <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/50 px-2 py-0.5 rounded border border-indigo-200/70 dark:border-indigo-800/70 text-[11px]">
            {c.code}
          </span>
        ),
      },
      {
        id: 'legal_name',
        label: 'Statutory Legal Name',
        minWidth: 180,
        sortable: true,
        accessor: (c) => c.legal_name || '',
        cell: (c) => {
          const safeWebsite = sanitizeSafeWebsiteUrl(c.website);
          return (
            <div>
              <div className="text-slate-800 dark:text-slate-200 font-medium">{c.legal_name || 'Standard Registration'}</div>
              {safeWebsite ? (
                <a
                  href={safeWebsite}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[10px] text-indigo-500 hover:underline flex items-center gap-1 mt-0.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  <Globe className="w-2.5 h-2.5" />
                  <span>{safeWebsite.replace(/^https?:\/\//i, '')}</span>
                </a>
              ) : c.website ? (
                <span className="text-[10px] text-slate-400 flex items-center gap-1 mt-0.5">
                  <Globe className="w-2.5 h-2.5" />
                  <span>{c.website}</span>
                </span>
              ) : null}
            </div>
          );
        },
      },
      {
        id: 'gstin',
        label: 'Tax & GSTIN / PAN / CIN',
        minWidth: 160,
        sortable: true,
        accessor: (c) => `${c.gstin || ''} ${c.pan || ''} ${c.cin || ''}`,
        cell: (c) => (
          <div className="space-y-1">
            {c.gstin ? (
              <span className="text-[10px] px-1.5 py-0.2 rounded font-mono font-semibold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70 inline-block">
                GST: {c.gstin}
              </span>
            ) : (
              <span className="text-[10px] text-slate-400 italic">No GSTIN registered</span>
            )}
            <div className="flex items-center gap-2 text-[10px] text-slate-500 dark:text-slate-400 font-mono">
              {c.pan && <span>PAN: {c.pan}</span>}
              {c.cin && <span title={`CIN: ${c.cin}`}>CIN: {c.cin.slice(0, 10)}...</span>}
            </div>
          </div>
        ),
      },
      {
        id: 'registered_office',
        label: 'Registered Office',
        minWidth: 160,
        sortable: true,
        accessor: (c) => `${c.city || ''} ${c.state_region || ''}`,
        cell: (c) => (
          <div>
            <div className="font-medium text-slate-800 dark:text-slate-200">
              {[c.city, c.state_region].filter(Boolean).join(', ') || '—'}
            </div>
            <div className="text-[10px] text-slate-400 truncate max-w-[150px]">
              {[c.address_line1, c.postal_code, c.country_code || 'IND'].filter(Boolean).join(', ')}
            </div>
          </div>
        ),
      },
      {
        id: 'base_currency_code',
        label: 'Book Currency',
        minWidth: 110,
        align: 'center',
        sortable: true,
        accessor: (c) => c.base_currency_code || 'INR',
        cell: (c) => (
          <span className="bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded text-[11px] border border-slate-200 dark:border-slate-800 font-mono font-semibold text-slate-700 dark:text-slate-300">
            {c.base_currency_code || 'INR'}
          </span>
        ),
      },
      {
        id: 'is_active',
        label: 'Status',
        minWidth: 90,
        align: 'center',
        sortable: true,
        accessor: (c) => (c.is_active !== 0 ? 'Active' : 'Archived'),
        cell: (c) =>
          c.is_active !== 0 ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
              Active
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 dark:bg-amber-950/45 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
              Archived
            </span>
          ),
      },
      {
        id: 'actions',
        label: 'Actions',
        minWidth: 100,
        align: 'center',
        sortable: false,
        cell: (c) => (
          <div className="flex items-center justify-center gap-1" onClick={(e) => e.stopPropagation()}>
            {currentUser?.role_code === 'Administrator' && (
              <button
                onClick={() => openEditCompany(c)}
                className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer transition"
                title="Edit Legal Entity & Statutory Details"
              >
                <Edit className="w-3.5 h-3.5" />
              </button>
            )}
            {currentUser?.role_code === 'Administrator' && c.is_active === 0 && (
              <button
                onClick={() => handleRestore('company', c.id, c.name)}
                className="p-1.5 text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 rounded-lg hover:bg-emerald-50 dark:hover:bg-emerald-950/60 cursor-pointer transition"
                title="Restore Archived Entity"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            )}
            {currentUser?.role_code === 'Administrator' && (
              <button
                onClick={() => openDeleteCompanyModal(c)}
                className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-300 rounded-lg hover:bg-rose-50 dark:hover:bg-rose-950/60 cursor-pointer transition"
                title="Archive / Delete Legal Entity"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        ),
      },
    ];
  }, [currentUser]);

  // ============================
  // EMPLOYEE HANDLERS
  // ============================
  const openAddEmployee = () => {
    setEditingEmployee(null);
    setEmpNumber(`EMP-${Math.floor(1000 + Math.random() * 9000)}`);
    setEmpFirstName('');
    setEmpLastName('');
    setEmpDisplayName('');
    setEmpJobTitle('');
    setEmpEmail('');
    setEmpPhone('');
    setEmpCompanyId(selectedCompanyId || companies[0]?.id || 1);
    setEmpDeptId(departments[0]?.id ? String(departments[0].id) : '');
    setEmpSiteId(sites[0]?.id ? String(sites[0].id) : '');
    setEmpStatus('ACTIVE');
    setEmpJoinedOn(new Date().toISOString().split('T')[0]);
    setIsEmployeeModalOpen(true);
  };

  const openEditEmployee = (emp: Employee) => {
    setEditingEmployee(emp);
    setEmpNumber(emp.employee_number);
    setEmpFirstName(emp.first_name);
    setEmpLastName(emp.last_name || '');
    setEmpDisplayName(emp.display_name);
    setEmpJobTitle(emp.job_title || '');
    setEmpEmail(emp.email || '');
    setEmpPhone(emp.phone || '');
    setEmpCompanyId(emp.company_id);
    setEmpDeptId(emp.department_id ? String(emp.department_id) : '');
    setEmpSiteId(emp.site_id ? String(emp.site_id) : '');
    setEmpStatus(emp.employment_status);
    setEmpJoinedOn(new Date().toISOString().split('T')[0]);
    setIsEmployeeModalOpen(true);
  };

  const handleSaveEmployee = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSaving(true);
      const payload = {
        company_id: empCompanyId,
        employee_number: empNumber,
        first_name: empFirstName,
        last_name: empLastName,
        display_name: empDisplayName || `${empFirstName} ${empLastName}`.trim(),
        job_title: empJobTitle || 'Employee',
        email: empEmail,
        phone: empPhone,
        department_id: empDeptId ? Number(empDeptId) : null,
        site_id: empSiteId ? Number(empSiteId) : null,
        employment_status: empStatus,
        joined_on: empJoinedOn,
      };

      if (editingEmployee) {
        await fetchJson(`/api/master/employees/${editingEmployee.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
      } else {
        await fetchJson('/api/master/employees', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }

      setIsEmployeeModalOpen(false);
      await onRefreshMasterData();
    } catch (err: any) {
      appToast.error(`Save failed: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteEmployee = (emp: Employee) => {
    openDeleteModal('employee', {
      id: emp.id,
      name: emp.display_name,
      code: emp.employee_number,
      subtitle: emp.job_title || 'Custodian / User',
    });
  };

  // ============================
  // SITE HANDLERS
  // ============================
  const openAddSite = () => {
    setEditingSite(null);
    setSiteCode('');
    setSiteName('');
    setSiteAddress('');
    setSiteCity('');
    setSiteRegion('');
    setSiteCountry('IND');
    setSitePostal('');
    setSiteCompanyId(selectedCompanyId || companies[0]?.id || 1);
    setIsSiteModalOpen(true);
  };

  const openEditSite = (s: Site) => {
    setEditingSite(s);
    setSiteCode(s.code);
    setSiteName(s.name);
    setSiteAddress('');
    setSiteCity(s.city || '');
    setSiteRegion(s.state_region || '');
    setSiteCountry(s.country_code || 'IND');
    setSitePostal('');
    setSiteCompanyId(s.company_id);
    setIsSiteModalOpen(true);
  };

  const handleSaveSite = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSaving(true);
      const payload = {
        company_id: siteCompanyId,
        code: siteCode,
        name: siteName,
        address_line1: siteAddress,
        city: siteCity,
        state_region: siteRegion,
        country_code: siteCountry,
        postal_code: sitePostal,
      };

      if (editingSite) {
        await fetchJson(`/api/master/sites/${editingSite.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
      } else {
        await fetchJson('/api/master/sites', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }
      setIsSiteModalOpen(false);
      await onRefreshMasterData();
    } catch (err: any) {
      appToast.error(`Site save failed: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteSite = (s: Site) => {
    openDeleteModal('site', {
      id: s.id,
      name: s.name,
      code: s.code,
      subtitle: [s.city, s.state_region].filter(Boolean).join(', ') || 'Facility / Site',
    });
  };

  // ============================
  // CATEGORY HANDLERS
  // ============================
  const openAddCategory = () => {
    setEditingCategory(null);
    setCatCode('');
    setCatName('');
    setCatDesc('');
    setCatParentId('');
    setIsCategoryModalOpen(true);
  };

  const openEditCategory = (c: AssetCategory) => {
    setEditingCategory(c);
    setCatCode(c.code);
    setCatName(c.name);
    setCatDesc(c.description || '');
    setCatParentId(c.parent_category_id ? String(c.parent_category_id) : '');
    setIsCategoryModalOpen(true);
  };

  const handleSaveCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSaving(true);
      const payload = {
        code: catCode,
        name: catName,
        description: catDesc,
        parent_category_id: catParentId ? Number(catParentId) : null,
      };
      if (editingCategory) {
        await fetchJson(`/api/master/categories/${editingCategory.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
      } else {
        await fetchJson('/api/master/categories', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }
      setIsCategoryModalOpen(false);
      await onRefreshMasterData();
    } catch (err: any) {
      appToast.error(`Category save failed: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteCategory = (c: AssetCategory) => {
    openDeleteModal('category', {
      id: c.id,
      name: c.name,
      code: c.code,
      subtitle: c.description || 'Asset Classification',
    });
  };

  // ============================
  // VENDOR HANDLERS
  // ============================
  const openAddVendor = () => {
    setEditingVendor(null);
    setVendorCode('');
    setVendorName('');
    setVendorLegalName('');
    setVendorTaxNum('');
    setVendorContact('');
    setVendorEmail('');
    setVendorPhone('');
    setVendorAddress('');
    setIsVendorModalOpen(true);
  };

  const openEditVendor = (v: Vendor) => {
    setEditingVendor(v);
    setVendorCode(v.vendor_code);
    setVendorName(v.name);
    setVendorLegalName(v.legal_name || '');
    setVendorTaxNum(v.tax_registration_number || '');
    setVendorContact(v.contact_name || '');
    setVendorEmail(v.email || '');
    setVendorPhone(v.phone || '');
    setVendorAddress('');
    setIsVendorModalOpen(true);
  };

  const handleSaveVendor = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSaving(true);
      const payload = {
        vendor_code: vendorCode,
        name: vendorName,
        legal_name: vendorLegalName,
        tax_registration_number: vendorTaxNum,
        contact_name: vendorContact,
        email: vendorEmail,
        phone: vendorPhone,
        address_text: vendorAddress,
      };

      if (editingVendor) {
        await fetchJson(`/api/master/vendors/${editingVendor.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
      } else {
        await fetchJson('/api/master/vendors', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }
      setIsVendorModalOpen(false);
      await onRefreshMasterData();
    } catch (err: any) {
      appToast.error(`Vendor save failed: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteVendor = (v: Vendor) => {
    openDeleteModal('vendor', {
      id: v.id,
      name: v.name,
      code: v.vendor_code,
      subtitle: v.legal_name || v.contact_name || 'Supplier / Vendor',
    });
  };

  // ============================
  // COMPANY HANDLERS & MODAL ACTIONS
  // ============================
  const openAddCompany = () => {
    setEditingCompany(null);
    setIsCompanyModalOpen(true);
  };

  const openEditCompany = (c: Company) => {
    setEditingCompany(c);
    setIsCompanyModalOpen(true);
  };

  // Helper to re-fetch any archived lists that are currently toggled visible
  const refreshAllMasterLists = async () => {
    try {
      if (showArchivedCompanies) {
        const data = await fetchJson<Company[]>('/api/master/companies?include_archived=true');
        setAllCompaniesList(data || []);
      }
      if (showArchivedEmployees) {
        const data = await fetchJson<Employee[]>('/api/master/employees?include_archived=true');
        setAllEmployeesList(data || []);
      }
      if (showArchivedSites) {
        const data = await fetchJson<Site[]>('/api/master/sites?include_archived=true');
        setAllSitesList(data || []);
      }
      if (showArchivedCategories) {
        const data = await fetchJson<AssetCategory[]>('/api/master/categories?include_archived=true');
        setAllCategoriesList(data || []);
      }
      if (showArchivedVendors) {
        const data = await fetchJson<Vendor[]>('/api/master/vendors?include_archived=true');
        setAllVendorsList(data || []);
      }
    } catch (err) {
      console.error('Failed refreshing archived lists', err);
    }
  };

  // Universal In-App Deletion Modal Trigger
  const openDeleteModal = async (
    type: MasterEntityType,
    item: { id: number; name: string; code?: string; subtitle?: string }
  ) => {
    setDeleteTarget({ type, id: item.id, name: item.name, code: item.code, subtitle: item.subtitle });
    setItemDependencies(null);
    setIsLoadingDependencies(true);
    setDeleteMode('soft');
    setDeleteStepUpValue('');
    setDeleteModalError(null);

    const endpointMap: Record<MasterEntityType, string> = {
      company: `/api/master/companies/${item.id}/dependencies`,
      employee: `/api/master/employees/${item.id}/dependencies`,
      site: `/api/master/sites/${item.id}/dependencies`,
      category: `/api/master/categories/${item.id}/dependencies`,
      vendor: `/api/master/vendors/${item.id}/dependencies`,
    };

    try {
      const [depData, mfaStatus] = await Promise.all([
        fetchJson<any>(endpointMap[type]),
        type === 'company'
          ? fetchJson<{ enabled?: boolean; eligible?: boolean }>('/api/auth/mfa/status').catch(() => null)
          : Promise.resolve(null),
      ]);
      if (type === 'company') {
        if (mfaStatus?.enabled) setDeleteStepUpMethod('TOTP');
        else if (mfaStatus && mfaStatus.eligible === false) setDeleteStepUpMethod('ENTITY_CODE');
        else setDeleteStepUpMethod('PASSWORD');
      }
      setItemDependencies(depData.dependencies || {});
      if (!depData.hasAssets && !depData.hasDependencies) {
        setDeleteMode('force');
      } else {
        setDeleteMode('soft');
      }
    } catch (err: any) {
      console.error(`Failed to load dependencies for ${type}`, err);
    } finally {
      setIsLoadingDependencies(false);
    }
  };

  // Execute Deletion (Dual-Mode: Soft Archive vs Force Purge)
  const handleExecuteDelete = async () => {
    if (!deleteTarget) return;
    try {
      setIsExecutingDelete(true);
      setDeleteModalError(null);
      const deleteEndpointMap: Record<MasterEntityType, string> = {
        company: `/api/master/companies/${deleteTarget.id}?mode=${deleteMode}`,
        employee: `/api/master/employees/${deleteTarget.id}?mode=${deleteMode}`,
        site: `/api/master/sites/${deleteTarget.id}?mode=${deleteMode}`,
        category: `/api/master/categories/${deleteTarget.id}?mode=${deleteMode}`,
        vendor: `/api/master/vendors/${deleteTarget.id}?mode=${deleteMode}`,
      };

      const stepUpPayload =
        deleteTarget.type === 'company'
          ? {
              step_up_code: deleteStepUpMethod === 'TOTP' ? deleteStepUpValue.trim() : undefined,
              step_up_password: deleteStepUpMethod === 'PASSWORD' ? deleteStepUpValue : undefined,
              step_up_confirm_code:
                deleteStepUpMethod === 'ENTITY_CODE' ? deleteStepUpValue.trim() : undefined,
            }
          : undefined;
      const stepUpHeaders: Record<string, string> = {};
      if (stepUpPayload?.step_up_code) stepUpHeaders['X-StepUp-Code'] = stepUpPayload.step_up_code;
      if (stepUpPayload?.step_up_password) {
        stepUpHeaders['X-StepUp-Password'] = stepUpPayload.step_up_password;
      }
      if (stepUpPayload?.step_up_confirm_code) {
        stepUpHeaders['X-StepUp-Confirm'] = stepUpPayload.step_up_confirm_code;
      }

      const res = await fetchJson<any>(deleteEndpointMap[deleteTarget.type], {
        method: 'DELETE',
        headers: stepUpHeaders,
        body: stepUpPayload ? JSON.stringify(stepUpPayload) : undefined,
      });
      setActionNotice({ type: 'success', message: res.message || `${deleteTarget.name} processed successfully.` });
      setDeleteTarget(null);
      setDeleteStepUpValue('');
      setDeleteModalError(null);
      await onRefreshMasterData();
      await refreshAllMasterLists();
    } catch (err: any) {
      if (deleteTarget.type === 'company') {
        setDeleteModalError(err.message || 'Verification failed');
      } else {
        setActionNotice({ type: 'error', message: err.message || 'Operation failed' });
      }
    } finally {
      setIsExecutingDelete(false);
    }
  };

  // Restore Record to Active Status
  const handleRestore = async (type: MasterEntityType, id: number, name: string) => {
    try {
      const restoreEndpointMap: Record<MasterEntityType, string> = {
        company: `/api/master/companies/${id}/restore`,
        employee: `/api/master/employees/${id}/restore`,
        site: `/api/master/sites/${id}/restore`,
        category: `/api/master/categories/${id}/restore`,
        vendor: `/api/master/vendors/${id}/restore`,
      };

      const res = await fetchJson<any>(restoreEndpointMap[type], { method: 'POST' });
      setActionNotice({ type: 'success', message: res.message || `${name} restored to active status.` });
      await onRefreshMasterData();
      await refreshAllMasterLists();
    } catch (err: any) {
      setActionNotice({ type: 'error', message: err.message || 'Restore failed' });
    }
  };

  // Backwards compatibility aliases for company callers
  const openDeleteCompanyModal = (c: Company) => {
    openDeleteModal('company', { id: c.id, name: c.name, code: c.code, subtitle: c.legal_name || 'Legal Entity' });
  };
  const handleRestoreCompany = (cId: number) => {
    const comp = allCompaniesList.find((c) => c.id === cId);
    handleRestore('company', cId, comp?.name || 'Legal Entity');
  };

  return (
    <div className="space-y-6">
      <InAssetPageHeader
        title="Master Data Directory"
        badge={{ label: 'Reference Governance', tone: 'indigo' }}
        description="Maintain organizational entities, sites, categories, vendors, and custodians with full CSV import & export."
        actions={
          <>
            {subTab === 'employees' && currentUser?.role_code !== 'Viewer' && (
              <button
                onClick={openAddEmployee}
                className="flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold shadow-xs transition cursor-pointer whitespace-nowrap"
              >
                <PlusCircle className="w-4 h-4" />
                <span>Add Employee</span>
              </button>
            )}
            {subTab === 'sites' && currentUser?.role_code !== 'Viewer' && (
              <button
                onClick={openAddSite}
                className="flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold shadow-xs transition cursor-pointer whitespace-nowrap"
              >
                <PlusCircle className="w-4 h-4" />
                <span>Add Site</span>
              </button>
            )}
            {subTab === 'storerooms' && currentUser?.role_code !== 'Viewer' && (
              <button
                onClick={() => setOpenStoreroomCreateSignal((n) => n + 1)}
                className="flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold shadow-xs transition cursor-pointer whitespace-nowrap"
              >
                <PlusCircle className="w-4 h-4" />
                <span>Add Storeroom</span>
              </button>
            )}
            {subTab === 'categories' && currentUser?.role_code !== 'Viewer' && (
              <button
                onClick={openAddCategory}
                className="flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold shadow-xs transition cursor-pointer whitespace-nowrap"
              >
                <PlusCircle className="w-4 h-4" />
                <span>Add Category</span>
              </button>
            )}
            {subTab === 'vendors' && currentUser?.role_code !== 'Viewer' && (
              <button
                onClick={openAddVendor}
                className="flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold shadow-xs transition cursor-pointer whitespace-nowrap"
              >
                <PlusCircle className="w-4 h-4" />
                <span>Add Vendor</span>
              </button>
            )}
            {subTab === 'companies' && currentUser?.role_code === 'Administrator' && (
              <button
                onClick={openAddCompany}
                className="flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold shadow-xs transition cursor-pointer whitespace-nowrap"
              >
                <PlusCircle className="w-4 h-4" />
                <span>Add Legal Entity</span>
              </button>
            )}
          </>
        }
        tabs={[
          { id: 'companies', label: 'Legal Entities', icon: Building2, count: companies.length },
          { id: 'sites', label: 'Sites & Facilities', icon: MapPin, count: sites.length },
          {
            id: 'storerooms',
            label: 'Storerooms',
            icon: Warehouse,
            count: storeroomCount > 0 ? storeroomCount : undefined,
          },
          { id: 'employees', label: 'Employees & Custodians', icon: Users, count: employees.length },
          { id: 'vendors', label: 'Vendors & Suppliers', icon: Truck, count: vendors.length },
          { id: 'categories', label: 'Categories & Classes', icon: Tags, count: categories.length },
          { id: 'enterprise', label: 'ERP & Extended Masters', icon: Layers },
        ]}
        activeTab={subTab}
        onTabChange={(id) =>
          setSubTab(
            id as 'companies' | 'sites' | 'storerooms' | 'employees' | 'vendors' | 'categories' | 'enterprise'
          )
        }
      />

      {/* Global Action Feedback Notification Banner */}
      {actionNotice && (
        <div
          className={`p-3 rounded-xl border text-xs flex items-center justify-between gap-2 shadow-xs transition-all ${
            actionNotice.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800/70 text-emerald-800 dark:text-emerald-300'
              : 'bg-rose-50 dark:bg-rose-950/45 border-rose-200 dark:border-rose-800/70 text-rose-800 dark:text-rose-300'
          }`}
        >
          <div className="flex items-center gap-2">
            {actionNotice.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            )}
            <span className="font-medium">{actionNotice.message}</span>
          </div>
          <button
            onClick={() => setActionNotice(null)}
            className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-0.5 rounded cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 1. EMPLOYEES TAB */}
      {subTab === 'employees' && (
        <InAssetDataGrid<Employee>
          moduleKey="master_employees"
          userId={currentUser?.id}
          data={allEmployeesList}
          columns={employeeGridColumns}
          keyField="id"
          defaultSortField="employee_number"
          defaultSortDirection="asc"
          pageSize={25}
          onRowClick={(emp) => {
            setDetailEmployee(emp);
            setIsDetailModalOpen(true);
          }}
          toolbarActions={
            <label className="flex items-center gap-1.5 cursor-pointer select-none text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 shadow-2xs">
              <input
                type="checkbox"
                checked={showArchivedEmployees}
                onChange={(e) => setShowArchivedEmployees(e.target.checked)}
                className="rounded border-slate-300 dark:border-slate-700 text-indigo-600 dark:text-indigo-400 focus:ring-indigo-500 cursor-pointer"
              />
              <span>Include Inactive / Left</span>
            </label>
          }
          onImport={currentUser?.role_code !== 'Viewer' ? () => openImportModal('employees') : undefined}
          importTitle="Import employees from CSV"
          onExportCsv={() => {
            exportToCsv(
              'employees_master_register',
              [
                { label: 'Employee #', getValue: (e) => e.employee_number },
                { label: 'First Name', getValue: (e) => e.first_name },
                { label: 'Last Name', getValue: (e) => e.last_name || '' },
                { label: 'Display Name', getValue: (e) => e.display_name },
                { label: 'Job Title', getValue: (e) => e.job_title || '' },
                { label: 'Company', getValue: (e) => e.company_name || '' },
                { label: 'Department', getValue: (e) => e.department_name || '' },
                { label: 'Site / Facility', getValue: (e) => e.site_name || '' },
                { label: 'Email', getValue: (e) => e.email || '' },
                { label: 'Phone', getValue: (e) => e.phone || '' },
                { label: 'Employment Status', getValue: (e) => e.employment_status || 'ACTIVE' },
                { label: 'Joined Date', getValue: (e) => e.joined_on || '' },
                { label: 'Left Date', getValue: (e) => e.left_on || '' },
              ],
              allEmployeesList
            );
          }}
          searchPlaceholder="Search employees by name, number, email, department, site..."
          emptyMessage="No employees found matching the filters."
        />
      )}

      {/* 2. SITES TAB */}
      {subTab === 'sites' && (
        <InAssetDataGrid<Site>
          moduleKey="master_sites"
          userId={currentUser?.id}
          data={allSitesList}
          columns={siteGridColumns}
          keyField="id"
          defaultSortField="code"
          defaultSortDirection="asc"
          pageSize={25}
          toolbarActions={
            <label className="flex items-center gap-1.5 cursor-pointer select-none text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 shadow-2xs">
              <input
                type="checkbox"
                checked={showArchivedSites}
                onChange={(e) => setShowArchivedSites(e.target.checked)}
                className="rounded border-slate-300 dark:border-slate-700 text-indigo-600 dark:text-indigo-400 focus:ring-indigo-500 cursor-pointer"
              />
              <span>Include Archived Sites</span>
            </label>
          }
          onImport={currentUser?.role_code !== 'Viewer' ? () => openImportModal('sites') : undefined}
          importTitle="Import sites & facilities from CSV"
          onExportCsv={() => {
            exportToCsv(
              'sites_master_register',
              [
                { label: 'Site Code', getValue: (s) => s.code },
                { label: 'Site Name', getValue: (s) => s.name },
                { label: 'Company', getValue: (s) => s.company_name ? `${s.company_name} (${s.company_code || ''})` : '' },
                { label: 'Address Line 1', getValue: (s) => s.address_line1 || '' },
                { label: 'City', getValue: (s) => s.city || '' },
                { label: 'State / Region', getValue: (s) => s.state_region || '' },
                { label: 'Country Code', getValue: (s) => s.country_code || '' },
                { label: 'Postal Code', getValue: (s) => s.postal_code || '' },
              ],
              allSitesList
            );
          }}
          searchPlaceholder="Search facilities by name, code, city, region, or company..."
          emptyMessage="No facilities found matching the filters."
        />
      )}

      {/* 3. CATEGORIES TAB */}
      {subTab === 'categories' && (
        <InAssetDataGrid<AssetCategory>
          moduleKey="master_categories"
          userId={currentUser?.id}
          data={allCategoriesList}
          columns={categoryGridColumns}
          keyField="id"
          defaultSortField="code"
          defaultSortDirection="asc"
          pageSize={25}
          toolbarActions={
            <label className="flex items-center gap-1.5 cursor-pointer select-none text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 shadow-2xs">
              <input
                type="checkbox"
                checked={showArchivedCategories}
                onChange={(e) => setShowArchivedCategories(e.target.checked)}
                className="rounded border-slate-300 dark:border-slate-700 text-indigo-600 dark:text-indigo-400 focus:ring-indigo-500 cursor-pointer"
              />
              <span>Include Archived Categories</span>
            </label>
          }
          onImport={currentUser?.role_code !== 'Viewer' ? () => openImportModal('categories') : undefined}
          importTitle="Import asset categories from CSV"
          onExportCsv={() => {
            exportToCsv(
              'categories_master_register',
              [
                { label: 'Category Code', getValue: (c) => c.code },
                { label: 'Category Name', getValue: (c) => c.name },
                { label: 'Default Asset Class', getValue: (c) => c.class_name || '' },
                { label: 'Default Method', getValue: (c) => c.default_book_method || 'SLM' },
                { label: 'Useful Life (Months)', getValue: (c) => c.default_useful_life_months || 36 },
                { label: 'Residual Value (%)', getValue: (c) => c.default_residual_value_pct || 0 },
              ],
              allCategoriesList
            );
          }}
          searchPlaceholder="Search categories by code, name, description..."
          emptyMessage="No asset categories found matching the filters."
        />
      )}

      {/* 4. VENDORS TAB */}
      {subTab === 'vendors' && (
        <InAssetDataGrid<Vendor>
          moduleKey="master_vendors"
          userId={currentUser?.id}
          data={allVendorsList}
          columns={vendorGridColumns}
          keyField="id"
          defaultSortField="vendor_code"
          defaultSortDirection="asc"
          pageSize={25}
          toolbarActions={
            <label className="flex items-center gap-1.5 cursor-pointer select-none text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 shadow-2xs">
              <input
                type="checkbox"
                checked={showArchivedVendors}
                onChange={(e) => setShowArchivedVendors(e.target.checked)}
                className="rounded border-slate-300 dark:border-slate-700 text-indigo-600 dark:text-indigo-400 focus:ring-indigo-500 cursor-pointer"
              />
              <span>Include Archived Vendors</span>
            </label>
          }
          onImport={currentUser?.role_code !== 'Viewer' ? () => openImportModal('vendors') : undefined}
          importTitle="Import vendors from CSV"
          onExportCsv={() => {
            exportToCsv(
              'vendors_master_register',
              [
                { label: 'Vendor Code', getValue: (v) => v.vendor_code },
                { label: 'Vendor Name', getValue: (v) => v.name },
                { label: 'Legal Name', getValue: (v) => v.legal_name || '' },
                { label: 'Tax Registration (GST/TIN)', getValue: (v) => v.tax_registration_number || '' },
                { label: 'Contact Person', getValue: (v) => v.contact_name || '' },
                { label: 'Email', getValue: (v) => v.email || '' },
                { label: 'Phone', getValue: (v) => v.phone || '' },
                { label: 'Address', getValue: (v) => v.address_text || '' },
              ],
              allVendorsList
            );
          }}
          searchPlaceholder="Search vendors by code, name, tax ID, email, or contact..."
          emptyMessage="No vendors found matching the filters."
        />
      )}

      {/* 5. LEGAL ENTITIES / COMPANIES TAB */}
      {subTab === 'companies' && (
        <InAssetDataGrid<Company>
          moduleKey="master_companies"
          userId={currentUser?.id}
          data={allCompaniesList}
          columns={companyGridColumns}
          keyField="id"
          defaultSortField="code"
          defaultSortDirection="asc"
          pageSize={25}
          toolbarActions={
            <label className="flex items-center gap-1.5 cursor-pointer select-none text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 shadow-2xs">
              <input
                type="checkbox"
                checked={showArchivedCompanies}
                onChange={(e) => setShowArchivedCompanies(e.target.checked)}
                className="rounded border-slate-300 dark:border-slate-700 text-indigo-600 dark:text-indigo-400 focus:ring-indigo-500 cursor-pointer"
              />
              <span>Include Archived Entities</span>
            </label>
          }
          onImport={currentUser?.role_code === 'Administrator' ? () => openImportModal('companies') : undefined}
          importTitle="Import legal entities from CSV"
          onExportCsv={() => {
            exportToCsv(
              'companies_master_register',
              [
                { label: 'Company Code', getValue: (c) => c.code },
                { label: 'Operating Name', getValue: (c) => c.name },
                { label: 'Legal Registered Name', getValue: (c) => c.legal_name || '' },
                { label: 'GSTIN', getValue: (c) => c.gstin || '' },
                { label: 'PAN', getValue: (c) => c.pan || '' },
                { label: 'TAN', getValue: (c) => c.tan || '' },
                { label: 'CIN', getValue: (c) => c.cin || '' },
                { label: 'City', getValue: (c) => c.city || '' },
                { label: 'State / Region', getValue: (c) => c.state_region || '' },
                { label: 'Country', getValue: (c) => c.country_code || 'IND' },
                { label: 'Base Currency', getValue: (c) => c.base_currency_code || 'INR' },
                { label: 'Contact Person', getValue: (c) => c.contact_person || '' },
                { label: 'Contact Email', getValue: (c) => c.contact_email || '' },
                { label: 'Status', getValue: (c) => (c.is_active !== 0 ? 'Active' : 'Archived') },
              ],
              allCompaniesList
            );
          }}
          searchPlaceholder="Search legal entities by name, code, GSTIN, PAN, or city..."
          emptyMessage="No legal operating entities found matching the filters."
        />
      )}

      {/* 6. WAVE 6A ENTERPRISE MASTERS (Locations, Cost/Profit Centres, Equipment, GL/Periods, Legacy Normalization) */}
      {subTab === 'enterprise' && (
        <EnterpriseMasterGovernancePanel
          companies={companies}
          sites={sites}
          selectedCompanyId={selectedCompanyId}
          currentUser={currentUser}
        />
      )}

      {/* ============================================================ */}
      {/* MODALS */}
      {/* ============================================================ */}

      {/* EMPLOYEE ADD/EDIT MODAL */}
      {isEmployeeModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-4 text-xs">
            <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                {editingEmployee ? 'Edit Employee / Custodian' : 'Add New Employee'}
              </h2>
              <button onClick={() => setIsEmployeeModalOpen(false)} className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveEmployee} className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Employee # *</label>
                  <input
                    type="text"
                    value={empNumber}
                    onChange={(e) => setEmpNumber(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono font-bold"
                    required
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Company *</label>
                  <select
                    value={empCompanyId}
                    onChange={(e) => setEmpCompanyId(Number(e.target.value))}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                  >
                    {companies.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.code} — {c.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">First Name *</label>
                  <input
                    type="text"
                    value={empFirstName}
                    onChange={(e) => setEmpFirstName(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                    required
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Last Name</label>
                  <input
                    type="text"
                    value={empLastName}
                    onChange={(e) => setEmpLastName(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Job Title / Designation *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Senior Principal Architect"
                    value={empJobTitle}
                    onChange={(e) => setEmpJobTitle(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Display Name (Optional)</label>
                  <input
                    type="text"
                    placeholder="Defaults to First Name + Last Name"
                    value={empDisplayName}
                    onChange={(e) => setEmpDisplayName(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Email Address</label>
                  <input
                    type="email"
                    value={empEmail}
                    onChange={(e) => setEmpEmail(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Phone Number</label>
                  <input
                    type="text"
                    value={empPhone}
                    onChange={(e) => setEmpPhone(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Department</label>
                  <select
                    value={empDeptId}
                    onChange={(e) => setEmpDeptId(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                  >
                    <option value="">Select Department...</option>
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Site / Office</label>
                  <select
                    value={empSiteId}
                    onChange={(e) => setEmpSiteId(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                  >
                    <option value="">Select Site...</option>
                    {sites.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Employment Status</label>
                  <select
                    value={empStatus}
                    onChange={(e) => setEmpStatus(e.target.value as any)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-bold"
                  >
                    <option value="ACTIVE">ACTIVE</option>
                    <option value="INACTIVE">INACTIVE</option>
                    <option value="LEFT">LEFT (Departed)</option>
                  </select>
                </div>
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Joined Date</label>
                  <input
                    type="date"
                    value={empJoinedOn}
                    onChange={(e) => setEmpJoinedOn(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsEmployeeModalOpen(false)}
                  className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 font-bold cursor-pointer"
                >
                  {saving ? 'Saving...' : 'Save Employee'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* UNIFIED MASTER DATA CSV IMPORT MODAL */}
      <MasterCsvImportModal
        isOpen={isImportModalOpen}
        entityType={importEntityType}
        companies={companies}
        defaultCompanyId={importCompanyId}
        onClose={() => setIsImportModalOpen(false)}
        onImported={async () => {
          await onRefreshMasterData();
          await refreshAllMasterLists();
        }}
      />

      {/* SITE ADD/EDIT MODAL */}
      {isSiteModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4 text-xs">
            <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">{editingSite ? 'Edit Facility Site' : 'Add New Site'}</h2>
              <button onClick={() => setIsSiteModalOpen(false)} className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSaveSite} className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Site Code *</label>
                  <input
                    type="text"
                    placeholder="e.g. CHN-TECH"
                    value={siteCode}
                    onChange={(e) => setSiteCode(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono font-bold"
                    required
                    disabled={!!editingSite}
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Company *</label>
                  <select
                    value={siteCompanyId}
                    onChange={(e) => setSiteCompanyId(Number(e.target.value))}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                    disabled={!!editingSite}
                  >
                    {companies.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.code}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Site Name *</label>
                <input
                  type="text"
                  placeholder="e.g. Chennai Technology Park"
                  value={siteName}
                  onChange={(e) => setSiteName(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  required
                />
              </div>
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Street Address</label>
                <input
                  type="text"
                  placeholder="e.g. OMR IT Highway, Sholinganallur"
                  value={siteAddress}
                  onChange={(e) => setSiteAddress(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">City</label>
                  <input
                    type="text"
                    value={siteCity}
                    onChange={(e) => setSiteCity(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">State / Region</label>
                  <input
                    type="text"
                    value={siteRegion}
                    onChange={(e) => setSiteRegion(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsSiteModalOpen(false)}
                  className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 font-bold cursor-pointer"
                >
                  {saving ? 'Saving...' : 'Save Site'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* CATEGORY ADD/EDIT MODAL */}
      {isCategoryModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4 text-xs">
            <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">{editingCategory ? 'Edit Asset Category' : 'Add Category'}</h2>
              <button onClick={() => setIsCategoryModalOpen(false)} className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSaveCategory} className="space-y-3">
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Category Code *</label>
                <input
                  type="text"
                  placeholder="e.g. TABLET"
                  value={catCode}
                  onChange={(e) => setCatCode(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono font-bold"
                  required
                  disabled={!!editingCategory}
                />
              </div>
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Category Name *</label>
                <input
                  type="text"
                  placeholder="e.g. Tablets & Handheld Devices"
                  value={catName}
                  onChange={(e) => setCatName(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  required
                />
              </div>
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                  Parent Category (Level 1) <span className="text-slate-400 font-normal">(Optional — leave blank for Level 1)</span>
                </label>
                <select
                  value={catParentId}
                  onChange={(e) => setCatParentId(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                >
                  <option value="">None (Top-Level Category)</option>
                  {categories
                    .filter((c) => !c.parent_category_id && (!editingCategory || c.id !== editingCategory.id))
                    .map((parent) => (
                      <option key={parent.id} value={parent.id}>
                        {parent.name} ({parent.code})
                      </option>
                    ))}
                </select>
              </div>
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Description</label>
                <textarea
                  placeholder="e.g. iPads, Android tablets, point of sale handhelds"
                  value={catDesc}
                  onChange={(e) => setCatDesc(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg h-20"
                />
              </div>
              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsCategoryModalOpen(false)}
                  className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 font-bold cursor-pointer"
                >
                  {saving ? 'Saving...' : 'Save Category'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* VENDOR ADD/EDIT MODAL */}
      {isVendorModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-4 text-xs">
            <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">{editingVendor ? 'Edit Vendor Supplier' : 'Add New Vendor'}</h2>
              <button onClick={() => setIsVendorModalOpen(false)} className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSaveVendor} className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Vendor Code *</label>
                  <input
                    type="text"
                    placeholder="e.g. VND-HP"
                    value={vendorCode}
                    onChange={(e) => setVendorCode(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono font-bold"
                    required
                    disabled={!!editingVendor}
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Commercial Name *</label>
                  <input
                    type="text"
                    placeholder="e.g. HP Enterprise India"
                    value={vendorName}
                    onChange={(e) => setVendorName(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                    required
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Legal Name</label>
                  <input
                    type="text"
                    placeholder="e.g. Hewlett Packard Enterprise Pvt Ltd"
                    value={vendorLegalName}
                    onChange={(e) => setVendorLegalName(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">GST / Tax ID</label>
                  <input
                    type="text"
                    placeholder="29AABCH1234F1Z1"
                    value={vendorTaxNum}
                    onChange={(e) => setVendorTaxNum(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Contact Person</label>
                  <input
                    type="text"
                    value={vendorContact}
                    onChange={(e) => setVendorContact(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Contact Email</label>
                  <input
                    type="email"
                    value={vendorEmail}
                    onChange={(e) => setVendorEmail(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsVendorModalOpen(false)}
                  className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 font-bold cursor-pointer"
                >
                  {saving ? 'Saving...' : 'Save Vendor'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* COMPREHENSIVE LEGAL ENTITY ADD/EDIT MODAL */}
      <CompanyMasterModal
        isOpen={isCompanyModalOpen}
        editingCompany={editingCompany}
        onClose={() => setIsCompanyModalOpen(false)}
        onSaved={async (message) => {
          setActionNotice({ type: 'success', message });
          appToast.success(message);
          await onRefreshMasterData();
          await refreshAllMasterLists();
        }}
      />

      {/* UNIVERSAL IN-APP CONFIRMATION MODAL FOR DELETING / DEACTIVATING MASTER DATA */}
      <MasterDeleteModal
        deleteTarget={deleteTarget}
        itemDependencies={itemDependencies}
        isLoadingDependencies={isLoadingDependencies}
        deleteMode={deleteMode}
        isExecutingDelete={isExecutingDelete}
        onChangeDeleteMode={setDeleteMode}
        stepUpMethod={deleteStepUpMethod}
        stepUpValue={deleteStepUpValue}
        onChangeStepUpValue={setDeleteStepUpValue}
        deleteError={deleteModalError}
        onClose={() => {
          setDeleteTarget(null);
          setDeleteStepUpValue('');
          setDeleteModalError(null);
        }}
        onExecuteDelete={handleExecuteDelete}
      />

      {/* STOREROOMS MASTER DATA TAB */}
      {subTab === 'storerooms' && (
        <MasterStoreroomsTab
          selectedCompanyId={selectedCompanyId}
          currentUser={currentUser}
          sites={sites}
          employees={employees}
          openCreateSignal={openStoreroomCreateSignal}
          onCountChange={setStoreroomCount}
          onNotice={setActionNotice}
        />
      )}

      {/* EMPLOYEE DETAIL & ALLOCATED ASSETS MODAL */}
      {isDetailModalOpen && (
        <EmployeeDetailModal
          isOpen={isDetailModalOpen}
          onClose={() => setIsDetailModalOpen(false)}
          employee={detailEmployee}
          currentUser={currentUser}
          asOfDate={asOfDate}
          onSelectAsset={onSelectAsset}
          onOpenCustodyModal={onOpenCustodyModal}
          onRefresh={onRefreshMasterData}
        />
      )}
    </div>
  );
};
