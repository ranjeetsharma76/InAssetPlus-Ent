/**
 * InAsset TypeScript Types & Interfaces
 */

export type RoleCode = 'Administrator' | 'Finance' | 'AssetManager' | 'Viewer';

export type InAssetAppId = 'itam' | 'eam' | 'operations' | 'finance' | 'admin' | 'portal';
export type InAssetWorkspace = 'hub' | InAssetAppId;

export type RbacScopeLevel = 'GLOBAL' | 'COMPANY' | 'SITE' | 'SELF';
export type RbacAssignmentScopeType = 'GLOBAL' | 'COMPANY' | 'SITE';
export type RbacSensitivity = 'STANDARD' | 'ELEVATED' | 'CRITICAL';

export interface SerializedAuthorizationSummary {
  authzVersion: number;
  isGlobalAdmin: boolean;
  authorizedCompanyIds: number[];
  companyWideCompanyIds: number[];
  companySites: Record<string, number[]>;
  globalPermissions: string[];
  companyPermissions: Record<string, string[]>;
  sitePermissions: Record<string, string[]>;
  allPermissions: string[];
  roles: Array<{
    assignmentId: number;
    roleId: number;
    roleCode: string;
    roleName: string;
    scopeType: RbacAssignmentScopeType;
    companyId: number | null;
    companyCode?: string | null;
    companyName?: string | null;
    siteId: number | null;
    siteCode?: string | null;
    siteName?: string | null;
    effectiveFrom: string | null;
    effectiveUntil: string | null;
  }>;
  activeDelegations: Array<{
    id: number;
    delegatorUserId: number;
    permissionCode: string;
    scopeType: 'COMPANY' | 'SITE';
    companyId: number;
    siteId: number | null;
    validFrom: string;
    validUntil: string;
  }>;
}

export interface RbacPermissionItem {
  id: number;
  code: string;
  module: string;
  resource: string;
  action: string;
  name: string;
  description: string;
  sensitivity: RbacSensitivity;
  scope_requirement: string;
  requires_maker_checker: boolean;
  is_system: boolean;
  grantable_by_current_user?: boolean;
}

export interface RbacRoleItem {
  id: number;
  code: string;
  name: string;
  description: string | null;
  scope_level: RbacScopeLevel;
  is_system: boolean;
  is_protected: boolean;
  is_active: boolean;
  hierarchy_rank: number;
  max_delegation_rank: number;
  permission_count?: number;
  active_assignment_count?: number;
  assigned_user_count?: number;
  permissions: string[];
  created_at?: string;
  updated_at?: string;
}

export interface RbacUserAssignmentItem {
  id: number;
  user_id: number;
  role_id: number;
  role_code: string;
  role_name: string;
  scope_level?: RbacScopeLevel;
  hierarchy_rank?: number;
  scope_type: RbacAssignmentScopeType;
  company_id: number | null;
  company_code?: string | null;
  company_name?: string | null;
  site_id: number | null;
  site_code?: string | null;
  site_name?: string | null;
  is_active: boolean;
  effective_from: string | null;
  effective_until: string | null;
  assignment_reason?: string | null;
  assigned_by_name?: string | null;
  revoked_at?: string | null;
  revoked_by_name?: string | null;
  revocation_reason?: string | null;
  created_at?: string;
}

export interface RbacWorkflowDelegationItem {
  id: number;
  delegator_user_id: number;
  delegator_username?: string;
  delegator_name?: string;
  delegate_user_id: number;
  delegate_username?: string;
  delegate_name?: string;
  permission_code: string;
  scope_type: 'COMPANY' | 'SITE';
  company_id: number;
  company_code?: string;
  company_name?: string;
  site_id: number | null;
  site_code?: string | null;
  site_name?: string | null;
  valid_from: string;
  valid_until: string;
  reason: string;
  is_active: boolean;
  revoked_at?: string | null;
  revocation_reason?: string | null;
  created_at?: string;
}

export interface RbacAuditEventItem {
  id: number;
  event_type: string;
  actor_user_id: number | null;
  actor_username?: string | null;
  actor_name?: string | null;
  target_user_id?: number | null;
  target_username?: string | null;
  target_user_name?: string | null;
  target_role_id?: number | null;
  role_code?: string | null;
  role_name?: string | null;
  company_id?: number | null;
  company_code?: string | null;
  company_name?: string | null;
  permission_code?: string | null;
  decision?: string | null;
  reason?: string | null;
  occurred_at: string;
}

