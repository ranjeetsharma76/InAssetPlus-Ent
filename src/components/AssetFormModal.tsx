import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Asset,
  Company,
  Site,
  Department,
  Employee,
  Vendor,
  AssetCategory,
  AssetClass,
  AssetCatalogItem,
  User,
} from '../types/inasset.ts';
import { X, Building2, Tag, QrCode, Truck, IndianRupee, CheckCircle2, Camera, ScanBarcode } from 'lucide-react';
import { fetchJson } from '../lib/api.ts';
import { CurrencyInput, CurrencyContextBadge } from './ui/CurrencyInput.tsx';
import { StatutoryRuleTrigger } from './help/StatutoryRuleTrigger.tsx';
import { CameraBarcodeScannerModal } from './ui/CameraBarcodeScannerModal.tsx';
import {
  classifyCategoryDomain,
  isAssetClassAllowedInDomain,
  isCategoryAllowedInDomain,
  normalizeAssetDomain,
  resolveCatalogItemDomain,
  AssetDomain,
} from '../../shared/assetDomainPolicy.ts';

interface AssetFormModalProps {
  isOpen: boolean;
  mode: 'create' | 'edit';
  initialAsset?: Asset | null;
  initialCatalogItem?: AssetCatalogItem | null;
  currentUser?: User | null;
  domain?: 'ITAM' | 'EAM' | 'ALL';
  onClose: () => void;
  onSuccess: () => void;
  companies: Company[];
  sites: Site[];
  departments: Department[];
  employees: Employee[];
  vendors: Vendor[];
  categories: AssetCategory[];
  classes: AssetClass[];
  selectedCompanyId: number | null;
}

type FormTab = 'identity' | 'tracking' | 'procurement' | 'financials';

