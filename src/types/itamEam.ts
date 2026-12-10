/**
 * TypeScript Interfaces for ServiceNow-Inspired Unified ITAM, EAM & Shared Platform Modules
 */

export type AssetDomain = 'ITAM' | 'EAM';

export interface ExecutiveRollupData {
  totals: {
    totalActiveAssets: number;
    totalAssetValue: number;
    itamCount: number;
    itamValue: number;
    eamCount: number;
    eamValue: number;
    softwareAnnualSpend: number;
    overallCompliancePct: number;
  };
  lifecycleCounts: {
    IN_STOCK: number;
    IN_USE: number;
    IN_REPAIR: number;
    PENDING_DISPOSAL: number;
    DISPOSED: number;
  };
  itam: {
    hardwareTotal: number;
    hardwareCompliant: number;
    hardwareNonCompliant: number;
    softwarePools: number;
    totalSeats: number;
    allocatedSeats: number;
    overAllocatedPools: number;
    reclaimCandidates: number;
    reclaimableSavings: number;
    openIncidents: number;
    pendingWorkflows: number;
  };
  eam: {
    totalAssets: number;
    safetyCertified: number;
    safetyOverdue: number;
    pmOverdue: number;
    openWorkOrders: number;
    lowStockParts: number;
    activeRmaRecalls: number;
  };
  shared: {
    expiringContracts: number;
    openProcurement: number;
  };
}

export interface Stockroom {
  id: number;
  company_id: number;
  site_id: number;
  code: string;
  name: string;
  stockroom_type: 'IT_STOCKROOM' | 'EAM_PARTS_STORE' | 'CENTRAL_DEPOT';
  manager_employee_id?: number | null;
  capacity: number;
  is_active: number;
  site_name?: string;
  site_code?: string;
  manager_name?: string;
  asset_count?: number;
  spare_part_units?: number;
}

export type ContractType =
  | 'AMC'
  | 'WAN_LINK'
  | 'CLOUD_IAAS'
  | 'LEASE'
  | 'SOFTWARE_EA'
  | 'WARRANTY'
  | 'SLA';

export type BillingCycle = 'MONTHLY' | 'QUARTERLY' | 'ANNUAL' | 'ONE_TIME';

export interface VendorContract {
  id: number;
  company_id: number;
  contract_number: string;
  title: string;
  contract_type: ContractType;
  domain_scope: 'ITAM' | 'EAM' | 'SHARED';
  vendor_id?: number | null;
  vendor_name?: string | null;
  start_date: string;
  end_date: string;
  billing_cycle: BillingCycle;
  recurring_cost: number;
  annual_value: number;
  notice_period_days: number;
  currency_code: string;
  auto_renew: number;
  status: 'ACTIVE' | 'EXPIRING_SOON' | 'EXPIRED' | 'TERMINATED';
  site_id?: number | null;
  site_name?: string | null;
  site_code?: string | null;
  location_number?: string | null;
  department_id?: number | null;
  department_name?: string | null;
  provider_name?: string | null;
  bandwidth?: string | null;
  account_reference?: string | null;
  link_role?: 'PRIMARY' | 'BACKUP' | null;
  notes?: string | null;
  linked_assets_count?: number;
  days_to_expiry?: number;
  notice_deadline_date?: string;
  days_to_notice_deadline?: number;
}

export interface ContractRenewalRecord {
  id: number;
  company_id: number;
  contract_id: number;
  previous_start_date?: string | null;
  previous_end_date: string;
  new_start_date: string;
  new_end_date: string;
  previous_recurring_cost: number;
  new_recurring_cost: number;
  previous_annual_value: number;
  new_annual_value: number;
  escalation_pct: number;
  po_number?: string | null;
  notes?: string | null;
  renewed_by_user_id?: number | null;
  renewed_by_name?: string | null;
  renewed_at: string;
}

export interface ContractExpenseLine {
  installment_no: number;
  due_date: string;
  fiscal_month: string;
  billing_cycle: BillingCycle;
  amount: number;
  status: 'PAID' | 'DUE_THIS_MONTH' | 'UPCOMING';
}

export interface ContractLinkedAsset {
  id: number;
  asset_number: string;
  asset_tag?: string | null;
  name: string;
  asset_domain: string;
  status: string;
  ownership_type?: 'OWNED' | 'LEASED' | 'RENTED';
  serial_number?: string | null;
  site_name?: string | null;
  category_name?: string | null;
  amc_end_date?: string | null;
}

