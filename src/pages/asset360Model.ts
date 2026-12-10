export type Asset360StatusTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

export type Asset360TabId =
  | 'overview'
  | 'custody'
  | 'financials'
  | 'depreciation'
  | 'documents'
  | 'verification'
  | 'audit';

export interface Asset360TabSpec {
  id: Asset360TabId;
  label: string;
  count?: number | string;
}

export function getAsset360Tabs(params: {
  portalScoped: boolean;
  custodyCount: number;
  activeProfileRevision?: number | null;
  documentsCount: number;
  verificationsCount: number;
  auditLogsCount: number;
}): Asset360TabSpec[] {
  if (params.portalScoped) {
    return [
      { id: 'overview', label: 'Overview & Specs' },
      { id: 'custody', label: 'Custody & Movement', count: params.custodyCount },
      { id: 'verification', label: 'Physical Verification', count: params.verificationsCount },
    ];
  }
  return [
    { id: 'overview', label: 'Overview & Specs' },
    { id: 'custody', label: 'Custody & Movement', count: params.custodyCount },
    {
      id: 'financials',
      label: 'Financial Policy',
      count: `Rev ${params.activeProfileRevision || 1}`,
    },
    { id: 'depreciation', label: 'Depreciation & Schedules' },
    { id: 'documents', label: 'Documents', count: params.documentsCount },
    { id: 'verification', label: 'Physical Verification', count: params.verificationsCount },
    { id: 'audit', label: 'Audit Trail', count: params.auditLogsCount },
  ];
}

export function getAssetStatusMeta(status?: string | null): {
  label: string;
  tone: Asset360StatusTone;
} {
  switch (status) {
    case 'IN_USE':
      return { label: 'In Use', tone: 'success' };
    case 'IN_STOCK':
      return { label: 'In Stock', tone: 'info' };
    case 'IN_REPAIR':
      return { label: 'In Repair', tone: 'warning' };
    case 'PENDING_DISPOSAL':
      return { label: 'Pending Disposal', tone: 'warning' };
    case 'DISPOSED':
      return { label: 'Disposed', tone: 'danger' };
    default:
      return { label: status || 'Unknown', tone: 'neutral' };
  }
}

export function getAssetConditionMeta(condition?: string | null): {
  label: string;
  tone: Asset360StatusTone;
} {
  switch (condition) {
    case 'EXCELLENT':
      return { label: 'Excellent', tone: 'success' };
    case 'GOOD':
      return { label: 'Good', tone: 'success' };
    case 'FAIR':
      return { label: 'Fair', tone: 'warning' };
    case 'POOR':
      return { label: 'Poor', tone: 'danger' };
    case 'DAMAGED':
      return { label: 'Damaged', tone: 'danger' };
    default:
      return { label: condition || 'Unspecified', tone: 'neutral' };
  }
}

export function getVerificationStatusMeta(status?: string | null): {
  label: string;
  tone: Asset360StatusTone;
} {
  switch (status) {
    case 'VERIFIED':
      return { label: 'Verified', tone: 'success' };
    case 'DUE_SOON':
      return { label: 'Due Soon', tone: 'warning' };
    case 'OVERDUE':
      return { label: 'Audit Overdue', tone: 'danger' };
    case 'DISCREPANCY':
      return { label: 'Discrepancy Open', tone: 'danger' };
    default:
      return { label: 'Not Verified', tone: 'neutral' };
  }
}

export function getCoverageStatusMeta(
  daysRemaining: number | null | undefined,
  expiredLabel: string
): { label: string; tone: Asset360StatusTone } | null {
  if (typeof daysRemaining !== 'number' || !Number.isFinite(daysRemaining)) {
    return null;
  }
  if (daysRemaining > 30) {
    return { label: `${daysRemaining}d remaining`, tone: 'success' };
  }
  if (daysRemaining >= 0) {
    return { label: `${daysRemaining}d remaining`, tone: 'warning' };
  }
  return { label: expiredLabel, tone: 'danger' };
}

export interface Asset360ValuationSummary {
  acquisitionCost: number;
  depreciableCost: number;
  accumulatedDepreciation: number;
  approvedAdjustments: number;
  netBookValue: number;
  depreciatedPercent: number;
}

export function computeAsset360Valuation(
  asset: {
    acquisition_cost?: number | string | null;
    accumulatedDepreciation?: number | string | null;
    approvedAdjustmentsTotal?: number | string | null;
    totalSignedAdjustment?: number | string | null;
    netBookValue?: number | string | null;
    isDisposedAsOf?: boolean;
  },
  activeProfile?: { depreciable_cost?: number | string | null } | null,
  activeCalc?: {
    accumulatedDepreciation?: number | string | null;
    netBookValue?: number | string | null;
  } | null
): Asset360ValuationSummary {
  const acquisitionCost = Number(asset.acquisition_cost) || 0;
  const depreciableCost =
    activeProfile?.depreciable_cost !== undefined && activeProfile?.depreciable_cost !== null
      ? Number(activeProfile.depreciable_cost) || 0
      : acquisitionCost;
  const accumulatedDepreciation =
    activeCalc?.accumulatedDepreciation !== undefined && activeCalc?.accumulatedDepreciation !== null
      ? Number(activeCalc.accumulatedDepreciation) || 0
      : Number(asset.accumulatedDepreciation) || 0;
  const approvedAdjustments =
    Number(asset.approvedAdjustmentsTotal ?? asset.totalSignedAdjustment ?? 0) || 0;
  const netBookValue =
    activeCalc?.netBookValue !== undefined && activeCalc?.netBookValue !== null
      ? Number(activeCalc.netBookValue) || 0
      : asset.netBookValue !== undefined && asset.netBookValue !== null
      ? Number(asset.netBookValue) || 0
      : asset.isDisposedAsOf
      ? 0
      : Math.max(0, depreciableCost - accumulatedDepreciation + approvedAdjustments);

  const depreciatedPercent =
    depreciableCost > 0
      ? Math.min(100, Math.max(0, Math.round((accumulatedDepreciation / depreciableCost) * 100)))
      : 0;

  return {
    acquisitionCost,
    depreciableCost,
    accumulatedDepreciation,
    approvedAdjustments,
    netBookValue,
    depreciatedPercent,
  };
}
