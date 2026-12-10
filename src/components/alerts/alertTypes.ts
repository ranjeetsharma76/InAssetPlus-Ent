export type UnifiedAlertSourceType = 'ASSET' | 'CONTRACT' | 'ITAM_COMPLIANCE' | 'EAM_SAFETY';
export type UnifiedAlertCategoryGroup = 'CONTRACT' | 'LIFECYCLE' | 'AMC_WARRANTY' | 'MAINTENANCE' | 'COMPLIANCE';
export type UnifiedAlertSeverity = 'CRITICAL' | 'WARNING' | 'UPCOMING';
export type UnifiedAlertWorkflowStatus =
  | 'OPEN'
  | 'ACKNOWLEDGED'
  | 'IN_PROGRESS'
  | 'SNOOZED'
  | 'RESOLVED'
  | 'AUTO_RESOLVED';

export interface UnifiedAlertRecord {
  id: number;
  company_id: number;
  company_code: string;
  company_name: string;
  currency_code: string;
  alert_key: string;
  source_type: UnifiedAlertSourceType;
  asset_domain: 'ITAM' | 'EAM' | 'SHARED';
  asset_id: number | null;
  contract_id: number | null;
  alert_type: string;
  category_group: UnifiedAlertCategoryGroup;
  severity: UnifiedAlertSeverity;
  title: string;
  description: string;
  metric_label: string;
  metric_value: string;
  due_date: string | null;
  days_remaining: number;
  action_type: string | null;
  action_label: string | null;
  workflow_status: UnifiedAlertWorkflowStatus;
  assigned_to_user_id: number | null;
  assigned_to_name: string | null;
  acknowledged_by_user_id: number | null;
  acknowledged_by_name: string | null;
  acknowledged_at: string | null;
  snoozed_until: string | null;
  resolved_by_user_id: number | null;
  resolved_by_name: string | null;
  resolved_at: string | null;
  resolution_note: string | null;
  sla_hours: number;
  sla_due_at: string;
  sla_hours_remaining: number | null;
  sla_breached: boolean;
  escalation_level: number;
  escalated_at: string | null;
  escalated_to_user_id: number | null;
  escalated_to_name: string | null;
  first_detected_at: string;
  last_evaluated_at: string;
  as_of_date: string;
  is_active_condition: boolean;
  audit_notes_count: number;
  metadata: Record<string, any>;
}

export interface UnifiedAlertSummary {
  activeTotal: number;
  criticalCount: number;
  warningCount: number;
  upcomingCount: number;
  unassignedCount: number;
  acknowledgedCount: number;
  inProgressCount: number;
  snoozedCount: number;
  resolvedCount: number;
  slaBreachedCount: number;
  escalatedCount: number;
  contractAnnualValueAtRisk: number;
  deduplicatedAmcCount: number;
  byCategory: Record<UnifiedAlertCategoryGroup, number>;
}

export interface AssignableAlertUser {
  id: number;
  display_name: string;
  role_code: string;
  company_id: number | null;
}

export interface AlertAuditLogEntry {
  id: number;
  alert_id: number;
  company_id: number;
  actor_user_id: number | null;
  actor_name: string;
  event_type: string;
  details: string;
  created_at: string;
}

export interface AlertEvaluationRunInfo {
  id?: number;
  runId?: number;
  trigger_type?: string;
  triggerType?: string;
  as_of_date?: string;
  asOfDate?: string;
  total_detected?: number;
  totalDetected?: number;
  new_alerts?: number;
  newAlerts?: number;
  auto_resolved?: number;
  autoResolved?: number;
  sla_escalated?: number;
  slaEscalated?: number;
  deduplicated_amc_count?: number;
  deduplicatedAmcCount?: number;
  duration_ms?: number;
  durationMs?: number;
  created_at?: string;
  completedAt?: string;
  triggered_by_name?: string | null;
}

export interface AlertSchedulerStatus {
  enabled: boolean;
  intervalMinutes: number;
  nextRunAt: string | null;
  lastRun: AlertEvaluationRunInfo | null;
  recentRuns: AlertEvaluationRunInfo[];
}

export interface UnifiedAlertsResponse {
  asOfDate: string;
  summary: UnifiedAlertSummary;
  scheduler: AlertSchedulerStatus;
  assignableUsers: AssignableAlertUser[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
  alerts: UnifiedAlertRecord[];
}
