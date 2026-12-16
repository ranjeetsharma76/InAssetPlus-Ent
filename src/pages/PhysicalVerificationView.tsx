import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  User,
  Asset,
  Site,
  AssetCategory,
  VerificationCampaign,
  VerificationCampaignAsset,
  VerificationDiscrepancy,
  VerificationPolicy,
} from '../types/inasset.ts';
import {
  QrCode,
  CheckCircle2,
  AlertTriangle,
  PlusCircle,
  Search,
  Download,
  Layers,
  ShieldAlert,
  Camera,
  Check,
  X,
  RefreshCw,
  Clock,
  ClipboardList,
} from 'lucide-react';
import { fetchJson, fetchAllPages } from '../lib/api.ts';
import { exportToCsv } from '../lib/exportService.ts';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../components/grid/InAssetDataGrid.tsx';
import { appConfirm } from '../components/ui/FeedbackProvider.tsx';
import { VerificationGovernancePanel } from '../components/verification/VerificationGovernancePanel.tsx';
import { VerificationAnalyticsCharts } from '../components/verification/VerificationAnalyticsCharts.tsx';
import { StatutoryRuleTrigger } from '../components/help/StatutoryRuleTrigger.tsx';
import { isCategoryAllowedInDomain } from '../../shared/assetDomainPolicy.ts';

type VerificationSubTab = 'campaigns' | 'scanner' | 'discrepancies' | 'policies' | 'governance';

interface PhysicalVerificationViewProps {
  currentUser: User | null;
  assets: Asset[];
  selectedCompanyId?: number | null;
  domain?: 'ITAM' | 'EAM' | 'ALL';
  asOfDate: string;
  onSelectAsset: (assetId: number) => void;
  onRefreshAssets?: () => void;
}