export interface User {
  id: number;
  company_id: number | null;
  username: string;
  display_name: string;
  role_code: RoleCode;
  sub_role?: string | null;
  employee_id?: number | null;
  email?: string | null;
  auth_provider?: 'LOCAL' | 'ACTIVE_DIRECTORY';
  ad_domain?: string | null;
  ad_upn?: string | null;
  is_active?: number;
  must_change_password?: boolean;
  password_reset_requested_at?: string | null;
  company_code?: string;
  company_name?: string;
  app_access?: InAssetAppId[];
  authzSummary?: SerializedAuthorizationSummary;
}

export interface Company {
  id: number;
  code: string;
  name: string;
  legal_name?: string;
  base_currency_code: string;
  is_active: number;
  logo_url?: string | null;
  gstin?: string | null;
  pan?: string | null;
  tan?: string | null;
  cin?: string | null;
  address_line1?: string | null;
  address_line2?: string | null;
  city?: string | null;
  state_region?: string | null;
  postal_code?: string | null;
  country_code?: string | null;
  contact_person?: string | null;
  contact_email?: string | null;
  contact_phone?: string | null;
  website?: string | null;
  fiscal_year_start_month?: number | null;
  industry?: string | null;
  tax_regime?: '115BAA' | '115BAB' | 'NORMAL_25' | 'NORMAL_30' | string;
  effective_tax_rate?: number;
  created_at?: string;
  updated_at?: string;
}

export interface Site {
  id: number;
  company_id: number;
  code: string;
  name: string;
  city?: string;
  state_region?: string;
  country_code?: string;
  company_name?: string;
  company_code?: string;
  address_line1?: string;
  address_line2?: string;
  postal_code?: string;
  is_active?: number;
}

export interface Department {
  id: number;
  company_id: number;
  code: string;
  name: string;
}

export interface Employee {
  id: number;
  company_id: number;
  employee_number: string;
  first_name: string;
  last_name?: string;
  display_name: string;
  job_title?: string;
  email?: string;
  phone?: string;
  department_id?: number;
  site_id?: number;
  company_name?: string;
  company_code?: string;
  department_name?: string;
  site_name?: string;
  employment_status: 'ACTIVE' | 'INACTIVE' | 'LEFT';
  joined_on?: string;
  left_on?: string;
}

export interface AssetCatalogItem {
  id: number;
  company_id: number;
  catalog_code: string;
  name: string;
  manufacturer: string;
  model: string;
  category_id?: number;
  category_name?: string;
  asset_class_id?: number;
  asset_class_name?: string;
  specifications_json?: string;
  specifications?: Record<string, string>;
  benchmark_cost: number;
  currency_code: string;
  standard_useful_life_months: number;
  preferred_vendor_id?: number;
  preferred_vendor_name?: string;
  image_url?: string;
  notes?: string;
  is_active: number;
  available_stock_count?: number;
  total_fleet_count?: number;
  created_at?: string;
}

export interface Vendor {
  id: number;
  vendor_code: string;
  name: string;
  legal_name?: string;
  tax_registration_number?: string;
  contact_name?: string;
  email?: string;
  phone?: string;
  address_text?: string;
  is_active?: number;
}

export interface AssetCategory {
  id: number;
  parent_category_id?: number | null;
  parent_category_name?: string | null;
  parent_category_code?: string | null;
  code: string;
  name: string;
  description?: string;
  class_name?: string;
  default_book_method?: string;
  default_useful_life_months?: number;
  default_residual_value_pct?: number | string;
  is_active?: number;
}

export interface AssetClass {
  id: number;
  code: string;
  name: string;
  default_useful_life_months?: number;
  default_residual_percent?: string;
  default_book_method?: 'SLM' | 'WDV';
}

