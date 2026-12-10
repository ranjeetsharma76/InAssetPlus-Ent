import React, { useState, useEffect, useMemo } from 'react';
import { CurrencyInput } from '../components/ui/CurrencyInput.tsx';
import { appToast } from '../components/ui/FeedbackProvider.tsx';
import {
  Asset,
  User,
  FinancialProfile,
  FinancialBook,
  CustodyEvent,
  MovementHistory,
  AssetDocument,
  AuditLog,
  DepreciationCalculation,
  AmcRenewalRecord,
} from '../types/inasset.ts';
import {
  ArrowLeft,
  QrCode,
  Printer,
  ArrowRightLeft,
  FileText,
  Upload,
  Download,
  Trash2,
  CheckCircle2,
  History,
  Edit,
  UserCheck,
  Building2,
  MapPin,
  Pencil,
  ShieldCheck,
  BookOpen,
  Plus,
  Layers,
  Calculator,
  ClipboardCheck,
  FileClock,
} from 'lucide-react';
import { fetchJson, downloadAuthenticatedFile } from '../lib/api.ts';
import { exportToCsv } from '../lib/exportService.ts';
import { FinancialBookSelector } from '../components/FinancialBookSelector.tsx';
import {
  EnterpriseButton,
  EnterpriseSurface,
  EnterpriseTabs,
  EnterpriseStatusIndicator,
  EnterpriseDialog,
  EnterpriseField,
  EnterpriseInput,
  EnterpriseSelect,
  EnterpriseTextarea,
  EnterpriseLoadingState,
  EnterpriseErrorState,
  EnterpriseEmptyState,
  EnterpriseTableContainer,
  EnterpriseTh,
  EnterpriseTd,
} from '../components/ui/EnterprisePrimitives.tsx';
import {
  Asset360TabId,
  getAsset360Tabs,
  getAssetStatusMeta,
  getAssetConditionMeta,
  getVerificationStatusMeta,
  getCoverageStatusMeta,
  computeAsset360Valuation,
} from './asset360Model.ts';

interface AssetDetailViewProps {
  assetId: number;
  currentUser: User | null;
  onBack: () => void;
  onOpenCustodyModal: (asset: Asset) => void;
  onOpenEditModal?: (asset: Asset) => void;
  onOpenAmcRenewalModal?: (asset: Asset) => void;
  onOpenQrModal: (asset: Asset) => void;
  onOpenPrintModal: (asset: Asset) => void;
  asOfDate: string;
  refreshTrigger?: number;
  onOpenDisposalModal?: (asset: Asset) => void;
}

const TAB_ICONS: Record<Asset360TabId, React.ComponentType<{ className?: string }>> = {
  overview: Layers,
  custody: ArrowRightLeft,
  financials: BookOpen,
  depreciation: Calculator,
  documents: FileText,
  verification: ClipboardCheck,
  audit: FileClock,
};

const SpecRow: React.FC<{
  label: string;
  value: React.ReactNode;
  mono?: boolean;
  highlight?: boolean;
}> = ({ label, value, mono = false, highlight = false }) => (
  <div className="min-w-0">
    <dt className="text-[11px] font-medium ap-text-subtle leading-tight">{label}</dt>
    <dd
      style={highlight ? { color: 'var(--ap-primary)' } : undefined}
      className={`text-xs font-medium mt-0.5 break-words ${
        highlight ? '' : 'ap-text'
      } ${mono ? 'font-mono tabular-nums' : ''}`}
    >
      {value}
    </dd>
  </div>
);