export const PhysicalVerificationView: React.FC<PhysicalVerificationViewProps> = ({
  currentUser,
  assets,
  selectedCompanyId,
  domain = 'ALL',
  asOfDate,
  onSelectAsset,
  onRefreshAssets,
}) => {
  const [activeSubTab, setActiveSubTab] = useState<VerificationSubTab>('campaigns');
  const [campaigns, setCampaigns] = useState<VerificationCampaign[]>([]);
  const [selectedCampaign, setSelectedCampaign] = useState<VerificationCampaign | null>(null);
  const [campaignAssets, setCampaignAssets] = useState<VerificationCampaignAsset[]>([]);
  const [discrepancies, setDiscrepancies] = useState<VerificationDiscrepancy[]>([]);
  const [policies, setPolicies] = useState<VerificationPolicy[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successToast, setSuccessToast] = useState<string | null>(null);

  // New Campaign Modal
  const [isNewCampaignOpen, setIsNewCampaignOpen] = useState(false);
  const [campaignTitle, setCampaignTitle] = useState('');
  const [campaignDesc, setCampaignDesc] = useState('');
  const [campaignStartDate, setCampaignStartDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [campaignDueDate, setCampaignDueDate] = useState(() => {
    const d = new Date();
    d.setMonth(d.getMonth() + 2);
    return d.toISOString().split('T')[0];
  });
  const [campaignSiteId, setCampaignSiteId] = useState<string>('');
  const [campaignScopeMode, setCampaignScopeMode] = useState<'ALL_SITES' | 'SINGLE_SITE' | 'MULTI_SITE'>('ALL_SITES');
  const [campaignMultiSiteIds, setCampaignMultiSiteIds] = useState<number[]>([]);
  const [campaignCatId, setCampaignCatId] = useState<string>('');
  const [campaignDomain, setCampaignDomain] = useState<'ALL' | 'ITAM' | 'EAM'>(domain);
  const [campaignPolicyId, setCampaignPolicyId] = useState<string>('');
  const [sites, setSites] = useState<Site[]>([]);
  const [categories, setCategories] = useState<AssetCategory[]>([]);

  // Scanner State
  const [searchQuery, setSearchQuery] = useState('');
  const [scannedAsset, setScannedAsset] = useState<Asset | null>(null);
  const [scannerLocationMatch, setScannerLocationMatch] = useState(true);
  const [scannerCustodianMatch, setScannerCustodianMatch] = useState(true);
  const [scannerCondition, setScannerCondition] = useState('GOOD');
  const [scannerRemarks, setScannerRemarks] = useState('');
  const [scannerSubmitting, setScannerSubmitting] = useState(false);
  const [rapidScanMode, setRapidScanMode] = useState(false);
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [rapidSessionCount, setRapidSessionCount] = useState(0);
  const scannerInputRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  // Discrepancy Resolution Modal
  const [selectedDiscrepancy, setSelectedDiscrepancy] = useState<VerificationDiscrepancy | null>(null);
  const [resolutionType, setResolutionType] = useState('RECONCILED_RECORD_UPDATED');
  const [resolutionNotes, setResolutionNotes] = useState('');

  // New Policy Modal
  const [isNewPolicyOpen, setIsNewPolicyOpen] = useState(false);
  const [policyName, setPolicyName] = useState('');
  const [frequencyCode, setFrequencyCode] = useState<'MONTHLY' | 'QUARTERLY' | 'HALF_YEARLY' | 'ANNUALLY'>('QUARTERLY');
  const [gracePeriodDays, setGracePeriodDays] = useState('15');

  const showToast = (msg: string) => {
    setSuccessToast(msg);
    setTimeout(() => setSuccessToast(null), 4000);
  };

  const loadData = async () => {
    try {
      setLoading(true);
      setError(null);
      const baseParams = new URLSearchParams();
      if (selectedCompanyId) baseParams.set('company_id', String(selectedCompanyId));
      const companyQs = baseParams.toString() ? `?${baseParams.toString()}` : '';

      const domainParams = new URLSearchParams(baseParams);
      if (domain === 'ITAM' || domain === 'EAM') domainParams.set('asset_domain', domain);
      const domainQs = domainParams.toString() ? `?${domainParams.toString()}` : '';

      const [campsRes, discRes, polsRes, sitesRes, catsRes] = await Promise.all([
        fetchJson<VerificationCampaign[]>(`/api/verification/campaigns${domainQs}`),
        fetchAllPages<VerificationDiscrepancy>(`/api/verification/discrepancies${domainQs}`),
        fetchJson<VerificationPolicy[]>(`/api/verification/policies${domainQs}`),
        fetchJson<Site[]>(`/api/master/sites${companyQs}`).catch(() => []),
        fetchJson<AssetCategory[]>('/api/master/categories').catch(() => []),
      ]);
      const nextCampaigns = campsRes || [];
      setCampaigns(nextCampaigns);
      setDiscrepancies(discRes || []);
      setPolicies(polsRes || []);
      setSites((sitesRes || []).filter((s) => s.is_active !== 0));
      setCategories((catsRes || []).filter((c) => c.is_active !== 0));
      setSelectedCampaign((prev) => {
        if (nextCampaigns.length === 0) return null;
        if (prev) {
          const refreshed = nextCampaigns.find((c) => c.id === prev.id);
          if (refreshed) return refreshed;
        }
        return nextCampaigns[0];
      });
    } catch (err: any) {
      console.error('Failed to load verification data:', err);
      setError(err.message || 'Could not load physical verification data');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [selectedCompanyId, domain]);

  // Load campaign assets when campaign changes
  useEffect(() => {
    if (selectedCampaign) {
      const qs = domain === 'ITAM' || domain === 'EAM' ? `?asset_domain=${domain}` : '';
      fetchJson<VerificationCampaignAsset[]>(`/api/verification/campaigns/${selectedCampaign.id}/assets${qs}`)
        .then((res) => setCampaignAssets(res || []))
        .catch(console.error);
    } else {
      setCampaignAssets([]);
    }
  }, [selectedCampaign, domain]);

  useEffect(() => {
    setCampaignDomain(domain);
  }, [domain]);

  const effectiveTargetCompanyId = selectedCompanyId || currentUser?.company_id || 1;
  const domainScopedAssets = useMemo(
    () => (domain === 'ALL' ? assets : assets.filter((a) => (a.asset_domain || 'ITAM') === domain)),
    [assets, domain]
  );
  const companySites = useMemo(
    () => sites.filter((s) => Number(s.company_id) === Number(effectiveTargetCompanyId)),
    [sites, effectiveTargetCompanyId]
  );

  const previewScopedAssets = useMemo(() => {
    return domainScopedAssets.filter((a) => {
      if (a.status === 'DISPOSED') return false;
      if (Number(a.company_id) !== Number(effectiveTargetCompanyId)) return false;
      if (campaignScopeMode === 'SINGLE_SITE') {
        if (!campaignSiteId || Number(a.site_id) !== Number(campaignSiteId)) return false;
      } else if (campaignScopeMode === 'MULTI_SITE') {
        if (campaignMultiSiteIds.length === 0 || !campaignMultiSiteIds.includes(Number(a.site_id))) return false;
      }
      if (campaignCatId && Number(a.category_id) !== Number(campaignCatId)) return false;
      if (campaignDomain !== 'ALL' && (a.asset_domain || 'ITAM') !== campaignDomain) return false;
      return true;
    });
  }, [domainScopedAssets, effectiveTargetCompanyId, campaignScopeMode, campaignSiteId, campaignMultiSiteIds, campaignCatId, campaignDomain]);

  // Create Campaign
  const handleCreateCampaign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!campaignTitle.trim()) return;
    if (campaignScopeMode === 'SINGLE_SITE' && !campaignSiteId) {
      setError('Please choose which site this verification campaign should cover.');
      return;
    }
    if (campaignScopeMode === 'MULTI_SITE' && campaignMultiSiteIds.length === 0) {
      setError('Please select at least one site for a multi-site verification campaign.');
      return;
    }

    try {
      setLoading(true);
      const res = await fetchJson<any>('/api/verification/campaigns', {
        method: 'POST',
        body: JSON.stringify({
          title: campaignTitle.trim(),
          description: campaignDesc.trim(),
          start_date: campaignStartDate,
          due_date: campaignDueDate,
          scope_mode: campaignScopeMode,
          site_id: campaignScopeMode === 'SINGLE_SITE' && campaignSiteId ? Number(campaignSiteId) : null,
          site_ids: campaignScopeMode === 'MULTI_SITE' ? campaignMultiSiteIds : undefined,
          category_id: campaignCatId ? Number(campaignCatId) : null,
          asset_domain: campaignDomain,
          policy_id: campaignPolicyId ? Number(campaignPolicyId) : null,
          company_id: effectiveTargetCompanyId,
        }),
      });
      showToast(`Verification Campaign ${res.campaignNumber} launched with ${res.totalAssets} assets!`);
      setIsNewCampaignOpen(false);
      setCampaignTitle('');
      setCampaignDesc('');
      setCampaignScopeMode('ALL_SITES');
      setCampaignSiteId('');
      setCampaignMultiSiteIds([]);
      setCampaignCatId('');
      setCampaignPolicyId('');
      await loadData();
    } catch (err: any) {
      setError(err.message || 'Failed to create campaign');
    } finally {
      setLoading(false);
    }
  };

  // Toggle Campaign Status
  const handleUpdateCampaignStatus = async (camp: VerificationCampaign, newStatus: string) => {
    if (newStatus === 'COMPLETED') {
      const pendingCount = Math.max(0, (camp.total_assets || 0) - (camp.verified_count || 0));
      const confirmed = await appConfirm({
        title: `Close Campaign ${camp.campaign_number}?`,
        message:
          pendingCount > 0 || (camp.discrepancies_count || 0) > 0
            ? `This campaign still has ${pendingCount} unverified asset(s) and ${camp.discrepancies_count || 0} discrepancy item(s). Closing will finalize the campaign snapshot as completed.`
            : `All ${camp.total_assets} scoped assets are verified. Confirm closing this verification campaign?`,
        confirmLabel: 'Reconcile & Close',
        variant: pendingCount > 0 ? 'danger' : 'primary',
      });
      if (!confirmed) return;
    }

    try {
      await fetchJson(`/api/verification/campaigns/${camp.id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: newStatus }),
      });
      showToast(`Campaign status updated to ${newStatus}`);
      await loadData();
    } catch (err: any) {
      setError(err.message || 'Status transition failed');
    }
  };

  // Scanner Search
  const handleSearchAsset = (query: string) => {
    setSearchQuery(query);
    const q = query.trim().toLowerCase();
    if (!q) {
      setScannedAsset(null);
      return;
    }
    const found = domainScopedAssets.find(
      (a) =>
        a.asset_number.toLowerCase() === q ||
        (a.asset_tag && a.asset_tag.toLowerCase() === q) ||
        (a.serial_number && a.serial_number.toLowerCase() === q) ||
        a.name.toLowerCase().includes(q)
    );
    if (found) {
      setScannedAsset(found);
      setScannerCondition(found.condition_code || 'GOOD');
      setScannerLocationMatch(true);
      setScannerCustodianMatch(true);
      setScannerRemarks('');
    }
  };

  // Continuous Camera BarcodeDetector Scan Effect
  useEffect(() => {
    if (!cameraActive || activeSubTab !== 'scanner') return;
    let stream: MediaStream | null = null;
    let timerId: number | null = null;
    let stopped = false;

    const startCamera = async () => {
      try {
        setCameraError(null);
        const BarcodeDetectorCtor = (window as any).BarcodeDetector;
        if (!navigator.mediaDevices?.getUserMedia) {
          setCameraError('Camera access is unavailable in this browser context. Use handheld scanner or manual lookup.');
          setCameraActive(false);
          return;
        }
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        if (stopped) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => undefined);
        }
        if (!BarcodeDetectorCtor) {
          setCameraError('Live video active, but native BarcodeDetector API is unsupported on this browser — use USB/Bluetooth barcode gun in Rapid Scan mode.');
          return;
        }
        const detector = new BarcodeDetectorCtor({ formats: ['qr_code', 'code_128', 'code_39', 'ean_13'] });
        const tick = async () => {
          if (stopped || !videoRef.current || videoRef.current.readyState < 2) return;
          try {
            const codes = await detector.detect(videoRef.current);
            if (codes && codes.length > 0 && codes[0]?.rawValue) {
              handleSearchAsset(String(codes[0].rawValue));
            }
          } catch {
            // ignore transient frame errors
          }
          if (!stopped) timerId = window.setTimeout(tick, 450);
        };
        timerId = window.setTimeout(tick, 450);
      } catch (err: any) {
        setCameraError(err?.message || 'Camera permission denied or unavailable.');
        setCameraActive(false);
      }
    };

    startCamera();
    return () => {
      stopped = true;
      if (timerId !== null) window.clearTimeout(timerId);
      if (stream) stream.getTracks().forEach((t) => t.stop());
    };
  }, [cameraActive, activeSubTab]);

  // Quick One-Click Rapid Scan Submit
  const handleQuickRapidVerify = async (assetToVerify: Asset) => {
    try {
      setScannerSubmitting(true);
      const res = await fetchJson<any>('/api/verification/execute', {
        method: 'POST',
        body: JSON.stringify({
          asset_id: assetToVerify.id,
          campaign_id: selectedCampaign?.id || null,
          verification_type: 'BARCODE_SCAN',
          location_id: assetToVerify.site_id,
          location_matches: true,
          custodian_matches: true,
          condition_verified: assetToVerify.condition_code || 'GOOD',
          is_damaged: false,
          remarks: 'Verified via Rapid Continuous Barcode Scan Mode',
        }),
      });
      setRapidSessionCount((c) => c + 1);
      showToast(
        res.outcome === 'MATCHED'
          ? `Rapid Scan Verified: ${assetToVerify.asset_number} (${assetToVerify.name})`
          : `Discrepancy logged for ${assetToVerify.asset_number}`
      );
      setScannedAsset(null);
      setSearchQuery('');
      scannerInputRef.current?.focus();
      if (onRefreshAssets) onRefreshAssets();
      await loadData();
    } catch (err: any) {
      setError(err.message || 'Rapid verification failed');
    } finally {
      setScannerSubmitting(false);
    }
  };

  // Submit Physical Verification Scan
  const handleSubmitVerification = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!scannedAsset) return;

    try {
      setScannerSubmitting(true);
      const res = await fetchJson<any>('/api/verification/execute', {
        method: 'POST',
        body: JSON.stringify({
          asset_id: scannedAsset.id,
          campaign_id: selectedCampaign?.id || null,
          verification_type: 'QR_SCAN',
          location_id: scannedAsset.site_id,
          location_matches: scannerLocationMatch,
          custodian_matches: scannerCustodianMatch,
          condition_verified: scannerCondition,
          is_damaged: scannerCondition === 'DAMAGED' || scannerCondition === 'POOR',
          remarks: scannerRemarks.trim(),
        }),
      });

      if (res.outcome === 'MATCHED') {
        showToast(`Asset ${scannedAsset.asset_number} physically verified & matched successfully!`);
      } else {
        showToast(`Discrepancy logged for ${scannedAsset.asset_number}. Ticket generated.`);
      }

      setScannedAsset(null);
      setSearchQuery('');
      if (onRefreshAssets) onRefreshAssets();
      await loadData();
    } catch (err: any) {
      setError(err.message || 'Verification execution failed');
    } finally {
      setScannerSubmitting(false);
    }
  };

  // Resolve Discrepancy
  const handleResolveDiscrepancy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDiscrepancy) return;

    try {
      await fetchJson(`/api/verification/discrepancies/${selectedDiscrepancy.id}/resolve`, {
        method: 'PUT',
        body: JSON.stringify({
          resolution_type: resolutionType,
          resolution_notes: resolutionNotes.trim(),
          update_asset: resolutionType === 'RECONCILED_RECORD_UPDATED',
        }),
      });
      showToast(`Discrepancy ${selectedDiscrepancy.discrepancy_number} resolved.`);
      setSelectedDiscrepancy(null);
      setResolutionNotes('');
      if (onRefreshAssets) onRefreshAssets();
      await loadData();
    } catch (err: any) {
      setError(err.message || 'Failed to resolve discrepancy');
    }
  };

  // Create Policy
  const handleCreatePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!policyName.trim()) return;

    const monthsMap: Record<string, number> = {
      MONTHLY: 1,
      QUARTERLY: 3,
      HALF_YEARLY: 6,
      ANNUALLY: 12,
    };

    try {
      await fetchJson('/api/verification/policies', {
        method: 'POST',
        body: JSON.stringify({
          policy_name: policyName.trim(),
          frequency_code: frequencyCode,
          frequency_months: monthsMap[frequencyCode] || 3,
          grace_period_days: Number(gracePeriodDays) || 15,
          company_id: selectedCompanyId || currentUser?.company_id || 1,
        }),
      });
      showToast('Verification policy created.');
      setIsNewPolicyOpen(false);
      setPolicyName('');
      await loadData();
    } catch (err: any) {
      setError(err.message || 'Failed to create policy');
    }
  };

  // Export Campaign Audit Sheet
  const handleExportCampaign = () => {
    if (!selectedCampaign) return;
    exportToCsv(
      `InAsset_Verification_Audit_${selectedCampaign.campaign_number}`,
      [
        { header: 'Asset Number', accessor: (a) => a.asset_number },
        { header: 'Asset Tag', accessor: (a) => a.asset_tag || '' },
        { header: 'Asset Name', accessor: (a) => a.asset_name },
        { header: 'Serial Number', accessor: (a) => a.serial_number || '' },
        { header: 'Expected Site', accessor: (a) => a.expected_site_name || '' },
        { header: 'Assigned Custodian', accessor: (a) => a.assigned_custodian_name || 'Unassigned' },
        { header: 'Verification Status', accessor: (a) => a.status },
        { header: 'Verified At', accessor: (a) => a.verified_at || 'Pending' },
        { header: 'Verified By', accessor: (a) => a.verified_by_name || '' },
        { header: 'Inspector Notes', accessor: (a) => a.notes || '' },
      ],
      campaignAssets
    );
  };

  const campaignAssetColumns: ExtendedColumnDefinition<VerificationCampaignAsset>[] = useMemo(
    () => [
      {
        id: 'asset_number',
        label: 'Asset # & Tag',
        accessor: (item) => `${item.asset_number} ${item.asset_tag || ''}`,
        filterType: 'text',
        minWidth: 140,
        cell: (item) => (
          <div>
            <div className="font-mono font-bold text-indigo-700 dark:text-indigo-300">{item.asset_number}</div>
            {item.asset_tag && <span className="text-[10px] text-slate-400 font-mono">{item.asset_tag}</span>}
          </div>
        ),
      },
      {
        id: 'asset_name',
        label: 'Asset Name & Specs',
        accessor: (item) => `${item.asset_name} ${item.manufacturer || ''} ${item.model || ''}`,
        filterType: 'text',
        minWidth: 200,
        cell: (item) => (
          <div className="max-w-xs">
            <div className="font-bold text-slate-900 dark:text-slate-100 truncate">{item.asset_name}</div>
            <div className="text-[10px] text-slate-500 dark:text-slate-400">
              {item.manufacturer} {item.model}
              {item.serial_number && ` • SN: ${item.serial_number}`}
            </div>
          </div>
        ),
      },
      {
        id: 'expected_site_name',
        label: 'Expected Location',
        accessor: (item) => item.expected_site_name || 'Standard Premises',
        filterType: 'select',
        minWidth: 140,
        cell: (item) => <span className="text-slate-700 dark:text-slate-300">{item.expected_site_name || 'Standard Premises'}</span>,
      },
      {
        id: 'assigned_custodian_name',
        label: 'Assigned Custodian',
        accessor: (item) => item.assigned_custodian_name || 'Unassigned',
        filterType: 'text',
        minWidth: 145,
        cell: (item) =>
          item.assigned_custodian_name ? (
            <span className="text-slate-700 dark:text-slate-300">{item.assigned_custodian_name}</span>
          ) : (
            <span className="text-slate-400 italic">Unassigned</span>
          ),
      },
      {
        id: 'status',
        label: 'Status',
        accessor: (item) => item.status,
        filterType: 'select',
        align: 'center',
        minWidth: 115,
        cell: (item) =>
          item.status === 'VERIFIED' ? (
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300">
              VERIFIED
            </span>
          ) : item.status === 'DISCREPANCY' ? (
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-300">
              DISCREPANCY
            </span>
          ) : (
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300">
              PENDING
            </span>
          ),
      },
      {
        id: 'verified_at',
        label: 'Verified Details',
        accessor: (item) => item.verified_at || '',
        filterType: 'dateRange',
        minWidth: 130,
        cell: (item) =>
          item.verified_at ? (
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              <span className="font-mono">{item.verified_at.split('T')[0]}</span>
              {item.verified_by_name && <span className="block text-[10px] text-slate-400">by {item.verified_by_name}</span>}
            </div>
          ) : (
            <span className="text-slate-400 italic text-[11px]">Not scanned</span>
          ),
      },
      {
        id: 'action',
        label: 'Action',
        accessor: () => '',
        sortable: false,
        align: 'center',
        minWidth: 120,
        cell: (item) =>
          currentUser?.role_code !== 'Viewer' ? (
            <button
              onClick={() => {
                const found = domainScopedAssets.find((a) => a.id === item.asset_id);
                if (found) {
                  setScannedAsset(found);
                  setActiveSubTab('scanner');
                }
              }}
              className="px-2.5 py-1 bg-indigo-50 dark:bg-indigo-950/50 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 rounded font-semibold text-[11px] cursor-pointer"
            >
              Scan / Verify
            </button>
          ) : (
            <span className="text-[11px] text-slate-400">Read-only</span>
          ),
      },
    ],
    [assets, currentUser?.role_code]
  );

  const discrepancyColumns: ExtendedColumnDefinition<VerificationDiscrepancy>[] = useMemo(
    () => [
      {
        id: 'discrepancy_number',
        label: 'Ticket #',
        accessor: (d) => d.discrepancy_number,
        filterType: 'text',
        minWidth: 120,
        cell: (d) => <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300">{d.discrepancy_number}</span>,
      },
      {
        id: 'asset_number',
        label: 'Asset Number & Name',
        accessor: (d) => `${d.asset_number || 'Unregistered Asset'} ${d.asset_name || ''}`,
        filterType: 'text',
        minWidth: 190,
        cell: (d) => (
          <div className="max-w-xs">
            <div className="font-bold text-slate-900 dark:text-slate-100 truncate">{d.asset_number || 'Unregistered Asset'}</div>
            <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">{d.asset_name}</div>
          </div>
        ),
      },
      {
        id: 'discrepancy_type',
        label: 'Discrepancy Type',
        accessor: (d) => d.discrepancy_type,
        filterType: 'select',
        minWidth: 145,
        cell: (d) => (
          <span className="px-2 py-0.5 rounded font-semibold text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
            {d.discrepancy_type}
          </span>
        ),
      },
      {
        id: 'description',
        label: 'Observation Details',
        accessor: (d) => d.description,
        filterType: 'text',
        minWidth: 220,
        cell: (d) => (
          <div className="max-w-xs text-[11px]">
            <div className="text-slate-800 dark:text-slate-200 font-medium">{d.description}</div>
            {d.found_value && (
              <div className="text-[10px] text-rose-600 dark:text-rose-400 mt-0.5">
                Found: <strong>{d.found_value}</strong>
              </div>
            )}
          </div>
        ),
      },
      {
        id: 'severity',
        label: 'Severity',
        accessor: (d) => d.severity,
        filterType: 'select',
        align: 'center',
        minWidth: 100,
        cell: (d) => (
          <span
            className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
              d.severity === 'CRITICAL'
                ? 'bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-300'
                : d.severity === 'MAJOR'
                ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
            }`}
          >
            {d.severity}
          </span>
        ),
      },
      {
        id: 'status',
        label: 'Status',
        accessor: (d) => d.status,
        filterType: 'select',
        align: 'center',
        minWidth: 100,
        cell: (d) => (
          <span
            className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
              d.status === 'RESOLVED' ? 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300' : 'bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300'
            }`}
          >
            {d.status}
          </span>
        ),
      },
      {
        id: 'action',
        label: 'Action',
        accessor: () => '',
        sortable: false,
        align: 'center',
        minWidth: 125,
        cell: (d) =>
          d.status !== 'RESOLVED' && currentUser?.role_code !== 'Viewer' ? (
            <button
              onClick={() => setSelectedDiscrepancy(d)}
              className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 text-white rounded font-bold text-[11px] cursor-pointer"
            >
              Resolve Ticket
            </button>
          ) : (
            <span className="text-slate-400 text-[11px]">Resolved</span>
          ),
      },
    ],
    [currentUser?.role_code]
  );

  return (
    <div className="space-y-5">
      {/* Toast Notification */}
      {successToast && (
        <div className="fixed top-5 right-5 z-50 bg-emerald-700 text-white px-4 py-3 rounded-xl shadow-xl flex items-center gap-2 text-xs font-bold animate-in fade-in slide-in-from-top duration-200">
          <CheckCircle2 className="w-4 h-4 text-emerald-200" />
          <span>{successToast}</span>
        </div>
      )}

      {/* Section Header */}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/70 text-indigo-600 dark:text-indigo-400 flex items-center justify-center">
            <ClipboardList className="w-4 h-4" />
          </div>
          <div>
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100 tracking-tight">
              Physical Asset Verification & Audit
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Wall-to-wall inventory scanning, periodic frequency campaigns, mobile QR audits & discrepancy management
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <StatutoryRuleTrigger
            category="CARO_2020"
            label="CARO 2020 Rules"
            pageTitleHint="Physical Verification & Audit Sign-Off"
          />
          <button
            onClick={loadData}
            className="px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 rounded-lg shadow-2xs hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer transition text-xs font-semibold flex items-center gap-1.5"
            title="Refresh Verification Records"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Error Alert */}
      {error && (
        <div className="p-3 bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 text-xs rounded-xl flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            <span>{error}</span>
          </div>
          <button onClick={() => setError(null)} className="text-rose-500 hover:text-rose-800 dark:hover:text-rose-300 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Sub-Tabs Navigation */}
      <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2.5 flex-wrap gap-2">
        <div className="flex items-center gap-2 overflow-x-auto">
          <button
            onClick={() => setActiveSubTab('campaigns')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs transition cursor-pointer whitespace-nowrap shrink-0 ${
              activeSubTab === 'campaigns'
                ? 'bg-indigo-600 text-white font-bold shadow-xs'
                : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            <span>Verification Campaigns</span>
            <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold tabular-nums ${
              activeSubTab === 'campaigns' ? 'bg-white/20 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
            }`}>
              {campaigns.length}
            </span>
          </button>

          <button
            onClick={() => setActiveSubTab('scanner')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs transition cursor-pointer whitespace-nowrap shrink-0 ${
              activeSubTab === 'scanner'
                ? 'bg-indigo-600 text-white font-bold shadow-xs'
                : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <QrCode className="w-3.5 h-3.5" />
            <span>QR Scanner & Audit Console</span>
          </button>

          <button
            onClick={() => setActiveSubTab('discrepancies')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs transition cursor-pointer whitespace-nowrap shrink-0 ${
              activeSubTab === 'discrepancies'
                ? 'bg-indigo-600 text-white font-bold shadow-xs'
                : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <ShieldAlert className="w-3.5 h-3.5" />
            <span>Discrepancy Manager</span>
            <span
              className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold tabular-nums ${
                activeSubTab === 'discrepancies'
                  ? 'bg-white/20 text-white'
                  : discrepancies.filter((d) => d.status === 'OPEN').length > 0
                  ? 'bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-300'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
              }`}
            >
              {discrepancies.filter((d) => d.status === 'OPEN').length}
            </span>
          </button>

          <button
            onClick={() => setActiveSubTab('policies')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs transition cursor-pointer whitespace-nowrap shrink-0 ${
              activeSubTab === 'policies'
                ? 'bg-indigo-600 text-white font-bold shadow-xs'
                : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            <span>Frequency Policies</span>
            <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold tabular-nums ${
              activeSubTab === 'policies' ? 'bg-white/20 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
            }`}>
              {policies.length}
            </span>
          </button>

          <button
            onClick={() => setActiveSubTab('governance')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs transition cursor-pointer whitespace-nowrap shrink-0 ${
              activeSubTab === 'governance'
                ? 'bg-indigo-600 text-white font-bold shadow-xs'
                : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>Batch Scans, Found Assets &amp; Sign-Off</span>
          </button>
        </div>

        {activeSubTab === 'campaigns' && currentUser?.role_code !== 'Viewer' && (
          <button
            onClick={() => setIsNewCampaignOpen(true)}
            className="flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-bold text-xs shadow-xs cursor-pointer transition shrink-0"
          >
            <PlusCircle className="w-3.5 h-3.5" /> Launch New Campaign
          </button>
        )}

        {activeSubTab === 'policies' && currentUser?.role_code !== 'Viewer' && (
          <button
            onClick={() => setIsNewPolicyOpen(true)}
            className="flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-bold text-xs shadow-xs cursor-pointer transition shrink-0"
          >
            <PlusCircle className="w-3.5 h-3.5" /> Add Policy Rule
          </button>
        )}
      </div>

      {/* 1. CAMPAIGNS SUB-TAB */}
      {activeSubTab === 'campaigns' && (
        <div className="space-y-4">
          <VerificationAnalyticsCharts
            campaigns={campaigns}
            discrepancies={discrepancies}
            assets={domainScopedAssets}
            onSelectCampaign={(camp) => setSelectedCampaign(camp)}
          />
          {/* Campaigns Grid */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {campaigns.map((camp) => (
              <div
                key={camp.id}
                onClick={() => setSelectedCampaign(camp)}
                className={`p-4 rounded-xl border transition cursor-pointer space-y-3 ${
                  selectedCampaign?.id === camp.id
                    ? 'border-indigo-600 bg-indigo-50/30 dark:bg-indigo-950/30 ring-2 ring-indigo-500/20 shadow-xs'
                    : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-slate-300 dark:hover:border-slate-600 shadow-2xs'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <span className="font-mono text-[10px] font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/50 px-2 py-0.5 rounded border border-indigo-200 dark:border-indigo-800/70">
                      {camp.campaign_number}
                    </span>
                    <h3 className="font-bold text-slate-900 dark:text-slate-100 text-xs mt-1.5 line-clamp-1">{camp.title}</h3>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      camp.status === 'ACTIVE'
                        ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70'
                        : camp.status === 'COMPLETED'
                        ? 'bg-blue-50 dark:bg-blue-950/45 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800/70'
                        : 'bg-amber-50 dark:bg-amber-950/45 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70'
                    }`}
                  >
                    {camp.status}
                  </span>
                </div>

                <div className="text-[11px] text-slate-500 dark:text-slate-400 space-y-1">
                  <div className="flex justify-between gap-2">
                    <span>Scope Site:</span>
                    <strong className="text-slate-700 dark:text-slate-300 text-right truncate max-w-[190px]" title={camp.scope_summary || camp.site_name || 'All Company Sites'}>
                      {camp.scope_summary || camp.site_name || 'All Company Sites'}
                    </strong>
                  </div>
                  <div className="flex justify-between">
                    <span>Audit Due:</span>
                    <strong className="text-slate-700 dark:text-slate-300">{camp.due_date}</strong>
                  </div>
                </div>

                {/* Progress Bar */}
                <div>
                  <div className="flex justify-between text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    <span>Progress: {camp.progress_percentage || 0}%</span>
                    <span>
                      {camp.verified_count} / {camp.total_assets} Verified
                    </span>
                  </div>
                  <div className="w-full bg-slate-200 dark:bg-slate-700 rounded-full h-2 overflow-hidden">
                    <div
                      className="bg-indigo-600 h-2 rounded-full transition-all duration-300"
                      style={{ width: `${camp.progress_percentage || 0}%` }}
                    />
                  </div>
                </div>

                {/* Actions */}
                <div className="flex items-center justify-between pt-1 border-t border-slate-100 dark:border-slate-800 text-[11px]">
                  <span className="text-amber-700 dark:text-amber-300 font-semibold">
                    {camp.discrepancies_count} Discrepancies
                  </span>
                  {camp.status === 'ACTIVE' && currentUser?.role_code !== 'Viewer' && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedCampaign(camp);
                        setActiveSubTab('governance');
                      }}
                      className="text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 font-bold cursor-pointer"
                    >
                      Reconcile &amp; Sign Off
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          {/* Selected Campaign Assets Detail Table */}
          {selectedCampaign && (
            <div className="space-y-3">
              <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 shadow-xs flex items-center justify-between flex-wrap gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-bold text-slate-900 dark:text-slate-100 text-sm">
                      {selectedCampaign.title} — Asset Checklist
                    </h3>
                    <span className="font-mono text-xs text-indigo-700 dark:text-indigo-300">({selectedCampaign.campaign_number})</span>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Showing scoped assets for verification. Total: {campaignAssets.length}
                  </p>
                </div>
              </div>

              <InAssetDataGrid
                moduleKey="verification_campaign_assets"
                userId={currentUser?.id}
                data={campaignAssets}
                columns={campaignAssetColumns}
                keyField="id"
                onExportCsv={handleExportCampaign}
                searchPlaceholder="Search scoped assets by number, tag, model, or custodian..."
                emptyMessage="No assets in this verification campaign."
              />
            </div>
          )}
        </div>
      )}

      {/* 2. SCANNER & AUDIT CONSOLE SUB-TAB */}
      {activeSubTab === 'scanner' && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
          {/* Left Column: Asset Search & Scan Input */}
          <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4">
            <div className="flex items-center gap-2 pb-2 border-b border-slate-100 dark:border-slate-800">
              <Camera className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
              <div>
                <h3 className="font-bold text-slate-900 dark:text-slate-100 text-sm">QR Code & Serial Terminal</h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">Scan QR barcode or enter Asset Number</p>
              </div>
            </div>

            <div className="space-y-3">
              {/* Continuous Rapid Scan & Camera Mode Controls */}
              <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-2 text-[11px] font-bold text-slate-800 dark:text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={rapidScanMode}
                      onChange={(e) => setRapidScanMode(e.target.checked)}
                      className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                    />
                    <span>Rapid Scan Mode (Enter = Instant Verify)</span>
                  </label>
                  {rapidSessionCount > 0 && (
                    <span className="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 text-[10px] font-mono font-bold">
                      {rapidSessionCount} verified
                    </span>
                  )}
                </div>
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setCameraActive((prev) => !prev)}
                    className={`w-full inline-flex items-center justify-center gap-1.5 py-1.5 px-2.5 rounded-md text-[11px] font-semibold border transition cursor-pointer ${
                      cameraActive
                        ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800'
                        : 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800 hover:bg-indigo-50'
                    }`}
                  >
                    <Camera className="w-3.5 h-3.5" />
                    <span>{cameraActive ? 'Stop Live Camera Scanner' : 'Open Camera QR / Barcode Scanner'}</span>
                  </button>
                </div>
                {cameraActive && (
                  <div className="rounded-lg overflow-hidden bg-slate-950 border border-slate-700">
                    <video ref={videoRef} className="w-full h-36 object-cover" muted playsInline />
                  </div>
                )}
                {cameraError && (
                  <p className="text-[10px] text-amber-700 dark:text-amber-300 leading-snug">{cameraError}</p>
                )}
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Asset Number / Tag / Serial
                </label>
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                  <input
                    ref={scannerInputRef}
                    type="text"
                    placeholder="Scan barcode or type e.g. INA-INBAN-000001"
                    value={searchQuery}
                    onChange={(e) => handleSearchAsset(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && rapidScanMode && scannedAsset && !scannerSubmitting) {
                        e.preventDefault();
                        handleQuickRapidVerify(scannedAsset);
                      }
                    }}
                    className="w-full pl-9 pr-3 py-2 text-xs border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500 font-mono"
                    autoFocus
                  />
                </div>
                {rapidScanMode && scannedAsset && (
                  <button
                    type="button"
                    disabled={scannerSubmitting}
                    onClick={() => handleQuickRapidVerify(scannedAsset)}
                    className="mt-2 w-full py-1.5 px-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-[11px] font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>Confirm Match &amp; Next ({scannedAsset.asset_number})</span>
                  </button>
                )}
              </div>

              {/* Quick Select from Active Campaign */}
              {selectedCampaign && (
                <div className="p-3 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-lg space-y-1.5">
                  <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300 block">
                    Active Campaign: {selectedCampaign.campaign_number}
                  </span>
                  <p className="text-[10px] text-slate-500 dark:text-slate-400">
                    Scans will automatically update verification progress on this campaign.
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* Right Column: Ground Verification Checklist */}
          <div className="md:col-span-2 bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs">
            {scannedAsset ? (
              <form onSubmit={handleSubmitVerification} className="space-y-4">
                <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800">
                  <div>
                    <span className="font-mono text-xs font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/50 px-2 py-0.5 rounded border border-indigo-200 dark:border-indigo-800/70">
                      {scannedAsset.asset_number}
                    </span>
                    <h3 className="text-base font-bold text-slate-900 dark:text-slate-100 mt-1">{scannedAsset.name}</h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      {scannedAsset.category_name} • {scannedAsset.site_name} • Custodian:{' '}
                      {scannedAsset.assigned_employee_name || 'Unassigned'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setScannedAsset(null)}
                    className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-1 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                {/* Ground Reality Checks */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {/* Location Verification */}
                  <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/35 space-y-2">
                    <span className="text-xs font-bold text-slate-800 dark:text-slate-200 block">
                      1. Site & Location Match?
                    </span>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Registered: <strong>{scannedAsset.site_name}</strong>
                    </p>
                    <div className="flex gap-4 text-xs font-semibold">
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="radio"
                          name="locationMatch"
                          checked={scannerLocationMatch}
                          onChange={() => setScannerLocationMatch(true)}
                        />
                        <span className="text-emerald-700 dark:text-emerald-300">Yes, Verified</span>
                      </label>
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="radio"
                          name="locationMatch"
                          checked={!scannerLocationMatch}
                          onChange={() => setScannerLocationMatch(false)}
                        />
                        <span className="text-rose-700 dark:text-rose-300">No, Location Mismatch</span>
                      </label>
                    </div>
                  </div>

                  {/* Custodian Verification */}
                  <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/35 space-y-2">
                    <span className="text-xs font-bold text-slate-800 dark:text-slate-200 block">
                      2. Custodian In Possession?
                    </span>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Registered: <strong>{scannedAsset.assigned_employee_name || 'In Stock'}</strong>
                    </p>
                    <div className="flex gap-4 text-xs font-semibold">
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="radio"
                          name="custodianMatch"
                          checked={scannerCustodianMatch}
                          onChange={() => setScannerCustodianMatch(true)}
                        />
                        <span className="text-emerald-700 dark:text-emerald-300">Yes, Confirmed</span>
                      </label>
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="radio"
                          name="custodianMatch"
                          checked={!scannerCustodianMatch}
                          onChange={() => setScannerCustodianMatch(false)}
                        />
                        <span className="text-rose-700 dark:text-rose-300">No, Custodian Mismatch</span>
                      </label>
                    </div>
                  </div>
                </div>

                {/* Condition Assessment */}
                <div className="space-y-1">
                  <label className="block text-xs font-bold text-slate-800 dark:text-slate-200">
                    3. Physical Asset Condition
                  </label>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {['EXCELLENT', 'GOOD', 'FAIR', 'DAMAGED'].map((cond) => (
                      <button
                        type="button"
                        key={cond}
                        onClick={() => setScannerCondition(cond)}
                        className={`py-2 px-3 rounded-lg text-xs font-bold border transition cursor-pointer ${
                          scannerCondition === cond
                            ? cond === 'DAMAGED'
                              ? 'bg-rose-600 text-white border-rose-600'
                              : 'bg-indigo-600 text-white border-indigo-600'
                            : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                        }`}
                      >
                        {cond}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Inspector Remarks */}
                <div>
                  <label className="block text-xs font-bold text-slate-800 dark:text-slate-200 mb-1">
                    Inspector Audit Notes & Observations
                  </label>
                  <textarea
                    rows={2}
                    value={scannerRemarks}
                    onChange={(e) => setScannerRemarks(e.target.value)}
                    placeholder="Enter visual tag condition, calibration observations or ground notes..."
                    className="w-full text-xs p-2 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500"
                  />
                </div>

                {/* Outcome Preview */}
                {(!scannerLocationMatch || !scannerCustodianMatch || scannerCondition === 'DAMAGED') && (
                  <div className="p-3 bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-800/70 text-amber-800 dark:text-amber-300 rounded-lg text-xs flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                    <span>
                      Discrepancy detected. Saving will automatically open an audit investigation ticket in the Discrepancy Manager.
                    </span>
                  </div>
                )}

                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="submit"
                    disabled={scannerSubmitting}
                    className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold text-xs shadow-sm flex items-center gap-1.5 cursor-pointer transition"
                  >
                    <Check className="w-4 h-4" />
                    <span>Confirm Ground Verification</span>
                  </button>
                </div>
              </form>
            ) : (
              <div className="py-16 text-center text-slate-400 space-y-2">
                <QrCode className="w-12 h-12 text-slate-300 mx-auto" />
                <div className="text-sm font-semibold text-slate-600 dark:text-slate-400">No Asset Scanned Yet</div>
                <p className="text-xs text-slate-400 max-w-sm mx-auto">
                  Scan an asset QR barcode or enter an asset number on the left to review expected physical parameters.
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 3. DISCREPANCIES SUB-TAB */}
      {activeSubTab === 'discrepancies' && (
        <div className="space-y-4">
          <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
            <h3 className="font-bold text-slate-900 dark:text-slate-100 text-sm">Open Verification Discrepancies</h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Ground mismatches identified during physical audit campaigns requiring administrative reconciliation
            </p>
          </div>

          <InAssetDataGrid
            moduleKey="verification_discrepancies"
            userId={currentUser?.id}
            data={discrepancies}
            columns={discrepancyColumns}
            keyField="id"
            onExportCsv={() => {
              exportToCsv(
                `InAsset_Verification_Discrepancies_${asOfDate}`,
                [
                  { header: 'Discrepancy #', accessor: (d) => d.discrepancy_number },
                  { header: 'Asset Number', accessor: (d) => d.asset_number || 'Unregistered' },
                  { header: 'Asset Name', accessor: (d) => d.asset_name || '' },
                  { header: 'Type', accessor: (d) => d.discrepancy_type },
                  { header: 'Severity', accessor: (d) => d.severity },
                  { header: 'Description', accessor: (d) => d.description },
                  { header: 'Expected Value', accessor: (d) => d.expected_value || '' },
                  { header: 'Found Value', accessor: (d) => d.found_value || '' },
                  { header: 'Status', accessor: (d) => d.status },
                  { header: 'Logged At', accessor: (d) => d.created_at },
                ],
                discrepancies
              );
            }}
            searchPlaceholder="Search discrepancies by ticket #, asset, type, or notes..."
            emptyMessage="No physical verification discrepancies recorded. All audit parameters matched."
          />
        </div>
      )}

      {/* 4. POLICIES SUB-TAB */}
      {activeSubTab === 'policies' && (
        <div className="space-y-4">
          <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-3">
            <div>
              <h3 className="font-bold text-slate-900 dark:text-slate-100 text-sm">Enterprise Frequency Rules</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Statutory audit schedules by asset category, site location, and equipment criticality
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-1">
              {policies.map((pol) => (
                <div key={pol.id} className="p-4 border border-slate-200 dark:border-slate-800 rounded-xl bg-slate-50/50 dark:bg-slate-800/35 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-300">
                      {pol.frequency_code}
                    </span>
                    <span className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">
                      Grace: {pol.grace_period_days} Days
                    </span>
                  </div>
                  <h4 className="font-bold text-slate-900 dark:text-slate-100 text-xs">{pol.policy_name}</h4>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 space-y-0.5">
                    <div>Facility: {pol.site_name || 'All Sites'}</div>
                    <div>Category: {pol.category_name || 'All Fleet Classes'}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 5. WAVE 6F GOVERNANCE SUB-TAB (Batch Scans, Found Assets & Maker-Checker Sign-Off) */}
      {activeSubTab === 'governance' && (
        <VerificationGovernancePanel
          selectedCompanyId={selectedCompanyId}
          campaigns={campaigns}
          selectedCampaign={selectedCampaign}
          assets={domainScopedAssets}
          domain={domain}
          canMutate={currentUser?.role_code !== 'Viewer'}
          onCampaignChanged={loadData}
        />
      )}

      {/* Modal: Launch Campaign */}
      {isNewCampaignOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4 overflow-y-auto">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-xl w-full p-6 shadow-2xl space-y-4 text-xs border border-slate-200 dark:border-slate-800 my-6">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">Launch Physical Verification Campaign</h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Configure site-level, multi-site, or company-wide audit coverage (CARO 2020 Clause 3(i)(b))
                </p>
              </div>
              <button onClick={() => setIsNewCampaignOpen(false)} className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateCampaign} className="space-y-3.5">
              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Campaign Title *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Q4 2026 Wall-to-Wall Physical Asset Audit"
                  value={campaignTitle}
                  onChange={(e) => setCampaignTitle(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg text-xs bg-white dark:bg-slate-900"
                />
              </div>

              {/* Site Coverage Mode Selector */}
              <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 space-y-2.5">
                <label className="block text-xs font-bold text-slate-800 dark:text-slate-200">
                  Facility / Site Scope *
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { id: 'ALL_SITES' as const, label: `All Sites (${companySites.length})` },
                    { id: 'SINGLE_SITE' as const, label: '1 Specific Site' },
                    { id: 'MULTI_SITE' as const, label: 'Select Multiple Sites' },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setCampaignScopeMode(opt.id);
                        if (opt.id === 'SINGLE_SITE' && !campaignSiteId && companySites[0]) {
                          setCampaignSiteId(String(companySites[0].id));
                        }
                      }}
                      className={`py-2 px-2.5 rounded-lg border text-[11px] font-bold transition cursor-pointer ${
                        campaignScopeMode === opt.id
                          ? 'bg-indigo-600 text-white border-indigo-600 shadow-2xs'
                          : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                {campaignScopeMode === 'SINGLE_SITE' && (
                  <div>
                    <select
                      value={campaignSiteId}
                      onChange={(e) => setCampaignSiteId(e.target.value)}
                      required
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg text-xs bg-white dark:bg-slate-900 font-semibold"
                    >
                      <option value="">-- Choose Target Site --</option>
                      {companySites.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.code}){s.city ? ` · ${s.city}` : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {campaignScopeMode === 'MULTI_SITE' && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-slate-500 dark:text-slate-400">
                        Selected: <strong>{campaignMultiSiteIds.length}</strong> / {companySites.length} sites
                      </span>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => setCampaignMultiSiteIds(companySites.map((s) => Number(s.id)))}
                          className="text-indigo-600 dark:text-indigo-400 font-semibold hover:underline cursor-pointer"
                        >
                          Select All
                        </button>
                        <button
                          type="button"
                          onClick={() => setCampaignMultiSiteIds([])}
                          className="text-slate-500 font-semibold hover:underline cursor-pointer"
                        >
                          Clear
                        </button>
                      </div>
                    </div>
                    <div className="max-h-32 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1.5 p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
                      {companySites.map((s) => {
                        const checked = campaignMultiSiteIds.includes(Number(s.id));
                        return (
                          <label key={s.id} className="flex items-center gap-2 text-[11px] cursor-pointer py-0.5 px-1 rounded hover:bg-slate-50 dark:hover:bg-slate-800">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                const sid = Number(s.id);
                                setCampaignMultiSiteIds((prev) =>
                                  e.target.checked ? [...prev, sid] : prev.filter((id) => id !== sid)
                                );
                              }}
                              className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                            />
                            <span className="truncate font-medium text-slate-700 dark:text-slate-300">
                              {s.name} ({s.code})
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Domain, Category & Policy Refinement */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-400 mb-1">
                      Asset Domain {domain !== 'ALL' ? `(${domain} Locked)` : ''}
                    </label>
                    <select
                      value={campaignDomain}
                      disabled={domain !== 'ALL'}
                      onChange={(e) => setCampaignDomain(e.target.value as 'ALL' | 'ITAM' | 'EAM')}
                      className="w-full p-1.5 border border-slate-300 dark:border-slate-700 rounded-lg text-xs bg-white dark:bg-slate-900 disabled:opacity-70"
                    >
                      <option value="ALL">All Domains (ITAM + EAM)</option>
                      <option value="ITAM">ITAM Only (IT Assets)</option>
                      <option value="EAM">EAM Only (Plant &amp; Machinery)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-400 mb-1">Category Filter</label>
                    <select
                      value={campaignCatId}
                      onChange={(e) => setCampaignCatId(e.target.value)}
                      className="w-full p-1.5 border border-slate-300 dark:border-slate-700 rounded-lg text-xs bg-white dark:bg-slate-900"
                    >
                      <option value="">All Asset Categories</option>
                      {categories
                        .filter((c) => {
                          const targetDomain = campaignDomain !== 'ALL' ? campaignDomain : domain;
                          return targetDomain === 'ALL' || isCategoryAllowedInDomain(c, targetDomain);
                        })
                        .map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-400 mb-1">Verification Policy</label>
                    <select
                      value={campaignPolicyId}
                      onChange={(e) => setCampaignPolicyId(e.target.value)}
                      className="w-full p-1.5 border border-slate-300 dark:border-slate-700 rounded-lg text-xs bg-white dark:bg-slate-900"
                    >
                      <option value="">Default / Ad-hoc</option>
                      {policies.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.policy_name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Start Date *</label>
                  <input
                    type="date"
                    required
                    value={campaignStartDate}
                    onChange={(e) => setCampaignStartDate(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg text-xs bg-white dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Due Date *</label>
                  <input
                    type="date"
                    required
                    value={campaignDueDate}
                    onChange={(e) => setCampaignDueDate(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg text-xs bg-white dark:bg-slate-900"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Description / Audit Mandate</label>
                <textarea
                  rows={2}
                  placeholder="Statutory objective, floor auditor instructions..."
                  value={campaignDesc}
                  onChange={(e) => setCampaignDesc(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg text-xs bg-white dark:bg-slate-900"
                />
              </div>

              {/* Live Asset Scope Preview */}
              <div
                className={`p-3 rounded-lg border text-[11px] flex items-center justify-between ${
                  previewScopedAssets.length > 0
                    ? 'bg-emerald-50/80 dark:bg-emerald-950/35 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                    : 'bg-amber-50/80 dark:bg-amber-950/35 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200'
                }`}
              >
                <span>
                  Estimated Scoped Assets:{' '}
                  <strong className="font-mono text-xs">{previewScopedAssets.length}</strong> active non-disposed asset(s)
                </span>
                <span className="font-semibold">
                  {campaignScopeMode === 'ALL_SITES'
                    ? 'All Sites'
                    : campaignScopeMode === 'SINGLE_SITE'
                    ? companySites.find((s) => String(s.id) === campaignSiteId)?.name || 'Choose site'
                    : `${campaignMultiSiteIds.length} site(s)`}
                </span>
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsNewCampaignOpen(false)}
                  className="px-3.5 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    loading ||
                    (campaignScopeMode === 'SINGLE_SITE' && !campaignSiteId) ||
                    (campaignScopeMode === 'MULTI_SITE' && campaignMultiSiteIds.length === 0)
                  }
                  className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded-lg font-bold cursor-pointer"
                >
                  {loading ? 'Creating...' : `Launch Campaign (${previewScopedAssets.length} Assets)`}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Resolve Discrepancy */}
      {selectedDiscrepancy && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4 text-xs">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">Resolve Audit Discrepancy</h3>
                <span className="font-mono text-[11px] text-indigo-700 dark:text-indigo-300 font-bold">
                  {selectedDiscrepancy.discrepancy_number}
                </span>
              </div>
              <button onClick={() => setSelectedDiscrepancy(null)} className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200">
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleResolveDiscrepancy} className="space-y-3">
              <div className="p-3 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-lg space-y-1">
                <div className="font-bold text-slate-800 dark:text-slate-200">{selectedDiscrepancy.asset_name}</div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">{selectedDiscrepancy.description}</div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Resolution Strategy *</label>
                <select
                  value={resolutionType}
                  onChange={(e) => setResolutionType(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg text-xs"
                >
                  <option value="RECONCILED_RECORD_UPDATED">
                    Reconciled: Update Master Record to Match Ground Reality
                  </option>
                  <option value="FOUND_AND_CONFIRMED">Found & Confirmed in Original Location</option>
                  <option value="REPAIR_INITIATED">Initiate Repair Work Order</option>
                  <option value="DISPOSAL_WRITEOFF">Schedule Statutory Decommission / Write-Off</option>
                  <option value="FALSE_ALARM">False Alarm / Scanner Typo</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Resolution Notes *</label>
                <textarea
                  rows={3}
                  required
                  placeholder="Document reason for reconciliation, audit authorization..."
                  value={resolutionNotes}
                  onChange={(e) => setResolutionNotes(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg text-xs"
                />
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setSelectedDiscrepancy(null)}
                  className="px-3.5 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-bold"
                >
                  Confirm Resolution
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Add Verification Policy Rule */}
      {isNewPolicyOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4 text-xs">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800">
              <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">Add Verification Policy Rule</h3>
              <button
                type="button"
                onClick={() => setIsNewPolicyOpen(false)}
                className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreatePolicy} className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Policy Name *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Critical IT Assets Quarterly Audit"
                  value={policyName}
                  onChange={(e) => setPolicyName(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg text-xs"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Audit Frequency *</label>
                  <select
                    value={frequencyCode}
                    onChange={(e) => setFrequencyCode(e.target.value as 'MONTHLY' | 'QUARTERLY' | 'HALF_YEARLY' | 'ANNUALLY')}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg text-xs"
                  >
                    <option value="MONTHLY">Monthly (1 mo)</option>
                    <option value="QUARTERLY">Quarterly (3 mos)</option>
                    <option value="HALF_YEARLY">Half-Yearly (6 mos)</option>
                    <option value="ANNUALLY">Annually (12 mos)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Grace Period (Days) *</label>
                  <input
                    type="number"
                    min={0}
                    max={90}
                    required
                    value={gracePeriodDays}
                    onChange={(e) => setGracePeriodDays(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg text-xs"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsNewPolicyOpen(false)}
                  className="px-3.5 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-bold"
                >
                  Save Policy Rule
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