export interface Asset {
  id: number;
  company_id: number;
  asset_number: string;
  asset_tag?: string | null;
  name: string;
  description?: string | null;
  category_id: number;
  asset_class_id?: number | null;
  serial_number?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  hostname?: string | null;
  site_id: number;
  department_id?: number | null;
  assigned_employee_id?: number | null;
  acquisition_vendor_id?: number | null;
  amc_vendor_id?: number | null;
  purchase_order_number?: string | null;
  invoice_number?: string | null;
  acquisition_date?: string | null;
  acquisition_cost: string | number;
  currency_code: string;
  capitalization_type: 'CAPITALIZED' | 'EXPENSED';
  ownership_type: 'OWNED' | 'LEASED' | 'RENTED';
  status: 'IN_USE' | 'IN_STOCK' | 'IN_REPAIR' | 'DISPOSED' | 'PENDING_DISPOSAL';
  condition_code: 'EXCELLENT' | 'GOOD' | 'FAIR' | 'POOR' | 'DAMAGED';
  warranty_start_date?: string | null;
  warranty_end_date?: string | null;
  amc_start_date?: string | null;
  amc_end_date?: string | null;
  amc_cost?: string | null;
  amc_currency_code?: string | null;
  operational_useful_life_months?: number | null;
  current_location_text?: string | null;
  notes?: string | null;
  asset_domain?: 'ITAM' | 'EAM';
  asset_sub_type?: string;
  parent_asset_id?: number | null;
  stockroom_id?: number | null;
  contract_id?: number | null;
  hsn_code?: string | null;
  itc_eligibility?: 'ELIGIBLE' | 'BLOCKED_17_5' | 'INELIGIBLE' | string;
  itc_claimed_amount?: number;
  gst_rate_pct?: number;
  shift_mode?: 'SINGLE' | 'DOUBLE' | 'TRIPLE' | 'NESD' | string;
  residual_justification?: string | null;
  created_at: string;
  updated_at: string;
  // Joins
  company_name?: string;
  company_code?: string;
  category_name?: string;
  site_name?: string;
  department_name?: string;
  assigned_employee_name?: string;
  vendor_name?: string;
  amc_vendor_name?: string;
  // Calculated live & joined financial profile summary
  book_method?: 'SLM' | 'WDV';
  book_wdv_rate?: string | number | null;
  depreciable_cost?: string | number | null;
  residual_value?: string | number | null;
  useful_life_months?: number | null;
  class_useful_life?: number | null;
  capitalization_date?: string | null;
  in_service_date?: string | null;
  capitalization_basis?: 'CAPITALIZED' | 'EXPENSED' | null;
  depreciation_start_convention?: string | null;
  depreciation_rounding?: string | null;
  accumulatedDepreciation?: number;
  netBookValue?: number;
  approvedAdjustmentsTotal?: number;
  totalSignedAdjustment?: number;
  isDisposedAsOf?: boolean;
  disposalDate?: string | null;
  disposalType?: string | null;
  netBookValueAtDisposal?: number | null;
  expectedLifeEndDate?: string | null;
  warrantyDaysRemaining?: number | null;
  amcDaysRemaining?: number | null;
  isFullyDepreciated?: boolean;
  last_verified_at?: string | null;
  last_verified_condition?: string | null;
  open_discrepancies_count?: number;
  verification_status?: 'VERIFIED' | 'DUE_SOON' | 'OVERDUE' | 'DISCREPANCY' | 'NOT_VERIFIED';
  days_since_verification?: number | null;
}

export interface AmcRenewalRecord {
  id: number;
  company_id: number;
  asset_id: number;
  contract_number?: string | null;
  amc_vendor_id?: number | null;
  amc_vendor_name?: string | null;
  previous_amc_start_date?: string | null;
  previous_amc_end_date?: string | null;
  previous_amc_cost?: string | null;
  new_amc_start_date: string;
  new_amc_end_date: string;
  amc_cost: string;
  currency_code: string;
  renewal_duration_months?: number | null;
  sla_terms?: string | null;
  po_number?: string | null;
  invoice_number?: string | null;
  notes?: string | null;
  renewed_by_user_id: number;
  renewed_by_name?: string | null;
  renewed_at: string;
  created_at: string;
}

export type VerificationStatusType = 'VERIFIED' | 'DUE_SOON' | 'OVERDUE' | 'DISCREPANCY' | 'NOT_VERIFIED';

export interface VerificationPolicy {
  id: number;
  policy_name: string;
  frequency_code: 'MONTHLY' | 'QUARTERLY' | 'HALF_YEARLY' | 'ANNUALLY' | 'CUSTOM';
  frequency_months: number;
  grace_period_days: number;
  company_id: number;
  site_id?: number | null;
  category_id?: number | null;
  is_mandatory: number;
  requires_photo: number;
  requires_gps: number;
  is_active: number;
  created_at: string;
  updated_at: string;
  company_name?: string;
  site_name?: string;
  category_name?: string;
}