export interface ContractDetailResponse {
  contract: VendorContract;
  linked_assets: ContractLinkedAsset[];
  renewals: ContractRenewalRecord[];
  schedule: ContractExpenseLine[];
}

export interface ContractAlertItem {
  id: number;
  contract_number: string;
  title: string;
  contract_type: ContractType;
  domain_scope: 'ITAM' | 'EAM' | 'SHARED';
  provider_name?: string | null;
  vendor_name?: string | null;
  site_name?: string | null;
  location_number?: string | null;
  bandwidth?: string | null;
  link_role?: 'PRIMARY' | 'BACKUP' | null;
  account_reference?: string | null;
  billing_cycle: BillingCycle;
  recurring_cost: number;
  annual_value: number;
  end_date: string;
  notice_period_days: number;
  notice_deadline_date: string;
  days_to_expiry: number;
  days_to_notice_deadline: number;
  auto_renew: number;
  linked_assets_count: number;
  severity: 'CRITICAL' | 'WARNING' | 'INFO';
  alert_category: 'LEASE_RETURN_RENEWAL' | 'EXPIRED' | 'NOTICE_DEADLINE' | 'EXPIRING_SOON';
  action_label: string;
  summary: string;
}

export interface ProcurementRequest {
  id: number;
  company_id: number;
  request_number: string;
  asset_domain: AssetDomain;
  item_type: 'HARDWARE' | 'SOFTWARE' | 'EAM_ASSET' | 'SPARE_PART';
  title: string;
  category_id?: number | null;
  category_name?: string;
  vendor_id?: number | null;
  vendor_name?: string;
  target_stockroom_id?: number | null;
  stockroom_name?: string;
  requested_by_user_id?: number | null;
  requested_by_name?: string;
  quantity: number;
  estimated_unit_cost: number;
  total_cost: number;
  justification?: string | null;
  status: 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'ORDERED' | 'RECEIVED' | 'REJECTED';
  po_number?: string | null;
  needed_by_date?: string | null;
  received_at?: string | null;
  created_at: string;
}

export interface ItamHardwareRecord {
  id: number;
  company_id: number;
  asset_number: string;
  asset_tag?: string | null;
  name: string;
  serial_number?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  hostname?: string | null;
  status: string;
  acquisition_date?: string | null;
  acquisition_cost: number;
  warranty_end_date?: string | null;
  category_name?: string;
  site_name?: string;
  department_name?: string;
  assigned_employee_id?: number | null;
  assigned_employee_name?: string | null;
  vendor_name?: string | null;
  stockroom_id?: number | null;
  stockroom_name?: string | null;
  contract_id?: number | null;
  contract_number?: string | null;
  contract_title?: string | null;
  contract_type?: ContractType | null;
  ownership_type?: 'OWNED' | 'LEASED' | 'RENTED';
  po_number?: string | null;
  os_name?: string | null;
  os_version?: string | null;
  firmware_version?: string | null;
  ip_address?: string | null;
  mac_address?: string | null;
  cpu_spec?: string | null;
  ram_gb?: number | null;
  storage_gb?: number | null;
  mdm_enrolled?: number;
  compliance_status: 'COMPLIANT' | 'DRIFT' | 'NON_COMPLIANT' | 'UNKNOWN';
  last_discovery_at?: string | null;
}

export interface ItamSoftwareLicense {
  id: number;
  company_id: number;
  software_name: string;
  publisher: string;
  version?: string | null;
  license_type: 'PER_SEAT' | 'CONCURRENT' | 'SUBSCRIPTION' | 'SITE';
  license_key?: string | null;
  total_seats: number;
  allocated_seats: number;
  unit_cost: number;
  renewal_date?: string | null;
  vendor_id?: number | null;
  vendor_name?: string | null;
  contract_id?: number | null;
  contract_number?: string | null;
  compliance_status: 'COMPLIANT' | 'OVER_ALLOCATED' | 'EXPIRING_SOON' | 'EXPIRED';
  notes?: string | null;
}

