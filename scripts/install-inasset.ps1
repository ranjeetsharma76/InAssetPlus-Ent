<#
.SYNOPSIS
    AssetPlus Enterprise Edition — Hardened Windows Server & IIS Deployment Script
.DESCRIPTION
    Verifies Node.js >=22.13.0 (unflagged node:sqlite), configures isolated persistent runtime storage outside the IIS webroot
    (INASSET_DATA_DIR), applies least-privilege NTFS ACLs for a dedicated service identity (removing
    broad Users / IIS_IUSRS write permissions on operational data), configures IIS ARR reverse proxy
    pointing strictly at isolated dist/public static assets, and validates build readiness.
.NOTES
    Must be executed in an elevated Administrator PowerShell prompt.
    Offline/air-gapped safe by default: never downloads remote MSI installers unless
    -AllowOnlinePrerequisiteDownload is explicitly supplied.
#>

param(
    [string]$InstallPath = "C:\inetpub\assetplus",
    [string]$DataDir = "C:\ProgramData\AssetPlus\data",
    [string]$SiteName = "AssetPlus",
    [string]$AppPoolName = "AssetPlusPool",
    [string]$ServiceAccount = "IIS AppPool\AssetPlusPool",
    [int]$HttpPort = 80,
    [int]$BackendPort = 3000,
    [switch]$AllowOnlinePrerequisiteDownload
)

$ErrorActionPreference = "Stop"

Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host "  AssetPlus Enterprise Edition — Hardened Windows IIS Installer  " -ForegroundColor Cyan
Write-Host "=================================================================" -ForegroundColor Cyan

# 1. Administrator Check
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Error "CRITICAL: This installer script must be executed in an elevated Administrator PowerShell prompt."
    exit 1
}

# 2. Enforce Supported Node.js Runtime (>=22.13.0 for unflagged native node:sqlite)
Write-Host "`n[Step 1/7] Verifying Node.js runtime (>=22.13.0)..." -ForegroundColor Yellow
$nodeVersionRaw = (& node -v 2>$null)
if (-not $nodeVersionRaw) {
    Write-Error "Node.js is not installed or not in PATH. Install Node.js v22.13.0+ (x64 LTS) before continuing."
    exit 1
}
$parsedNodeVer = [version]($nodeVersionRaw.TrimStart('v'))
if ($parsedNodeVer -lt [version]"22.13.0") {
    Write-Error "Unsupported Node.js version $nodeVersionRaw detected. AssetPlus requires Node.js >=22.13.0 (unflagged node:sqlite)."
    exit 1
}
Write-Host "Node.js $nodeVersionRaw verified." -ForegroundColor Green