export interface VerificationCampaign {
  id: number;
  campaign_number: string;
  title: string;
  description?: string | null;
  company_id: number;
  site_id?: number | null;
  category_id?: number | null;
  policy_id?: number | null;
  status: 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'RECONCILING' | 'COMPLETED' | 'CANCELLED';
  start_date: string;
  due_date: string;
  assigned_officer_id?: number | null;
  total_assets: number;
  verified_count: number;
  discrepancies_count: number;
  progress_percentage?: number;
  closed_at?: string | null;
  closed_by_user_id?: number | null;
  created_at: string;
  company_name?: string;
  site_name?: string;
  category_name?: string;
  assigned_officer_name?: string;
  policy_name?: string;
  scoped_sites?: Array<{ id: number; code: string; name: string }>;
  scoped_site_count?: number;
  scope_summary?: string;
}

export interface VerificationCampaignAsset {
  id: number;
  campaign_id: number;
  asset_id: number;
  status: 'PENDING' | 'VERIFIED' | 'DISCREPANCY' | 'NOT_FOUND';
  verified_at?: string | null;
  verified_by_user_id?: number | null;
  self_verified_at?: string | null;
  self_verified_by_employee_id?: number | null;
  self_verification_status?: 'PENDING' | 'CONFIRMED' | 'DISCREPANCY_REPORTED';
  notes?: string | null;
  asset_number: string;
  asset_tag?: string | null;
  asset_name: string;
  serial_number?: string | null;
  model?: string | null;
  manufacturer?: string | null;
  asset_operational_status: string;
  condition_code: string;
  acquisition_cost: string | number;
  expected_site_name?: string;
  department_name?: string;
  assigned_custodian_name?: string;
  employee_code?: string;
  verified_by_name?: string;
}

export interface PhysicalVerification {
  id: number;
  asset_id: number;
  campaign_id?: number | null;
  verification_type: 'PHYSICAL_INSPECTION' | 'BARCODE_SCAN' | 'QR_SCAN' | 'RFID' | 'EMPLOYEE_SELF_DECLARATION';
  verifier_user_id: number;
  verified_at: string;
  location_id?: number | null;
  location_verified: number;
  custodian_verified: number;
  condition_verified: string;
  is_damaged: number;
  outcome: 'MATCHED' | 'DISCREPANCY';
  photo_url?: string | null;
  remarks?: string | null;
  created_at: string;
}

export interface VerificationDiscrepancy {
  id: number;
  asset_id?: number | null;
  campaign_id?: number | null;
  discrepancy_number: string;
  discrepancy_type: 'ASSET_NOT_FOUND' | 'LOCATION_MISMATCH' | 'CUSTODIAN_MISMATCH' | 'CONDITION_MISMATCH' | 'DAMAGED' | 'UNREGISTERED_ASSET' | 'DUPLICATE_TAG';
  severity: 'CRITICAL' | 'MAJOR' | 'MINOR';
  description: string;
  expected_value?: string | null;
  found_value?: string | null;
  status: 'OPEN' | 'INVESTIGATING' | 'RESOLVED' | 'WRITTEN_OFF';
  assigned_to_user_id?: number | null;
  resolution_type?: string | null;
  resolution_notes?: string | null;
  resolved_at?: string | null;
  resolved_by_user_id?: number | null;
  created_at: string;
  asset_number?: string;
  asset_tag?: string;
  asset_name?: string;
  serial_number?: string;
  site_name?: string;
  assigned_to_name?: string;
  campaign_number?: string;
}

export interface CustodyEvent {
  id: number;
  company_id: number;
  asset_id: number;
  event_type: 'ISSUE' | 'TRANSFER' | 'RETURN' | 'ACKNOWLEDGE' | 'CORRECTION';
  from_employee_id?: number | null;
  to_employee_id?: number | null;
  effective_at: string;
  return_condition?: string | null;
  notes?: string | null;
  actor_user_id: number;
  actor_name?: string;
  from_employee_name?: string;
  to_employee_name?: string;
  acknowledged_by_employee_id?: number | null;
  acknowledged_at?: string | null;
  created_at: string;
}