export interface ItamSoftwareAllocation {
  id: number;
  company_id: number;
  license_id: number;
  software_name: string;
  unit_cost: number;
  employee_id: number;
  employee_name: string;
  employee_number?: string;
  hardware_asset_id?: number | null;
  hardware_asset_number?: string | null;
  hardware_asset_name?: string | null;
  assigned_at: string;
  last_used_at?: string | null;
  status: 'ACTIVE' | 'RECLAIM_CANDIDATE' | 'RECLAIMED';
  reclaimed_at?: string | null;
  reclaim_reason?: string | null;
}

export interface ItamLifecycleWorkflow {
  id: number;
  company_id: number;
  workflow_number: string;
  workflow_type: 'ONBOARDING' | 'OFFBOARDING';
  employee_id: number;
  employee_name: string;
  employee_number?: string;
  department_id?: number | null;
  department_name?: string | null;
  target_date: string;
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED';
  hardware_asset_ids_json?: string | null;
  license_ids_json?: string | null;
  checklist_json?: string | null;
  assigned_to_name?: string | null;
  completed_at?: string | null;
  notes?: string | null;
}

export interface ItamIncident {
  id: number;
  company_id: number;
  ticket_number: string;
  asset_id: number;
  asset_number: string;
  asset_name: string;
  hostname?: string | null;
  reported_by_employee_id?: number | null;
  reporter_name?: string | null;
  assignee_name?: string | null;
  category: 'HARDWARE_FAULT' | 'SOFTWARE_ISSUE' | 'NETWORK' | 'SECURITY' | 'ACCESS';
  priority: 'P1' | 'P2' | 'P3' | 'P4';
  status: 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED';
  title: string;
  description?: string | null;
  resolution_notes?: string | null;
  opened_at: string;
  resolved_at?: string | null;
}

export interface EamAssetRecord {
  id: number;
  company_id: number;
  asset_number: string;
  asset_tag?: string | null;
  name: string;
  description?: string | null;
  serial_number?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  status: string;
  asset_sub_type?: string;
  parent_asset_id?: number | null;
  parent_asset_name?: string | null;
  parent_asset_number?: string | null;
  site_id: number;
  site_name?: string;
  department_id?: number | null;
  department_name?: string | null;
  assigned_employee_name?: string | null;
  acquisition_date?: string | null;
  acquisition_cost: number;
  warranty_end_date?: string | null;
  current_location_text?: string | null;
  ownership_type?: 'OWNED' | 'LEASED' | 'RENTED';
  po_number?: string | null;
  stockroom_id?: number | null;
  stockroom_name?: string | null;
  contract_id?: number | null;
  contract_number?: string | null;
  contract_title?: string | null;
  contract_type?: ContractType | null;
  category_name?: string;
  vendor_name?: string;
  eam_class: 'BUILDING' | 'FLOOR' | 'HVAC' | 'MACHINERY' | 'VEHICLE' | 'UTILITY' | 'SAFETY_EQUIPMENT';
  criticality: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  meter_type: 'HOURS' | 'KILOMETERS' | 'CYCLES' | 'KWH' | 'NONE';
  current_meter_reading: number;
  meter_unit: string;
  pm_frequency_days?: number | null;
  pm_frequency_meter?: number | null;
  last_pm_date?: string | null;
  next_pm_due_date?: string | null;
  last_calibration_date?: string | null;
  next_calibration_due_date?: string | null;
  safety_inspection_due_date?: string | null;
  safety_compliance_status: 'CERTIFIED' | 'DUE_SOON' | 'OVERDUE';
  open_work_orders: number;
}

export interface EamMeterReading {
  id: number;
  asset_id: number;
  asset_number: string;
  asset_name: string;
  reading_value: number;
  meter_unit: string;
  recorded_at: string;
  recorded_by_name?: string | null;
  notes?: string | null;
}

export interface EamSparePart {
  id: number;
  company_id: number;
  part_number: string;
  name: string;
  compatible_eam_class: string;
  stockroom_id?: number | null;
  stockroom_name?: string | null;
  stockroom_code?: string | null;
  vendor_id?: number | null;
  vendor_name?: string | null;
  quantity_on_hand: number;
  reorder_point: number;
  unit_cost: number;
  unit_of_measure: string;
  updated_at: string;
}

export interface EamWorkOrderPart {
  id: number;
  work_order_id: number;
  spare_part_id: number;
  part_number: string;
  part_name: string;
  unit_of_measure: string;
  quantity_used: number;
  unit_cost_at_use: number;
  deducted_at: string;
}