export const AssetDetailView: React.FC<AssetDetailViewProps> = ({
  assetId,
  currentUser,
  onBack,
  onOpenCustodyModal,
  onOpenEditModal,
  onOpenAmcRenewalModal,
  onOpenQrModal,
  onOpenPrintModal,
  asOfDate,
  refreshTrigger,
  onOpenDisposalModal,
}) => {
  const [activeTab, setActiveTab] = useState<Asset360TabId>('overview');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [asset, setAsset] = useState<Asset | null>(null);
  const [activeProfile, setActiveProfile] = useState<FinancialProfile | null>(null);
  const [profiles, setProfiles] = useState<FinancialProfile[]>([]);
  const [adjustments, setAdjustments] = useState<any[]>([]);
  const [custodyEvents, setCustodyEvents] = useState<CustodyEvent[]>([]);
  const [movements, setMovements] = useState<MovementHistory[]>([]);
  const [documents, setDocuments] = useState<AssetDocument[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [amcRenewals, setAmcRenewals] = useState<AmcRenewalRecord[]>([]);
  const [verifications, setVerifications] = useState<any[]>([]);
  const [discrepancies, setDiscrepancies] = useState<any[]>([]);
  const [slmResult, setSlmResult] = useState<DepreciationCalculation | null>(null);
  const [wdvResult, setWdvResult] = useState<DepreciationCalculation | null>(null);
  const [portalScoped, setPortalScoped] = useState(false);

  // Multi-book state
  const [selectedBookId, setSelectedBookId] = useState<number | null>(null);
  const [selectedBook, setSelectedBook] = useState<FinancialBook | null>(null);
  const [allBookProfiles, setAllBookProfiles] = useState<any[]>([]);
  const [policyModalMode, setPolicyModalMode] = useState<'create' | 'revise'>('revise');

  // Policy Edit Dialog state
  const [isPolicyModalOpen, setIsPolicyModalOpen] = useState(false);
  const [newMethod, setNewMethod] = useState<'SLM' | 'WDV'>('SLM');
  const [newUsefulLife, setNewUsefulLife] = useState(36);
  const [newDepreciableCost, setNewDepreciableCost] = useState('0.00');
  const [newResidual, setNewResidual] = useState('0.00');
  const [newWdvRate, setNewWdvRate] = useState('0.40');
  const [newCapitalizationDate, setNewCapitalizationDate] = useState('');
  const [newInServiceDate, setNewInServiceDate] = useState('');
  const [policyChangeReason, setPolicyChangeReason] = useState('');
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policySubmitting, setPolicySubmitting] = useState(false);

  // Document Upload Dialog state
  const [isDocModalOpen, setIsDocModalOpen] = useState(false);
  const [docCategory, setDocCategory] = useState<string>('INVOICE');
  const [docFile, setDocFile] = useState<File | null>(null);
  const [docNotes, setDocNotes] = useState('');
  const [docUploading, setDocUploading] = useState(false);

  const formatINR = (val: number | string | undefined | null) => {
    const num = Number(val) || 0;
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0,
    }).format(num);
  };

  const loadAssetDetails = async () => {
    try {
      setLoading(true);
      setError(null);
      const bookQs = selectedBookId ? `&financial_book_id=${selectedBookId}` : '';
      const data = await fetchJson<any>(`/api/assets/${assetId}?as_of_date=${asOfDate}${bookQs}`);
      setAsset(data.asset);
      setActiveProfile(data.activeProfile || null);
      setProfiles(data.profiles || []);
      setAdjustments(data.adjustments || []);
      setCustodyEvents(data.custodyEvents || []);
      setMovements(data.movements || []);
      setDocuments(data.documents || []);
      setAuditLogs(data.auditLogs || []);
      setAmcRenewals(data.amcRenewals || []);
      setSlmResult(data.slmResult || null);
      setWdvResult(data.wdvResult || null);
      setPortalScoped(Boolean(data.portalScoped));

      const [verifData, bookSummaryData] = await Promise.all([
        fetchJson<any>(`/api/assets/${assetId}/verifications`).catch(() => ({
          history: [],
          discrepancies: [],
        })),
        data.portalScoped
          ? Promise.resolve({ books: [] })
          : fetchJson<any>(`/api/financials/asset/${assetId}/profiles`).catch(() => ({
              books: [],
            })),
      ]);
      setVerifications(verifData.history || []);
      setDiscrepancies(verifData.discrepancies || []);
      setAllBookProfiles(Array.isArray(bookSummaryData?.books) ? bookSummaryData.books : []);

      if (data.activeProfile) {
        const p = data.activeProfile;
        setNewMethod(p.book_method || 'SLM');
        setNewUsefulLife(
          Number(p.useful_life_months ?? data.asset?.operational_useful_life_months ?? 36)
        );
        setNewDepreciableCost(
          p.depreciable_cost !== undefined && p.depreciable_cost !== null
            ? String(p.depreciable_cost)
            : String(data.asset?.acquisition_cost ?? '0.00')
        );
        setNewResidual(
          p.residual_value !== undefined && p.residual_value !== null
            ? String(p.residual_value)
            : '0.00'
        );
        setNewWdvRate(
          p.book_wdv_rate !== undefined && p.book_wdv_rate !== null
            ? String(p.book_wdv_rate)
            : '0.40'
        );
        setNewCapitalizationDate(p.capitalization_date || data.asset?.acquisition_date || '');
        setNewInServiceDate(
          p.in_service_date || p.capitalization_date || data.asset?.acquisition_date || ''
        );
      }
    } catch (err: any) {
      setError(err.message || 'Failed to load asset details');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAssetDetails();
  }, [assetId, asOfDate, refreshTrigger, selectedBookId]);

  const tabSpecs = useMemo(
    () =>
      getAsset360Tabs({
        portalScoped,
        custodyCount: custodyEvents.length,
        activeProfileRevision: activeProfile?.profile_revision,
        documentsCount: documents.length,
        verificationsCount: verifications.length,
        auditLogsCount: auditLogs.length,
      }),
    [
      portalScoped,
      custodyEvents.length,
      activeProfile?.profile_revision,
      documents.length,
      verifications.length,
      auditLogs.length,
    ]
  );

  // Ensure activeTab remains valid if portalScoped changes
  useEffect(() => {
    if (!tabSpecs.some((t) => t.id === activeTab)) {
      setActiveTab('overview');
    }
  }, [tabSpecs, activeTab]);

  const openPolicyModal = (mode: 'create' | 'revise' = 'revise') => {
    setPolicyModalMode(mode);
    if (mode === 'revise' && activeProfile) {
      setNewMethod(activeProfile.book_method || 'SLM');
      setNewUsefulLife(
        Number(activeProfile.useful_life_months ?? asset?.operational_useful_life_months ?? 36)
      );
      setNewDepreciableCost(
        activeProfile.depreciable_cost !== undefined && activeProfile.depreciable_cost !== null
          ? String(activeProfile.depreciable_cost)
          : String(asset?.acquisition_cost ?? '0.00')
      );
      setNewResidual(
        activeProfile.residual_value !== undefined && activeProfile.residual_value !== null
          ? String(activeProfile.residual_value)
          : '0.00'
      );
      setNewWdvRate(
        activeProfile.book_wdv_rate !== undefined && activeProfile.book_wdv_rate !== null
          ? String(activeProfile.book_wdv_rate)
          : '0.40'
      );
      setNewCapitalizationDate(activeProfile.capitalization_date || asset?.acquisition_date || '');
      setNewInServiceDate(
        activeProfile.in_service_date ||
          activeProfile.capitalization_date ||
          asset?.acquisition_date ||
          ''
      );
    } else {
      const cost = Number(asset?.acquisition_cost ?? 0);
      setNewMethod('SLM');
      setNewUsefulLife(Number(asset?.operational_useful_life_months ?? 36));
      setNewDepreciableCost(cost.toFixed(2));
      setNewResidual((cost * 0.05).toFixed(2));
      setNewWdvRate('0.40');
      setNewCapitalizationDate(asset?.acquisition_date || '');
      setNewInServiceDate(asset?.acquisition_date || '');
    }
    setPolicyChangeReason(
      mode === 'create'
        ? `Initial financial profile setup${selectedBook ? ` for ${selectedBook.book_code}` : ''}`
        : ''
    );
    setPolicyError(null);
    setIsPolicyModalOpen(true);
  };

  const handleUpdatePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setPolicyError(null);
    if (!policyChangeReason.trim()) {
      setPolicyError('Justification / change reason is required for financial revisions.');
      return;
    }
    const parsedDepCost = Number(newDepreciableCost);
    if (!Number.isFinite(parsedDepCost) || parsedDepCost < 0) {
      setPolicyError('Depreciable cost must be a valid non-negative amount.');
      return;
    }
    const parsedResidual = Number(newResidual);
    if (!Number.isFinite(parsedResidual) || parsedResidual < 0) {
      setPolicyError('Residual value must be a valid non-negative amount.');
      return;
    }

    try {
      setPolicySubmitting(true);
      await fetchJson(`/api/financials/asset/${assetId}/profile`, {
        method: policyModalMode === 'create' ? 'POST' : 'PUT',
        body: JSON.stringify({
          financial_book_id: selectedBookId ?? undefined,
          book_method: newMethod,
          useful_life_months: Number(newUsefulLife),
          depreciable_cost: parsedDepCost.toFixed(2),
          residual_value: parsedResidual.toFixed(2),
          book_wdv_rate: newWdvRate,
          capitalization_date: newCapitalizationDate || undefined,
          in_service_date: newInServiceDate || undefined,
          change_reason: policyChangeReason.trim(),
        }),
      });

      setIsPolicyModalOpen(false);
      setPolicyChangeReason('');
      setPolicyError(null);
      appToast.success(
        policyModalMode === 'create'
          ? `Created initial Revision 1 profile${selectedBook ? ` for ${selectedBook.book_code}` : ''}.`
          : 'Recorded new auditable financial profile revision.'
      );
      await loadAssetDetails();
    } catch (err: any) {
      setPolicyError(err.message || 'Failed to save financial policy');
    } finally {
      setPolicySubmitting(false);
    }
  };

  const handleUploadDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!docFile) {
      appToast.warning('Please select a file to upload.');
      return;
    }

    if (docFile.size > 15 * 1024 * 1024) {
      appToast.error('Maximum file size is 15 MB (FR-D-004).');
      return;
    }

    try {
      setDocUploading(true);
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const base64 = (reader.result as string).split(',')[1];
          await fetchJson('/api/documents/upload', {
            method: 'POST',
            body: JSON.stringify({
              asset_id: assetId,
              document_category: docCategory,
              original_filename: docFile.name,
              content_type: docFile.type,
              base64_content: base64,
              notes: docNotes,
            }),
          });
          setIsDocModalOpen(false);
          setDocFile(null);
          setDocNotes('');
          appToast.success('Document uploaded and SHA-256 verified.');
          await loadAssetDetails();
        } catch (uploadErr: any) {
          appToast.error(`Upload failed: ${uploadErr.message}`);
        } finally {
          setDocUploading(false);
        }
      };
      reader.onerror = () => {
        appToast.error('Could not read the selected file.');
        setDocUploading(false);
      };
      reader.readAsDataURL(docFile);
    } catch (err: any) {
      appToast.error(`Upload failed: ${err.message}`);
      setDocUploading(false);
    }
  };

  const handleDeleteDocument = async (docId: number) => {
    try {
      await fetchJson(`/api/documents/${docId}`, { method: 'DELETE' });
      await loadAssetDetails();
      appToast.success('Document removed.');
    } catch (err: any) {
      appToast.error(`Delete failed: ${err.message}`);
    }
  };

  const handleAcknowledgeCustody = async () => {
    try {
      await fetchJson(`/api/assets/${assetId}/custody`, {
        method: 'POST',
        body: JSON.stringify({ event_type: 'ACKNOWLEDGE' }),
      });
      await loadAssetDetails();
      appToast.success('Custody receipt acknowledged.');
    } catch (err: any) {
      appToast.error(`Acknowledgment failed: ${err.message}`);
    }
  };

  if (loading) {
    return <EnterpriseLoadingState label="Loading Asset 360 workspace..." />;
  }

  if (error || !asset) {
    return (
      <div className="space-y-4">
        <EnterpriseErrorState
          title="Unable to load Asset 360 record"
          message={error || 'The requested asset record could not be found.'}
          onRetry={loadAssetDetails}
        />
        <EnterpriseButton variant="secondary" icon={ArrowLeft} onClick={onBack}>
          Return to Asset Register
        </EnterpriseButton>
      </div>
    );
  }

  const activeCalc = activeProfile?.book_method === 'WDV' ? wdvResult : slmResult;
  const valuation = computeAsset360Valuation(asset, activeProfile, activeCalc);
  const statusMeta = getAssetStatusMeta(asset.status);
  const conditionMeta = getAssetConditionMeta(asset.condition_code);
  const verificationMeta = getVerificationStatusMeta(asset.verification_status);
  const warrantyCoverage = getCoverageStatusMeta(asset.warrantyDaysRemaining, 'Warranty Expired');
  const amcCoverage = getCoverageStatusMeta(asset.amcDaysRemaining, 'AMC Expired');

  const previousCustodians = Array.from(
    new Set(
      custodyEvents
        .map((e) => e.from_employee_name)
        .filter((name): name is string => Boolean(name) && name !== asset.assigned_employee_name)
    )
  );

  const handleExportScheduleCsv = () => {
    const monthly = activeCalc?.monthlySchedule || [];
    exportToCsv(
      `${asset.asset_number}_${activeProfile?.book_method || 'SLM'}_Schedule_${asOfDate}`,
      [
        { header: 'Asset Number', accessor: () => asset.asset_number },
        { header: 'Method', accessor: () => activeProfile?.book_method || 'SLM' },
        { header: 'Period Index', accessor: (p: any) => p.periodIndex },
        { header: 'Period Label', accessor: (p: any) => p.periodLabel },
        { header: 'Period Start', accessor: (p: any) => p.periodStart },
        { header: 'Period End', accessor: (p: any) => p.periodEnd },
        { header: 'Opening NBV (INR)', accessor: (p: any) => p.openingNbv },
        { header: 'Depreciation Charge (INR)', accessor: (p: any) => p.charge },
        { header: 'Accumulated Depreciation (INR)', accessor: (p: any) => p.accumulatedDepreciation },
        { header: 'Closing NBV (INR)', accessor: (p: any) => p.closingNbv },
      ],
      monthly
    );
  };

  const canModifyAsset = currentUser?.role_code !== 'Viewer';
  const canManageCustody =
    currentUser?.role_code === 'AssetManager' || currentUser?.role_code === 'Administrator';
  const canManageFinance =
    currentUser?.role_code === 'Finance' || currentUser?.role_code === 'Administrator';

  const openDiscrepancyCount = discrepancies.filter((d: any) => d.status === 'OPEN').length;

  return (
    <div className="space-y-4">
      {/* 1. Compact Contextual Top Bar */}
      <div className="flex items-center justify-between gap-3 flex-wrap pb-2 border-b ap-divider">
        <div className="flex items-center gap-2 min-w-0">
          <EnterpriseButton variant="ghost" size="sm" icon={ArrowLeft} onClick={onBack}>
            Back to Register
          </EnterpriseButton>
          <span className="text-xs ap-text-subtle hidden sm:inline">/</span>
          <span
            className="text-xs font-mono font-semibold tabular-nums hidden sm:inline"
            style={{ color: 'var(--ap-primary)' }}
          >
            {asset.asset_number}
          </span>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {canModifyAsset && onOpenEditModal && (
            <EnterpriseButton
              variant="secondary"
              size="sm"
              icon={Pencil}
              onClick={() => onOpenEditModal(asset)}
            >
              Edit Asset
            </EnterpriseButton>
          )}

          {canModifyAsset && asset.status !== 'DISPOSED' && onOpenAmcRenewalModal && (
            <EnterpriseButton
              variant="secondary"
              size="sm"
              icon={ShieldCheck}
              onClick={() => onOpenAmcRenewalModal(asset)}
            >
              {asset.amc_end_date ? 'Renew AMC' : 'Enroll AMC'}
            </EnterpriseButton>
          )}

          {canManageCustody && asset.status !== 'DISPOSED' && (
            <EnterpriseButton
              variant="primary"
              size="sm"
              icon={ArrowRightLeft}
              onClick={() => onOpenCustodyModal(asset)}
            >
              Custody Workflow
            </EnterpriseButton>
          )}

          {canModifyAsset && asset.status !== 'DISPOSED' && onOpenDisposalModal && (
            <EnterpriseButton
              variant="danger"
              size="sm"
              icon={Trash2}
              onClick={() => onOpenDisposalModal(asset)}
            >
              Decommission
            </EnterpriseButton>
          )}

          <EnterpriseButton
            variant="secondary"
            size="sm"
            icon={QrCode}
            onClick={() => onOpenQrModal(asset)}
          >
            Asset QR
          </EnterpriseButton>

          <EnterpriseButton
            variant="secondary"
            size="sm"
            icon={Printer}
            onClick={() => onOpenPrintModal(asset)}
          >
            Print Card
          </EnterpriseButton>
        </div>
      </div>

      {/* 2. Asset 360 Identity & Valuation Header (Single-Elevation Enterprise Surface) */}
      <section className="ap-surface rounded-lg border p-4 sm:p-5">
        <div className="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-5">
          {/* Left: Asset Identity & Operational Context */}
          <div className="xl:w-[56%] min-w-0 space-y-2.5">
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div className="min-w-0">
                <h1 className="text-lg sm:text-xl font-bold ap-text tracking-tight leading-snug truncate">
                  {asset.name}
                </h1>
                <div className="flex items-center gap-2 flex-wrap mt-1 text-xs ap-text-muted">
                  <span
                    className="font-mono font-semibold tabular-nums"
                    style={{ color: 'var(--ap-primary)' }}
                  >
                    {asset.asset_number}
                  </span>
                  {asset.asset_tag && (
                    <>
                      <span className="ap-text-subtle">·</span>
                      <span className="font-mono tabular-nums">Tag {asset.asset_tag}</span>
                    </>
                  )}
                  <span className="ap-text-subtle">·</span>
                  <span className="font-mono font-semibold">{asset.asset_domain || 'ITAM'}</span>
                  {asset.category_name && (
                    <>
                      <span className="ap-text-subtle">·</span>
                      <span>{asset.category_name}</span>
                    </>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                <EnterpriseStatusIndicator tone={statusMeta.tone} label={statusMeta.label} />
                <EnterpriseStatusIndicator
                  tone={conditionMeta.tone}
                  label={`Condition: ${conditionMeta.label}`}
                  showIcon={false}
                />
              </div>
            </div>

            {asset.description && (
              <p className="text-xs ap-text-muted leading-relaxed max-w-2xl line-clamp-2">
                {asset.description}
              </p>
            )}

            {/* Custodian, Department & Site Metadata Line */}
            <div className="flex items-center gap-3 pt-1 flex-wrap text-xs">
              <span className="inline-flex items-center gap-1.5 font-semibold ap-text">
                <UserCheck
                  className="w-3.5 h-3.5 shrink-0"
                  style={{ color: 'var(--ap-primary)' }}
                />
                <span>{asset.assigned_employee_name || 'Unassigned (Central Inventory)'}</span>
              </span>

              {asset.department_name && (
                <span className="inline-flex items-center gap-1 ap-text-muted">
                  <Building2 className="w-3.5 h-3.5 ap-text-subtle shrink-0" />
                  <span>{asset.department_name}</span>
                </span>
              )}

              {asset.site_name && (
                <span className="inline-flex items-center gap-1 ap-text-muted">
                  <MapPin className="w-3.5 h-3.5 ap-text-subtle shrink-0" />
                  <span>{asset.site_name}</span>
                </span>
              )}
            </div>
          </div>

          {/* Right: 3-Column Hairline-Divided Summary Strip */}
          {portalScoped ? (
            <div className="xl:w-[44%] w-full shrink-0">
              <div className="grid grid-cols-1 sm:grid-cols-3 ap-surface-subtle rounded-md border p-3.5 divide-y sm:divide-y-0 sm:divide-x ap-divider gap-2.5 sm:gap-0">
                <div className="sm:pr-3.5 pt-1 sm:pt-0">
                  <div className="text-[11px] font-medium uppercase tracking-wider ap-text-subtle">
                    Serial Number
                  </div>
                  <div className="text-sm font-semibold font-mono ap-text mt-1 truncate tabular-nums">
                    {asset.serial_number || 'Not recorded'}
                  </div>
                </div>
                <div className="sm:px-3.5 pt-2 sm:pt-0">
                  <div className="text-[11px] font-medium uppercase tracking-wider ap-text-subtle">
                    Warranty Expiry
                  </div>
                  <div className="text-sm font-semibold font-mono ap-text mt-1 tabular-nums">
                    {asset.warranty_end_date || 'N/A'}
                  </div>
                </div>
                <div className="sm:pl-3.5 pt-2 sm:pt-0">
                  <div className="text-[11px] font-medium uppercase tracking-wider ap-text-subtle">
                    Verifications
                  </div>
                  <div
                    className="text-lg font-bold font-mono tabular-nums mt-0.5 leading-tight"
                    style={{ color: 'var(--ap-primary)' }}
                  >
                    {verifications.length}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="xl:w-[44%] w-full shrink-0">
              <div className="grid grid-cols-1 sm:grid-cols-3 ap-surface-subtle rounded-md border p-3.5 divide-y sm:divide-y-0 sm:divide-x ap-divider gap-2.5 sm:gap-0">
                <div className="sm:pr-3.5 pt-1 sm:pt-0">
                  <div className="text-[11px] font-medium uppercase tracking-wider ap-text-subtle">
                    Acquisition Cost
                  </div>
                  <div className="text-lg font-bold font-mono ap-text tabular-nums mt-0.5 leading-tight">
                    {formatINR(valuation.acquisitionCost)}
                  </div>
                  <div className="text-[11px] ap-text-subtle tabular-nums mt-0.5">
                    {asset.ownership_type || 'OWNED'}
                  </div>
                </div>

                <div className="sm:px-3.5 pt-2 sm:pt-0">
                  <div className="text-[11px] font-medium uppercase tracking-wider ap-text-subtle">
                    Acc. Depreciation
                  </div>
                  <div
                    className="text-lg font-bold font-mono tabular-nums mt-0.5 leading-tight"
                    style={{ color: 'var(--ap-warning-text)' }}
                  >
                    {formatINR(valuation.accumulatedDepreciation)}
                  </div>
                  <div className="text-[11px] ap-text-subtle font-mono tabular-nums mt-0.5">
                    {valuation.depreciatedPercent}% amortized
                  </div>
                </div>

                <div className="sm:pl-3.5 pt-2 sm:pt-0">
                  <div className="text-[11px] font-medium uppercase tracking-wider ap-text-subtle">
                    Net Book Value
                  </div>
                  <div
                    className="text-lg font-bold font-mono tabular-nums mt-0.5 leading-tight"
                    style={{ color: 'var(--ap-success-text)' }}
                  >
                    {formatINR(valuation.netBookValue)}
                  </div>
                  {valuation.approvedAdjustments !== 0 ? (
                    <div
                      className="text-[11px] font-mono tabular-nums mt-0.5"
                      style={{ color: 'var(--ap-primary)' }}
                    >
                      Adj:{' '}
                      {valuation.approvedAdjustments > 0
                        ? `+${formatINR(valuation.approvedAdjustments)}`
                        : formatINR(valuation.approvedAdjustments)}
                    </div>
                  ) : (
                    <div className="text-[11px] ap-text-subtle font-mono tabular-nums mt-0.5">
                      As of {asOfDate}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 3. Asset 360 Hairline Tab Navigation */}
      <EnterpriseTabs
        ariaLabel="Asset 360 sections"
        activeId={activeTab}
        onChange={(id) => setActiveTab(id as Asset360TabId)}
        items={tabSpecs.map((t) => ({
          id: t.id,
          label: t.label,
          icon: TAB_ICONS[t.id],
          count: t.count,
        }))}
      />

      {/* 4. TAB PANELS */}

      {/* TAB 1: OVERVIEW & SPECIFICATIONS */}
      {activeTab === 'overview' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Technical Specifications */}
          <EnterpriseSurface
            title="Technical & Identity Specifications"
            subtitle="Canonical asset master attributes across ITAM and EAM"
          >
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              <SpecRow label="Manufacturer" value={asset.manufacturer || '—'} />
              <SpecRow label="Model" value={asset.model || '—'} />
              <SpecRow label="Serial Number" value={asset.serial_number || '—'} mono />
              <SpecRow label="Network Hostname" value={asset.hostname || '—'} mono />
              <SpecRow label="Asset Domain" value={asset.asset_domain || 'ITAM'} mono />
              <SpecRow label="Category" value={asset.category_name || '—'} />
              <SpecRow
                label="Operational Useful Life"
                value={
                  asset.operational_useful_life_months ?? activeProfile?.useful_life_months
                    ? `${asset.operational_useful_life_months ?? activeProfile?.useful_life_months} Months`
                    : '—'
                }
                mono
              />
              {!portalScoped && (
                <SpecRow
                  label="Financial Useful Life"
                  value={
                    activeProfile?.useful_life_months
                      ? `${activeProfile.useful_life_months} Months`
                      : '—'
                  }
                  mono
                  highlight
                />
              )}
            </dl>
          </EnterpriseSurface>

          {/* Location & Custody Context */}
          <EnterpriseSurface
            title="Location & Custodian Assignment"
            subtitle="Organizational ownership and current physical placement"
            actions={
              previousCustodians.length > 0 ? (
                <EnterpriseButton
                  variant="ghost"
                  size="sm"
                  icon={History}
                  onClick={() => setActiveTab('custody')}
                >
                  {previousCustodians.length} Prior Custodian
                  {previousCustodians.length === 1 ? '' : 's'}
                </EnterpriseButton>
              ) : undefined
            }
          >
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              <SpecRow label="Operating Company" value={asset.company_name || '—'} />
              <SpecRow label="Primary Site / Plant" value={asset.site_name || '—'} />
              <SpecRow label="Department" value={asset.department_name || '—'} />
              <SpecRow
                label="Assigned Custodian"
                value={asset.assigned_employee_name || 'Unassigned (In Inventory)'}
                highlight={Boolean(asset.assigned_employee_name)}
              />
              <div className="col-span-2">
                <SpecRow
                  label="Sub-location / Room / Desk"
                  value={asset.current_location_text || 'Standard Premises'}
                />
              </div>
              {previousCustodians.length > 0 && (
                <div className="col-span-2 pt-2 border-t ap-divider">
                  <dt className="text-[11px] font-medium ap-text-subtle">Previous Custodians</dt>
                  <dd className="text-xs ap-text-muted mt-0.5">
                    {previousCustodians.join(' · ')}
                  </dd>
                </div>
              )}
            </dl>
          </EnterpriseSurface>

          {/* Warranty & AMC Lifecycle */}
          <EnterpriseSurface
            title="Warranty & AMC Protection"
            subtitle="Manufacturer warranty coverage and annual maintenance renewals"
            actions={
              canModifyAsset && asset.status !== 'DISPOSED' && onOpenAmcRenewalModal ? (
                <EnterpriseButton
                  variant="secondary"
                  size="sm"
                  icon={ShieldCheck}
                  onClick={() => onOpenAmcRenewalModal(asset)}
                >
                  {asset.amc_end_date ? 'Renew AMC' : 'Enroll AMC'}
                </EnterpriseButton>
              ) : undefined
            }
          >
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="ap-surface-subtle rounded-md border p-3 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold ap-text-muted">
                      Manufacturer Warranty
                    </span>
                    {warrantyCoverage && (
                      <EnterpriseStatusIndicator
                        tone={warrantyCoverage.tone}
                        label={warrantyCoverage.label}
                        showIcon={false}
                      />
                    )}
                  </div>
                  <div className="text-xs font-mono font-medium ap-text tabular-nums">
                    {asset.warranty_start_date || 'N/A'} &rarr; {asset.warranty_end_date || 'N/A'}
                  </div>
                </div>

                <div className="ap-surface-subtle rounded-md border p-3 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold ap-text-muted">AMC Contract</span>
                    {amcCoverage && (
                      <EnterpriseStatusIndicator
                        tone={amcCoverage.tone}
                        label={amcCoverage.label}
                        showIcon={false}
                      />
                    )}
                  </div>
                  <div className="text-xs font-mono font-medium ap-text tabular-nums">
                    {asset.amc_start_date || 'N/A'} &rarr; {asset.amc_end_date || 'N/A'}
                  </div>
                  {!portalScoped && (
                    <div className="text-[11px] ap-text-subtle tabular-nums">
                      Cost {formatINR(asset.amc_cost || 0)} ·{' '}
                      {asset.amc_vendor_name || 'Vendor contract'}
                    </div>
                  )}
                </div>
              </div>

              {amcRenewals.length > 0 && (
                <div className="pt-3 border-t ap-divider space-y-2">
                  <div className="text-[11px] font-semibold uppercase tracking-wider ap-text-subtle">
                    AMC Renewal History ({amcRenewals.length})
                  </div>
                  <div className="divide-y ap-divider border rounded-md ap-surface max-h-40 overflow-y-auto">
                    {amcRenewals.map((ren) => (
                      <div
                        key={ren.id}
                        className="px-3 py-2 flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-mono font-medium ap-text tabular-nums">
                            {ren.new_amc_start_date} &rarr; {ren.new_amc_end_date}
                            {ren.contract_number && (
                              <span
                                className="ml-2 text-[11px]"
                                style={{ color: 'var(--ap-primary)' }}
                              >
                                ({ren.contract_number})
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] ap-text-subtle truncate">
                            {ren.amc_vendor_name || 'AMC Vendor'} · Renewed{' '}
                            {ren.renewed_at.split('T')[0]} by {ren.renewed_by_name || 'User'}
                          </div>
                        </div>
                        <span
                          className="font-mono font-semibold shrink-0 tabular-nums"
                          style={{ color: 'var(--ap-success-text)' }}
                        >
                          {formatINR(ren.amc_cost)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </EnterpriseSurface>

          {/* Acquisition & Commercial Reference (hidden financial costs in portal mode) */}
          <EnterpriseSurface
            title="Acquisition & Commercial Reference"
            subtitle="Procurement linkage, capitalization dates, and valuation basis"
          >
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              <SpecRow
                label="Purchase Order Number"
                value={asset.purchase_order_number || '—'}
                mono
              />
              <SpecRow
                label="Vendor / Supplier"
                value={asset.vendor_name || 'Direct Procurement'}
              />
              <SpecRow label="Acquisition Date" value={asset.acquisition_date || '—'} mono />
              <SpecRow
                label="Capitalization Date"
                value={activeProfile?.capitalization_date || '—'}
                mono
              />
              <SpecRow
                label="Date Put To Use (In-Service)"
                value={activeProfile?.in_service_date || activeProfile?.capitalization_date || '—'}
                mono
              />
              <SpecRow label="Ownership Basis" value={asset.ownership_type || 'OWNED'} />
              {!portalScoped && (
                <>
                  <SpecRow
                    label="Acquisition Cost"
                    value={formatINR(valuation.acquisitionCost)}
                    mono
                  />
                  <SpecRow
                    label="Depreciable Cost"
                    value={formatINR(valuation.depreciableCost)}
                    mono
                    highlight
                  />
                </>
              )}
            </dl>
          </EnterpriseSurface>
        </div>
      )}

      {/* TAB 2: CUSTODY & MOVEMENT */}
      {activeTab === 'custody' && (
        <div className="space-y-4">
          <EnterpriseSurface
            title="Chain of Custody & Assignment History"
            subtitle="Chronological employee issue, transfer, return, and receipt acknowledgments"
            actions={
              canManageCustody && asset.status !== 'DISPOSED' ? (
                <EnterpriseButton
                  variant="primary"
                  size="sm"
                  icon={ArrowRightLeft}
                  onClick={() => onOpenCustodyModal(asset)}
                >
                  Record Custody Event
                </EnterpriseButton>
              ) : undefined
            }
          >
            {custodyEvents.length === 0 ? (
              <EnterpriseEmptyState
                title="No custody events recorded"
                description="Issue, transfer, or return transitions for this asset will appear here."
                icon={ArrowRightLeft}
              />
            ) : (
              <div className="divide-y ap-divider">
                {custodyEvents.map((evt) => {
                  const eventTone =
                    evt.event_type === 'ISSUE'
                      ? 'success'
                      : evt.event_type === 'TRANSFER'
                      ? 'info'
                      : evt.event_type === 'RETURN'
                      ? 'warning'
                      : 'neutral';
                  return (
                    <div key={evt.id} className="py-3 first:pt-0 last:pb-0 space-y-1.5">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-2 flex-wrap">
                          <EnterpriseStatusIndicator
                            tone={eventTone}
                            label={evt.event_type}
                            showIcon={false}
                          />
                          <span className="text-xs font-semibold ap-text">
                            {evt.event_type === 'ISSUE' && `Issued to ${evt.to_employee_name}`}
                            {evt.event_type === 'TRANSFER' &&
                              `Transferred from ${evt.from_employee_name} to ${evt.to_employee_name}`}
                            {evt.event_type === 'RETURN' &&
                              `Returned from ${evt.from_employee_name}`}
                            {evt.event_type === 'ACKNOWLEDGE' && 'Receipt Acknowledged'}
                          </span>
                        </div>
                        <span className="text-[11px] font-mono ap-text-subtle tabular-nums">
                          {evt.effective_at}
                        </span>
                      </div>

                      {evt.return_condition && (
                        <div className="text-xs ap-text-muted">
                          Condition on return:{' '}
                          <span className="font-semibold ap-text">{evt.return_condition}</span>
                        </div>
                      )}

                      {evt.notes && (
                        <p className="text-xs ap-text-muted italic">"{evt.notes}"</p>
                      )}

                      <div className="flex items-center justify-between gap-2 text-[11px] ap-text-subtle pt-0.5">
                        <span>Authorized by {evt.actor_name || 'System'}</span>
                        {evt.acknowledged_at ? (
                          <span
                            className="inline-flex items-center gap-1 font-semibold"
                            style={{ color: 'var(--ap-success-text)' }}
                          >
                            <CheckCircle2 className="w-3 h-3" />
                            Acknowledged
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={handleAcknowledgeCustody}
                            style={{ color: 'var(--ap-primary)' }}
                            className="font-semibold hover:underline cursor-pointer"
                          >
                            Mark Acknowledged
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </EnterpriseSurface>

          <EnterpriseSurface
            title="Physical Site & Location Movement Log"
            subtitle="Inter-site transfers and commissioning movement history"
          >
            {movements.length === 0 ? (
              <EnterpriseEmptyState
                title="No site movements logged"
                description="This asset has remained at its original commissioning site."
                icon={MapPin}
              />
            ) : (
              <div className="divide-y ap-divider text-xs">
                {movements.map((m) => (
                  <div
                    key={m.id}
                    className="py-2.5 first:pt-0 last:pb-0 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold ap-text">
                        {m.from_site_name || 'Commissioning'} &rarr; {m.to_site_name}
                      </div>
                      {m.to_location_text && (
                        <div className="text-[11px] ap-text-muted">
                          Location: {m.to_location_text}
                        </div>
                      )}
                      {m.reason && (
                        <div className="text-[11px] ap-text-subtle italic">Reason: {m.reason}</div>
                      )}
                    </div>
                    <span className="text-[11px] font-mono ap-text-subtle tabular-nums shrink-0">
                      {m.effective_at}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </EnterpriseSurface>
        </div>
      )}

      {/* TAB 3: FINANCIAL POLICY & MULTI-BOOK PROFILES */}
      {activeTab === 'financials' && !portalScoped && (
        <div className="space-y-4">
          {/* Multi-Book Switcher */}
          <EnterpriseSurface padded={false}>
            <div className="p-3.5 flex items-center justify-between gap-3 flex-wrap">
              <FinancialBookSelector
                companyId={asset.company_id}
                selectedBookId={selectedBookId}
                onChange={(id, book) => {
                  setSelectedBookId(id);
                  setSelectedBook(book);
                }}
                autoSelectPrimary
                label="Financial Book"
              />
              {allBookProfiles.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  {allBookProfiles.map((b: any) => {
                    const isSelected = Number(selectedBookId) === Number(b.financial_book_id);
                    const hasProf = Boolean(b.has_profile);
                    return (
                      <button
                        key={b.financial_book_id}
                        type="button"
                        onClick={() => {
                          setSelectedBookId(Number(b.financial_book_id));
                          setSelectedBook({
                            id: Number(b.financial_book_id),
                            company_id: asset.company_id,
                            book_code: b.book_code,
                            book_name: b.book_name,
                            book_type: b.book_type,
                            currency_code: b.currency_code,
                            financial_year_start_month: 4,
                            is_primary: b.is_primary,
                            is_active: 1,
                            created_at: '',
                            updated_at: '',
                          });
                        }}
                        className={`px-2.5 py-1 rounded text-[11px] font-mono font-semibold transition-colors cursor-pointer ${
                          isSelected ? 'ap-btn-primary' : 'ap-btn-secondary'
                        }`}
                      >
                        {b.book_code}{' '}
                        {hasProf ? `(${b.latest_profile?.book_method || 'OK'})` : '(Unconfigured)'}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </EnterpriseSurface>

          {!activeProfile ? (
            <EnterpriseEmptyState
              title={`No Financial Profile for ${
                selectedBook ? `${selectedBook.book_code} — ${selectedBook.book_name}` : 'Selected Book'
              }`}
              description="Each financial book tracks independent depreciation methods, useful life, residual values, and period closes. Create Revision 1 to enroll this asset in this book."
              icon={BookOpen}
              action={
                canManageFinance ? (
                  <EnterpriseButton
                    variant="primary"
                    size="sm"
                    icon={Plus}
                    onClick={() => openPolicyModal('create')}
                  >
                    Create Initial Profile (Revision 1)
                  </EnterpriseButton>
                ) : undefined
              }
            />
          ) : (
            <EnterpriseSurface
              title={`Active Financial Policy ${selectedBook ? `[${selectedBook.book_code}]` : ''} — Revision ${activeProfile.profile_revision || 1}`}
              subtitle={`Effective from ${activeProfile.effective_from}`}
              actions={
                canManageFinance ? (
                  <EnterpriseButton
                    variant="primary"
                    size="sm"
                    icon={Edit}
                    onClick={() => openPolicyModal('revise')}
                  >
                    Revise Policy
                  </EnterpriseButton>
                ) : undefined
              }
            >
              <div className="space-y-4">
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                  <div className="ap-surface-subtle rounded-md border p-3">
                    <div className="text-[11px] ap-text-subtle">Depreciation Method</div>
                    <div
                      className="text-lg font-bold font-mono mt-1"
                      style={{ color: 'var(--ap-primary)' }}
                    >
                      {activeProfile.book_method || 'SLM'}
                    </div>
                    <div className="text-[11px] ap-text-muted mt-0.5 tabular-nums">
                      {activeProfile.book_method === 'WDV'
                        ? `Annual rate ${(Number(activeProfile.book_wdv_rate) * 100).toFixed(0)}%`
                        : 'Straight Line Amortization'}
                    </div>
                  </div>

                  <div className="ap-surface-subtle rounded-md border p-3">
                    <div className="text-[11px] ap-text-subtle">Financial Useful Life</div>
                    <div className="text-lg font-bold font-mono ap-text mt-1 tabular-nums">
                      {activeProfile.useful_life_months} Months
                    </div>
                    <div className="text-[11px] ap-text-muted mt-0.5 tabular-nums">
                      {(Number(activeProfile.useful_life_months) / 12).toFixed(1)} years
                    </div>
                  </div>

                  <div className="ap-surface-subtle rounded-md border p-3">
                    <div className="text-[11px] ap-text-subtle">Residual Floor</div>
                    <div className="text-lg font-bold font-mono ap-text mt-1 tabular-nums">
                      {formatINR(activeProfile.residual_value)}
                    </div>
                    <div className="text-[11px] ap-text-muted mt-0.5">Fixed salvage floor</div>
                  </div>

                  <div className="ap-surface-subtle rounded-md border p-3">
                    <div className="text-[11px] ap-text-subtle">Conventions</div>
                    <div className="text-xs font-semibold font-mono ap-text mt-1.5">
                      {activeProfile.depreciation_start_convention || 'NEXT_MONTH'}
                    </div>
                    <div className="text-[11px] ap-text-muted mt-1">
                      Rounding: {activeProfile.depreciation_rounding || 'PER_PERIOD'}
                    </div>
                  </div>
                </div>

                <dl className="grid grid-cols-2 sm:grid-cols-5 gap-3 pt-3 border-t ap-divider">
                  <SpecRow
                    label="Acquisition Cost"
                    value={formatINR(valuation.acquisitionCost)}
                    mono
                  />
                  <SpecRow
                    label="Depreciable Cost"
                    value={formatINR(valuation.depreciableCost)}
                    mono
                    highlight
                  />
                  <SpecRow label="Acquisition Date" value={asset.acquisition_date || '—'} mono />
                  <SpecRow
                    label="Capitalization Date"
                    value={activeProfile.capitalization_date || '—'}
                    mono
                  />
                  <SpecRow
                    label="Date Put To Use"
                    value={
                      activeProfile.in_service_date || activeProfile.capitalization_date || '—'
                    }
                    mono
                  />
                </dl>

                <div
                  style={{
                    backgroundColor: 'var(--ap-info-soft)',
                    borderColor: 'var(--ap-info-border)',
                    color: 'var(--ap-info-text)',
                  }}
                  className="rounded-md border px-3 py-2 text-xs"
                >
                  <strong>Audit Policy Control:</strong> Profile revisions are append-only and
                  immutable. Changing method, depreciable cost, useful life, or dates appends a new
                  effective-dated revision with mandatory reason logging.
                </div>
              </div>
            </EnterpriseSurface>
          )}

          {/* Approved Financial Adjustments (when present) */}
          {adjustments.length > 0 && (
            <EnterpriseSurface
              title={`Financial Adjustments (${adjustments.length})`}
              subtitle="Capitalization additions, impairments, and revaluations affecting Net Book Value"
              padded={false}
            >
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr>
                      <EnterpriseTh>Effective Date</EnterpriseTh>
                      <EnterpriseTh>Adjustment Type</EnterpriseTh>
                      <EnterpriseTh>Status</EnterpriseTh>
                      <EnterpriseTh className="text-right">Signed Amount</EnterpriseTh>
                      <EnterpriseTh>Reason</EnterpriseTh>
                    </tr>
                  </thead>
                  <tbody className="divide-y ap-divider">
                    {adjustments.map((adj: any) => (
                      <tr key={adj.id} className="ap-table-row">
                        <EnterpriseTd className="font-mono tabular-nums whitespace-nowrap">
                          {adj.effective_date || adj.created_at?.split('T')[0] || '—'}
                        </EnterpriseTd>
                        <EnterpriseTd className="font-semibold">
                          {adj.adjustment_type}
                        </EnterpriseTd>
                        <EnterpriseTd>
                          <EnterpriseStatusIndicator
                            tone={adj.status === 'APPROVED' ? 'success' : 'warning'}
                            label={adj.status}
                            showIcon={false}
                          />
                        </EnterpriseTd>
                        <EnterpriseTd numeric className="font-semibold">
                          {formatINR(adj.signed_amount ?? adj.amount)}
                        </EnterpriseTd>
                        <EnterpriseTd className="ap-text-muted max-w-xs truncate">
                          {adj.reason || '—'}
                        </EnterpriseTd>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </EnterpriseSurface>
          )}

          {/* Immutable Policy Revision History */}
          <EnterpriseSurface
            title="Immutable Policy Revision History"
            subtitle="Complete audit trail of financial policy revisions on this asset"
          >
            {profiles.length === 0 ? (
              <p className="text-xs ap-text-muted">No financial revisions recorded yet.</p>
            ) : (
              <div className="divide-y ap-divider text-xs">
                {profiles.map((p) => (
                  <div
                    key={p.id}
                    className="py-2.5 first:pt-0 last:pb-0 flex items-start justify-between gap-4 flex-wrap"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold ap-text">
                          Revision {p.profile_revision}
                        </span>
                        <span className="font-mono text-[11px] ap-text-muted tabular-nums">
                          {p.book_method} · Depreciable {formatINR(p.depreciable_cost)} ·{' '}
                          {p.useful_life_months}m · Residual {formatINR(p.residual_value)}
                        </span>
                      </div>
                      <div className="text-[11px] ap-text-subtle font-mono tabular-nums">
                        Cap {p.capitalization_date} · Put-to-Use{' '}
                        {p.in_service_date || p.capitalization_date}
                      </div>
                      {p.change_reason && (
                        <div className="text-xs ap-text-muted">Reason: {p.change_reason}</div>
                      )}
                    </div>
                    <div className="text-[11px] font-mono ap-text-subtle tabular-nums shrink-0">
                      Effective {p.effective_from}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </EnterpriseSurface>
        </div>
      )}

      {/* TAB 4: DEPRECIATION & SCHEDULES */}
      {activeTab === 'depreciation' && !portalScoped && (
        <div className="space-y-4">
          <EnterpriseSurface padded={false}>
            <div className="p-3.5 flex items-center justify-between gap-3 flex-wrap">
              <FinancialBookSelector
                companyId={asset.company_id}
                selectedBookId={selectedBookId}
                onChange={(id, book) => {
                  setSelectedBookId(id);
                  setSelectedBook(book);
                }}
                autoSelectPrimary
                label="Schedule Book"
                compact
              />
              {!activeProfile && (
                <span className="text-xs font-medium" style={{ color: 'var(--ap-warning-text)' }}>
                  No financial profile configured for this book — create Revision 1 under Financial
                  Policy.
                </span>
              )}
            </div>
          </EnterpriseSurface>

          {/* Side-by-Side SLM vs WDV Comparison */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* SLM Comparison Surface */}
            <div
              style={
                activeProfile?.book_method === 'SLM'
                  ? { borderColor: 'var(--ap-primary)' }
                  : undefined
              }
              className="ap-surface rounded-lg border p-4 space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold ap-text">Straight Line Method (SLM)</span>
                  {activeProfile?.book_method === 'SLM' && (
                    <EnterpriseStatusIndicator
                      tone="info"
                      label="Active Book Method"
                      showIcon={false}
                    />
                  )}
                </div>
                <span className="text-[11px] font-mono ap-text-subtle tabular-nums">
                  {formatINR(slmResult?.monthlyChargeRate)}/mo
                </span>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="text-[11px] uppercase tracking-wider ap-text-subtle">
                    Accumulated
                  </div>
                  <div
                    className="text-lg font-bold font-mono tabular-nums mt-0.5"
                    style={{ color: 'var(--ap-warning-text)' }}
                  >
                    {formatINR(slmResult?.accumulatedDepreciation)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] uppercase tracking-wider ap-text-subtle">
                    Closing NBV
                  </div>
                  <div
                    className="text-lg font-bold font-mono tabular-nums mt-0.5"
                    style={{ color: 'var(--ap-success-text)' }}
                  >
                    {formatINR(slmResult?.netBookValue)}
                  </div>
                </div>
              </div>

              <div className="pt-2 border-t ap-divider flex items-center justify-between text-[11px] ap-text-muted font-mono tabular-nums">
                <span>Base: {formatINR(slmResult?.depreciableAmount)}</span>
                <span>Remaining: {slmResult?.remainingLifeMonths ?? 0} mos</span>
              </div>
            </div>

            {/* WDV Comparison Surface */}
            <div
              style={
                activeProfile?.book_method === 'WDV'
                  ? { borderColor: 'var(--ap-primary)' }
                  : undefined
              }
              className="ap-surface rounded-lg border p-4 space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold ap-text">Written Down Value (WDV)</span>
                  {activeProfile?.book_method === 'WDV' && (
                    <EnterpriseStatusIndicator
                      tone="info"
                      label="Active Book Method"
                      showIcon={false}
                    />
                  )}
                </div>
                <span className="text-[11px] font-mono ap-text-subtle tabular-nums">
                  {(Number(activeProfile?.book_wdv_rate || 0.4) * 100).toFixed(0)}% p.a.
                </span>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="text-[11px] uppercase tracking-wider ap-text-subtle">
                    Accumulated
                  </div>
                  <div
                    className="text-lg font-bold font-mono tabular-nums mt-0.5"
                    style={{ color: 'var(--ap-warning-text)' }}
                  >
                    {formatINR(wdvResult?.accumulatedDepreciation)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] uppercase tracking-wider ap-text-subtle">
                    Closing NBV
                  </div>
                  <div
                    className="text-lg font-bold font-mono tabular-nums mt-0.5"
                    style={{ color: 'var(--ap-success-text)' }}
                  >
                    {formatINR(wdvResult?.netBookValue)}
                  </div>
                </div>
              </div>

              <div className="pt-2 border-t ap-divider flex items-center justify-between text-[11px] ap-text-muted font-mono tabular-nums">
                <span>Current Mo: {formatINR(wdvResult?.monthlyChargeRate)}</span>
                <span>Floor: {formatINR(wdvResult?.residualValue)}</span>
              </div>
            </div>
          </div>

          {/* FY Amortization Schedule + Monthly Breakdown */}
          <EnterpriseSurface
            title={`Amortization Schedule (${activeProfile?.book_method || 'SLM'})`}
            subtitle="Reconciled against book summary totals within ±₹1.00"
            actions={
              <EnterpriseButton
                variant="secondary"
                size="sm"
                icon={Download}
                onClick={handleExportScheduleCsv}
              >
                Export CSV Schedule
              </EnterpriseButton>
            }
          >
            <div className="space-y-4">
              <EnterpriseTableContainer>
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr>
                      <EnterpriseTh>Financial Year</EnterpriseTh>
                      <EnterpriseTh>Period Start</EnterpriseTh>
                      <EnterpriseTh>Period End</EnterpriseTh>
                      <EnterpriseTh className="text-right">Opening NBV</EnterpriseTh>
                      <EnterpriseTh className="text-right">FY Charge</EnterpriseTh>
                      <EnterpriseTh className="text-right">Acc. Depreciation</EnterpriseTh>
                      <EnterpriseTh className="text-right">Closing NBV</EnterpriseTh>
                    </tr>
                  </thead>
                  <tbody className="divide-y ap-divider">
                    {(activeCalc?.fySchedule || []).map((fy) => (
                      <tr key={fy.fiscalYear} className="ap-table-row">
                        <EnterpriseTd
                          className="font-mono font-semibold"
                          style={{ color: 'var(--ap-primary)' }}
                        >
                          {fy.fiscalYear}
                        </EnterpriseTd>
                        <EnterpriseTd className="font-mono ap-text-muted tabular-nums">
                          {fy.periodStart}
                        </EnterpriseTd>
                        <EnterpriseTd className="font-mono ap-text-muted tabular-nums">
                          {fy.periodEnd}
                        </EnterpriseTd>
                        <EnterpriseTd numeric>{formatINR(fy.openingNbv)}</EnterpriseTd>
                        <EnterpriseTd
                          numeric
                          className="font-semibold"
                          style={{ color: 'var(--ap-warning-text)' }}
                        >
                          {formatINR(fy.charge)}
                        </EnterpriseTd>
                        <EnterpriseTd numeric className="ap-text-muted">
                          {formatINR(fy.accumulatedDepreciation)}
                        </EnterpriseTd>
                        <EnterpriseTd
                          numeric
                          className="font-semibold"
                          style={{ color: 'var(--ap-success-text)' }}
                        >
                          {formatINR(fy.closingNbv)}
                        </EnterpriseTd>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </EnterpriseTableContainer>

              <details className="text-xs">
                <summary
                  style={{ color: 'var(--ap-primary)' }}
                  className="font-semibold cursor-pointer hover:underline mb-2.5 select-none"
                >
                  View month-by-month breakdown ({activeCalc?.monthlySchedule?.length || 0} periods)
                </summary>
                <div className="max-h-80 overflow-y-auto border ap-divider rounded-lg ap-surface">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="sticky top-0 z-10">
                      <tr>
                        <EnterpriseTh>#</EnterpriseTh>
                        <EnterpriseTh>Period</EnterpriseTh>
                        <EnterpriseTh className="text-right">Opening NBV</EnterpriseTh>
                        <EnterpriseTh className="text-right">Charge</EnterpriseTh>
                        <EnterpriseTh className="text-right">Acc. Deprec</EnterpriseTh>
                        <EnterpriseTh className="text-right">Closing NBV</EnterpriseTh>
                      </tr>
                    </thead>
                    <tbody className="divide-y ap-divider">
                      {(activeCalc?.monthlySchedule || []).map((p) => (
                        <tr key={p.periodIndex} className="ap-table-row">
                          <EnterpriseTd className="font-mono ap-text-subtle tabular-nums">
                            {p.periodIndex}
                          </EnterpriseTd>
                          <EnterpriseTd className="font-mono font-medium tabular-nums">
                            {p.periodLabel}
                          </EnterpriseTd>
                          <EnterpriseTd numeric>{formatINR(p.openingNbv)}</EnterpriseTd>
                          <EnterpriseTd numeric style={{ color: 'var(--ap-warning-text)' }}>
                            {formatINR(p.charge)}
                          </EnterpriseTd>
                          <EnterpriseTd numeric className="ap-text-muted">
                            {formatINR(p.accumulatedDepreciation)}
                          </EnterpriseTd>
                          <EnterpriseTd
                            numeric
                            className="font-semibold"
                            style={{ color: 'var(--ap-success-text)' }}
                          >
                            {formatINR(p.closingNbv)}
                          </EnterpriseTd>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            </div>
          </EnterpriseSurface>
        </div>
      )}

      {/* TAB 5: DOCUMENTS */}
      {activeTab === 'documents' && !portalScoped && (
        <EnterpriseSurface
          title="Associated Asset Documents & Contracts"
          subtitle="Tamper-evident local attachment storage with SHA-256 verification"
          actions={
            canModifyAsset ? (
              <EnterpriseButton
                variant="primary"
                size="sm"
                icon={Upload}
                onClick={() => setIsDocModalOpen(true)}
              >
                Upload Document
              </EnterpriseButton>
            ) : undefined
          }
        >
          {documents.length === 0 ? (
            <EnterpriseEmptyState
              title="No documents attached"
              description="Upload invoices, purchase orders, warranty certificates, AMC contracts, or signed handover forms."
              icon={FileText}
              action={
                canModifyAsset ? (
                  <EnterpriseButton
                    variant="secondary"
                    size="sm"
                    icon={Upload}
                    onClick={() => setIsDocModalOpen(true)}
                  >
                    Upload First Document
                  </EnterpriseButton>
                ) : undefined
              }
            />
          ) : (
            <div className="divide-y ap-divider text-xs">
              {documents.map((doc) => (
                <div
                  key={doc.id}
                  className="py-3 first:pt-0 last:pb-0 flex items-center justify-between gap-4 flex-wrap"
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <div
                      style={{
                        backgroundColor: 'var(--ap-primary-soft)',
                        color: 'var(--ap-primary)',
                      }}
                      className="w-8 h-8 rounded-md flex items-center justify-center shrink-0 mt-0.5"
                    >
                      <FileText className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="font-semibold ap-text truncate">{doc.original_filename}</div>
                      <div className="text-[11px] ap-text-muted flex items-center gap-1.5 flex-wrap mt-0.5 tabular-nums">
                        <span
                          className="font-mono font-semibold"
                          style={{ color: 'var(--ap-primary)' }}
                        >
                          {doc.document_category}
                        </span>
                        <span>·</span>
                        <span>{(doc.file_size_bytes / 1024).toFixed(0)} KB</span>
                        <span>·</span>
                        <span>Uploaded by {doc.uploaded_by_name || 'User'}</span>
                      </div>
                      <div className="text-[10px] ap-text-subtle font-mono mt-0.5 truncate max-w-md">
                        SHA-256: {doc.sha256_hash}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <EnterpriseButton
                      variant="secondary"
                      size="sm"
                      icon={Download}
                      onClick={() =>
                        downloadAuthenticatedFile(
                          `/api/documents/${doc.id}/download`,
                          doc.original_filename || `document_${doc.id}`
                        ).catch((err) => appToast.error(err?.message || 'Document download failed'))
                      }
                    >
                      Download
                    </EnterpriseButton>

                    {currentUser?.role_code === 'Administrator' && (
                      <button
                        type="button"
                        onClick={() => handleDeleteDocument(doc.id)}
                        className="p-1.5 rounded ap-btn-ghost hover:text-[var(--ap-danger-text)] cursor-pointer"
                        title="Delete Document (Administrator Only)"
                        aria-label={`Delete ${doc.original_filename}`}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </EnterpriseSurface>
      )}

      {/* TAB 6: PHYSICAL VERIFICATION */}
      {activeTab === 'verification' && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="ap-surface rounded-lg border p-3.5">
              <div className="text-[11px] font-medium uppercase tracking-wider ap-text-subtle">
                Verification Status
              </div>
              <div className="mt-1.5">
                <EnterpriseStatusIndicator
                  tone={verificationMeta.tone}
                  label={verificationMeta.label}
                />
              </div>
            </div>

            <div className="ap-surface rounded-lg border p-3.5">
              <div className="text-[11px] font-medium uppercase tracking-wider ap-text-subtle">
                Last Inspected
              </div>
              <div className="text-sm font-bold font-mono ap-text mt-1 tabular-nums">
                {asset.last_verified_at ? asset.last_verified_at.split('T')[0] : 'Pending Audit'}
              </div>
            </div>

            <div className="ap-surface rounded-lg border p-3.5">
              <div className="text-[11px] font-medium uppercase tracking-wider ap-text-subtle">
                Verified Condition
              </div>
              <div className="text-sm font-bold ap-text mt-1">
                {asset.last_verified_condition || asset.condition_code || 'Standard'}
              </div>
            </div>

            <div className="ap-surface rounded-lg border p-3.5">
              <div className="text-[11px] font-medium uppercase tracking-wider ap-text-subtle">
                Open Discrepancies
              </div>
              <div
                className="text-lg font-bold font-mono mt-0.5 tabular-nums"
                style={{
                  color: openDiscrepancyCount > 0 ? 'var(--ap-danger-text)' : 'var(--ap-text)',
                }}
              >
                {openDiscrepancyCount}
              </div>
            </div>
          </div>

          <EnterpriseSurface
            title={`Physical Verification History (${verifications.length})`}
            subtitle="Field inspections, QR scans, and reconciliation outcomes"
            padded={verifications.length === 0}
          >
            {verifications.length === 0 ? (
              <EnterpriseEmptyState
                title="No verification scans logged"
                description="Physical verification scans and cycle count results for this asset will appear here."
                icon={ClipboardCheck}
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr>
                      <EnterpriseTh>Date & Time</EnterpriseTh>
                      <EnterpriseTh>Type</EnterpriseTh>
                      <EnterpriseTh>Verified By</EnterpriseTh>
                      <EnterpriseTh>Ground Location</EnterpriseTh>
                      <EnterpriseTh>Condition</EnterpriseTh>
                      <EnterpriseTh className="text-center">Outcome</EnterpriseTh>
                      <EnterpriseTh>Remarks</EnterpriseTh>
                    </tr>
                  </thead>
                  <tbody className="divide-y ap-divider">
                    {verifications.map((v: any) => (
                      <tr key={v.id} className="ap-table-row">
                        <EnterpriseTd className="font-mono tabular-nums whitespace-nowrap">
                          {v.verified_at.split('T')[0]} {v.verified_at.split('T')[1]?.slice(0, 5)}
                        </EnterpriseTd>
                        <EnterpriseTd className="font-semibold whitespace-nowrap">
                          {v.verification_type}
                        </EnterpriseTd>
                        <EnterpriseTd className="whitespace-nowrap">{v.verifier_name}</EnterpriseTd>
                        <EnterpriseTd className="ap-text-muted whitespace-nowrap">
                          {v.location_name || 'Standard Facility'}
                        </EnterpriseTd>
                        <EnterpriseTd className="whitespace-nowrap font-mono text-[11px]">
                          {v.condition_verified}
                        </EnterpriseTd>
                        <EnterpriseTd className="text-center whitespace-nowrap">
                          <EnterpriseStatusIndicator
                            tone={v.outcome === 'MATCHED' ? 'success' : 'danger'}
                            label={v.outcome}
                            showIcon={false}
                          />
                        </EnterpriseTd>
                        <EnterpriseTd className="ap-text-muted max-w-xs truncate">
                          {v.remarks || '—'}
                        </EnterpriseTd>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </EnterpriseSurface>
        </div>
      )}

      {/* TAB 7: AUDIT TRAIL */}
      {activeTab === 'audit' && !portalScoped && (
        <EnterpriseSurface
          title="Immutable Asset Audit Trail"
          subtitle="Tamper-evident governance log of lifecycle, custody, and financial changes"
        >
          {auditLogs.length === 0 ? (
            <EnterpriseEmptyState
              title="No audit events recorded"
              description="All lifecycle mutations and financial revisions are automatically logged here."
              icon={FileClock}
            />
          ) : (
            <div className="divide-y ap-divider text-xs">
              {auditLogs.map((log) => (
                <div key={log.id} className="py-2.5 first:pt-0 last:pb-0">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span
                        className="font-mono font-semibold"
                        style={{ color: 'var(--ap-primary)' }}
                      >
                        {log.event_type}
                      </span>
                      <span className="ap-text-subtle">by</span>
                      <span className="font-medium ap-text">{log.actor_name || 'System User'}</span>
                    </div>
                    <span className="text-[11px] font-mono ap-text-subtle tabular-nums">
                      {log.occurred_at}
                    </span>
                  </div>
                  {log.reason && <p className="text-xs ap-text-muted mt-1 italic">"{log.reason}"</p>}
                </div>
              ))}
            </div>
          )}
        </EnterpriseSurface>
      )}

      {/* DIALOG 1: UPDATE / CREATE FINANCIAL POLICY */}
      <EnterpriseDialog
        open={isPolicyModalOpen}
        onClose={() => setIsPolicyModalOpen(false)}
        title={
          policyModalMode === 'create'
            ? `Create Initial Financial Profile${selectedBook ? ` (${selectedBook.book_code})` : ''}`
            : `Revise Financial Policy${selectedBook ? ` (${selectedBook.book_code})` : ''}`
        }
        description={
          policyModalMode === 'create'
            ? 'Creates Revision 1 for the selected financial book so this asset participates in multi-book depreciation and period closes.'
            : `Appends immutable Revision ${(activeProfile?.profile_revision || 1) + 1} with audit reason logging.`
        }
        size="md"
        footer={
          <>
            <EnterpriseButton
              variant="secondary"
              size="sm"
              onClick={() => setIsPolicyModalOpen(false)}
            >
              Cancel
            </EnterpriseButton>
            <EnterpriseButton
              variant="primary"
              size="sm"
              type="submit"
              form="asset360-policy-form"
              loading={policySubmitting}
            >
              {policySubmitting ? 'Saving Revision...' : 'Save & Enforce Policy'}
            </EnterpriseButton>
          </>
        }
      >
        <form id="asset360-policy-form" onSubmit={handleUpdatePolicy} className="space-y-4">
          {policyError && (
            <div
              role="alert"
              style={{
                backgroundColor: 'var(--ap-danger-soft)',
                borderColor: 'var(--ap-danger-border)',
                color: 'var(--ap-danger-text)',
              }}
              className="p-2.5 border rounded-md text-xs font-medium"
            >
              {policyError}
            </div>
          )}

          <EnterpriseField label="Book Depreciation Method" required>
            <div className="grid grid-cols-2 gap-2.5">
              {(['SLM', 'WDV'] as const).map((method) => {
                const isSelected = newMethod === method;
                return (
                  <button
                    key={method}
                    type="button"
                    onClick={() => setNewMethod(method)}
                    className={`h-9 px-3 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                      isSelected ? 'ap-btn-primary' : 'ap-btn-secondary'
                    }`}
                  >
                    {method === 'SLM' ? 'SLM (Straight Line)' : 'WDV (Written Down)'}
                  </button>
                );
              })}
            </div>
          </EnterpriseField>

          {newMethod === 'WDV' && (
            <EnterpriseField label="Annual WDV Rate (e.g. 0.40 for 40%)" required>
              <EnterpriseInput
                type="number"
                step="0.01"
                min="0.01"
                max="0.99"
                value={newWdvRate}
                onChange={(e) => setNewWdvRate(e.target.value)}
                className="font-mono tabular-nums"
                required
              />
            </EnterpriseField>
          )}

          <div className="grid grid-cols-2 gap-3">
            <EnterpriseField label="Depreciable Cost" required>
              <CurrencyInput
                currencyCode={asset.currency_code || 'INR'}
                step="0.01"
                min="0"
                value={newDepreciableCost}
                onChange={(e) => setNewDepreciableCost(e.target.value)}
                inputClassName="font-semibold"
                required
              />
            </EnterpriseField>
            <EnterpriseField label="Residual Floor" required>
              <CurrencyInput
                currencyCode={asset.currency_code || 'INR'}
                step="0.01"
                min="0"
                value={newResidual}
                onChange={(e) => setNewResidual(e.target.value)}
                required
              />
            </EnterpriseField>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <EnterpriseField label="Useful Life (Mo)" required>
              <EnterpriseInput
                type="number"
                min="1"
                max="600"
                value={newUsefulLife}
                onChange={(e) => setNewUsefulLife(Number(e.target.value))}
                className="font-mono tabular-nums"
                required
              />
            </EnterpriseField>
            <EnterpriseField label="Capitalization Date" required>
              <EnterpriseInput
                type="date"
                value={newCapitalizationDate}
                onChange={(e) => setNewCapitalizationDate(e.target.value)}
                className="font-mono tabular-nums"
                required
              />
            </EnterpriseField>
            <EnterpriseField label="Date Put To Use" required>
              <EnterpriseInput
                type="date"
                value={newInServiceDate}
                onChange={(e) => setNewInServiceDate(e.target.value)}
                className="font-mono tabular-nums"
                required
              />
            </EnterpriseField>
          </div>

          <EnterpriseField
            label="Change Justification / Audit Reason"
            required
            hint="Mandatory per audit policy control (FR-E-009)."
          >
            <EnterpriseTextarea
              rows={3}
              value={policyChangeReason}
              onChange={(e) => setPolicyChangeReason(e.target.value)}
              placeholder="e.g. Revised statutory useful life schedule or Finance committee realignment"
              required
            />
          </EnterpriseField>
        </form>
      </EnterpriseDialog>

      {/* DIALOG 2: DOCUMENT UPLOAD */}
      <EnterpriseDialog
        open={isDocModalOpen}
        onClose={() => setIsDocModalOpen(false)}
        title="Upload Asset Document"
        description="Files are stored securely with an immutable SHA-256 checksum (max 15 MB)."
        size="sm"
        footer={
          <>
            <EnterpriseButton
              variant="secondary"
              size="sm"
              onClick={() => setIsDocModalOpen(false)}
            >
              Cancel
            </EnterpriseButton>
            <EnterpriseButton
              variant="primary"
              size="sm"
              type="submit"
              form="asset360-doc-form"
              loading={docUploading}
            >
              {docUploading ? 'Uploading...' : 'Upload & Verify'}
            </EnterpriseButton>
          </>
        }
      >
        <form id="asset360-doc-form" onSubmit={handleUploadDocument} className="space-y-4">
          <EnterpriseField label="Document Category" required>
            <EnterpriseSelect value={docCategory} onChange={(e) => setDocCategory(e.target.value)}>
              <option value="INVOICE">Tax Invoice</option>
              <option value="PURCHASE_ORDER">Purchase Order (PO)</option>
              <option value="WARRANTY_CERTIFICATE">Warranty Certificate</option>
              <option value="AMC_CONTRACT">AMC Contract</option>
              <option value="HANDOVER_FORM">Handover / Custody Form</option>
              <option value="ASSET_PHOTO">Asset Photograph</option>
              <option value="OTHER">Other Documentation</option>
            </EnterpriseSelect>
          </EnterpriseField>

          <EnterpriseField
            label="File Attachment"
            required
            hint="Accepted formats: PDF, DOCX, XLSX, JPG, PNG (max 15 MB)."
          >
            <input
              type="file"
              accept=".pdf,.docx,.xlsx,.jpg,.jpeg,.png"
              onChange={(e) => setDocFile(e.target.files ? e.target.files[0] : null)}
              className="ap-input w-full px-2.5 py-1.5 rounded-md text-xs file:mr-2 file:py-1 file:px-2 file:rounded file:border-0 file:text-xs file:font-semibold file:cursor-pointer"
              required
            />
          </EnterpriseField>

          <EnterpriseField label="Notes / Remarks">
            <EnterpriseInput
              type="text"
              value={docNotes}
              onChange={(e) => setDocNotes(e.target.value)}
              placeholder="e.g. Original signed invoice with GST verification"
            />
          </EnterpriseField>
        </form>
      </EnterpriseDialog>
    </div>
  );
};