export interface MovementHistory {
  id: number;
  company_id: number;
  asset_id: number;
  from_site_id?: number | null;
  to_site_id: number;
  from_location_text?: string | null;
  to_location_text?: string | null;
  effective_at: string;
  reason?: string | null;
  notes?: string | null;
  performed_by_name?: string;
  from_site_name?: string;
  to_site_name?: string;
  created_at: string;
}

export interface AssetDocument {
  id: number;
  company_id: number;
  asset_id: number;
  document_category: 'INVOICE' | 'PURCHASE_ORDER' | 'WARRANTY_CERTIFICATE' | 'AMC_CONTRACT' | 'HANDOVER_FORM' | 'ASSET_PHOTO' | 'OTHER';
  original_filename: string;
  storage_key: string;
  content_type: string;
  file_size_bytes: number;
  sha256_hash: string;
  document_date?: string | null;
  notes?: string | null;
  uploaded_by_name?: string;
  uploaded_at: string;
}

export interface AuditLog {
  id: number;
  company_id?: number | null;
  target_type: string;
  target_id: number;
  event_type: string;
  actor_name?: string;
  occurred_at: string;
  before_json?: string | null;
  after_json?: string | null;
  reason?: string | null;
}

export interface FinancialProfile {
  id: number;
  company_id: number;
  asset_id: number;
  financial_book_id: number;
  profile_revision: number;
  capitalization_date: string;
  in_service_date?: string | null;
  capitalization_basis: 'CAPITALIZED' | 'EXPENSED';
  depreciable_cost: string;
  currency_code: string;
  residual_value: string;
  useful_life_months: number;
  book_method: 'SLM' | 'WDV';
  book_wdv_rate?: string | null;
  wdv_rate_basis?: string | null;
  depreciation_start_convention: string;
  depreciation_rounding: string;
  effective_from: string;
  change_reason: string;
  created_at: string;
}

export interface PeriodCharge {
  periodIndex: number;
  periodLabel: string;
  periodStart: string;
  periodEnd: string;
  openingNbv: number;
  charge: number;
  accumulatedDepreciation: number;
  closingNbv: number;
}

export interface FyPeriodCharge {
  fiscalYear: string;
  periodStart: string;
  periodEnd: string;
  openingNbv: number;
  charge: number;
  accumulatedDepreciation: number;
  closingNbv: number;
}

export interface DepreciationCalculation {
  assetId?: number;
  asOfDate: string;
  method: 'SLM' | 'WDV';
  currencyCode: string;
  engineVersion: string;
  capitalizationDate: string;
  depreciationStartDate: string;
  depreciationEndDate: string;
  acquisitionCost: number;
  depreciableCost: number;
  residualValue: number;
  depreciableAmount: number;
  usefulLifeMonths: number;
  remainingLifeMonths: number;
  isFullyDepreciated: boolean;
  accumulatedDepreciation: number;
  netBookValue: number;
  monthlyChargeRate: number;
  monthlySchedule: PeriodCharge[];
  fySchedule: FyPeriodCharge[];
  reconciliation: {
    summaryAccumulated: number;
    scheduleTotalCharge: number;
    fyTotalCharge: number;
    closingNbv: number;
    isBalanced: boolean;
    difference: number;
  };
}

export interface FinancialBook {
  id: number;
  company_id: number;
  company_name?: string;
  company_code?: string;
  book_code: string;
  book_name: string;
  book_type: 'STATUTORY' | 'TAX' | 'MANAGEMENT' | 'IFRS' | 'US_GAAP' | 'INTERNAL';
  currency_code: string;
  financial_year_start_month: number;
  is_primary: number | boolean;
  is_active: number | boolean;
  description?: string | null;
  created_at: string;
  updated_at: string;
  profile_count?: number;
  close_count?: number;
  disposal_entry_count?: number;
  has_history?: boolean;
}

export interface FinancialYearClose {
  id: number;
  company_id: number;
  company_name?: string;
  financial_book_id?: number;
  book_code?: string | null;
  book_name?: string | null;
  book_type?: string | null;
  book_is_primary?: number | boolean;
  book_currency_code?: string | null;
  period_start: string;
  period_end: string;
  fiscal_year: string;
  revision_number: number;
  status: 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REOPENED' | 'WITHDRAWN';
  prepared_by_user_id: number;
  prepared_by_name?: string;
  submitted_at?: string | null;
  approved_by_user_id?: number | null;
  approved_by_name?: string | null;
  approved_at?: string | null;
  notes?: string | null;
  created_at: string;
}

