<#
.SYNOPSIS
    AssetPlus Enterprise - install the server prerequisites (downloads them if needed).

.DESCRIPTION
    Makes a Windows server ready for INAssetPlus.ps1:
      1. IIS web server role and the features AssetPlus uses (from Windows itself, no download);
      2. Node.js LTS (x64 MSI from nodejs.org, checked against the published SHA-256 and its code signature);
      3. IIS URL Rewrite 2.1 (Microsoft-signed MSI);
      4. IIS Application Request Routing 3.0 (Microsoft-signed MSI).

    Anything already installed is left alone. Installers found in the -PrerequisitePath folder are
    used before anything is downloaded, so the same script works on servers without internet:

      On a PC with internet:   .\Install-Prerequisites.ps1 -DownloadOnly
      Copy the "prerequisites" folder next to this script on the server, then run it there.

.EXAMPLE
    .\Install-Prerequisites.ps1
    Installs everything that is missing, downloading what it needs.

.EXAMPLE
    .\Install-Prerequisites.ps1 -DownloadOnly
    Only downloads the installers into .\prerequisites (no admin rights needed).

.NOTES
    Run in an elevated PowerShell (except -DownloadOnly). Uses the system proxy with your Windows
    credentials. A restart is reported (not forced) when Windows asks for one.
