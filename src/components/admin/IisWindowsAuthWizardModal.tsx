import React, { useMemo, useState } from 'react';
import { fetchJson } from '../../lib/api.ts';
import { appToast } from '../ui/FeedbackProvider.tsx';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Copy,
  Download,
  FlaskConical,
  KeyRound,
  Link2,
  Server,
  ShieldCheck,
  Sparkles,
  Terminal,
  X,
  XCircle,
} from 'lucide-react';

interface ProbeCheck {
  id: string;
  label: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  detail: string;
}

export interface IisWindowsAuthWizardModalProps {
  isOpen: boolean;
  onClose: () => void;
  canModifyAuth: boolean;
  initialConfig: Record<string, any>;
  initialEnabled: boolean;
  hasExistingSecret: boolean;
  onConfigSaved: () => Promise<void>;
  onNavigateToIdentities: () => void;
}

function generateRandomHexSecret(bytes = 32): string {
  const arr = new Uint8Array(bytes);
  window.crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function escapePsSingle(val: string): string {
  return String(val || '').replace(/'/g, "''");
}

function escapeXmlAttr(val: string): string {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function downloadTextFile(filename: string, content: string, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

const STEP_LABELS = [
  { step: 1, title: 'Topology & AD Scope' },
  { step: 2, title: 'Secret & App Policy' },
  { step: 3, title: 'IIS Script & web.config' },
  { step: 4, title: 'Live Handshake Probe' },
] as const;

export const IisWindowsAuthWizardModal: React.FC<IisWindowsAuthWizardModalProps> = ({
  isOpen,
  onClose,
  canModifyAuth,
  initialConfig,
  initialEnabled,
  hasExistingSecret,
  onConfigSaved,
  onNavigateToIdentities,
}) => {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);

  // Step 1 — Topology & AD Rules
  const [topology, setTopology] = useState<'iis_arr' | 'iisnode'>(
    initialConfig.allowNamedPipeChannel ? 'iisnode' : 'iis_arr'
  );
  const [iisSiteName, setIisSiteName] = useState('AssetPlus');
  const [iisSitePath, setIisSitePath] = useState('C:\\inetpub\\assetplus');
  const [backendTargetUrl, setBackendTargetUrl] = useState('http://127.0.0.1:3000');
  const [trustedIpsText, setTrustedIpsText] = useState(
    Array.isArray(initialConfig.trustedProxyIps) && initialConfig.trustedProxyIps.length > 0
      ? initialConfig.trustedProxyIps.join(', ')
      : '127.0.0.1, ::1'
  );
  const [allowedDomainsText, setAllowedDomainsText] = useState(
    Array.isArray(initialConfig.allowedDomains) ? initialConfig.allowedDomains.join(', ') : ''
  );
  const [requireDomainQualification, setRequireDomainQualification] = useState(
    initialConfig.requireDomainQualification !== false
  );
  const [recordUnmappedAsPending, setRecordUnmappedAsPending] = useState(
    initialConfig.recordUnmappedAsPending !== false
  );

  // Step 2 — Secret & App Policy
  const [proxyAuthMode, setProxyAuthMode] = useState<'shared_secret' | 'hmac_sha256'>(
    topology === 'iis_arr' && initialConfig.proxyAuthMode !== 'hmac_sha256'
      ? 'shared_secret'
      : initialConfig.proxyAuthMode === 'hmac_sha256'
      ? 'hmac_sha256'
      : 'shared_secret'
  );
  const [identityHeaderName, setIdentityHeaderName] = useState(
    String(initialConfig.identityHeaderName || 'x-iis-logon-user')
  );
  const [proxyTokenHeaderName, setProxyTokenHeaderName] = useState(
    String(initialConfig.proxyTokenHeaderName || 'x-assetplus-iis-proxy-token')
  );
  const [enableImmediately, setEnableImmediately] = useState<boolean>(true);
  const [generatedSecret, setGeneratedSecret] = useState('');
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policySaved, setPolicySaved] = useState(false);

  // Step 4 — Verification
  const [testingReadiness, setTestingReadiness] = useState(false);
  const [readinessResult, setReadinessResult] = useState<{
    ok: boolean;
    configStatus: string;
    message: string;
    checks?: ProbeCheck[];
  } | null>(null);
  const [probingHeaders, setProbingHeaders] = useState(false);
  const [probeResult, setProbeResult] = useState<{
    ok: boolean;
    directNodeDetected: boolean;
    summary: string;
    detectedIdentity: { canonicalSubject: string; domain: string; accountName: string } | null;
    checks: ProbeCheck[];
  } | null>(null);

  const parsedTrustedIps = useMemo(
    () =>
      trustedIpsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    [trustedIpsText]
  );

  const hasNonLoopbackIp = useMemo(() => {
    const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
    return parsedTrustedIps.some((ip) => !loopback.has(ip.toLowerCase()));
  }, [parsedTrustedIps]);

  const effectiveProxyMode = hasNonLoopbackIp ? 'hmac_sha256' : proxyAuthMode;

  const toIisServerVarName = (hdr: string) =>
    `HTTP_${String(hdr || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '_')}`;

  const serverVarUser = toIisServerVarName(identityHeaderName || 'x-iis-logon-user');
  const serverVarToken = toIisServerVarName(
    proxyTokenHeaderName || 'x-assetplus-iis-proxy-token'
  );

  const effectiveSecretToken =
    generatedSecret.trim() || '<REPLACE_WITH_YOUR_VAULT_PROXY_SECRET>';
  const hasRealGeneratedSecret = Boolean(generatedSecret.trim());

  const generatedWebConfigSnippet = useMemo(() => {
    const targetBase = backendTargetUrl.trim().replace(/\/+$/, '') || 'http://127.0.0.1:3000';
    return `<!-- Add inside <configuration><system.webServer><rewrite><rules> BEFORE generic NodeBackendApi rule -->
<rule name="IISWindowsAuthLoginProxy" stopProcessing="true">
  <match url="^api/auth/iis/login$" ignoreCase="true" />
  <serverVariables>
    <set name="${escapeXmlAttr(serverVarUser)}" value="{LOGON_USER}" replace="true" />
    <set name="${escapeXmlAttr(serverVarToken)}" value="${escapeXmlAttr(effectiveSecretToken)}" replace="true" />
    <set name="HTTP_X_FORWARDED_PROTO" value="https" replace="false" />
  </serverVariables>
  <action type="Rewrite" url="${escapeXmlAttr(targetBase)}/api/auth/iis/login" />
</rule>

<!-- Harden standard NodeBackendApi rule by stripping any spoofed IIS headers on all other /api/* routes -->
<rule name="NodeBackendApi" stopProcessing="true">
  <match url="^api/(.*)" />
  <serverVariables>
    <set name="${escapeXmlAttr(serverVarUser)}" value="" replace="true" />
    <set name="${escapeXmlAttr(serverVarToken)}" value="" replace="true" />
    <set name="HTTP_X_FORWARDED_PROTO" value="https" replace="false" />
  </serverVariables>
  <action type="Rewrite" url="${escapeXmlAttr(targetBase)}/api/{R:1}" />
</rule>`;
  }, [backendTargetUrl, effectiveSecretToken, serverVarToken, serverVarUser]);

  const generatedPowerShellScript = useMemo(() => {
    const site = escapePsSingle(iisSiteName.trim() || 'AssetPlus');
    const siteDir = escapePsSingle(iisSitePath.trim() || 'C:\\inetpub\\assetplus');
    const backend = escapePsSingle(
      backendTargetUrl.trim().replace(/\/+$/, '') || 'http://127.0.0.1:3000'
    );
    const sec = escapePsSingle(effectiveSecretToken);
    const svUser = escapePsSingle(serverVarUser);
    const svToken = escapePsSingle(serverVarToken);
    const backendXml = escapePsSingle(escapeXmlAttr(backendTargetUrl.trim().replace(/\/+$/, '') || 'http://127.0.0.1:3000'));
    const secXml = escapePsSingle(escapeXmlAttr(effectiveSecretToken));
    const svUserXml = escapePsSingle(escapeXmlAttr(serverVarUser));
    const svTokenXml = escapePsSingle(escapeXmlAttr(serverVarToken));

    return `#Requires -RunAsAdministrator
<#
  AssetPlus Enterprise — Automated IIS Windows Authentication Setup Script
  Generated by AssetPlus Authentication Wizard

  What this script configures cleanly on Windows Server / IIS:
   1. Enables IIS Windows Authentication (Web-Windows-Auth) if not already installed
   2. Enables ARR Reverse Proxy pass-through on the server
   3. Unlocks per-location anonymous/windows authentication controls
   4. Keeps Anonymous Auth ON at '${site}' root (so local login & assets show zero NTLM popups)
   5. Enables Windows Authentication (Negotiate + NTLM) strictly on '/api/auth/iis/login'
   6. Whitelists ${serverVarUser} & ${serverVarToken} in URL Rewrite allowedServerVariables
   7. Updates '${siteDir}\\web.config' with hardened anti-spoofing rewrite rules
#>

$ErrorActionPreference = 'Stop'
$SiteName      = '${site}'
$SitePath      = '${siteDir}'
$BackendUrl    = '${backend}'
$ProxyToken    = '${sec}'
$BackendUrlXml = '${backendXml}'
$ProxyTokenXml = '${secXml}'
$SvUserXml     = '${svUserXml}'
$SvTokenXml    = '${svTokenXml}'

if ($ProxyToken -like '*REPLACE_WITH*') {
    Write-Warning 'Please replace $ProxyToken / $ProxyTokenXml with the exact Trusted Proxy Shared Secret saved in AssetPlus Secret Vault before running in production.'
}

Import-Module WebAdministration

# 1. Install IIS Windows Authentication feature if available (Windows Server / Windows 10-11 Pro)
if (Get-Command Install-WindowsFeature -ErrorAction SilentlyContinue) {
    $feat = Get-WindowsFeature -Name Web-Windows-Auth -ErrorAction SilentlyContinue
    if ($feat -and -not $feat.Installed) {
        Write-Host 'Installing IIS Web-Windows-Auth feature...' -ForegroundColor Cyan
        Install-WindowsFeature -Name Web-Windows-Auth | Out-Null
    }
} elseif (Get-Command Enable-WindowsOptionalFeature -ErrorAction SilentlyContinue) {
    $opt = Get-WindowsOptionalFeature -Online -FeatureName IIS-WindowsAuthentication -ErrorAction SilentlyContinue
    if ($opt -and $opt.State -ne 'Enabled') {
        Write-Host 'Enabling IIS-WindowsAuthentication optional feature...' -ForegroundColor Cyan
        Enable-WindowsOptionalFeature -Online -FeatureName IIS-WindowsAuthentication -NoRestart | Out-Null
    }
}

$appcmd = "$env:SystemRoot\\System32\\inetsrv\\appcmd.exe"
if (-not (Test-Path $appcmd)) { throw "IIS appcmd.exe not found at $appcmd. Ensure IIS is installed." }

# 2. Enable ARR Server Proxy (for Reverse Proxy to $BackendUrl)
try {
    & $appcmd set config -section:system.webServer/proxy /enabled:"True" /commit:apphost | Out-Null
} catch {
    Write-Warning 'Could not toggle system.webServer/proxy (verify ARR 3.0 is installed).'
}

# 3. Unlock Authentication Sections for scoped /api/auth/iis/login binding
& $appcmd unlock config -section:system.webServer/security/authentication/anonymousAuthentication | Out-Null
& $appcmd unlock config -section:system.webServer/security/authentication/windowsAuthentication | Out-Null

# 4. Root site keeps Anonymous Auth ON and Windows Auth OFF (prevents browser popups on local login/static assets)
& $appcmd set config "$SiteName" -section:system.webServer/security/authentication/anonymousAuthentication /enabled:"True" /commit:apphost | Out-Null
& $appcmd set config "$SiteName" -section:system.webServer/security/authentication/windowsAuthentication /enabled:"False" /commit:apphost | Out-Null

# 5. Scope Windows Integrated Authentication strictly to /api/auth/iis/login
& $appcmd set config "$SiteName/api/auth/iis/login" -section:system.webServer/security/authentication/anonymousAuthentication /enabled:"False" /commit:apphost | Out-Null
& $appcmd set config "$SiteName/api/auth/iis/login" -section:system.webServer/security/authentication/windowsAuthentication /enabled:"True" /commit:apphost | Out-Null

# 6. Register allowedServerVariables in IIS URL Rewrite
foreach ($sv in @('${svUser}', '${svToken}', 'HTTP_X_FORWARDED_PROTO')) {
    $existing = & $appcmd list config -section:system.webServer/rewrite/allowedServerVariables
    if ($existing -notmatch [regex]::Escape($sv)) {
        & $appcmd set config -section:system.webServer/rewrite/allowedServerVariables /+"[name='$sv']" /commit:apphost | Out-Null
    }
}

# 7. Patch web.config rewrite rules cleanly (idempotent XML update using literal templates)
$webConfigPath = Join-Path $SitePath 'web.config'
if (Test-Path $webConfigPath) {
    Copy-Item $webConfigPath "$webConfigPath.bak-$(Get-Date -Format 'yyyyMMddHHmmss')"
    [xml]$xml = Get-Content $webConfigPath
    $rulesNode = $xml.configuration.'system.webServer'.rewrite.rules
    if ($null -eq $rulesNode) { throw 'Missing <rewrite><rules> node in web.config.' }

    # Remove old copies if re-running script
    @($rulesNode.rule | Where-Object { $_.name -in @('IISWindowsAuthLoginProxy', 'NodeBackendApi') }) | ForEach-Object {
        [void]$rulesNode.RemoveChild($_)
    }

    $iisRuleXml = @'
<rule name="IISWindowsAuthLoginProxy" stopProcessing="true">
  <match url="^api/auth/iis/login$" ignoreCase="true" />
  <serverVariables>
    <set name="__SV_USER__" value="{LOGON_USER}" replace="true" />
    <set name="__SV_TOKEN__" value="__PROXY_TOKEN__" replace="true" />
    <set name="HTTP_X_FORWARDED_PROTO" value="https" replace="false" />
  </serverVariables>
  <action type="Rewrite" url="__BACKEND_URL__/api/auth/iis/login" />
</rule>
'@.Replace('__SV_USER__', $SvUserXml).Replace('__SV_TOKEN__', $SvTokenXml).Replace('__PROXY_TOKEN__', $ProxyTokenXml).Replace('__BACKEND_URL__', $BackendUrlXml)

    $apiRuleXml = @'
<rule name="NodeBackendApi" stopProcessing="true">
  <match url="^api/(.*)" />
  <serverVariables>
    <set name="__SV_USER__" value="" replace="true" />
    <set name="__SV_TOKEN__" value="" replace="true" />
    <set name="HTTP_X_FORWARDED_PROTO" value="https" replace="false" />
  </serverVariables>
  <action type="Rewrite" url="__BACKEND_URL__/api/{R:1}" />
</rule>
'@.Replace('__SV_USER__', $SvUserXml).Replace('__SV_TOKEN__', $SvTokenXml).Replace('__BACKEND_URL__', $BackendUrlXml)

    $frag1 = $xml.CreateDocumentFragment(); $frag1.InnerXml = $iisRuleXml
    $frag2 = $xml.CreateDocumentFragment(); $frag2.InnerXml = $apiRuleXml
    $firstRule = $rulesNode.SelectSingleNode("rule[@name='StaticAssets']")
    if ($firstRule) {
        [void]$rulesNode.InsertBefore($frag1, $firstRule)
        [void]$rulesNode.InsertBefore($frag2, $firstRule)
    } else {
        [void]$rulesNode.AppendChild($frag1)
        [void]$rulesNode.AppendChild($frag2)
    }
    $xml.Save($webConfigPath)
    Write-Host "Updated $webConfigPath cleanly (backup created)." -ForegroundColor Green
} else {
    Write-Warning "web.config not found at $webConfigPath. Paste the generated XML rules into your site's web.config manually."
}

iisreset /noforce
Write-Host 'IIS Windows Authentication configuration completed.' -ForegroundColor Green
`;
  }, [backendTargetUrl, effectiveSecretToken, iisSiteName, iisSitePath, serverVarToken, serverVarUser]);

  if (!isOpen) return null;

  const handleCopy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      appToast.success(`${label} copied.`);
    } catch {
      appToast.info(`Copy manually from the preview box.`);
    }
  };

  const handleGenerateAndSavePolicy = async () => {
    if (!canModifyAuth) return;
    setSavingPolicy(true);
    try {
      const secretToSave = generatedSecret.trim() || (!hasExistingSecret ? generateRandomHexSecret(32) : '');
      if (secretToSave && !generatedSecret.trim()) {
        setGeneratedSecret(secretToSave);
      }

      const payloadConfig = {
        ...initialConfig,
        identityHeaderName: identityHeaderName.trim() || 'x-iis-logon-user',
        proxyAuthMode: effectiveProxyMode,
        proxyTokenHeaderName: proxyTokenHeaderName.trim() || 'x-assetplus-iis-proxy-token',
        proxyTimestampHeaderName: initialConfig.proxyTimestampHeaderName || 'x-assetplus-iis-proxy-ts',
        trustedProxyIps: parsedTrustedIps.length > 0 ? parsedTrustedIps : ['127.0.0.1', '::1'],
        allowedDomains: allowedDomainsText
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        allowNamedPipeChannel: topology === 'iisnode',
        requireDomainQualification,
        recordUnmappedAsPending,
      };

      const res = await fetchJson<{
        success: boolean;
        validation?: { valid: boolean; errors?: string[]; warnings?: string[] };
      }>('/api/admin/auth/providers/IIS_WINDOWS_AUTH', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: enableImmediately,
          config: payloadConfig,
          secretValue: secretToSave || undefined,
        }),
      });

      setPolicySaved(true);
      await onConfigSaved();
      appToast.success('IIS Windows Authentication policy & Secret Vault entry saved.');
      if (res?.validation?.warnings?.length) {
        appToast.info(res.validation.warnings[0]);
      }
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to save IIS Windows Authentication configuration.');
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleRunReadiness = async () => {
    setTestingReadiness(true);
    try {
      const res = await fetchJson<{
        ok: boolean;
        configStatus: string;
        message: string;
        checks?: ProbeCheck[];
      }>('/api/admin/auth/providers/IIS_WINDOWS_AUTH/test', { method: 'POST' });
      setReadinessResult(res);
      await onConfigSaved();
    } catch (err: any) {
      setReadinessResult({
        ok: false,
        configStatus: 'UNAVAILABLE',
        message: err?.message || 'Readiness check failed.',
      });
    } finally {
      setTestingReadiness(false);
    }
  };

  const handleRunHeaderProbe = async () => {
    setProbingHeaders(true);
    try {
      const res = await fetchJson<{
        ok: boolean;
        directNodeDetected: boolean;
        summary: string;
        detectedIdentity: { canonicalSubject: string; domain: string; accountName: string } | null;
        checks: ProbeCheck[];
      }>('/api/admin/auth/providers/IIS_WINDOWS_AUTH/probe-headers', { method: 'POST' });
      setProbeResult(res);
    } catch (err: any) {
      appToast.error(err?.message || 'Unable to run live header probe.');
    } finally {
      setProbingHeaders(false);
    }
  };

  const renderCheckRow = (c: ProbeCheck) => {
    const Icon =
      c.status === 'PASS' ? CheckCircle2 : c.status === 'WARN' ? AlertTriangle : XCircle;
    const tone =
      c.status === 'PASS'
        ? 'text-emerald-600 dark:text-emerald-400'
        : c.status === 'WARN'
        ? 'text-amber-600 dark:text-amber-400'
        : 'text-rose-600 dark:text-rose-400';
    return (
      <div
        key={c.id}
        className="flex items-start gap-2.5 p-2.5 rounded-lg border border-slate-200 dark:border-slate-700/80 bg-white dark:bg-slate-900/70 text-xs"
      >
        <Icon className={`w-4 h-4 shrink-0 mt-0.5 ${tone}`} />
        <div className="min-w-0">
          <div className="font-semibold text-slate-900 dark:text-slate-100">{c.label}</div>
          <div className="text-slate-600 dark:text-slate-300 mt-0.5 leading-snug">{c.detail}</div>
        </div>
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="IIS Windows Authentication Setup Wizard"
    >
      <div className="w-full max-w-3xl max-h-[92vh] flex flex-col ap-surface border rounded-xl shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b ap-divider flex items-center justify-between bg-slate-900 text-white shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center">
              <Server className="w-4 h-4 text-indigo-300" />
            </div>
            <div>
              <h2 className="text-sm font-bold leading-tight">
                IIS Windows Authentication Setup Wizard
              </h2>
              <p className="text-[11px] text-slate-300 mt-0.5">
                Configure app Secret Vault + generate hardened Windows Server / IIS scripts in 4 steps
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 cursor-pointer"
            aria-label="Close wizard"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Stepper */}
        <div className="px-5 py-3 border-b ap-divider bg-slate-50 dark:bg-slate-900/60 grid grid-cols-2 sm:grid-cols-4 gap-2 shrink-0">
          {STEP_LABELS.map((item) => {
            const active = step === item.step;
            const done = step > item.step || (item.step === 2 && policySaved);
            return (
              <button
                key={item.step}
                type="button"
                onClick={() => setStep(item.step as 1 | 2 | 3 | 4)}
                className={`flex items-center gap-2 px-2.5 py-2 rounded-lg border text-left transition cursor-pointer ${
                  active
                    ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-200'
                    : 'border-slate-200 dark:border-slate-700/70 bg-white dark:bg-slate-900/40 text-slate-600 dark:text-slate-300 hover:border-slate-300'
                }`}
              >
                <span
                  className={`w-5 h-5 rounded-full text-[11px] font-bold flex items-center justify-center shrink-0 ${
                    active
                      ? 'bg-indigo-600 text-white'
                      : done
                      ? 'bg-emerald-500 text-white'
                      : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200'
                  }`}
                >
                  {item.step}
                </span>
                <span className="text-[11px] font-semibold truncate">{item.title}</span>
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4 text-xs flex-1">
          {step === 1 && (
            <div className="space-y-4">
              <div className="p-3 rounded-lg bg-sky-50 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-800/70 text-sky-900 dark:text-sky-200">
                Describe how IIS connects to Node.js and which Active Directory domain(s) should be allowed to sign in.
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setTopology('iis_arr')}
                  className={`p-3 rounded-lg border text-left cursor-pointer transition ${
                    topology === 'iis_arr'
                      ? 'border-indigo-500 bg-indigo-50/70 dark:bg-indigo-950/40'
                      : 'border-slate-200 dark:border-slate-700 hover:border-slate-300'
                  }`}
                >
                  <div className="font-bold text-slate-900 dark:text-slate-100">
                    IIS ARR Reverse Proxy (Recommended)
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                    IIS terminates Kerberos/NTLM &amp; HTTPS, then forwards requests to Node on 127.0.0.1:3000.
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setTopology('iisnode')}
                  className={`p-3 rounded-lg border text-left cursor-pointer transition ${
                    topology === 'iisnode'
                      ? 'border-indigo-500 bg-indigo-50/70 dark:bg-indigo-950/40'
                      : 'border-slate-200 dark:border-slate-700 hover:border-slate-300'
                  }`}
                >
                  <div className="font-bold text-slate-900 dark:text-slate-100">
                    Native iisnode (Named Pipe)
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                    IIS spawns Node worker processes directly over Windows named pipes (\\.\pipe\...).
                  </div>
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    IIS Website Name
                  </label>
                  <input
                    type="text"
                    value={iisSiteName}
                    onChange={(e) => setIisSiteName(e.target.value)}
                    placeholder="AssetPlus"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    IIS Site Physical Path
                  </label>
                  <input
                    type="text"
                    value={iisSitePath}
                    onChange={(e) => setIisSitePath(e.target.value)}
                    placeholder="C:\inetpub\assetplus"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Node Backend Loopback URL
                  </label>
                  <input
                    type="text"
                    value={backendTargetUrl}
                    onChange={(e) => setBackendTargetUrl(e.target.value)}
                    placeholder="http://127.0.0.1:3000"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Trusted Proxy IPs (comma-separated)
                  </label>
                  <input
                    type="text"
                    value={trustedIpsText}
                    onChange={(e) => setTrustedIpsText(e.target.value)}
                    placeholder="127.0.0.1, ::1"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Allowed Active Directory Domains (comma-separated, leave blank for any domain)
                  </label>
                  <input
                    type="text"
                    value={allowedDomainsText}
                    onChange={(e) => setAllowedDomainsText(e.target.value)}
                    placeholder="INTEVA, CORP"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                  />
                </div>
              </div>

              <div className="flex flex-wrap gap-4 pt-1">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={requireDomainQualification}
                    onChange={(e) => setRequireDomainQualification(e.target.checked)}
                  />
                  <span>Require DOMAIN\username or user@domain</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={recordUnmappedAsPending}
                    onChange={(e) => setRecordUnmappedAsPending(e.target.checked)}
                  />
                  <span>Queue unmapped Windows logins for Admin Approval</span>
                </label>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-4">
              <div className="p-3 rounded-lg bg-indigo-50 dark:bg-indigo-950/35 border border-indigo-200 dark:border-indigo-800/70 text-indigo-900 dark:text-indigo-200 flex items-start gap-2.5">
                <KeyRound className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  AssetPlus stores an encrypted proxy channel secret in its <strong>Secret Vault</strong> so external clients cannot spoof <code className="font-mono">{identityHeaderName}</code> directly against Node.js.
                </div>
              </div>

              {hasNonLoopbackIp && (
                <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 text-amber-800 dark:text-amber-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    Non-loopback proxy IP detected: security policy automatically enforces <strong>HMAC-SHA256</strong> channel verification (requiring a signing module/reverse proxy). Use <code>127.0.0.1, ::1</code> when IIS runs on the same server for native URL Rewrite support.
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Proxy Channel Auth Mode
                  </label>
                  <select
                    disabled={hasNonLoopbackIp}
                    value={effectiveProxyMode}
                    onChange={(e) =>
                      setProxyAuthMode(e.target.value as 'shared_secret' | 'hmac_sha256')
                    }
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs disabled:opacity-60"
                  >
                    <option value="shared_secret">
                      Shared Proxy Channel Secret (Standard IIS ARR URL Rewrite)
                    </option>
                    <option value="hmac_sha256">
                      HMAC-SHA256 + Timestamp (Custom Signing Proxy)
                    </option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Identity Header Name
                  </label>
                  <input
                    type="text"
                    value={identityHeaderName}
                    onChange={(e) => setIdentityHeaderName(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Proxy Proof Header Name
                  </label>
                  <input
                    type="text"
                    value={proxyTokenHeaderName}
                    onChange={(e) => setProxyTokenHeaderName(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                  />
                </div>
                <div className="sm:col-span-2">
                  <div className="flex items-center justify-between mb-1">
                    <label className="font-semibold text-slate-700 dark:text-slate-300">
                      Proxy Channel Secret (256-bit)
                      {hasExistingSecret && !generatedSecret && (
                        <span className="ml-2 text-emerald-600 dark:text-emerald-400 font-normal">
                          Already saved in Secret Vault
                        </span>
                      )}
                    </label>
                    <button
                      type="button"
                      onClick={() => setGeneratedSecret(generateRandomHexSecret(32))}
                      className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400 font-semibold hover:underline cursor-pointer"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>{hasExistingSecret ? 'Rotate / Generate New Secret' : 'Generate 256-bit Secret'}</span>
                    </button>
                  </div>
                  <input
                    type="text"
                    value={generatedSecret}
                    onChange={(e) => setGeneratedSecret(e.target.value)}
                    placeholder={
                      hasExistingSecret
                        ? 'Leave blank to keep existing Vault secret, or click Generate to inject into Step 3 script'
                        : 'Click "Generate 256-bit Secret" or paste a 12+ character high-entropy secret'
                    }
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                  />
                </div>
              </div>

              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={enableImmediately}
                  onChange={(e) => setEnableImmediately(e.target.checked)}
                />
                <span>Enable &ldquo;Sign in with Windows Domain (IIS SSO)&rdquo; button on Login screen</span>
              </label>

              <div className="flex items-center justify-between pt-2">
                <span className="text-[11px] text-slate-500">
                  {policySaved
                    ? 'Policy saved cleanly to Secret Vault & database.'
                    : 'Click Save to write the app policy & secret before generating the IIS script.'}
                </span>
                <button
                  type="button"
                  disabled={!canModifyAuth || savingPolicy}
                  onClick={handleGenerateAndSavePolicy}
                  className="px-4 py-2 rounded-lg ap-btn-primary font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <ShieldCheck className="w-4 h-4" />
                  <span>{savingPolicy ? 'Saving...' : 'Save Policy & Vault Secret'}</span>
                </button>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-4">
              {!hasRealGeneratedSecret && (
                <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 text-amber-800 dark:text-amber-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    For security, existing Vault secrets cannot be read back from the server. If you want the exact token pre-filled inside the PowerShell script, generate/rotate a secret in <strong>Step 2</strong> — otherwise replace <code className="font-mono">&lt;REPLACE_WITH_YOUR_VAULT_PROXY_SECRET&gt;</code> manually after download.
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-bold text-slate-900 dark:text-slate-100">
                    <Terminal className="w-4 h-4 text-indigo-500" />
                    <span>Option A: Elevated PowerShell Installer (setup-iis-windows-auth.ps1)</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleCopy(generatedPowerShellScript, 'PowerShell script')}
                      className="px-2.5 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Copy className="w-3.5 h-3.5" /> Copy
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        downloadTextFile('setup-iis-windows-auth.ps1', generatedPowerShellScript)
                      }
                      className="px-2.5 py-1.5 rounded-md ap-btn-primary inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" /> Download .ps1
                    </button>
                  </div>
                </div>
                <pre className="p-3 rounded-lg bg-slate-950 text-slate-200 font-mono text-[11px] overflow-x-auto max-h-56 border border-slate-800 leading-relaxed">
                  {generatedPowerShellScript}
                </pre>
              </div>

              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-bold text-slate-900 dark:text-slate-100">
                    Option B: web.config &lt;rewrite&gt;&lt;rules&gt; Snippet (Reference)
                  </div>
                  <button
                    type="button"
                    onClick={() => handleCopy(generatedWebConfigSnippet, 'web.config XML rules')}
                    className="px-2.5 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" /> Copy XML
                  </button>
                </div>
                <pre className="p-3 rounded-lg bg-slate-950 text-amber-200 font-mono text-[11px] overflow-x-auto max-h-44 border border-slate-800 leading-relaxed">
                  {generatedWebConfigSnippet}
                </pre>
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="space-y-4">
              <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300">
                After running <code className="font-mono">setup-iis-windows-auth.ps1</code> on Windows Server and opening AssetPlus through IIS, run the two checks below and link Active Directory accounts.
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={testingReadiness}
                  onClick={handleRunReadiness}
                  className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <FlaskConical className="w-3.5 h-3.5 text-indigo-500" />
                  <span>{testingReadiness ? 'Checking...' : 'Run Readiness Check'}</span>
                </button>
                <button
                  type="button"
                  disabled={probingHeaders}
                  onClick={handleRunHeaderProbe}
                  className="px-3.5 py-2 rounded-lg ap-btn-primary font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>{probingHeaders ? 'Probing...' : 'Probe Live IIS Proxy Headers'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onNavigateToIdentities();
                  }}
                  className="px-3.5 py-2 rounded-lg border border-indigo-300 dark:border-indigo-700 text-indigo-700 dark:text-indigo-300 font-semibold hover:bg-indigo-50 dark:hover:bg-indigo-950/40 inline-flex items-center gap-1.5 cursor-pointer ml-auto"
                >
                  <Link2 className="w-3.5 h-3.5" />
                  <span>Link AD Users ({'DOMAIN\\user'})</span>
                </button>
              </div>

              {readinessResult && (
                <div className="space-y-2">
                  <div className="font-bold text-slate-800 dark:text-slate-200">
                    App &amp; Host Readiness ({readinessResult.configStatus})
                  </div>
                  <div className="text-slate-600 dark:text-slate-300">{readinessResult.message}</div>
                  {readinessResult.checks?.map(renderCheckRow)}
                </div>
              )}

              {probeResult && (
                <div className="space-y-2">
                  <div className="font-bold text-slate-800 dark:text-slate-200">
                    Live HTTP Proxy Header Probe
                  </div>
                  <div
                    className={`p-2.5 rounded-lg border text-xs ${
                      probeResult.ok
                        ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                        : probeResult.directNodeDetected
                        ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200'
                        : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
                    }`}
                  >
                    {probeResult.summary}
                  </div>
                  {probeResult.checks.map(renderCheckRow)}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer navigation */}
        <div className="px-5 py-3.5 border-t ap-divider bg-slate-50 dark:bg-slate-900/60 flex items-center justify-between shrink-0">
          <button
            type="button"
            disabled={step === 1}
            onClick={() => setStep((s) => (s > 1 ? ((s - 1) as 1 | 2 | 3 | 4) : s))}
            className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
          >
            <ArrowLeft className="w-3.5 h-3.5" /> Back
          </button>

          <div className="flex items-center gap-2">
            {step < 4 ? (
              <button
                type="button"
                onClick={() => setStep((s) => (s < 4 ? ((s + 1) as 1 | 2 | 3 | 4) : s))}
                className="px-4 py-1.5 rounded-lg ap-btn-primary text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
              >
                <span>Next Step</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-1.5 rounded-lg ap-btn-primary text-xs font-semibold cursor-pointer"
              >
                Done
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