export type DisposalType = 'SALE' | 'SCRAP' | 'WRITE_OFF' | 'DONATION' | 'LOST_THEFT' | 'BUYBACK';

export interface AssetDisposalBookEntry {
  id: number;
  disposal_id: number;
  company_id: number;
  financial_book_id: number;
  book_code?: string;
  book_name?: string;
  book_type?: string;
  book_is_primary?: number | boolean;
  gross_book_value: string | number;
  accumulated_depreciation: string | number;
  net_book_value: string | number;
  sale_proceeds: string | number;
  disposal_expenses: string | number;
  profit_loss_amount: string | number;
  currency_code: string;
  posting_reference?: string | null;
  created_at: string;
}

export interface AssetDisposal {
  id: number;
  company_id: number;
  asset_id: number;
  disposal_number: string;
  disposal_type: DisposalType;
  disposal_date: string;
  gross_book_value: string | number;
  accumulated_depreciation: string | number;
  net_book_value: string | number;
  sale_proceeds: string | number;
  disposal_expenses: string | number;
  profit_loss_amount: string | number;
  currency_code: string;
  buyer_or_vendor_name?: string | null;
  invoice_reference?: string | null;
  certificate_number?: string | null;
  reason: string;
  notes?: string | null;
  status: 'DRAFT' | 'RECORDED' | 'APPROVED';
  recorded_by_user_id: number;
  created_at: string;
  updated_at: string;
  buyback_policy_id?: number | null;
  buyback_rate_pct?: number | null;
  asset_age_years?: number | null;
  asset_age_months?: number | null;
  capitalized_cost_snapshot?: string | number | null;
  // Joins
  asset_number?: string;
  asset_name?: string;
  asset_tag?: string;
  serial_number?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  category_name?: string;
  site_name?: string;
  department_name?: string;
  recorded_by_name?: string;
  policy_name?: string | null;
  policy_effective_from?: string | null;
  calculated_offer_price?: number | null;
  price_overridden?: boolean;
  override_reason?: string | null;
  overridden_at?: string | null;
  overridden_by_user_id?: number | null;
  overridden_by_name?: string | null;
  // Multi-book disposal entries
  book_entries?: AssetDisposalBookEntry[];
  active_financial_book_id?: number | null;
  active_book_code?: string | null;
  active_book_name?: string | null;
  active_book_posting_reference?: string | null;
}

export interface BuybackPolicy {
  id: number;
  company_id: number;
  policy_name: string;
  min_age_years: number;
  mid_tier_max_years: number;
  tier_5_to_6_pct: number;
  tier_over_6_pct: number;
  effective_from: string;
  effective_to?: string | null;
  is_active: number;
  change_reason: string;
  created_by_user_id: number;
  created_by_name?: string;
  created_at: string;
}

export interface BuybackEvaluation {
  isEligible: boolean;
  isEligibleCategory: boolean;
  isCapitalized: boolean;
  isEligibleAge: boolean;
  bracketCode:
    | 'INELIGIBLE_CATEGORY'
    | 'INELIGIBLE_EXPENSED'
    | 'INVALID_CAPITALIZATION'
    | 'BELOW_MIN_AGE'
    | 'TIER_5_TO_6'
    | 'TIER_OVER_6';
  bracketLabel: string;
  capitalizedCost: number;
  capitalizationDate: string;
  ageMonths: number;
  ageYears: number;
  ratePct: number;
  valuationPercentage: number;
  valuationPercentFormatted: string;
  offerPrice: number;
  policyId: number | null;
  policyName: string;
  policyEffectiveFrom: string;
  statusMessage: string;
}

export interface BuybackEligibleAsset extends Asset {
  eligible_for_buyback?: number;
  buyback_override_eligible?: number | null;
  capitalization_date?: string | null;
  depreciable_cost?: string | number | null;
  employee_number?: string | null;
  buyback: BuybackEvaluation;
}

export type AlertSeverity = 'CRITICAL' | 'WARNING' | 'UPCOMING';

export type AlertType =
  | 'EOL_OVERDUE'
  | 'EOL_IMMINENT'
  | 'EOL_UPCOMING'
  | 'AMC_EXPIRED'
  | 'AMC_RENEWAL_DUE'
  | 'AMC_UPCOMING'
  | 'WARRANTY_LAPSED'
  | 'WARRANTY_EXPIRING'
  | 'PREVENTIVE_MAINTENANCE_DUE';