#>
[CmdletBinding()]
param(
    # Node.js major version line to install (AssetPlus needs 22.13 or later).
    [int]$NodeMajor = 22,
    [version]$NodeMinimum = '22.13.0',

    # Folder for downloaded / pre-staged installers.
    [string]$PrerequisitePath = (Join-Path $PSScriptRoot 'prerequisites'),

    [switch]$DownloadOnly,
    [switch]$SkipNode,
    [switch]$SkipIis,
    [switch]$NoDownload
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Script:RebootNeeded = $false
$Script:Results = New-Object System.Collections.Generic.List[object]

$Downloads = @{
    UrlRewrite = @{
        Name = 'IIS URL Rewrite 2.1'
        File = 'rewrite_amd64_en-US.msi'
        Url = 'https://download.microsoft.com/download/1/2/8/128E2E03-C533-4BB4-A56E-E2DE6F18431E/rewrite_amd64_en-US.msi'
        DetailsPage = 'https://www.microsoft.com/en-us/download/details.aspx?id=47337'
        Signer = 'O=Microsoft Corporation'
    }
    Arr = @{
        Name = 'IIS Application Request Routing 3.0'
        File = 'requestRouter_amd64.msi'
        Url = 'https://download.microsoft.com/download/E/9/8/E9849D6A-020E-47E4-9FD0-A023E99B54EB/requestRouter_amd64.msi'
        DetailsPage = 'https://www.microsoft.com/en-us/download/details.aspx?id=47333'
        Signer = 'O=Microsoft Corporation'
    }
}

function Write-Step([string]$Text) { Write-Host "`n>> $Text" -ForegroundColor Yellow }
function Write-Ok([string]$Text) { Write-Host "   OK  $Text" -ForegroundColor Green }
function Write-Info([string]$Text) { Write-Host "       $Text" -ForegroundColor Gray }
function Add-Result([string]$Item, [string]$Status) { $Script:Results.Add([pscustomobject]@{ Prerequisite = $Item; Result = $Status }) | Out-Null }
function Fail([string]$Text) { throw "PREREQUISITES STOPPED: $Text" }

function Initialize-Web {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $proxy = [Net.WebRequest]::GetSystemWebProxy()
    $proxy.Credentials = [Net.CredentialCache]::DefaultNetworkCredentials
    [Net.WebRequest]::DefaultWebProxy = $proxy
}

function Get-WebFile([string]$Url, [string]$OutFile) {
    if ($NoDownload) { Fail "$([System.IO.Path]::GetFileName($OutFile)) is not in $PrerequisitePath and -NoDownload was given." }
    Write-Info "Downloading $Url"
    $tmp = "$OutFile.partial"
    $client = New-Object System.Net.WebClient
    $client.Headers.Add('User-Agent', 'AssetPlus-Prerequisites/1.0')
    try { $client.DownloadFile($Url, $tmp) } finally { $client.Dispose() }
    Move-Item -LiteralPath $tmp -Destination $OutFile -Force
}

function Get-WebText([string]$Url) {
    $client = New-Object System.Net.WebClient
    $client.Headers.Add('User-Agent', 'AssetPlus-Prerequisites/1.0')
    try { return $client.DownloadString($Url) } finally { $client.Dispose() }
}

function Assert-Signature([string]$Path, [string]$ExpectedSigner) {
    $sig = Get-AuthenticodeSignature -FilePath $Path
    if ($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate -or $sig.SignerCertificate.Subject -notmatch $ExpectedSigner) {
        $subject = if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { 'none' }
        Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
        Fail "$([System.IO.Path]::GetFileName($Path)) failed its code-signature check (status $($sig.Status), signer $subject). The file was deleted."
    }
    $cn = ($sig.SignerCertificate.Subject -split ',')[0]
    Write-Info "Signature valid: $cn"
}

function Install-Msi([string]$Path, [string]$Name) {
    $log = Join-Path $env:TEMP ("assetplus-prereq-" + [System.IO.Path]::GetFileNameWithoutExtension($Path) + '.log')
    Write-Info "Installing $Name ..."
    $p = Start-Process msiexec.exe -ArgumentList @('/i', "`"$Path`"", '/qn', '/norestart', '/l*v', "`"$log`"") -Wait -PassThru
    switch ($p.ExitCode) {
        0 { }
        3010 { $Script:RebootNeeded = $true }
        1641 { $Script:RebootNeeded = $true }
        default { Fail "$Name installer failed with exit code $($p.ExitCode). Log: $log" }
    }
}

function Refresh-Path {
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}

# ------------------------------------------------------------------------------------------------
# IIS role and features (built into Windows)
# ------------------------------------------------------------------------------------------------
function Install-IisFeatures {
    Write-Step 'IIS web server'
    if (Get-Command Get-WindowsFeature -ErrorAction SilentlyContinue) {
        $features = @('Web-Server', 'Web-WebServer', 'Web-Common-Http', 'Web-Default-Doc', 'Web-Static-Content', 'Web-Http-Errors',
                      'Web-Http-Logging', 'Web-Stat-Compression', 'Web-Filtering', 'Web-WebSockets', 'Web-Mgmt-Console', 'Web-Scripting-Tools')
        $missing = @($features | Where-Object { -not (Get-WindowsFeature -Name $_).Installed })
        if ($missing.Count -eq 0) { Write-Ok 'Already installed'; Add-Result 'IIS web server' 'already installed'; return }
        Write-Info "Adding: $($missing -join ', ')"
        $r = Install-WindowsFeature -Name $missing
        if (-not $r.Success) { Fail 'Installing the IIS features failed. If this server has no Windows sources, use -Source with Install-WindowsFeature manually.' }
        if ([string]$r.RestartNeeded -eq 'Yes') { $Script:RebootNeeded = $true }
    } else {
        $features = @('IIS-WebServerRole', 'IIS-WebServer', 'IIS-CommonHttpFeatures', 'IIS-DefaultDocument', 'IIS-StaticContent',
                      'IIS-HttpErrors', 'IIS-HttpLogging', 'IIS-HttpCompressionStatic', 'IIS-RequestFiltering', 'IIS-WebSockets',
                      'IIS-ManagementConsole', 'IIS-ManagementScriptingTools')
        $missing = @($features | Where-Object { (Get-WindowsOptionalFeature -Online -FeatureName $_ -ErrorAction SilentlyContinue).State -ne 'Enabled' })
        if ($missing.Count -eq 0) { Write-Ok 'Already installed'; Add-Result 'IIS web server' 'already installed'; return }
        Write-Info "Enabling: $($missing -join ', ')"
        foreach ($f in $missing) {
            $r = Enable-WindowsOptionalFeature -Online -FeatureName $f -All -NoRestart
            if ($r.RestartNeeded) { $Script:RebootNeeded = $true }
        }
    }
    Write-Ok 'IIS features installed'
    Add-Result 'IIS web server' 'installed'
}

# ------------------------------------------------------------------------------------------------
# Node.js
# ------------------------------------------------------------------------------------------------
function Get-InstalledNode {
    Refresh-Path
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $cmd) { return $null }
    try { return [version]((& $cmd.Source -v).Trim().TrimStart('v')) } catch { return $null }
}

function Get-NodeInstaller {
    # Pre-staged MSI first
    $local = Get-ChildItem -LiteralPath $PrerequisitePath -Filter "node-v$NodeMajor.*-x64.msi" -File -ErrorAction SilentlyContinue |
        Sort-Object { [version](($_.Name -replace '^node-v', '') -replace '-x64\.msi$', '') } -Descending | Select-Object -First 1
    if ($local) {
        Write-Info "Using pre-staged $($local.Name)"
        $sums = Join-Path $PrerequisitePath 'node-SHASUMS256.txt'
        if (Test-Path -LiteralPath $sums) {
            $expected = (Select-String -LiteralPath $sums -Pattern ([regex]::Escape($local.Name) + '$')).Line -split '\s+' | Select-Object -First 1
            if ($expected -and ((Get-FileHash -LiteralPath $local.FullName -Algorithm SHA256).Hash -ne $expected.ToUpperInvariant())) {
                Fail "$($local.Name) does not match node-SHASUMS256.txt. Download it again."
            }
        }
        Assert-Signature $local.FullName 'OpenJS Foundation|Node\.js Foundation'
        return $local.FullName
    }

    if ($NoDownload) { Fail "No node-v$NodeMajor.x-x64.msi in $PrerequisitePath and -NoDownload was given." }
    Write-Info 'Looking up the latest Node.js LTS release on nodejs.org ...'
    $index = Get-WebText 'https://nodejs.org/dist/index.json' | ConvertFrom-Json
    $release = $index | Where-Object {
        $v = [version]($_.version.TrimStart('v'))
        $_.lts -and $v.Major -eq $NodeMajor -and $v -ge $NodeMinimum -and ($_.files -contains 'win-x64-msi')
    } | Sort-Object { [version]($_.version.TrimStart('v')) } -Descending | Select-Object -First 1
    if (-not $release) { Fail "No Node.js $NodeMajor.x LTS release (>= $NodeMinimum) with a Windows x64 installer was found." }

    $ver = $release.version
    $file = "node-$ver-x64.msi"
    $base = "https://nodejs.org/dist/$ver"
    $msi = Join-Path $PrerequisitePath $file
    Get-WebFile "$base/$file" $msi

    $sumsText = Get-WebText "$base/SHASUMS256.txt"
    [System.IO.File]::WriteAllText((Join-Path $PrerequisitePath 'node-SHASUMS256.txt'), $sumsText)
    $expected = ($sumsText -split "`n" | Where-Object { $_ -match ("\s" + [regex]::Escape($file) + '$') } | Select-Object -First 1) -split '\s+' | Select-Object -First 1
    if (-not $expected) { Fail "SHASUMS256.txt for $ver has no entry for $file." }
    $actual = (Get-FileHash -LiteralPath $msi -Algorithm SHA256).Hash
    if ($actual -ne $expected.ToUpperInvariant()) {
        Remove-Item -LiteralPath $msi -Force
        Fail "$file SHA-256 does not match nodejs.org (expected $expected, got $actual). The file was deleted."
    }
    Write-Info 'SHA-256 matches nodejs.org'
    Assert-Signature $msi 'OpenJS Foundation|Node\.js Foundation'
    return $msi
}

function Install-Node {
    Write-Step 'Node.js'
    $current = Get-InstalledNode
    if ($current -and $current -ge $NodeMinimum -and -not $DownloadOnly) {
        Write-Ok "Node.js $current already installed"
        Add-Result 'Node.js' "already installed ($current)"
        return
    }
    if ($current) { Write-Info "Node.js $current is older than $NodeMinimum; upgrading." }
    $msi = Get-NodeInstaller
    if ($DownloadOnly) { Add-Result 'Node.js' "downloaded ($([System.IO.Path]::GetFileName($msi)))"; return }
    Install-Msi $msi 'Node.js'
    $after = Get-InstalledNode
    if (-not $after -or $after -lt $NodeMinimum) { Fail 'Node.js installed but node.exe is not on PATH yet. Open a new PowerShell window and run this script again.' }
    Write-Ok "Node.js $after installed"
    Add-Result 'Node.js' "installed ($after)"
}

# ------------------------------------------------------------------------------------------------
# Microsoft IIS extensions
# ------------------------------------------------------------------------------------------------
function Get-MicrosoftInstaller($Spec) {
    $path = Join-Path $PrerequisitePath $Spec.File
    if (Test-Path -LiteralPath $path) {
        Write-Info "Using pre-staged $($Spec.File)"
    } else {
        try {
            Get-WebFile $Spec.Url $path
        } catch {
            if ($NoDownload) { throw }
            # The direct link changed: find the current one on the Microsoft Download Center page.
            Write-Info 'Direct link failed; looking up the current link on the Microsoft Download Center ...'
            $html = Get-WebText ($Spec.DetailsPage -replace 'details\.aspx', 'confirmation.aspx')
            $m = [regex]::Match($html, 'https://download\.microsoft\.com/download/[^"''\s<>]+/' + [regex]::Escape($Spec.File))
            if (-not $m.Success) {
                $html = Get-WebText $Spec.DetailsPage
                $m = [regex]::Match($html, 'https://download\.microsoft\.com/download/[^"''\s<>]+/' + [regex]::Escape($Spec.File))
            }
            if (-not $m.Success) { Fail "Could not download $($Spec.Name). Download $($Spec.File) from $($Spec.DetailsPage) into $PrerequisitePath and run again." }
            Get-WebFile $m.Value $path
        }
    }
    Assert-Signature $path $Spec.Signer
    return $path
}

function Install-IisExtension([string]$Key, [scriptblock]$IsInstalled) {
    $spec = $Downloads[$Key]
    Write-Step $spec.Name
    if (-not $DownloadOnly -and (& $IsInstalled)) {
        Write-Ok 'Already installed'
        Add-Result $spec.Name 'already installed'
        return
    }
    $msi = Get-MicrosoftInstaller $spec
    if ($DownloadOnly) { Add-Result $spec.Name "downloaded ($($spec.File))"; return }
    Install-Msi $msi $spec.Name
    if (-not (& $IsInstalled)) { Fail "$($spec.Name) did not register with IIS. Check the installer log in $env:TEMP." }
    Write-Ok 'Installed'
    Add-Result $spec.Name 'installed'
}

$inetsrv = Join-Path $env:WINDIR 'System32\inetsrv'
$UrlRewriteInstalled = { (Test-Path 'HKLM:\SOFTWARE\Microsoft\IIS Extensions\URL Rewrite') -or (Test-Path (Join-Path $inetsrv 'rewrite.dll')) }
$ArrInstalled = { (Test-Path 'HKLM:\SOFTWARE\Microsoft\IIS Extensions\Application Request Routing') -or (Test-Path (Join-Path $inetsrv 'requestRouter.dll')) }

# ------------------------------------------------------------------------------------------------
# Main
# ------------------------------------------------------------------------------------------------
$exitCode = 0
try {
    Write-Host ''
    Write-Host ('=' * 70) -ForegroundColor Cyan
    Write-Host "  AssetPlus Enterprise - prerequisites$(if ($DownloadOnly) { ' (download only)' })" -ForegroundColor Cyan
    Write-Host ('=' * 70) -ForegroundColor Cyan

    if (-not $DownloadOnly) {
        $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
        if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            Fail 'Run this script in an elevated (Run as Administrator) PowerShell window, or use -DownloadOnly.'
        }
        if (-not [Environment]::Is64BitOperatingSystem) { Fail 'A 64-bit Windows installation is required.' }
    }
    New-Item -ItemType Directory -Path $PrerequisitePath -Force | Out-Null
    Initialize-Web

    if (-not $SkipIis -and -not $DownloadOnly) { Install-IisFeatures }
    if (-not $SkipNode) { Install-Node }
    if (-not $SkipIis) {
        # URL Rewrite must be in place before ARR
        Install-IisExtension 'UrlRewrite' $UrlRewriteInstalled
        Install-IisExtension 'Arr' $ArrInstalled
    }

    if ($DownloadOnly) {
        $manifest = Get-ChildItem -LiteralPath $PrerequisitePath -File | Where-Object { $_.Extension -eq '.msi' } |
            ForEach-Object { "$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash)  $($_.Name)" }
        [System.IO.File]::WriteAllLines((Join-Path $PrerequisitePath 'SHA256SUMS.txt'), [string[]]@($manifest))
    }

    Write-Host ''
    $Script:Results | Format-Table -AutoSize | Out-Host
    if ($DownloadOnly) {
        Write-Host "Installers saved in $PrerequisitePath. Copy this folder next to Install-Prerequisites.ps1 on the server and run it there." -ForegroundColor Green
    } elseif ($Script:RebootNeeded) {
        Write-Host 'Prerequisites installed. Windows asked for a restart: restart the server, then run INAssetPlus.cmd.' -ForegroundColor Yellow
        $exitCode = 3010
    } else {
        Write-Host 'Prerequisites ready. Next: run INAssetPlus.cmd as Administrator.' -ForegroundColor Green
    }
} catch {
    Write-Host ''
    Write-Host $_.Exception.Message -ForegroundColor Red
    $exitCode = 1
}
exit $exitCode