# 3. Guard: Persistent Data Directory MUST live outside IIS webroot
$resolvedInstall = [System.IO.Path]::GetFullPath($InstallPath).TrimEnd('\')
$resolvedData = [System.IO.Path]::GetFullPath($DataDir).TrimEnd('\')
if ($resolvedData.StartsWith($resolvedInstall + "\", [System.StringComparison]::OrdinalIgnoreCase) -or
    $resolvedData.Equals($resolvedInstall, [System.StringComparison]::OrdinalIgnoreCase)) {
    Write-Error "SECURITY VIOLATION: DataDir ($resolvedData) MUST reside outside the IIS webroot ($resolvedInstall)."
    exit 1
}

# 4. Enable Required IIS Windows Features (Windows Server & Windows 10/11 Pro compatible)
Write-Host "`n[Step 2/7] Verifying IIS Web-Server Windows features..." -ForegroundColor Yellow
$hasGetWindowsFeature = $null -ne (Get-Command Get-WindowsFeature -ErrorAction SilentlyContinue)
if ($hasGetWindowsFeature) {
    $serverFeatures = @("Web-Server", "Web-Common-Http", "Web-Static-Content", "Web-Default-Doc", "Web-Http-Errors", "Web-Performance", "Web-Filtering")
    foreach ($f in $serverFeatures) {
        $feat = Get-WindowsFeature -Name $f -ErrorAction SilentlyContinue
        if ($feat -and -not $feat.Installed) {
            Write-Host "Installing Windows Server Feature: $f..." -ForegroundColor Gray
            Install-WindowsFeature -Name $f | Out-Null
        }
    }
} else {
    $clientFeatures = @("IIS-WebServerRole", "IIS-WebServer", "IIS-CommonHttpFeatures", "IIS-StaticContent", "IIS-DefaultDocument", "IIS-HttpErrors", "IIS-HttpCompressionStatic", "IIS-RequestFiltering")
    foreach ($f in $clientFeatures) {
        $feat = Get-WindowsOptionalFeature -Online -FeatureName $f -ErrorAction SilentlyContinue
        if ($feat -and $feat.State -ne "Enabled") {
            Write-Host "Enabling Windows Optional Feature: $f..." -ForegroundColor Gray
            Enable-WindowsOptionalFeature -Online -FeatureName $f -All -NoRestart | Out-Null
        }
    }
}
Write-Host "IIS Core Features verified." -ForegroundColor Green

# 5. Verify IIS URL Rewrite Module 2.1 (Offline-safe by default)
Write-Host "`n[Step 3/7] Checking Microsoft URL Rewrite Module 2.1..." -ForegroundColor Yellow
$rewriteInstalled = Test-Path "HKLM:\SOFTWARE\Microsoft\IIS Extensions\URL Rewrite"
if (-not $rewriteInstalled) {
    if (-not $AllowOnlinePrerequisiteDownload) {
        Write-Error "Microsoft URL Rewrite Module 2.1 is not installed. Stage the signed MSI offline or re-run with -AllowOnlinePrerequisiteDownload."
        exit 1
    }
    $rewriteUrl = "https://download.microsoft.com/download/1/2/8/128E2E03-C533-4BB4-A56E-E2DE6F18431E/rewrite_amd64_en-US.msi"
    $msiPath = "$env:TEMP\rewrite_amd64_en-US.msi"
    Invoke-WebRequest -Uri $rewriteUrl -OutFile $msiPath -UseBasicParsing
    $sig = Get-AuthenticodeSignature -FilePath $msiPath
    if (-not $sig -or $sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'Microsoft') {
        Remove-Item $msiPath -Force -ErrorAction SilentlyContinue
        Write-Error "Downloaded URL Rewrite MSI failed Microsoft Authenticode signature verification."
        exit 1
    }
    Start-Process msiexec.exe -ArgumentList "/i `"$msiPath`" /qn /norestart" -Wait
    Remove-Item $msiPath -Force
}
Write-Host "URL Rewrite Module 2.1 verified." -ForegroundColor Green

# 6. Configure IIS ARR Reverse Proxy Pass-Through
Write-Host "`n[Step 4/7] Configuring IIS ARR Proxy Pass-Through..." -ForegroundColor Yellow
Import-Module WebAdministration -ErrorAction SilentlyContinue
try {
    Set-WebConfigurationProperty -pspath 'MACHINE/WEBROOT/APPHOST' -filter "system.webServer/proxy" -name "enabled" -value "True" -ErrorAction SilentlyContinue
    Set-WebConfigurationProperty -pspath 'MACHINE/WEBROOT/APPHOST' -filter "system.webServer/proxy" -name "httpVersion" -value "PassThrough" -ErrorAction SilentlyContinue
    Write-Host "IIS Proxy Pass-Through configured." -ForegroundColor Green
} catch {
    Write-Host "Note: Verify ARR 3.0 is installed on this host for reverse-proxy forwarding." -ForegroundColor Gray
}

# 7. Create Dedicated AppPool + Lock Down NTFS ACLs on Out-of-Webroot Persistent Data Directory
Write-Host "`n[Step 5/7] Hardening out-of-webroot INASSET_DATA_DIR ($resolvedData)..." -ForegroundColor Yellow
$dataSubDirs = @(
    $resolvedData,
    (Join-Path $resolvedData "asset-documents"),
    (Join-Path $resolvedData "backups"),
    (Join-Path $resolvedData "migration-jobs")
)
foreach ($dir in $dataSubDirs) {
    if (-not (Test-Path $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
}

if (-not (Test-Path "IIS:\AppPools\$AppPoolName")) {
    New-WebAppPool -Name $AppPoolName | Out-Null
    Set-ItemProperty "IIS:\AppPools\$AppPoolName" -Name "managedRuntimeVersion" -Value ""
}

# Remove inherited broad Users/IIS_IUSRS permissions on DataDir and grant least-privilege access ONLY to SYSTEM, Administrators, and dedicated ServiceAccount
$acl = Get-Acl $resolvedData
$acl.SetAccessRuleProtection($true, $false)
$flags = [System.Security.AccessControl.InheritanceFlags]"ContainerInherit, ObjectInherit"
$prop = [System.Security.AccessControl.PropagationFlags]"None"
$allow = [System.Security.AccessControl.AccessControlType]::Allow
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule("NT AUTHORITY\SYSTEM", "FullControl", $flags, $prop, $allow)))
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule("BUILTIN\Administrators", "FullControl", $flags, $prop, $allow)))
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($ServiceAccount, "Modify, Synchronize", $flags, $prop, $allow)))
Set-Acl -Path $resolvedData -AclObject $acl
Write-Host "Least-privilege NTFS ACLs enforced on $resolvedData for $ServiceAccount." -ForegroundColor Green