export interface EamWorkOrder {
  id: number;
  company_id: number;
  wo_number: string;
  asset_id: number;
  asset_number: string;
  asset_name: string;
  eam_class?: string;
  criticality?: string;
  site_name?: string;
  wo_type: 'PREVENTIVE' | 'CORRECTIVE' | 'CALIBRATION' | 'SAFETY_INSPECTION';
  priority: 'EMERGENCY' | 'HIGH' | 'MEDIUM' | 'LOW';
  status: 'OPEN' | 'DISPATCHED' | 'IN_PROGRESS' | 'ON_HOLD' | 'COMPLETED' | 'CLOSED';
  scheduled_date: string;
  dispatched_at?: string | null;
  completed_at?: string | null;
  technician_employee_id?: number | null;
  technician_name?: string | null;
  estimated_hours: number;
  actual_hours: number;
  labor_cost: number;
  parts_cost: number;
  summary: string;
  completion_notes?: string | null;
  consumed_parts: EamWorkOrderPart[];
}

export interface EamRmaRecall {
  id: number;
  company_id: number;
  rma_number: string;
  record_type: 'RMA' | 'MANUFACTURER_RECALL';
  asset_id: number;
  asset_number: string;
  asset_name: string;
  current_serial?: string | null;
  vendor_id?: number | null;
  vendor_name?: string | null;
  recall_reference?: string | null;
  issue_summary: string;
  status: 'INITIATED' | 'SHIPPED_TO_VENDOR' | 'IN_REPAIR' | 'REPLACED' | 'CLOSED';
  replacement_serial?: string | null;
  opened_at: string;
  closed_at?: string | null;
  notes?: string | null;
}

export type BudgetDomainFilter = 'ALL' | 'ITAM' | 'EAM';

export interface BudgetMonthlyCashflowPoint {
  ym: string;
  label: string;
  quarter: string;
  hw_refresh_capex: number;
  new_hire_capex: number;
  custom_capex: number;
  wan_links_opex: number;
  cloud_iaas_opex: number;
  saas_sam_opex: number;
  master_amc_opex: number;
  equipment_lease_opex: number;
  eam_mro_opex: number;
  custom_opex: number;
  total_capex: number;
  total_opex: number;
  total_outflow: number;
}

export interface BudgetCategoryBreakdownItem {
  key: string;
  label: string;
  type: 'CAPEX' | 'OPEX';
  amount: number;
  color: string;
}

export interface BudgetRefreshItem {
  asset_id: number;
  asset_number: string;
  asset_tag?: string | null;
  name: string;
  asset_domain: 'ITAM' | 'EAM';
  category_name: string;
  department_name: string;
  site_name: string;
  assigned_employee_name?: string | null;
  acquisition_date: string;
  age_years: number;
  refresh_policy_years: number;
  refresh_due_date: string;
  target_quarter: string;
  target_month_label: string;
  priority: 'OVERDUE_BACKLOG' | 'SCHEDULED_IN_FY';
  original_cost: number;
  estimated_nbv: number;
  replacement_cost: number;
  ownership_type: string;
}

export interface BudgetRenewalCalendarItem {
  id: string;
  source_type: 'CONTRACT' | 'SAM_LICENSE';
  contract_id?: number | null;
  reference_number: string;
  title: string;
  asset_domain: 'ITAM' | 'EAM';
  contract_type: string;
  action_type:
    | 'LEASE_RETURN_RENEWAL'
    | 'WAN_RENEWAL'
    | 'CLOUD_BUDGET_REVIEW'
    | 'SAAS_EA_RENEWAL'
    | 'SAAS_RENEWAL'
    | 'AMC_RENEWAL';
  action_label: string;
  vendor_name: string;
  site_name: string;
  department_name: string;
  billing_cycle: string;
  recurring_cost: number;
  current_annual_cost: number;
  forecast_fy_cost: number;
  projected_renewal_annual: number;
  end_date: string;
  notice_period_days: number;
  notice_deadline_date: string;
  auto_renew: boolean;
  linked_asset_count: number;
  renewal_window: 'IN_SELECTED_FY' | 'RENEWAL_CARRYOVER' | 'FUTURE_FY';
  escalated_in_fy: boolean;
  bandwidth?: string | null;
  link_role?: string | null;
  account_reference?: string | null;
}