export type AlertActionType = 'DECOMMISSION' | 'RENEW_AMC' | 'SERVICE' | 'INSPECT';

export interface LifecycleAlert {
  id: string;
  asset_id: number;
  asset_number: string;
  asset_tag: string;
  name: string;
  category_name: string;
  category_id: number;
  site_name: string;
  site_id: number;
  department_name?: string;
  custodian_name?: string;
  custodian_job_title?: string;
  custodian_id?: number;
  alert_type: AlertType;
  severity: AlertSeverity;
  title: string;
  description: string;
  status: string;
  acquisition_date?: string;
  useful_life_months?: number;
  useful_life_source?: string;
  operational_useful_life_months?: number | null;
  financial_useful_life_months?: number | null;
  elapsed_life_months?: number;
  elapsed_life_percent?: number;
  eol_date?: string;
  amc_vendor_name?: string;
  amc_end_date?: string;
  warranty_end_date?: string;
  days_remaining: number;
  metric_label: string;
  metric_value: string;
  action_type: AlertActionType;
  action_label: string;
  is_snoozed?: boolean;
  snoozed_until?: string | null;
}

export interface LifecycleAlertSummary {
  totalAlerts: number;
  criticalCount: number;
  warningCount: number;
  upcomingCount: number;
  eolCount: number;
  maintenanceCount: number;
  snoozedCount: number;
}

// Administration Module Types
export type BackupScope = 'FULL' | 'DATABASE_ONLY' | 'MASTER_DATA_ONLY';
export type BackupType = 'MANUAL' | 'SCHEDULED' | 'SAFETY_SNAPSHOT';

export interface BackupRecord {
  id: number;
  filename: string;
  file_path: string;
  file_size_bytes: number;
  sha256_hash: string;
  backup_type: BackupType;
  scope: BackupScope;
  includes_documents: number;
  notes?: string;
  created_by_user_id?: number;
  creator_name?: string;
  creator_username?: string;
  created_at: string;
  status: string;
  last_verified_at?: string | null;
  verification_status?: string | null;
  source_origin?: string | null;
  schema_version?: string | null;
}

export interface BackupSchedule {
  id: number;
  frequency: 'HOURLY' | 'DAILY' | 'WEEKLY' | 'MONTHLY';
  time_of_day: string;
  day_of_week?: number;
  day_of_month?: number;
  scope: BackupScope;
  includes_documents: number;
  retention_count: number;
  retention_days?: number;
  destination_dir?: string | null;
  destination_info?: {
    sanitizedPathDisplay: string;
    classification: string;
    isEphemeral: boolean;
    writable: boolean;
  } | null;
  is_enabled: number;
  last_run_at?: string;
  last_run_status?: string;
  last_verified_at?: string | null;
  last_error?: string | null;
  consecutive_failures?: number;
  next_run_at?: string;
  created_at: string;
  updated_at: string;
}

export interface BackupRestorePreviewCounts {
  companies: number;
  sites: number;
  assets: number;
  employees: number;
  financialProfiles: number;
  financialTransactions: number;
  glEntries: number;
  users: number;
  activeAdmins: number;
  rbacAssignments: number;
  documents: number;
}

export interface BackupRestorePreview {
  valid: boolean;
  readyToRestore: boolean;
  sourceOrigin: 'LOCAL_UPLOAD' | 'SERVER_BACKUP' | 'RECOVERY_UPLOAD';
  uploadId?: string;
  backupId?: number;
  displayName: string;
  createdAt: string | null;
  format: 'sqlite' | 'tar_gz';
  databaseProvider: 'sqlite';
  archiveSizeBytes: number;
  sha256: string;
  integrityCheck: 'ok' | 'failed';
  foreignKeyViolations: number;
  backupSchemaVersion: string | null;
  latestSupportedSchemaVersion: string;
  schemaCompatibilityStatus: 'CURRENT' | 'OLDER_SUPPORTED_UPGRADEABLE' | 'INCOMPATIBLE_NEWER' | 'TAMPERED_OR_INVALID';
  migrationsRequired: string[];
  includesDocuments: boolean;
  stagedAttachmentFilesCount: number;
  attachmentManifestVerified: boolean;
  restoredCounts: BackupRestorePreviewCounts;
  existingCountsToReplace: BackupRestorePreviewCounts | null;
  vaultCompatibility: {
    vaultState: string;
    vaultProtectorName: string;
    backupIncludesVaultKeys: boolean;
    externalAuthProvidersInBackup: string[];
    advisory: string;
  };
  identityRestorationPolicy: {
    activeAdminsInBackup: number;
    legacyNonScryptAccountsToQuarantine: number;
    adminCredentialPolicy: string;
    sessionInvalidationPolicy: string;
    vaultSeparationPolicy: string;
  };
  warnings: string[];
  blockingErrors: string[];
  inspectedAt: string;
}