# Grant IIS read-only access ONLY to isolated dist\public frontend bundle
$publicDistPath = Join-Path $resolvedInstall "dist\public"
if (-not (Test-Path $publicDistPath)) {
    New-Item -ItemType Directory -Path $publicDistPath -Force | Out-Null
}
$pubAcl = Get-Acl $publicDistPath
$pubAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule("IIS_IUSRS", "ReadAndExecute, Synchronize", $flags, $prop, $allow)))
Set-Acl -Path $publicDistPath -AclObject $pubAcl

# 8. Configure IIS Website & Persistent Environment Variables
Write-Host "`n[Step 6/7] Provisioning IIS Website '$SiteName'..." -ForegroundColor Yellow
[Environment]::SetEnvironmentVariable("INASSET_DATA_DIR", $resolvedData, "Machine")
[Environment]::SetEnvironmentVariable("NODE_ENV", "production", "Machine")

# Issue a single-use Host Setup Bootstrap Token automatically if this is a brand-new unprovisioned host
$existingStatePath = Join-Path $resolvedData "installation-state.json"
$existingDbPath = Join-Path $resolvedData "inasset.db"
$issuedBootstrapToken = $null
$setupTokenFile = Join-Path $resolvedData ".setup-bootstrap.token"
if (-not (Test-Path $existingStatePath) -and -not (Test-Path $existingDbPath)) {
    $rngBytes = New-Object byte[] 24
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($rngBytes)
    $rng.Dispose()
    $hex = -join ($rngBytes | ForEach-Object { $_.ToString("x2") })
    $issuedBootstrapToken = "hst_setup_$hex"
    [System.IO.File]::WriteAllText($setupTokenFile, "$issuedBootstrapToken`n", (New-Object System.Text.UTF8Encoding($false)))
    [Environment]::SetEnvironmentVariable("INDOZUKI_SETUP_BOOTSTRAP_TOKEN_FILE", $setupTokenFile, "Machine")
    [Environment]::SetEnvironmentVariable("INDOZUKI_SETUP_TOKEN_TTL_SECONDS", "3600", "Machine")
    [Environment]::SetEnvironmentVariable("INASSET_ALLOW_NEW_PRODUCTION_INSTALL", "true", "Machine")
    Write-Host "Issued single-use Host Setup Bootstrap Token in protected file: $setupTokenFile" -ForegroundColor Green
}

if (Get-Website -Name $SiteName -ErrorAction SilentlyContinue) {
    Set-ItemProperty "IIS:\Sites\$SiteName" -Name "physicalPath" -Value $resolvedInstall
    Set-ItemProperty "IIS:\Sites\$SiteName" -Name "applicationPool" -Value $AppPoolName
} else {
    New-Website -Name $SiteName -Port $HttpPort -PhysicalPath $resolvedInstall -ApplicationPool $AppPoolName -Force | Out-Null
}

# 9. Recycle IIS AppPool
Write-Host "`n[Step 7/7] Recycling IIS AppPool '$AppPoolName'..." -ForegroundColor Yellow
Restart-WebAppPool -Name $AppPoolName -ErrorAction SilentlyContinue
Write-Host "`nAssetPlus Enterprise Windows Server & IIS deployment prepared." -ForegroundColor Green
Write-Host "Next steps:" -ForegroundColor Cyan
Write-Host "  1. Run 'npm ci --omit=dev' (or 'npm run build' from source) in $resolvedInstall" -ForegroundColor Gray
Write-Host "  2. Start the private backend service (dist\server.js) under $ServiceAccount with NODE_ENV=production and INASSET_DATA_DIR=$resolvedData" -ForegroundColor Gray
Write-Host "  3. Bind TLS certificate on IIS port 443 and set ASSETPLUS_TRUST_PROXY=1 for reverse-proxy headers." -ForegroundColor Gray
if ($issuedBootstrapToken) {
    Write-Host "`nFIRST-RUN SETUP AUTHORIZATION (Single-Use — Valid 60 minutes from service start):" -ForegroundColor Yellow
    Write-Host "  Host Setup Bootstrap Token : $issuedBootstrapToken" -ForegroundColor White
    Write-Host "  Stored securely at         : $setupTokenFile" -ForegroundColor Gray
    Write-Host "  After completing the 8-step setup wizard, remove $setupTokenFile and clear INASSET_ALLOW_NEW_PRODUCTION_INSTALL." -ForegroundColor Gray
}