export const AssetFormModal: React.FC<AssetFormModalProps> = ({
  isOpen,
  mode,
  initialAsset,
  initialCatalogItem,
  currentUser,
  domain = 'ALL',
  onClose,
  onSuccess,
  companies,
  sites,
  departments,
  employees,
  vendors,
  categories,
  classes,
  selectedCompanyId,
}) => {
  const isEdit = mode === 'edit' && Boolean(initialAsset);
  const canEditFinancialCost =
    !isEdit || currentUser?.role_code === 'Finance' || currentUser?.role_code === 'Administrator';
  const lockedDomain: AssetDomain | null = isEdit
    ? normalizeAssetDomain(initialAsset?.asset_domain, 'ITAM')
    : domain === 'ITAM' || domain === 'EAM'
    ? domain
    : null;

  const [activeTab, setActiveTab] = useState<FormTab>('identity');
  const [assetDomain, setAssetDomain] = useState<AssetDomain>(
    () =>
      lockedDomain ||
      (initialCatalogItem ? resolveCatalogItemDomain(initialCatalogItem) : 'ITAM')
  );

  // Camera & keyboard-wedge scanner refs
  const assetTagInputRef = useRef<HTMLInputElement | null>(null);
  const serialNumberInputRef = useRef<HTMLInputElement | null>(null);
  const [scannerTargetField, setScannerTargetField] = useState<'tag' | 'serial' | null>(null);
  const [scanHint, setScanHint] = useState<string | null>(null);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState<string | null>(
    initialAsset?.updated_at || null
  );

  // Top-level Company
  const [companyId, setCompanyId] = useState<number>(
    initialAsset?.company_id || selectedCompanyId || companies[0]?.id || 1
  );

  // Tab 1: Identity & Category Hierarchy
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [level1CategoryId, setLevel1CategoryId] = useState<number>(0);
  const [level2CategoryId, setLevel2CategoryId] = useState<string>('');
  const [assetClassId, setAssetClassId] = useState<string>('');
  const [manufacturer, setManufacturer] = useState('');
  const [model, setModel] = useState('');
  const [hostname, setHostname] = useState('');
  const [notes, setNotes] = useState('');

  // Tab 2: Tag, Serial & Condition
  const [assetTag, setAssetTag] = useState('');
  const [serialNumber, setSerialNumber] = useState('');
  const [status, setStatus] = useState<'IN_USE' | 'IN_STOCK' | 'IN_REPAIR' | 'DISPOSED' | 'PENDING_DISPOSAL'>('IN_STOCK');
  const [conditionCode, setConditionCode] = useState<'EXCELLENT' | 'GOOD' | 'FAIR' | 'POOR' | 'DAMAGED'>('GOOD');

  // Tab 3: Procurement & Custody
  const [vendorId, setVendorId] = useState<string>('');
  const [poNumber, setPoNumber] = useState('');
  const [siteId, setSiteId] = useState<number>(sites[0]?.id || 1);
  const [departmentId, setDepartmentId] = useState<string>('');
  const [assignedEmployeeId, setAssignedEmployeeId] = useState<string>('');
  const [locationText, setLocationText] = useState('');

  // Tab 4: Financials, Warranty & AMC
  const [acquisitionDate, setAcquisitionDate] = useState(new Date().toISOString().split('T')[0]);
  const [inServiceDate, setInServiceDate] = useState(new Date().toISOString().split('T')[0]);
  const [capitalizationDate, setCapitalizationDate] = useState(new Date().toISOString().split('T')[0]);
  const [acquisitionCost, setAcquisitionCost] = useState('75000.00');
  const [depreciableCost, setDepreciableCost] = useState('75000.00');
  const [capitalizationType, setCapitalizationType] = useState<'CAPITALIZED' | 'EXPENSED'>('CAPITALIZED');
  const [ownershipType, setOwnershipType] = useState<'OWNED' | 'LEASED' | 'RENTED'>('OWNED');
  const [bookMethod, setBookMethod] = useState<'SLM' | 'WDV'>('SLM');
  const [usefulLifeMonths, setUsefulLifeMonths] = useState(36);
  const [residualValue, setResidualValue] = useState('3750.00');
  const [wdvRate, setWdvRate] = useState('0.40');
  const [warrantyStartDate, setWarrantyStartDate] = useState('');
  const [warrantyEndDate, setWarrantyEndDate] = useState('');
  const [amcVendorId, setAmcVendorId] = useState<string>('');
  const [amcStartDate, setAmcStartDate] = useState('');
  const [amcEndDate, setAmcEndDate] = useState('');
  const [amcCost, setAmcCost] = useState('');
  const [hsnCode, setHsnCode] = useState('');
  const [gstRatePct, setGstRatePct] = useState('18');
  const [itcEligibility, setItcEligibility] = useState<'ELIGIBLE' | 'BLOCKED_17_5' | 'INELIGIBLE'>('ELIGIBLE');
  const [itcClaimedAmount, setItcClaimedAmount] = useState('');
  const [shiftMode, setShiftMode] = useState<'SINGLE' | 'DOUBLE' | 'TRIPLE' | 'NESD'>('SINGLE');
  const [residualJustification, setResidualJustification] = useState('');
  const [editReason, setEditReason] = useState('');

  // Track user edits in create mode so defaults do not clobber explicit entries
  const [depreciableCostTouched, setDepreciableCostTouched] = useState(false);
  const [capDateTouched, setCapDateTouched] = useState(false);
  const [inServiceDateTouched, setInServiceDateTouched] = useState(false);
  const [methodTouched, setMethodTouched] = useState(false);
  const [lifeTouched, setLifeTouched] = useState(false);
  const [residualTouched, setResidualTouched] = useState(false);

  // Dynamic Mappings & Custom Fields
  const [categoryMappings, setCategoryMappings] = useState<any[]>([]);
  const [customFieldDefs, setCustomFieldDefs] = useState<any[]>([]);
  const [customFieldValues, setCustomFieldValues] = useState<Record<string, any>>({});

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Separate Level 1 & Level 2 categories cleanly, filtered by active Asset Domain
  const domainFilterForLists: AssetDomain | null =
    lockedDomain || (domain === 'ALL' ? null : assetDomain);

  const level1Categories = useMemo(
    () =>
      categories.filter(
        (c) =>
          !c.parent_category_id &&
          c.is_active !== 0 &&
          isCategoryAllowedInDomain(c, domainFilterForLists)
      ),
    [categories, domainFilterForLists]
  );

  const level2Subcategories = useMemo(
    () =>
      categories.filter(
        (c) =>
          Number(c.parent_category_id) === Number(level1CategoryId) &&
          c.is_active !== 0 &&
          isCategoryAllowedInDomain(c, domainFilterForLists)
      ),
    [categories, level1CategoryId, domainFilterForLists]
  );

  const scopedClasses = useMemo(
    () => classes.filter((cls) => isAssetClassAllowedInDomain(cls, domainFilterForLists)),
    [classes, domainFilterForLists]
  );

  const effectiveCategoryId = level2CategoryId ? Number(level2CategoryId) : level1CategoryId;

  // Company-filtered Sites, Departments & Employees
  const scopedSites = useMemo(() => {
    const filtered = sites.filter((s) => Number(s.company_id) === Number(companyId));
    return filtered.length > 0 ? filtered : sites;
  }, [sites, companyId]);

  const scopedDepartments = useMemo(
    () => departments.filter((d) => Number(d.company_id) === Number(companyId)),
    [departments, companyId]
  );

  const scopedEmployees = useMemo(
    () => employees.filter((e) => Number(e.company_id) === Number(companyId) && e.employment_status !== 'LEFT'),
    [employees, companyId]
  );

  // Initialize from initialAsset or initialCatalogItem or defaults
  useEffect(() => {
    if (!isOpen) return;
    setActiveTab('identity');
    setError(null);
    setScanHint(null);
    setScannerTargetField(null);

    if (isEdit && initialAsset) {
      setAssetDomain(normalizeAssetDomain(initialAsset.asset_domain, 'ITAM'));
      setCompanyId(initialAsset.company_id);
      setName(initialAsset.name || '');
      setDescription(initialAsset.description || '');

      const currentCat = categories.find((c) => c.id === initialAsset.category_id);
      if (currentCat?.parent_category_id) {
        setLevel1CategoryId(currentCat.parent_category_id);
        setLevel2CategoryId(String(currentCat.id));
      } else {
        setLevel1CategoryId(initialAsset.category_id || level1Categories[0]?.id || 1);
        setLevel2CategoryId('');
      }

      setAssetClassId(initialAsset.asset_class_id ? String(initialAsset.asset_class_id) : '');
      setManufacturer(initialAsset.manufacturer || '');
      setModel(initialAsset.model || '');
      setHostname(initialAsset.hostname || '');
      setNotes(initialAsset.notes || '');

      setAssetTag(initialAsset.asset_tag || '');
      setSerialNumber(initialAsset.serial_number || '');
      setStatus(initialAsset.status || 'IN_STOCK');
      setConditionCode(initialAsset.condition_code || 'GOOD');

      setVendorId(initialAsset.acquisition_vendor_id ? String(initialAsset.acquisition_vendor_id) : '');
      setPoNumber(initialAsset.purchase_order_number || '');
      setSiteId(initialAsset.site_id);
      setDepartmentId(initialAsset.department_id ? String(initialAsset.department_id) : '');
      setAssignedEmployeeId(initialAsset.assigned_employee_id ? String(initialAsset.assigned_employee_id) : '');
      setLocationText(initialAsset.current_location_text || '');

      const acqD = initialAsset.acquisition_date || '';
      const capD = initialAsset.capitalization_date || acqD;
      const inSrvD = initialAsset.in_service_date || capD;
      const acqCostStr =
        initialAsset.acquisition_cost !== undefined && initialAsset.acquisition_cost !== null
          ? String(initialAsset.acquisition_cost)
          : '0.00';
      const depCostStr =
        initialAsset.depreciable_cost !== undefined && initialAsset.depreciable_cost !== null
          ? String(initialAsset.depreciable_cost)
          : acqCostStr;

      setAcquisitionDate(acqD);
      setCapitalizationDate(capD);
      setInServiceDate(inSrvD);
      setAcquisitionCost(acqCostStr);
      setDepreciableCost(depCostStr);
      setCapitalizationType(initialAsset.capitalization_type || 'CAPITALIZED');
      setOwnershipType(initialAsset.ownership_type || 'OWNED');
      setBookMethod(initialAsset.book_method || 'SLM');
      setUsefulLifeMonths(Number(initialAsset.useful_life_months ?? initialAsset.operational_useful_life_months ?? 36));
      setResidualValue(
        initialAsset.residual_value !== undefined && initialAsset.residual_value !== null
          ? String(initialAsset.residual_value)
          : '0.00'
      );
      setWdvRate(
        initialAsset.book_wdv_rate !== undefined && initialAsset.book_wdv_rate !== null
          ? String(initialAsset.book_wdv_rate)
          : '0.40'
      );
      setWarrantyStartDate(initialAsset.warranty_start_date || '');
      setWarrantyEndDate(initialAsset.warranty_end_date || '');
      setAmcVendorId(initialAsset.amc_vendor_id ? String(initialAsset.amc_vendor_id) : '');
      setAmcStartDate(initialAsset.amc_start_date || '');
      setAmcEndDate(initialAsset.amc_end_date || '');
      setAmcCost(initialAsset.amc_cost ? String(initialAsset.amc_cost) : '');
      setHsnCode(initialAsset.hsn_code || '');
      setGstRatePct(
        initialAsset.gst_rate_pct !== undefined && initialAsset.gst_rate_pct !== null
          ? String(initialAsset.gst_rate_pct)
          : '18'
      );
      setItcEligibility(
        (['ELIGIBLE', 'BLOCKED_17_5', 'INELIGIBLE'].includes(String(initialAsset.itc_eligibility || '').toUpperCase())
          ? String(initialAsset.itc_eligibility).toUpperCase()
          : 'ELIGIBLE') as 'ELIGIBLE' | 'BLOCKED_17_5' | 'INELIGIBLE'
      );
      setItcClaimedAmount(
        initialAsset.itc_claimed_amount !== undefined && initialAsset.itc_claimed_amount !== null
          ? String(initialAsset.itc_claimed_amount)
          : ''
      );
      setShiftMode(
        (['SINGLE', 'DOUBLE', 'TRIPLE', 'NESD'].includes(String(initialAsset.shift_mode || '').toUpperCase())
          ? String(initialAsset.shift_mode).toUpperCase()
          : 'SINGLE') as 'SINGLE' | 'DOUBLE' | 'TRIPLE' | 'NESD'
      );
      setResidualJustification(initialAsset.residual_justification || '');
      setEditReason('');
      setDepreciableCostTouched(true);
      setCapDateTouched(true);
      setInServiceDateTouched(true);
      setMethodTouched(true);
      setLifeTouched(true);
      setResidualTouched(true);

      // Fetch full asset detail customFieldValues + profile details
      fetchJson<any>(`/api/assets/${initialAsset.id}`)
        .then((res) => {
          if (res?.customFieldValues?.length) {
            const vals: Record<string, any> = {};
            for (const cf of res.customFieldValues) {
              if (cf.field_value !== null && cf.field_value !== undefined) {
                vals[cf.field_key] = cf.field_value;
              }
            }
            setCustomFieldValues(vals);
          }
          if (res?.asset?.acquisition_date !== undefined) {
            setAcquisitionDate(res.asset.acquisition_date || '');
          }
          if (res?.asset?.acquisition_cost !== undefined && res?.asset?.acquisition_cost !== null) {
            setAcquisitionCost(String(res.asset.acquisition_cost));
          }
          if (res?.asset?.updated_at) {
            setExpectedUpdatedAt(String(res.asset.updated_at));
          }
          if (res?.activeProfile) {
            const p = res.activeProfile;
            setDepreciableCost(
              p.depreciable_cost !== undefined && p.depreciable_cost !== null
                ? String(p.depreciable_cost)
                : String(res.asset?.acquisition_cost ?? acqCostStr)
            );
            setCapitalizationDate(p.capitalization_date || res.asset?.acquisition_date || acqD);
            setInServiceDate(p.in_service_date || p.capitalization_date || res.asset?.acquisition_date || acqD);
            setResidualValue(
              p.residual_value !== undefined && p.residual_value !== null ? String(p.residual_value) : '0.00'
            );
            setUsefulLifeMonths(Number(p.useful_life_months ?? 36));
            setBookMethod(p.book_method || 'SLM');
            setWdvRate(
              p.book_wdv_rate !== undefined && p.book_wdv_rate !== null ? String(p.book_wdv_rate) : '0.40'
            );
          }
        })
        .catch(() => {});
    } else {
      const nextDom: AssetDomain =
        lockedDomain ||
        (initialCatalogItem ? resolveCatalogItemDomain(initialCatalogItem) : 'ITAM');
      setAssetDomain(nextDom);
      const targetComp = selectedCompanyId || companies[0]?.id || 1;
      setCompanyId(targetComp);
      const today = new Date().toISOString().split('T')[0];
      const wEndD = new Date();
      wEndD.setFullYear(wEndD.getFullYear() + 3);

      setName(initialCatalogItem?.name || '');
      setDescription(
        initialCatalogItem?.notes
          ? `Registered from standard model ${initialCatalogItem.catalog_code}: ${initialCatalogItem.notes}`
          : ''
      );

      const allowedLevel1 = categories.filter(
        (c) => !c.parent_category_id && c.is_active !== 0 && isCategoryAllowedInDomain(c, nextDom)
      );
      const initCat = initialCatalogItem?.category_id
        ? categories.find((c) => c.id === initialCatalogItem.category_id)
        : allowedLevel1[0] || level1Categories[0];
      if (initCat?.parent_category_id) {
        setLevel1CategoryId(initCat.parent_category_id);
        setLevel2CategoryId(String(initCat.id));
      } else {
        setLevel1CategoryId(initCat?.id || allowedLevel1[0]?.id || categories[0]?.id || 1);
        setLevel2CategoryId('');
      }

      setAssetClassId(initialCatalogItem?.asset_class_id ? String(initialCatalogItem.asset_class_id) : '');
      setManufacturer(initialCatalogItem?.manufacturer || '');
      setModel(initialCatalogItem?.model || '');
      setHostname('');
      setNotes('');

      setAssetTag('');
      setSerialNumber('');
      setStatus('IN_STOCK');
      setConditionCode('GOOD');

      setVendorId(initialCatalogItem?.preferred_vendor_id ? String(initialCatalogItem.preferred_vendor_id) : '');
      setPoNumber('');

      const compSites = sites.filter((s) => Number(s.company_id) === Number(targetComp));
      setSiteId(compSites[0]?.id || sites[0]?.id || 1);
      setDepartmentId('');
      setAssignedEmployeeId('');
      setLocationText('');

      setAcquisitionDate(today);
      setInServiceDate(today);
      setCapitalizationDate(today);
      const bench = initialCatalogItem?.benchmark_cost || 75000;
      const benchStr = Number(bench).toFixed(2);
      setAcquisitionCost(benchStr);
      setDepreciableCost(benchStr);
      setCapitalizationType('CAPITALIZED');
      setOwnershipType('OWNED');
      setBookMethod('SLM');
      setUsefulLifeMonths(initialCatalogItem?.standard_useful_life_months || 36);
      setResidualValue(Math.round(bench * 0.05).toFixed(2));
      setWdvRate('0.40');
      setWarrantyStartDate(today);
      setWarrantyEndDate(wEndD.toISOString().split('T')[0]);
      setAmcVendorId('');
      setAmcStartDate('');
      setAmcEndDate('');
      setAmcCost('');
      setHsnCode('');
      setGstRatePct('18');
      setItcEligibility('ELIGIBLE');
      setItcClaimedAmount('');
      setShiftMode('SINGLE');
      setResidualJustification('');
      setCustomFieldValues({});
      setDepreciableCostTouched(false);
      setCapDateTouched(false);
      setInServiceDateTouched(false);
      setMethodTouched(false);
      setLifeTouched(Boolean(initialCatalogItem?.standard_useful_life_months));
      setResidualTouched(false);
    }
  }, [isOpen, isEdit, initialAsset?.id, initialCatalogItem?.id]);

  // Keep siteId & company-scoped fields valid when company changes in Create mode
  useEffect(() => {
    if (!isEdit && scopedSites.length > 0) {
      if (!scopedSites.some((s) => s.id === siteId)) {
        setSiteId(scopedSites[0].id);
      }
      setDepartmentId('');
      setAssignedEmployeeId('');
    }
  }, [companyId, isEdit]);

  // Fetch category mappings & custom field definitions
  useEffect(() => {
    if (isOpen) {
      fetchJson<any[]>('/api/master/category-class-mappings')
        .then((data) => setCategoryMappings(data || []))
        .catch(() => {});
      fetchJson<any[]>('/api/master/custom-fields')
        .then((data) => setCustomFieldDefs(data || []))
        .catch(() => {});
    }
  }, [isOpen]);

  // Auto-select Accounting Class when category changes in Create mode
  useEffect(() => {
    if (!isEdit && categoryMappings.length > 0 && effectiveCategoryId) {
      const match =
        categoryMappings.find((m) => m.category_id === effectiveCategoryId && m.is_default) ||
        categoryMappings.find((m) => m.category_id === level1CategoryId && m.is_default);
      if (match) {
        setAssetClassId(String(match.asset_class_id));
      }
    }
  }, [effectiveCategoryId, level1CategoryId, categoryMappings, isEdit]);

  const resolveDefaultResidualPercent = (clsId: string, catId: number | string) => {
    const selectedCls = classes.find((c) => String(c.id) === String(clsId));
    if (
      selectedCls &&
      selectedCls.default_residual_percent !== undefined &&
      selectedCls.default_residual_percent !== null &&
      String(selectedCls.default_residual_percent).trim() !== ''
    ) {
      const clsPct = Number(selectedCls.default_residual_percent);
      if (Number.isFinite(clsPct)) return clsPct;
    }

    const selectedCat =
      categories.find((c) => String(c.id) === String(catId)) ||
      categories.find((c) => String(c.id) === String(level1CategoryId));
    if (
      selectedCat &&
      selectedCat.default_residual_value_pct !== undefined &&
      selectedCat.default_residual_value_pct !== null &&
      String(selectedCat.default_residual_value_pct).trim() !== ''
    ) {
      const catPct = Number(selectedCat.default_residual_value_pct);
      if (Number.isFinite(catPct)) return catPct;
    }

    return 5;
  };

  // Apply asset class/category defaults on create without overriding explicit user input
  useEffect(() => {
    if (isEdit || !isOpen) return;
    const selectedCls = assetClassId ? classes.find((c) => String(c.id) === String(assetClassId)) : undefined;
    if (selectedCls) {
      if (!methodTouched && (selectedCls.default_book_method === 'SLM' || selectedCls.default_book_method === 'WDV')) {
        setBookMethod(selectedCls.default_book_method);
      }
      if (!lifeTouched && selectedCls.default_useful_life_months) {
        setUsefulLifeMonths(Number(selectedCls.default_useful_life_months));
      }
    }
    if (!residualTouched) {
      const baseCost = Number(depreciableCost || acquisitionCost) || 0;
      const pct = resolveDefaultResidualPercent(assetClassId, effectiveCategoryId);
      setResidualValue(((baseCost * pct) / 100).toFixed(2));
    }
  }, [assetClassId, effectiveCategoryId, level1CategoryId, isEdit, isOpen, classes, categories]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!name.trim()) {
      setError('Asset Name / Title is mandatory.');
      setActiveTab('identity');
      return;
    }
    if (!effectiveCategoryId) {
      setError('Please select a Level 1 Asset Category.');
      setActiveTab('identity');
      return;
    }
    if (!siteId) {
      setError('Commissioning Site / Branch is mandatory.');
      setActiveTab('procurement');
      return;
    }
    if (!acquisitionCost || Number(acquisitionCost) < 0) {
      setError('Acquisition Cost must be a valid non-negative amount.');
      setActiveTab('financials');
      return;
    }
    const resolvedDepCostStr =
      depreciableCost.trim() !== '' ? depreciableCost : acquisitionCost;
    if (Number.isNaN(Number(resolvedDepCostStr)) || Number(resolvedDepCostStr) < 0) {
      setError('Depreciable Cost must be a valid non-negative amount.');
      setActiveTab('financials');
      return;
    }

    try {
      setLoading(true);
      const payload: Record<string, any> = {
        company_id: companyId,
        asset_domain: assetDomain,
        name: name.trim(),
        description: description.trim() || null,
        category_id: effectiveCategoryId,
        asset_class_id: assetClassId ? Number(assetClassId) : null,
        manufacturer: manufacturer.trim() || null,
        model: model.trim() || null,
        hostname: hostname.trim() || null,
        notes: notes.trim() || null,

        asset_tag: assetTag.trim() || null,
        serial_number: serialNumber.trim() || null,
        status: assignedEmployeeId && status === 'IN_STOCK' ? 'IN_USE' : status,
        condition_code: conditionCode,

        acquisition_vendor_id: vendorId ? Number(vendorId) : null,
        purchase_order_number: poNumber.trim() || null,
        site_id: siteId,
        department_id: departmentId ? Number(departmentId) : null,
        assigned_employee_id: assignedEmployeeId ? Number(assignedEmployeeId) : null,
        current_location_text: locationText.trim() || null,

        acquisition_date: acquisitionDate,
        capitalization_type: capitalizationType,
        ownership_type: ownershipType,

        warranty_start_date: warrantyStartDate || null,
        warranty_end_date: warrantyEndDate || null,
        amc_vendor_id: amcVendorId ? Number(amcVendorId) : null,
        amc_start_date: amcStartDate || null,
        amc_end_date: amcEndDate || null,
        amc_cost: amcCost || null,
        hsn_code: hsnCode.trim() || null,
        gst_rate_pct: Math.min(28, Math.max(0, Number(gstRatePct) || 0)),
        itc_eligibility: itcEligibility,
        itc_claimed_amount: itcEligibility === 'ELIGIBLE' ? Math.max(0, Number(itcClaimedAmount) || 0) : 0,
        shift_mode: shiftMode,
        residual_justification: residualJustification.trim() || null,
        custom_fields: customFieldValues,
      };

      if (canEditFinancialCost) {
        payload.acquisition_cost = Number(acquisitionCost).toFixed(2);
      }

      if (isEdit && initialAsset) {
        payload.reason = editReason.trim() || 'Asset master updated via Asset Register';
        if (expectedUpdatedAt || initialAsset.updated_at) {
          payload.expected_updated_at = expectedUpdatedAt || initialAsset.updated_at;
        }
        await fetchJson(`/api/assets/${initialAsset.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
      } else {
        payload.depreciable_cost = Number(resolvedDepCostStr).toFixed(2);
        payload.in_service_date = inServiceDate || capitalizationDate || acquisitionDate;
        payload.capitalization_date = capitalizationDate || acquisitionDate;
        payload.book_method = bookMethod;
        payload.useful_life_months = Number(usefulLifeMonths);
        payload.operational_useful_life_months = Number(usefulLifeMonths);
        payload.residual_value = residualValue;
        payload.book_wdv_rate = wdvRate;

        await fetchJson('/api/assets', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }

      onSuccess();
      onClose();
    } catch (err: any) {
      setError(err.message || (isEdit ? 'Failed to update asset' : 'Registration failed'));
    } finally {
      setLoading(false);
    }
  };

  const selectedCompany = companies.find((c) => c.id === companyId);
  const entityCurrencyCode = selectedCompany?.base_currency_code || initialAsset?.currency_code || 'INR';

  const applicableCustomFields = customFieldDefs.filter(
    (f) =>
      !f.category_id ||
      Number(f.category_id) === Number(effectiveCategoryId) ||
      Number(f.category_id) === Number(level1CategoryId)
  );

  const selectedCategoryObj = categories.find((c) => c.id === effectiveCategoryId);
  const showHostname =
    ['LAPTOP', 'SERVER', 'NETWORK', 'DESKTOP', 'ULTRABOOK', 'MACBOOK', 'RACK-SRV'].includes(
      selectedCategoryObj?.code || ''
    ) || [1, 2, 3, 4].includes(level1CategoryId);

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-2 sm:p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-4xl w-full shadow-2xl flex flex-col max-h-[94dvh] sm:max-h-[92vh] overflow-hidden border border-slate-200 dark:border-slate-800">
        {/* Modal Header */}
        <div className="flex items-center justify-between px-3.5 sm:px-5 py-3.5 sm:py-4 border-b border-slate-200 dark:border-slate-800 shrink-0 bg-white dark:bg-slate-900">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                {isEdit ? `Edit Asset — ${initialAsset?.asset_number}` : 'Register New Enterprise Asset'}
              </h2>
              {isEdit && (
                <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/70 font-mono text-[11px] font-semibold">
                  {initialAsset?.status}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              {isEdit
                ? 'Updates asset master, specifications, procurement references, and AMC metadata with full audit trail.'
                : 'Transactional sequence allocation (INA-<COMPANY>-XXXXXX) with Finance-aligned master attributes.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Company & Navigation Tabs Strip */}
        <div className="px-3.5 sm:px-5 pt-3 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 shrink-0 space-y-3">
          <div className="px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <Building2 className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              <span className="font-medium text-slate-600 dark:text-slate-400">Operating Entity:</span>
              {isEdit ? (
                <span className="font-bold text-slate-900 dark:text-slate-100">
                  {selectedCompany?.code} — {selectedCompany?.name}
                </span>
              ) : (
                <select
                  value={companyId}
                  onChange={(e) => setCompanyId(Number(e.target.value))}
                  className="font-bold bg-slate-50 dark:bg-slate-800/60 px-2.5 py-1 border border-slate-300 dark:border-slate-700 rounded-md cursor-pointer text-slate-900 dark:text-slate-100"
                >
                  {companies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.code} — {c.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              <CurrencyContextBadge currencyCode={entityCurrencyCode} />
              <span className="font-mono text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 tabular-nums">
                {isEdit
                  ? `System Code: ${initialAsset?.asset_number}`
                  : `Sequence Preview: INA-${selectedCompany?.code || 'INBAN'}-XXXXXX`}
              </span>
            </div>
          </div>

          {/* 4 Structured Form Tabs */}
          <div className="flex items-center gap-1 overflow-x-auto ap-scroll-x ap-no-scrollbar">
            {[
              { id: 'identity', label: '1. Identity & Category', icon: Tag },
              { id: 'tracking', label: '2. Barcode & Tracking', icon: QrCode },
              { id: 'procurement', label: '3. Procurement & Custody', icon: Truck },
              { id: 'financials', label: '4. Financials, Warranty & AMC', icon: IndianRupee },
            ].map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id as FormTab)}
                  className={`flex items-center gap-1.5 px-3 py-2 text-xs font-semibold border-b-2 whitespace-nowrap shrink-0 cursor-pointer transition rounded-t-lg ${
                    isActive
                      ? 'border-indigo-600 bg-indigo-600 text-white shadow-2xs'
                      : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-100/70 dark:hover:bg-slate-800/70'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {error && (
          <div className="mx-5 mt-3 p-3 bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 text-xs rounded-lg shrink-0 font-medium">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="flex flex-col flex-1 overflow-hidden min-h-0 text-xs">
          {/* Scrollable Body */}
          <div className="p-3.5 sm:p-5 overflow-y-auto space-y-4 flex-1">
            {/* TAB 1: IDENTITY & CATEGORY */}
            {activeTab === 'identity' && (
              <div className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
                  <div className="md:col-span-2">
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Asset Name / Title *</label>
                    <input
                      type="text"
                      placeholder="e.g. Dell Latitude 7440 Ultrabook"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500"
                      required
                    />
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Accounting Class</label>
                    <select
                      value={assetClassId}
                      onChange={(e) => setAssetClassId(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                    >
                      <option value="">Select Class...</option>
                      {scopedClasses.map((cls) => (
                        <option key={cls.id} value={cls.id}>
                          {cls.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                      Asset Domain (ITAM / EAM) *
                    </label>
                    <select
                      value={assetDomain}
                      disabled={Boolean(lockedDomain)}
                      onChange={(e) => {
                        const next = e.target.value === 'EAM' ? 'EAM' : 'ITAM';
                        setAssetDomain(next);
                        const currCat = categories.find((c) => Number(c.id) === Number(level1CategoryId));
                        if (!isCategoryAllowedInDomain(currCat, next)) {
                          const firstMatch = categories.find(
                            (c) => !c.parent_category_id && c.is_active !== 0 && isCategoryAllowedInDomain(c, next)
                          );
                          if (firstMatch) {
                            setLevel1CategoryId(firstMatch.id);
                            setLevel2CategoryId('');
                          }
                        }
                      }}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-semibold disabled:opacity-75"
                    >
                      <option value="ITAM">ITAM — IT Hardware &amp; Software</option>
                      <option value="EAM">EAM — Plant, Machinery &amp; Facilities</option>
                    </select>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Level 1 Category *</label>
                    <select
                      value={level1CategoryId}
                      onChange={(e) => {
                        const nextCatId = Number(e.target.value);
                        setLevel1CategoryId(nextCatId);
                        setLevel2CategoryId('');
                        if (!lockedDomain) {
                          const cat = categories.find((c) => Number(c.id) === nextCatId);
                          const inferred = classifyCategoryDomain(cat);
                          if (inferred === 'ITAM' || inferred === 'EAM') {
                            setAssetDomain(inferred);
                          }
                        }
                      }}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                    >
                      {level1Categories.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name} ({c.code})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                      Level 2 Subcategory <span className="text-slate-400 font-normal">(Optional)</span>
                    </label>
                    <select
                      value={level2CategoryId}
                      onChange={(e) => setLevel2CategoryId(e.target.value)}
                      disabled={level2Subcategories.length === 0}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 disabled:bg-slate-100 disabled:text-slate-400"
                    >
                      <option value="">
                        {level2Subcategories.length === 0 ? 'No subcategories defined' : 'None (Keep Level 1)'}
                      </option>
                      {level2Subcategories.map((sub) => (
                        <option key={sub.id} value={sub.id}>
                          {sub.name} ({sub.code})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Manufacturer</label>
                    <input
                      type="text"
                      placeholder="e.g. Dell, Apple, Siemens"
                      value={manufacturer}
                      onChange={(e) => setManufacturer(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                    />
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Model Name / Number</label>
                    <input
                      type="text"
                      placeholder="e.g. Precision 5570"
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                    />
                  </div>

                  {showHostname && (
                    <div>
                      <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Network Hostname</label>
                      <input
                        type="text"
                        placeholder="e.g. blr-ws-012"
                        value={hostname}
                        onChange={(e) => setHostname(e.target.value)}
                        className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono"
                      />
                    </div>
                  )}

                  <div className="md:col-span-3">
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Technical Description</label>
                    <textarea
                      rows={2}
                      placeholder="Detailed equipment specification, configuration, and purpose..."
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                    />
                  </div>

                  <div className="md:col-span-3">
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Internal Remarks / Notes</label>
                    <input
                      type="text"
                      placeholder="Operational remarks or Finance compliance notes"
                      value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                    />
                  </div>
                </div>

                {/* Dynamic Custom Fields */}
                {applicableCustomFields.length > 0 && (
                  <div className="p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl space-y-2.5">
                    <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider block">
                      Category Custom Attributes
                    </span>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
                      {applicableCustomFields.map((field) => {
                        let options: string[] = [];
                        if (field.field_type === 'select' && field.options_json) {
                          try {
                            options = JSON.parse(field.options_json);
                          } catch {}
                        }
                        return (
                          <div key={field.id}>
                            <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 text-[11px]">
                              {field.field_label} {field.is_required ? '*' : ''}
                            </label>
                            {field.field_type === 'select' ? (
                              <select
                                value={customFieldValues[field.field_key] || ''}
                                onChange={(e) =>
                                  setCustomFieldValues((prev) => ({ ...prev, [field.field_key]: e.target.value }))
                                }
                                className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-xs"
                              >
                                <option value="">Select option...</option>
                                {options.map((opt) => (
                                  <option key={opt} value={opt}>
                                    {opt}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <input
                                type={
                                  field.field_type === 'number'
                                    ? 'number'
                                    : field.field_type === 'date'
                                    ? 'date'
                                    : 'text'
                                }
                                value={customFieldValues[field.field_key] || ''}
                                onChange={(e) =>
                                  setCustomFieldValues((prev) => ({ ...prev, [field.field_key]: e.target.value }))
                                }
                                placeholder={field.field_label}
                                className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg text-xs bg-white dark:bg-slate-900"
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* TAB 2: TAG, SERIAL & CONDITION */}
            {activeTab === 'tracking' && (
              <div className="space-y-4">
                <div className="p-3 rounded-lg bg-indigo-50/75 dark:bg-indigo-950/35 border border-indigo-200/80 dark:border-indigo-800/60 flex items-start gap-2.5 text-[11px] text-indigo-950 dark:text-indigo-200">
                  <ScanBarcode className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
                  <div className="leading-relaxed">
                    <strong>Scanner Ready:</strong> Click a box and pull your USB/Bluetooth barcode scanner trigger (trailing <code className="font-mono">Enter</code> safely jumps to Serial Number without submitting the form), or use the <strong>Camera</strong> icon to scan stickers via webcam. Leave blank to print the system barcode (<code className="font-mono">INA-…</code>) after registration.
                  </div>
                </div>

                {scanHint && (
                  <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>{scanHint}</span>
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                      Physical Tag / Barcode No
                    </label>
                    <div className="flex items-center gap-1.5">
                      <input
                        ref={assetTagInputRef}
                        type="text"
                        placeholder="Scan or type TAG-INBAN-XXXX"
                        value={assetTag}
                        onChange={(e) => setAssetTag(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            if (assetTag.trim()) {
                              setScanHint(`Tag captured: ${assetTag.trim()} — ready for Serial Number.`);
                            }
                            serialNumberInputRef.current?.focus();
                          }
                        }}
                        className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono"
                      />
                      <button
                        type="button"
                        onClick={() => setScannerTargetField('tag')}
                        title="Scan Physical Tag with Camera"
                        aria-label="Scan Physical Tag with Camera"
                        className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 text-indigo-600 dark:text-indigo-400 cursor-pointer shrink-0"
                      >
                        <Camera className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Serial Number</label>
                    <div className="flex items-center gap-1.5">
                      <input
                        ref={serialNumberInputRef}
                        type="text"
                        placeholder="Scan or type SN-XXXX-XXXX"
                        value={serialNumber}
                        onChange={(e) => setSerialNumber(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            if (serialNumber.trim()) {
                              setScanHint(`Serial Number captured: ${serialNumber.trim()}.`);
                            }
                          }
                        }}
                        className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono"
                      />
                      <button
                        type="button"
                        onClick={() => setScannerTargetField('serial')}
                        title="Scan Serial Barcode with Camera"
                        aria-label="Scan Serial Barcode with Camera"
                        className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 text-indigo-600 dark:text-indigo-400 cursor-pointer shrink-0"
                      >
                        <Camera className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Operational Condition</label>
                    <select
                      value={conditionCode}
                      onChange={(e) => setConditionCode(e.target.value as 'EXCELLENT' | 'GOOD' | 'FAIR' | 'POOR' | 'DAMAGED')}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                    >
                      <option value="EXCELLENT">EXCELLENT</option>
                      <option value="GOOD">GOOD</option>
                      <option value="FAIR">FAIR</option>
                      <option value="POOR">POOR</option>
                      <option value="DAMAGED">DAMAGED</option>
                    </select>
                  </div>

                  {isEdit && (
                    <div>
                      <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Register Status</label>
                      <select
                        value={status}
                        onChange={(e) => setStatus(e.target.value as 'IN_USE' | 'IN_STOCK' | 'IN_REPAIR' | 'DISPOSED' | 'PENDING_DISPOSAL')}
                        className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                      >
                        <option value="IN_STOCK">IN_STOCK</option>
                        <option value="IN_USE">IN_USE</option>
                        <option value="IN_REPAIR">IN_REPAIR</option>
                        <option value="PENDING_DISPOSAL">PENDING_DISPOSAL</option>
                        <option value="DISPOSED">DISPOSED</option>
                      </select>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TAB 3: PROCUREMENT & CUSTODY */}
            {activeTab === 'procurement' && (
              <div className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-end">
                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Vendor / Seller</label>
                    <select
                      value={vendorId}
                      onChange={(e) => setVendorId(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                    >
                      <option value="">Direct Supplier</option>
                      {vendors.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name} ({v.vendor_code})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Purchase Order #</label>
                    <input
                      type="text"
                      placeholder="PO-2025-XXXX"
                      value={poNumber}
                      onChange={(e) => setPoNumber(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono"
                    />
                  </div>
                </div>

                <div className="pt-3 border-t border-slate-200 dark:border-slate-800 grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Commissioning Site / Branch *</label>
                    <select
                      value={siteId}
                      onChange={(e) => setSiteId(Number(e.target.value))}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                    >
                      {scopedSites.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.code})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Department</label>
                    <select
                      value={departmentId}
                      onChange={(e) => setDepartmentId(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                    >
                      <option value="">Unassigned Dept</option>
                      {scopedDepartments.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Assigned Custodian</label>
                    <select
                      value={assignedEmployeeId}
                      onChange={(e) => setAssignedEmployeeId(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                    >
                      <option value="">Keep in Central Stock (Unassigned)</option>
                      {scopedEmployees.map((emp) => (
                        <option key={emp.id} value={emp.id}>
                          {emp.display_name} ({emp.employee_number})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="md:col-span-3">
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Physical Location Notes / Desk / Room</label>
                    <input
                      type="text"
                      placeholder="e.g. Floor 4, Engineering Desk 412"
                      value={locationText}
                      onChange={(e) => setLocationText(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                    />
                  </div>
                </div>
              </div>
            )}

            {/* TAB 4: FINANCIALS, WARRANTY & AMC */}
            {activeTab === 'financials' && (
              <div className="space-y-4">
                <div className="flex items-center justify-between gap-2 flex-wrap p-2.5 bg-indigo-50/70 dark:bg-indigo-950/45 border border-indigo-200 dark:border-indigo-800/70 rounded-lg text-[11px] text-indigo-900 dark:text-indigo-200">
                  <span>
                    {isEdit
                      ? 'Financial policy attributes (Depreciable Cost, Capitalization Date, Date Put To Use, Method, Useful Life, Residual Floor) are versioned under Asset Hub → Financial Policy.'
                      : 'Governed by Companies Act 2013 Schedule II (Useful Life, 5% Residual Floor & Shift Mode) & CGST Sec 16/17(5).'}
                  </span>
                  <StatutoryRuleTrigger
                    category="COMPANIES_ACT"
                    label="Finance & GST Rule Book"
                    ruleBookRef="CA Sch II · CGST Sec 17(5)"
                    pageTitleHint="Asset Capitalization, Shift Mode & GST Input Tax Credit"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      Acquisition Cost *
                    </label>
                    <CurrencyInput
                      currencyCode={entityCurrencyCode}
                      step="0.01"
                      disabled={!canEditFinancialCost}
                      showLock={!canEditFinancialCost}
                      lockTitle="Finance or Administrator role required to modify acquisition cost"
                      value={acquisitionCost}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setAcquisitionCost(nextVal);
                        if (!isEdit && !depreciableCostTouched) {
                          setDepreciableCost(nextVal);
                          if (!residualTouched) {
                            const pct = resolveDefaultResidualPercent(assetClassId, effectiveCategoryId);
                            setResidualValue((((Number(nextVal) || 0) * pct) / 100).toFixed(2));
                          }
                        }
                      }}
                      inputClassName="font-bold"
                      required
                    />
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      Depreciable Cost *
                    </label>
                    <CurrencyInput
                      currencyCode={entityCurrencyCode}
                      step="0.01"
                      disabled={isEdit}
                      value={depreciableCost}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setDepreciableCostTouched(true);
                        setDepreciableCost(nextVal);
                        if (!isEdit && !residualTouched) {
                          const pct = resolveDefaultResidualPercent(assetClassId, effectiveCategoryId);
                          setResidualValue((((Number(nextVal) || 0) * pct) / 100).toFixed(2));
                        }
                      }}
                      inputClassName="font-bold"
                      required
                    />
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      Purchased Date
                    </label>
                    <input
                      type="date"
                      value={acquisitionDate}
                      onChange={(e) => {
                        const nextDate = e.target.value;
                        setAcquisitionDate(nextDate);
                        if (!isEdit && !capDateTouched) {
                          setCapitalizationDate(nextDate);
                        }
                        if (!isEdit && !inServiceDateTouched) {
                          setInServiceDate(nextDate);
                        }
                      }}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                    />
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      Capitalization Date
                    </label>
                    <input
                      type="date"
                      disabled={isEdit}
                      value={capitalizationDate}
                      onChange={(e) => {
                        setCapDateTouched(true);
                        setCapitalizationDate(e.target.value);
                      }}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 font-mono tabular-nums disabled:bg-slate-100 dark:disabled:bg-slate-800/70 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                    />
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      Put-To-Use Date
                    </label>
                    <input
                      type="date"
                      disabled={isEdit}
                      value={inServiceDate}
                      onChange={(e) => {
                        setInServiceDateTouched(true);
                        setInServiceDate(e.target.value);
                      }}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 font-mono tabular-nums disabled:bg-slate-100 dark:disabled:bg-slate-800/70 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                    />
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      Acquisition Type
                    </label>
                    <select
                      value={capitalizationType}
                      onChange={(e) => setCapitalizationType(e.target.value as any)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                    >
                      <option value="CAPITALIZED">Capitalized Fixed Asset</option>
                      <option value="EXPENSED">Expensed / Low Value</option>
                    </select>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      Ownership Type
                    </label>
                    <select
                      value={ownershipType}
                      onChange={(e) => setOwnershipType(e.target.value as any)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                    >
                      <option value="OWNED">Owned</option>
                      <option value="LEASED">Leased (Finance Lease)</option>
                      <option value="RENTED">Rented (Operating Lease)</option>
                    </select>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      Book Depreciation Method
                    </label>
                    <select
                      disabled={isEdit}
                      value={bookMethod}
                      onChange={(e) => {
                        setMethodTouched(true);
                        setBookMethod(e.target.value as any);
                      }}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-bold bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 disabled:bg-slate-100 dark:disabled:bg-slate-800/70 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                    >
                      <option value="SLM">Straight Line (SLM)</option>
                      <option value="WDV">Written Down (WDV)</option>
                    </select>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      Useful Life (Months)
                    </label>
                    <input
                      type="number"
                      disabled={isEdit}
                      value={usefulLifeMonths}
                      onChange={(e) => {
                        setLifeTouched(true);
                        setUsefulLifeMonths(Number(e.target.value));
                      }}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 font-mono tabular-nums disabled:bg-slate-100 dark:disabled:bg-slate-800/70 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                      min="1"
                      max="600"
                    />
                  </div>

                  {!isEdit && (
                    <div>
                      <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                        Salvage / Residual Floor
                      </label>
                      <CurrencyInput
                        currencyCode={entityCurrencyCode}
                        step="0.01"
                        value={residualValue}
                        onChange={(e) => {
                          setResidualTouched(true);
                          setResidualValue(e.target.value);
                        }}
                      />
                    </div>
                  )}

                  {bookMethod === 'WDV' && (
                    <div>
                      <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                        Annual WDV Rate
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0.01"
                        max="0.99"
                        disabled={isEdit}
                        value={wdvRate}
                        onChange={(e) => setWdvRate(e.target.value)}
                        className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 font-mono tabular-nums disabled:bg-slate-100 dark:disabled:bg-slate-800/70 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                      />
                    </div>
                  )}
                </div>

                {/* Indian Statutory: Shift Mode, Residual > 5% Justification & GST Capital Goods ITC */}
                <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/35 space-y-3">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                      India Statutory Tax &amp; Shift Controls (Sch II &amp; CGST Sec 17(5)/18(6))
                    </span>
                    <span className="text-[10px] font-mono text-indigo-600 dark:text-indigo-400">
                      Drives Extra-Shift Depreciation &amp; Disposal ITC Reversal
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
                    <div>
                      <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                        Shift Usage (Sch II)
                      </label>
                      <select
                        value={shiftMode}
                        onChange={(e) => setShiftMode(e.target.value as 'SINGLE' | 'DOUBLE' | 'TRIPLE' | 'NESD')}
                        className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-semibold"
                      >
                        <option value="SINGLE">Single Shift (1.0x)</option>
                        <option value="DOUBLE">Double Shift (1.5x)</option>
                        <option value="TRIPLE">Triple Shift (2.0x)</option>
                        <option value="NESD">NESD — No Extra Shift</option>
                      </select>
                    </div>

                    <div>
                      <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                        HSN / SAC Code
                      </label>
                      <input
                        type="text"
                        placeholder="e.g. 84713010"
                        maxLength={16}
                        value={hsnCode}
                        onChange={(e) => setHsnCode(e.target.value)}
                        className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono"
                      />
                    </div>

                    <div>
                      <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                        GST Rate (%)
                      </label>
                      <input
                        type="number"
                        step="0.5"
                        min="0"
                        max="28"
                        value={gstRatePct}
                        onChange={(e) => setGstRatePct(e.target.value)}
                        className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono"
                      />
                    </div>

                    <div>
                      <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                        GST ITC Eligibility
                      </label>
                      <select
                        value={itcEligibility}
                        onChange={(e) => setItcEligibility(e.target.value as 'ELIGIBLE' | 'BLOCKED_17_5' | 'INELIGIBLE')}
                        className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-semibold"
                      >
                        <option value="ELIGIBLE">Eligible (Sec 16)</option>
                        <option value="BLOCKED_17_5">Blocked Sec 17(5)</option>
                        <option value="INELIGIBLE">Ineligible / Exempt</option>
                      </select>
                    </div>

                    <div>
                      <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                        ITC Claimed (₹)
                      </label>
                      <CurrencyInput
                        currencyCode={entityCurrencyCode}
                        step="0.01"
                        min="0"
                        disabled={itcEligibility !== 'ELIGIBLE'}
                        value={itcEligibility === 'ELIGIBLE' ? itcClaimedAmount : '0'}
                        onChange={(e) => setItcClaimedAmount(e.target.value)}
                        placeholder="0.00"
                      />
                    </div>
                  </div>

                  {Number(depreciableCost) > 0 && Number(residualValue) > Number(depreciableCost) * 0.05 && (
                    <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-800 space-y-1.5">
                      <div className="text-[11px] font-bold text-amber-800 dark:text-amber-300">
                        Residual exceeds 5% ({((Number(residualValue) / Number(depreciableCost)) * 100).toFixed(1)}%) — Companies Act Schedule II Part C Note 5 Technical Justification
                      </div>
                      <input
                        type="text"
                        value={residualJustification}
                        onChange={(e) => setResidualJustification(e.target.value)}
                        placeholder="e.g. Verified scrap buyback quote / metallurgical recovery estimate approved by Technical Valuation Committee"
                        className="w-full p-2 border border-amber-300 dark:border-amber-700 rounded-lg bg-white dark:bg-slate-900 text-xs"
                      />
                    </div>
                  )}
                </div>

                {/* Warranty & AMC Block */}
                <div className="pt-3 border-t border-slate-200 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      Warranty Start Date
                    </label>
                    <input
                      type="date"
                      value={warrantyStartDate}
                      onChange={(e) => setWarrantyStartDate(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                    />
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      Warranty End Date
                    </label>
                    <input
                      type="date"
                      value={warrantyEndDate}
                      onChange={(e) => setWarrantyEndDate(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                    />
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      AMC Support Vendor
                    </label>
                    <select
                      value={amcVendorId}
                      onChange={(e) => setAmcVendorId(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                    >
                      <option value="">None / Same as OEM</option>
                      {vendors.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      AMC Start Date
                    </label>
                    <input
                      type="date"
                      value={amcStartDate}
                      onChange={(e) => setAmcStartDate(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                    />
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      AMC End Date
                    </label>
                    <input
                      type="date"
                      value={amcEndDate}
                      onChange={(e) => setAmcEndDate(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                    />
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                      Annual AMC Cost
                    </label>
                    <CurrencyInput
                      currencyCode={entityCurrencyCode}
                      step="0.01"
                      placeholder="e.g. 6500.00"
                      value={amcCost}
                      onChange={(e) => setAmcCost(e.target.value)}
                    />
                  </div>
                </div>

                {isEdit && (
                  <div className="pt-2">
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Edit Justification / Audit Note</label>
                    <input
                      type="text"
                      placeholder="e.g. Updated serial number, bill reference, and commissioning put-to-use date"
                      value={editReason}
                      onChange={(e) => setEditReason(e.target.value)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                    />
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Form Footer Actions */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3 px-3.5 sm:px-5 py-3 sm:py-3.5 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 shrink-0">
            <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span>All mandatory fields validated across DB, API &amp; Finance schedules</span>
            </div>
            <div className="flex items-center justify-end gap-2 sm:gap-2.5 shrink-0">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 font-medium cursor-pointer transition whitespace-nowrap"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={loading}
                className="px-5 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 font-bold cursor-pointer shadow-xs transition whitespace-nowrap"
              >
                {loading
                  ? isEdit
                    ? 'Saving Changes...'
                    : 'Allocating & Registering...'
                  : isEdit
                  ? 'Save Asset Changes'
                  : 'Register Asset & Allocate Sequence'}
              </button>
            </div>
          </div>
        </form>
      </div>

      <CameraBarcodeScannerModal
        isOpen={scannerTargetField !== null}
        title={
          scannerTargetField === 'tag'
            ? 'Scan Physical Tag / Barcode Label'
            : 'Scan Hardware / Equipment Serial Barcode'
        }
        onDetected={(val) => {
          if (scannerTargetField === 'tag') {
            setAssetTag(val);
            setScanHint(`Tag scanned via camera: ${val}`);
          } else if (scannerTargetField === 'serial') {
            setSerialNumber(val);
            setScanHint(`Serial Number scanned via camera: ${val}`);
          }
          setScannerTargetField(null);
        }}
        onClose={() => setScannerTargetField(null)}
      />
    </div>
  );
};
