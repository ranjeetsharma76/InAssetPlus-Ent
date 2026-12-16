import React, { useEffect, useRef, useState } from 'react';
import { Building, Building2, X, AlertCircle, Image as ImageIcon, Upload } from 'lucide-react';
import { Company } from '../../types/inasset.ts';
import { fetchJson } from '../../lib/api.ts';
import { assertSafeWebsiteUrl, sanitizeSafeLogoUrl } from '../../../shared/urlSafety.ts';
import { StatutoryRuleTrigger } from '../help/StatutoryRuleTrigger.tsx';

interface CompanyMasterModalProps {
  isOpen: boolean;
  editingCompany: Company | null;
  onClose: () => void;
  onSaved: (message: string) => Promise<void> | void;
}

export const CompanyMasterModal: React.FC<CompanyMasterModalProps> = ({
  isOpen,
  editingCompany,
  onClose,
  onSaved,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [companyCode, setCompanyCode] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [companyLegalName, setCompanyLegalName] = useState('');
  const [companyCurrency, setCompanyCurrency] = useState('INR');
  const [companyLogoUrl, setCompanyLogoUrl] = useState('/assetplus-logo-light.png');
  const [companyGstin, setCompanyGstin] = useState('');
  const [companyPan, setCompanyPan] = useState('');
  const [companyTan, setCompanyTan] = useState('');
  const [companyCin, setCompanyCin] = useState('');
  const [companyAddress1, setCompanyAddress1] = useState('');
  const [companyAddress2, setCompanyAddress2] = useState('');
  const [companyCity, setCompanyCity] = useState('');
  const [companyState, setCompanyState] = useState('');
  const [companyPostal, setCompanyPostal] = useState('');
  const [companyCountry, setCompanyCountry] = useState('IND');
  const [companyContactPerson, setCompanyContactPerson] = useState('');
  const [companyContactEmail, setCompanyContactEmail] = useState('');
  const [companyContactPhone, setCompanyContactPhone] = useState('');
  const [companyWebsite, setCompanyWebsite] = useState('');
  const [companyFiscalYearStart, setCompanyFiscalYearStart] = useState(4);
  const [companyIndustry, setCompanyIndustry] = useState('');
  const [companyTaxRegime, setCompanyTaxRegime] = useState<'115BAA' | '115BAB' | 'NORMAL_25' | 'NORMAL_30'>('115BAA');
  const [companyEffectiveTaxRatePct, setCompanyEffectiveTaxRatePct] = useState('25.17');
  const [companySaveError, setCompanySaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setCompanySaveError(null);
    if (editingCompany) {
      setCompanyCode(editingCompany.code);
      setCompanyName(editingCompany.name);
      setCompanyLegalName(editingCompany.legal_name || '');
      setCompanyCurrency(editingCompany.base_currency_code || 'INR');
      setCompanyLogoUrl(editingCompany.logo_url || '');
      setCompanyGstin(editingCompany.gstin || '');
      setCompanyPan(editingCompany.pan || '');
      setCompanyTan(editingCompany.tan || '');
      setCompanyCin(editingCompany.cin || '');
      setCompanyAddress1(editingCompany.address_line1 || '');
      setCompanyAddress2(editingCompany.address_line2 || '');
      setCompanyCity(editingCompany.city || '');
      setCompanyState(editingCompany.state_region || '');
      setCompanyPostal(editingCompany.postal_code || '');
      setCompanyCountry(editingCompany.country_code || 'IND');
      setCompanyContactPerson(editingCompany.contact_person || '');
      setCompanyContactEmail(editingCompany.contact_email || '');
      setCompanyContactPhone(editingCompany.contact_phone || '');
      setCompanyWebsite(editingCompany.website || '');
      setCompanyFiscalYearStart(editingCompany.fiscal_year_start_month || 4);
      setCompanyIndustry(editingCompany.industry || '');
      const regime = String(editingCompany.tax_regime || '115BAA').toUpperCase();
      setCompanyTaxRegime(
        regime === '115BAB' || regime === 'NORMAL_25' || regime === 'NORMAL_30' ? regime : '115BAA'
      );
      setCompanyEffectiveTaxRatePct(
        ((Number(editingCompany.effective_tax_rate ?? 0.2517) || 0.2517) * 100).toFixed(2)
      );
    } else {
      setCompanyCode('');
      setCompanyName('');
      setCompanyLegalName('');
      setCompanyCurrency('INR');
      setCompanyLogoUrl('');
      setCompanyGstin('');
      setCompanyPan('');
      setCompanyTan('');
      setCompanyCin('');
      setCompanyAddress1('');
      setCompanyAddress2('');
      setCompanyCity('');
      setCompanyState('');
      setCompanyPostal('');
      setCompanyCountry('IND');
      setCompanyContactPerson('');
      setCompanyContactEmail('');
      setCompanyContactPhone('');
      setCompanyWebsite('');
      setCompanyFiscalYearStart(4);
      setCompanyIndustry('Automotive & Industrial Manufacturing');
      setCompanyTaxRegime('115BAA');
      setCompanyEffectiveTaxRatePct('25.17');
    }
  }, [isOpen, editingCompany]);

  if (!isOpen) return null;

  const handleLogoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const ALLOWED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
    if (!ALLOWED_TYPES.has(file.type.toLowerCase())) {
      setCompanySaveError('Unsupported logo format. Upload a PNG, JPEG, WebP, or GIF image (SVG is blocked for security).');
      return;
    }
    if (file.size > 1.4 * 1024 * 1024) {
      setCompanySaveError('Logo file size must be less than 1.4MB (2MB encoded limit)');
      return;
    }
    setCompanySaveError(null);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setCompanyLogoUrl(reader.result);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleSaveCompany = async (e: React.FormEvent) => {
    e.preventDefault();
    setCompanySaveError(null);
    try {
      setSaving(true);
      const validatedWebsite = assertSafeWebsiteUrl(companyWebsite, 'Corporate website URL');
      const rawLogo = companyLogoUrl.trim();
      let validatedLogo: string | undefined;
      if (rawLogo) {
        const sanitized = sanitizeSafeLogoUrl(rawLogo);
        if (!sanitized) {
          throw new Error('Logo URL must be a valid local path, http(s) URL, or PNG/JPEG/WebP/GIF data image.');
        }
        validatedLogo = sanitized;
      }
      const payload = {
        code: companyCode.trim().toUpperCase(),
        name: companyName.trim(),
        legal_name: companyLegalName.trim() || undefined,
        base_currency_code: companyCurrency,
        logo_url: validatedLogo,
        gstin: companyGstin.trim().toUpperCase() || undefined,
        pan: companyPan.trim().toUpperCase() || undefined,
        tan: companyTan.trim().toUpperCase() || undefined,
        cin: companyCin.trim().toUpperCase() || undefined,
        address_line1: companyAddress1.trim() || undefined,
        address_line2: companyAddress2.trim() || undefined,
        city: companyCity.trim() || undefined,
        state_region: companyState.trim() || undefined,
        postal_code: companyPostal.trim() || undefined,
        country_code: companyCountry.trim() || 'IND',
        contact_person: companyContactPerson.trim() || undefined,
        contact_email: companyContactEmail.trim() || undefined,
        contact_phone: companyContactPhone.trim() || undefined,
        website: validatedWebsite,
        fiscal_year_start_month: Number(companyFiscalYearStart) || 4,
        industry: companyIndustry.trim() || undefined,
        tax_regime: companyTaxRegime,
        effective_tax_rate: Math.min(0.6, Math.max(0, (Number(companyEffectiveTaxRatePct) || 25.17) / 100)),
      };

      if (editingCompany) {
        await fetchJson(`/api/master/companies/${editingCompany.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
      } else {
        await fetchJson('/api/master/companies', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }

      const msg = editingCompany
        ? `Legal entity "${companyName}" updated successfully.`
        : `Legal entity "${companyName}" registered successfully with corporate statutory books.`;
      await onSaved(msg);
      onClose();
    } catch (err: any) {
      setCompanySaveError(err.message || 'Company save failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4 overflow-y-auto">
      <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-2xl w-full p-6 shadow-2xl space-y-5 text-xs my-8 max-h-[90vh] flex flex-col border border-slate-200 dark:border-slate-800">
        <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800 shrink-0">
          <div className="flex items-center gap-2">
            <Building className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
              {editingCompany ? `Edit Legal Entity (${editingCompany.code})` : 'Register New Operating Legal Entity'}
            </h2>
          </div>
          <div className="flex items-center gap-2">
            <StatutoryRuleTrigger
              category="ALL"
              initialTab="platform"
              initialPlatformArea="BRANDING_APPEARANCE"
              label="Logo & Tax Guide"
              pageTitleHint="Legal Entities, Logos & Corporate Tax Regime"
            />
            <button
              type="button"
              onClick={onClose}
              className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-1 rounded-lg cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {companySaveError && (
          <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-500 shrink-0" />
            <span>{companySaveError}</span>
          </div>
        )}

        <form onSubmit={handleSaveCompany} autoComplete="off" className="space-y-5 overflow-y-auto pr-1 flex-1">
          {/* SECTION 1: LOGO & BRANDING */}
          <div className="bg-slate-50 dark:bg-slate-800/60 p-4 rounded-xl border border-slate-200/80 dark:border-slate-800 space-y-3">
            <div className="flex items-center justify-between">
              <label className="font-bold text-slate-800 dark:text-slate-200 text-xs flex items-center gap-1.5">
                <ImageIcon className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                <span>Entity Logo &amp; Branding</span>
              </label>
              <span className="text-[11px] text-slate-400">PNG, JPG, WebP or GIF (&lt;1.4MB)</span>
            </div>

            <div className="flex items-center gap-4 flex-wrap">
              <div className="w-16 h-16 rounded-xl border-2 border-dashed border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-2 flex items-center justify-center shrink-0 shadow-2xs">
                {companyLogoUrl ? (
                  <img
                    src={companyLogoUrl}
                    alt="Logo Preview"
                    className="w-full h-full object-contain"
                    onError={(e) => {
                      (e.target as HTMLElement).style.display = 'none';
                    }}
                  />
                ) : (
                  <Building2 className="w-7 h-7 text-slate-300" />
                )}
              </div>

              <div className="flex-1 space-y-2 min-w-[200px]">
                <div className="flex items-center gap-2 flex-wrap">
                  <input
                    type="file"
                    ref={fileInputRef}
                    onChange={handleLogoUpload}
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg text-xs font-semibold shadow-2xs cursor-pointer flex items-center gap-1.5"
                  >
                    <Upload className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                    <span>Upload File</span>
                  </button>

                  {companyLogoUrl && (
                    <button
                      type="button"
                      onClick={() => setCompanyLogoUrl('')}
                      className="px-2.5 py-1.5 text-rose-600 dark:text-rose-400 hover:text-rose-700 dark:hover:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/60 rounded-lg text-xs font-semibold cursor-pointer"
                    >
                      Clear (Inherit Org Logo)
                    </button>
                  )}
                </div>

                <input
                  type="text"
                  placeholder="Leave blank to inherit Organization Default logo, or enter /path.png / https://..."
                  value={companyLogoUrl}
                  onChange={(e) => setCompanyLogoUrl(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg text-[11px] bg-white dark:bg-slate-900"
                />
                <p className="text-[10px] text-slate-400">
                  Shared with Administration &rarr; Appearance &amp; Branding (palette, mode &amp; colour overrides live there).
                </p>
              </div>
            </div>
          </div>

          {/* SECTION 2: IDENTITY & NAMES */}
          <div className="space-y-3">
            <h3 className="font-bold uppercase tracking-wider text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 pb-1">
              Entity Identification
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Company Code *</label>
                <input
                  type="text"
                  placeholder="e.g. INTEVA-IND"
                  value={companyCode}
                  onChange={(e) => setCompanyCode(e.target.value.toUpperCase())}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono font-bold uppercase"
                  required
                  disabled={!!editingCompany}
                />
              </div>

              <div className="sm:col-span-2">
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Operating Company Name *</label>
                <input
                  type="text"
                  placeholder="e.g. Inteva Products India"
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-semibold"
                  required
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Statutory Legal Registered Name</label>
                <input
                  type="text"
                  placeholder="e.g. Inteva Products India Automotive Pvt Ltd"
                  value={companyLegalName}
                  onChange={(e) => setCompanyLegalName(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                />
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Industry / Business Vertical</label>
                <input
                  type="text"
                  placeholder="e.g. Automotive Component Manufacturing"
                  value={companyIndustry}
                  onChange={(e) => setCompanyIndustry(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                />
              </div>
            </div>
          </div>

          {/* SECTION 3: STATUTORY & TAX REGISTRATIONS */}
          <div className="space-y-3">
            <h3 className="font-bold uppercase tracking-wider text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 pb-1 flex items-center justify-between">
              <span>Statutory & Tax Compliance Registrations</span>
              <span className="text-[10px] text-indigo-600 dark:text-indigo-400 font-normal">India Statutory Requirements</span>
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                  GSTIN (GST Identification Number)
                </label>
                <input
                  type="text"
                  name="company_gstin_code"
                  autoComplete="off"
                  data-lpignore="true"
                  placeholder="e.g. 27AABCI9603R1ZM (15 chars)"
                  maxLength={15}
                  value={companyGstin}
                  onChange={(e) => setCompanyGstin(e.target.value.toUpperCase())}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono uppercase"
                />
                <span className="text-[10px] text-slate-400 mt-0.5 block">State code + PAN + Entity number + Z + Check digit</span>
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                  PAN (Permanent Account Number)
                </label>
                <input
                  type="text"
                  name="company_pan_code"
                  autoComplete="off"
                  data-lpignore="true"
                  placeholder="e.g. AABCI9603R (10 chars)"
                  maxLength={10}
                  value={companyPan}
                  onChange={(e) => setCompanyPan(e.target.value.toUpperCase())}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono uppercase"
                />
                <span className="text-[10px] text-slate-400 mt-0.5 block">10-character alphanumeric corporate PAN</span>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                  TAN (Tax Deduction & Collection Account)
                </label>
                <input
                  type="text"
                  name="company_tan_code"
                  autoComplete="off"
                  data-lpignore="true"
                  placeholder="e.g. PNEI01234F"
                  maxLength={10}
                  value={companyTan}
                  onChange={(e) => setCompanyTan(e.target.value.toUpperCase())}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono uppercase"
                />
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                  CIN (Corporate Identification Number)
                </label>
                <input
                  type="text"
                  name="company_cin_code"
                  autoComplete="off"
                  data-lpignore="true"
                  placeholder="e.g. U29253PN2008FTC132456"
                  maxLength={21}
                  value={companyCin}
                  onChange={(e) => setCompanyCin(e.target.value.toUpperCase())}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono uppercase"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start pt-1">
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                  Corporate Tax Regime (Income Tax Act, 1961)
                </label>
                <select
                  name="company_tax_regime_option"
                  autoComplete="off"
                  value={companyTaxRegime}
                  onChange={(e) => {
                    const nextRegime = e.target.value as '115BAA' | '115BAB' | 'NORMAL_25' | 'NORMAL_30';
                    setCompanyTaxRegime(nextRegime);
                    const defaultRates: Record<string, string> = {
                      '115BAA': '25.17',
                      '115BAB': '17.16',
                      NORMAL_25: '27.82',
                      NORMAL_30: '34.94',
                    };
                    setCompanyEffectiveTaxRatePct(defaultRates[nextRegime] || '25.17');
                  }}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-semibold"
                >
                  <option value="115BAA">Sec 115BAA — Domestic Concessional (25.17%)</option>
                  <option value="115BAB">Sec 115BAB — New Manufacturing (17.16%)</option>
                  <option value="NORMAL_25">Normal Slab — Turnover &le; 400 Cr (27.82%)</option>
                  <option value="NORMAL_30">Normal Corporate Rate + Surcharge (34.94%)</option>
                </select>
                <span className="text-[10px] text-slate-400 mt-0.5 block">
                  Drives Ind AS 12 / AS 22 Deferred Tax &amp; disables Sec 32(1)(iia) when 115BAA/BAB
                </span>
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                  Effective Corporate Tax Rate (%)
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  max="60"
                  value={companyEffectiveTaxRatePct}
                  onChange={(e) => setCompanyEffectiveTaxRatePct(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono"
                />
                <span className="text-[10px] text-slate-400 mt-0.5 block">
                  Inclusive of applicable surcharge &amp; 4% Health &amp; Education Cess
                </span>
              </div>
            </div>
          </div>

          {/* SECTION 4: REGISTERED OFFICE ADDRESS */}
          <div className="space-y-3">
            <h3 className="font-bold uppercase tracking-wider text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 pb-1">
              Registered Office Address
            </h3>

            <div>
              <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Address Line 1</label>
              <input
                type="text"
                placeholder="e.g. Plot No. A-12, Chakan Industrial Area, Phase II"
                value={companyAddress1}
                onChange={(e) => setCompanyAddress1(e.target.value)}
                className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
              />
            </div>

            <div>
              <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Address Line 2 / Landmark</label>
              <input
                type="text"
                placeholder="e.g. Taluka Khed, Near MIDC Industrial Hub"
                value={companyAddress2}
                onChange={(e) => setCompanyAddress2(e.target.value)}
                className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
              />
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 items-end">
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">City</label>
                <input
                  type="text"
                  placeholder="e.g. Pune"
                  value={companyCity}
                  onChange={(e) => setCompanyCity(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                />
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">State / Region</label>
                <input
                  type="text"
                  placeholder="e.g. Maharashtra"
                  value={companyState}
                  onChange={(e) => setCompanyState(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                />
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Postal / PIN Code</label>
                <input
                  type="text"
                  placeholder="e.g. 410501"
                  value={companyPostal}
                  onChange={(e) => setCompanyPostal(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono"
                />
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Country Code</label>
                <input
                  type="text"
                  placeholder="IND"
                  maxLength={3}
                  value={companyCountry}
                  onChange={(e) => setCompanyCountry(e.target.value.toUpperCase())}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono uppercase"
                />
              </div>
            </div>
          </div>

          {/* SECTION 5: PRIMARY CONTACT & WEB */}
          <div className="space-y-3">
            <h3 className="font-bold uppercase tracking-wider text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 pb-1">
              Corporate Communication & Authorized Representative
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Contact Person / Representative</label>
                <input
                  type="text"
                  placeholder="e.g. Rajiv Malhotra (Head of Operations)"
                  value={companyContactPerson}
                  onChange={(e) => setCompanyContactPerson(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                />
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Corporate Email Address</label>
                <input
                  type="email"
                  placeholder="e.g. legal.india@intevaproducts.com"
                  value={companyContactEmail}
                  onChange={(e) => setCompanyContactEmail(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Phone / Telephone Number</label>
                <input
                  type="text"
                  placeholder="e.g. +91 20 6677 8899"
                  value={companyContactPhone}
                  onChange={(e) => setCompanyContactPhone(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono"
                />
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Corporate Website URL</label>
                <input
                  type="url"
                  placeholder="e.g. https://www.intevaproducts.com"
                  value={companyWebsite}
                  onChange={(e) => setCompanyWebsite(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                />
              </div>
            </div>
          </div>

          {/* SECTION 6: FINANCIAL & STATUTORY BOOK SETTINGS */}
          <div className="space-y-3">
            <h3 className="font-bold uppercase tracking-wider text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 pb-1">
              Statutory Accounting & Currency Configuration
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Base Currency Code *</label>
                <select
                  value={companyCurrency}
                  onChange={(e) => setCompanyCurrency(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono font-bold"
                >
                  <option value="INR">INR — Indian Rupee (₹)</option>
                  <option value="USD">USD — US Dollar ($)</option>
                  <option value="EUR">EUR — Euro (€)</option>
                  <option value="GBP">GBP — British Pound (£)</option>
                  <option value="SGD">SGD — Singapore Dollar (S$)</option>
                  <option value="JPY">JPY — Japanese Yen (¥)</option>
                  <option value="AED">AED — UAE Dirham</option>
                </select>
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Fiscal Year Starting Month</label>
                <select
                  value={companyFiscalYearStart}
                  onChange={(e) => setCompanyFiscalYearStart(Number(e.target.value))}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-semibold"
                >
                  <option value={4}>April (Month 4 — India Statutory standard)</option>
                  <option value={1}>January (Month 1 — Calendar Year standard)</option>
                  <option value={7}>July (Month 7 — Mid-Year standard)</option>
                  <option value={10}>October (Month 10 — Q4 standard)</option>
                </select>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-4 border-t border-slate-100 dark:border-slate-800 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 font-medium cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 font-bold cursor-pointer shadow-xs flex items-center gap-1.5"
            >
              {saving ? (
                <>
                  <div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  <span>Saving Entity...</span>
                </>
              ) : (
                <span>{editingCompany ? 'Update Legal Entity' : 'Save Legal Entity'}</span>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