export interface StorageHealthSummary {
  activeProvider: string;
  providerStatus: string;
  configuredViaEnv: boolean;
  sanitizedStoragePath: string;
  storageClassification: 'PERSISTENT_LOCAL' | 'PERSISTENT_EXTERNAL' | 'EPHEMERAL_CONTAINER' | 'UNKNOWN';
  isEphemeral: boolean;
  filesystemType: string | null;
  insideAppSourceTree: boolean;
  storageExplanation: string;
  databaseReadiness: {
    ready: boolean;
    sqliteFileExists: boolean;
    sqliteFileSizeBytes: number | null;
    walFileSizeBytes: number;
  };
  attachmentStorageReadiness: {
    ready: boolean;
    directoryExists: boolean;
    totalDocumentsTracked: number;
    missingCount: number;
    corruptedCount: number;
  };
  vaultReadiness: {
    vaultState: string;
    protectorDisplayName: string;
    productionGrade: boolean;
    activeRmkVersion: number;
    activeDekVersion: number;
    hasProtectedKeyBackup: boolean;
    lastKeyBackupExportedAt: string | null;
  };
  diskSpace: {
    availableBytes: number | null;
    totalBytes: number | null;
    usedPercent: number | null;
    lowSpaceWarning: boolean;
  };
  backupDestination: {
    sanitizedPathDisplay: string;
    classification: string;
    isEphemeral: boolean;
    writable: boolean;
  };
  lastSuccessfulBackup: {
    id: number;
    filename: string;
    sizeBytes: number;
    createdAt: string;
    includesDocuments: boolean;
    backupType: string;
  } | null;
  lastVerifiedBackup: {
    id: number;
    filename: string;
    verifiedAt: string;
    sha256Prefix: string;
    schemaVersion: string | null;
  } | null;
  recoveryReadiness: {
    ready: boolean;
    verifiedBackupCount: number;
    interruptedRestoreDetected: boolean;
    schedulerStatus?: {
      running: boolean;
      tickInFlight: boolean;
      lastRunAt: string | null;
      lastSuccessfulBackupAt: string | null;
      lastError: string | null;
    };
  };
  uploadLimits: {
    maxUploadMb: number;
    maxUncompressedMb: number;
  };
  warnings: string[];
  errors: string[];
  checkedAt: string;
}

export interface SystemSecuritySettings {
  id: number;
  session_timeout_minutes: number;
  min_password_length: number;
  require_special_char: number;
  max_failed_logins: number;
  lockout_duration_minutes: number;
  emergency_maintenance_mode: number;
  updated_at: string;
}

export interface SecurityMetrics {
  events24h: number;
  failedLogins: number;
  activeSessions: number;
  emergencyMaintenanceMode: boolean;
  securityHealthScore: number;
  lastBackupTime: string;
  lastBackupName: string | null;
  threatAlerts: Array<{
    id: string;
    level: 'NORMAL' | 'INFO' | 'WARNING' | 'CRITICAL';
    title: string;
    desc: string;
    time: string;
  }>;
}

export interface AuditLogEntry {
  id: number;
  company_id?: number;
  target_type: string;
  target_id: number;
  event_type: string;
  actor_user_id?: number;
  actor_name?: string;
  actor_username?: string;
  actor_email?: string;
  actor_role?: RoleCode;
  occurred_at: string;
  before_json?: string;
  after_json?: string;
  reason?: string;
  correlation_id?: string;
}

export interface UserSessionRecord {
  id: number;
  session_public_id: string;
  user_id: number;
  username: string;
  full_name: string;
  email: string;
  role_code: RoleCode;
  company_name?: string;
  ip_address?: string;
  user_agent?: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  absolute_expires_at?: string | null;
  revoked_at?: string | null;
  status?: 'ACTIVE' | 'EXPIRED' | 'REVOKED';
  is_current?: boolean;
}