export interface BudgetDepartmentVariance {
  id: string;
  target_id?: number | null;
  asset_domain: 'ITAM' | 'EAM';
  department_id?: number | null;
  department_name: string;
  site_id?: number | null;
  site_name: string;
  capex_budget: number;
  capex_forecast: number;
  opex_budget: number;
  opex_forecast: number;
  total_budget: number;
  total_forecast: number;
  variance: number;
  utilization_pct: number;
  status: 'UNDER_BUDGET' | 'ON_TRACK' | 'OVER_BUDGET' | 'UNBUDGETED';
  notes?: string | null;
}

export interface BudgetForecastItem {
  id: number;
  company_id: number;
  fiscal_year: string;
  asset_domain: 'ITAM' | 'EAM';
  expense_type: 'CAPEX' | 'OPEX';
  category: string;
  title: string;
  description?: string | null;
  department_id?: number | null;
  department_name: string;
  site_id?: number | null;
  site_name: string;
  vendor_id?: number | null;
  vendor_name?: string | null;
  billing_cycle: 'ONE_TIME' | 'MONTHLY' | 'QUARTERLY' | 'ANNUAL';
  planned_month: string;
  planned_month_label: string;
  planned_quarter: string;
  unit_cost: number;
  quantity: number;
  amount: number;
  occurrences_in_fy: number;
  fy_total_impact: number;
  scheduled_fy_total: number;
  priority: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  approval_status: 'DRAFT' | 'PROPOSED' | 'APPROVED' | 'DEFERRED';
  notes?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface BudgetForecastResponse {
  fiscal_year: string;
  fy_start_date: string;
  fy_end_date: string;
  domain: BudgetDomainFilter;
  scenario: {
    itam_refresh_years: number;
    eam_refresh_years: number;
    escalation_pct: number;
    headcount_growth: number;
    new_hire_kit_cost: number;
  };
  summary: {
    total_forecast: number;
    capex_total: number;
    opex_total: number;
    approved_budget_total: number;
    approved_capex_budget: number;
    approved_opex_budget: number;
    budget_variance: number;
    savings_opportunity: number;
    reclaim_candidate_seats: number;
    refresh_assets_count: number;
    lease_return_contracts_count: number;
    custom_items_count?: number;
  };
  domain_rollup: {
    itam: { capex: number; opex: number; total: number };
    eam: { capex: number; opex: number; total: number };
  };
  guardrails: {
    excluded_leased_assets_count: number;
    excluded_leased_assets_value: number;
    master_amc_covered_assets_count: number;
    master_amc_ignored_legacy_cost: number;
    legacy_unlinked_amc_count: number;
    legacy_unlinked_amc_total: number;
  };
  finance_reconciliation: {
    owned_fleet_count: number;
    gross_acquisition_cost: number;
    estimated_net_book_value: number;
    annualized_depreciation: number;
    capex_to_depreciation_ratio: number;
  };
  monthly_cashflow: BudgetMonthlyCashflowPoint[];
  category_breakdown: BudgetCategoryBreakdownItem[];
  refresh_pipeline: BudgetRefreshItem[];
  renewal_calendar: BudgetRenewalCalendarItem[];
  department_variances: BudgetDepartmentVariance[];
  custom_items: BudgetForecastItem[];
}

export interface ItamYoyProcurementYear {
  fiscal_year: string;
  label: string;
  start_year: number;
  realized_spend: number;
  owned_spend: number;
  leased_spend: number;
  unit_count: number;
  active_unit_count: number;
  disposed_unit_count: number;
  pipeline_spend: number;
  pipeline_units: number;
  total_committed_spend: number;
  yoy_spend_delta_pct: number | null;
  yoy_units_delta_pct: number | null;
  laptops_spend: number;
  desktops_spend: number;
  servers_spend: number;
  network_spend: number;
  mobile_spend: number;
  other_itam_spend: number;
}

export interface ItamYoyProcurementResponse {
  current_fiscal_year: string;
  total_realized_spend: number;
  total_units_acquired: number;
  total_pipeline_spend: number;
  latest_yoy_spend_delta_pct: number | null;
  fiscal_years: ItamYoyProcurementYear[];
}


