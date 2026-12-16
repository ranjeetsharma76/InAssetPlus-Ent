<#
.SYNOPSIS
    AssetPlus Enterprise - one-step Windows installer (install, upgrade, status, rollback, uninstall).

.DESCRIPTION
    Run from the AssetPlus release package folder (made by scripts\package-production.ps1) in an
    elevated PowerShell. It:
      1. checks Node.js, IIS, URL Rewrite and ARR (optionally downloads Microsoft-signed installers);
      2. copies the application to -InstallPath and installs its runtime dependencies;
      3. creates the data, key-store and log folders outside the web root with least-privilege ACLs;
      4. writes the application settings file (.env), keeping your existing values on upgrade;
      5. registers the Node.js backend as a Windows service ("NT SERVICE\AssetPlus" virtual account,
         automatic restart on failure) using a small native service host compiled on this machine;
      6. creates the IIS site and app pool that serve the web app and proxy /api to the backend;
      7. opens the web port in Windows Firewall (the backend port stays private on 127.0.0.1);
      8. for a new installation, issues the single-use first-run setup token;
      9. starts everything and checks that the app answers.

    Upgrades stop the service, keep a copy of the previous version, copy the SQLite database to
    data\backups\pre-upgrade-*, install the new version and start it again. Your data, keys and
    settings are never deleted except by -Action Uninstall -RemoveData.

.EXAMPLE
    .\INAssetPlus.ps1
    Installs (or upgrades) with defaults: site on port 80, backend on 127.0.0.1:3000.

.EXAMPLE
    .\INAssetPlus.ps1 -HostName assetplus.corp.local -HttpsPort 443 -CertificateThumbprint 0123ABCD...
    Installs with an HTTPS binding using a certificate already in LocalMachine\My.

.EXAMPLE
    .\INAssetPlus.ps1 -Action CompleteSetup
    After the first-run setup wizard: removes the setup token and turns off new-install mode.

.EXAMPLE
    .\INAssetPlus.ps1 -Action NewSetupToken
    Issues a fresh first-run setup token if the first one expired (tokens last 60 minutes).

.EXAMPLE
    .\INAssetPlus.ps1 -Action Recover -User admin -ResetMfa
    Break-glass: prints a one-time password reset code for an account when no administrator can sign in.

.EXAMPLE
    .\INAssetPlus.ps1 -Action Status
    .\INAssetPlus.ps1 -Action Rollback
    .\INAssetPlus.ps1 -Action Uninstall            (keeps data, keys and logs)

.NOTES
    Requires Windows Server 2016+ or Windows 10/11 Pro (x64), Windows PowerShell 5.1+, Node.js >= 22.13.
    Offline/air-gapped safe: nothing is downloaded unless -AllowOnlinePrerequisiteDownload is given.
#>
[CmdletBinding()]
param(
    [ValidateSet('Install', 'Status', 'CompleteSetup', 'NewSetupToken', 'Recover', 'Rollback', 'Uninstall')]
    [string]$Action = 'Install',

    [string]$InstallPath = 'C:\inetpub\assetplus',
    [string]$DataDir = 'C:\ProgramData\AssetPlus\data',
    [string]$KeystoreDir = 'C:\ProgramData\AssetPlus\keystore',
    [string]$LogDir = 'C:\ProgramData\AssetPlus\logs',

    [string]$ServiceName = 'AssetPlus',
    [string]$SiteName = 'AssetPlus',
    [string]$AppPoolName = 'AssetPlusPool',
    [int]$HttpPort = 80,
    [string]$HostName = '',
    [int]$HttpsPort = 443,
    [string]$CertificateThumbprint = '',
    [int]$BackendPort = 3000,

    [ValidateSet('STANDARD', 'MIDMARKET', 'ENTERPRISE')]
    [string]$Edition = 'ENTERPRISE',

    # Folder holding the release package (dist\server.js, dist\public, package.json, web.config).
    [string]$SourcePath = $PSScriptRoot,

    [switch]$AllowOnlinePrerequisiteDownload,
    # Run Install-Prerequisites.ps1 first (installs IIS, Node.js, URL Rewrite and ARR; downloads if needed).
    [switch]$InstallPrerequisites,
    [switch]$SkipDependencyInstall,
    [switch]$StopDefaultWebSite,
    [switch]$NoFirewallRule,

    # -Action Recover
    [string]$User = '',
    [switch]$ResetMfa,

    # -Action Uninstall
    [switch]$RemoveData,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Script:ProductName = 'AssetPlus Enterprise'
$Script:RootDir = Split-Path -Parent $DataDir
$Script:InstallRecordPath = Join-Path $Script:RootDir 'install-record.json'
$Script:ServiceIdentity = "NT SERVICE\$ServiceName"
$Script:ServiceHostDir = Join-Path $InstallPath 'service'
$Script:ServiceExe = Join-Path $Script:ServiceHostDir 'AssetPlusService.exe'
$Script:EnvFile = Join-Path $InstallPath '.env'
$Script:PreviousDir = "$InstallPath.previous"
$Script:Warnings = New-Object System.Collections.Generic.List[string]

# ------------------------------------------------------------------------------------------------
# Output helpers
# ------------------------------------------------------------------------------------------------
function Write-Banner([string]$Text) {
    Write-Host ''
    Write-Host ('=' * 70) -ForegroundColor Cyan
    Write-Host "  $Text" -ForegroundColor Cyan
    Write-Host ('=' * 70) -ForegroundColor Cyan
}
function Write-Step([string]$Text) { Write-Host "`n>> $Text" -ForegroundColor Yellow }
function Write-Ok([string]$Text) { Write-Host "   OK  $Text" -ForegroundColor Green }
function Write-Info([string]$Text) { Write-Host "       $Text" -ForegroundColor Gray }
function Add-Warning([string]$Text) {
    $Script:Warnings.Add($Text) | Out-Null
    Write-Host "   !!  $Text" -ForegroundColor DarkYellow
}
function Fail([string]$Text) { throw "INSTALL STOPPED: $Text" }

function Assert-Administrator {
    $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        Fail 'Run this script in an elevated (Run as Administrator) PowerShell window.'
    }
    if (-not [Environment]::Is64BitOperatingSystem) { Fail 'A 64-bit Windows installation is required.' }
    if ($PSVersionTable.PSVersion -lt [version]'5.1') { Fail 'Windows PowerShell 5.1 or later is required.' }
}

function Get-FullPath([string]$Path) { return [System.IO.Path]::GetFullPath($Path).TrimEnd('\') }

function Test-PathInside([string]$Child, [string]$Parent) {
    $c = (Get-FullPath $Child) + '\'
    $p = (Get-FullPath $Parent) + '\'
    return $c.StartsWith($p, [System.StringComparison]::OrdinalIgnoreCase)
}

function Invoke-Native([string]$File, [string[]]$Arguments, [string]$What, [int[]]$OkCodes = @(0)) {
    $output = & $File @Arguments 2>&1
    if ($OkCodes -notcontains $LASTEXITCODE) { Fail "$What failed (exit code $LASTEXITCODE): $($output -join ' ')" }
}

function Invoke-Robocopy([string]$From, [string]$To, [string[]]$Extra) {
    $rcArgs = @($From, $To) + $Extra + @('/R:2', '/W:2', '/NFL', '/NDL', '/NJH', '/NJS', '/NP')
    & robocopy.exe @rcArgs | Out-Null
    if ($LASTEXITCODE -ge 8) { Fail "Copying $From to $To failed (robocopy exit code $LASTEXITCODE)." }
    $global:LASTEXITCODE = 0
}

function Get-FileSha256([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return '' }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

function Read-InstallRecord {
    if (Test-Path -LiteralPath $Script:InstallRecordPath) {
        try { return Get-Content -LiteralPath $Script:InstallRecordPath -Raw | ConvertFrom-Json } catch { }
    }
    return $null
}

# ------------------------------------------------------------------------------------------------
# Settings file (.env) - merge, never discard the operator's values
# ------------------------------------------------------------------------------------------------
function Read-EnvFile([string]$Path) {
    $map = [ordered]@{}
    if (Test-Path -LiteralPath $Path) {
        foreach ($line in Get-Content -LiteralPath $Path) {
            if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
                $value = $Matches[2].Trim()
                if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
                    $value = $value.Substring(1, $value.Length - 2)
                }
                $map[$Matches[1]] = $value
            }
        }
    }
    return $map
}

function Write-EnvFile([string]$Path, $Values) {
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add('# AssetPlus Enterprise settings - written by INAssetPlus.ps1. Values you add are kept on upgrade.')
    $lines.Add("# Reference for every setting: .env.example. Restart the '$ServiceName' service after editing.")
    foreach ($key in $Values.Keys) {
        $v = [string]$Values[$key]
        # Single quotes keep Windows paths literal (dotenv expands \n inside double quotes)
        if ($v -match "[\s#""']") { $v = "'" + $v + "'" }
        $lines.Add("$key=$v")
    }
    $tmp = "$Path.tmp"
    [System.IO.File]::WriteAllLines($tmp, $lines, (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmp -Destination $Path -Force
}

# Settings the service must always get, even if an older installer left machine-wide variables with the
# same names (services keep the machine environment from boot, and dotenv never overrides it).
$Script:PinnedKeys = @('NODE_ENV', 'PORT', 'ASSETPLUS_BIND_HOST', 'INASSET_DATA_DIR', 'INDOZUKI_KEYSTORE_DIR',
    'INDOZUKI_WINDOWS_SERVICE_IDENTITY', 'INASSET_ALLOW_NEW_PRODUCTION_INSTALL', 'INDOZUKI_SETUP_BOOTSTRAP_TOKEN_FILE',
    'INDOZUKI_SETUP_TOKEN_TTL_SECONDS')

function Sync-ServiceEnvironment {
    $values = Read-EnvFile $Script:EnvFile
    $entries = @()
    foreach ($k in $Script:PinnedKeys) { if ($values.Contains($k) -and [string]$values[$k] -ne '') { $entries += "$k=$($values[$k])" } }
    $reg = "HKLM:\SYSTEM\CurrentControlSet\Services\$ServiceName"
    if (Test-Path -LiteralPath $reg) {
        New-ItemProperty -LiteralPath $reg -Name 'Environment' -PropertyType MultiString -Value $entries -Force | Out-Null
    }
}

# ------------------------------------------------------------------------------------------------
# ACL helpers
# ------------------------------------------------------------------------------------------------
function Set-ProtectedAcl([string]$Path, [hashtable]$Grants) {
    # Replaces inherited permissions with exactly: SYSTEM, Administrators and the given identities.
    $isDir = (Get-Item -LiteralPath $Path).PSIsContainer
    $acl = Get-Acl -LiteralPath $Path
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in @($acl.Access)) { [void]$acl.RemoveAccessRule($rule) }
    if ($isDir) {
        $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    } else {
        $inherit = [System.Security.AccessControl.InheritanceFlags]'None'
    }
    $prop = [System.Security.AccessControl.PropagationFlags]'None'
    $allow = [System.Security.AccessControl.AccessControlType]::Allow
    $all = @{ 'NT AUTHORITY\SYSTEM' = 'FullControl'; 'BUILTIN\Administrators' = 'FullControl' }
    foreach ($k in $Grants.Keys) { $all[$k] = $Grants[$k] }
    foreach ($identity in $all.Keys) {
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, $all[$identity], $inherit, $prop, $allow)
        $acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $Path -AclObject $acl
}

function Add-AclGrant([string]$Path, [string]$Identity, [string]$Rights) {
    $acl = Get-Acl -LiteralPath $Path
    $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $prop = [System.Security.AccessControl.PropagationFlags]'None'
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($Identity, $Rights, $inherit, $prop, 'Allow')
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $Path -AclObject $acl
}

# ------------------------------------------------------------------------------------------------
# Prerequisites
# ------------------------------------------------------------------------------------------------
function Get-NodeInfo {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $cmd) { return $null }
    $raw = (& $cmd.Source -v).Trim()
    return [pscustomobject]@{ Path = $cmd.Source; Version = [version]($raw.TrimStart('v')); Raw = $raw }
}

function Assert-Node([string]$PackageJsonPath) {
    $required = [version]'22.13.0'
    try {
        $pkg = Get-Content -LiteralPath $PackageJsonPath -Raw | ConvertFrom-Json
        if ($pkg.engines.node -match '(\d+\.\d+\.\d+)') { $required = [version]$Matches[1] }
    } catch { }
    $node = Get-NodeInfo
    if (-not $node) {
        Fail "Node.js is not installed (or not on PATH). Run Install-Prerequisites.ps1 first (or this script with -InstallPrerequisites)."
    }
    if ($node.Version -lt $required) {
        Fail "Node.js $($node.Raw) is too old. AssetPlus needs $required or later."
    }
    Write-Ok "Node.js $($node.Raw) ($($node.Path))"
    return $node
}

function Install-SignedMsi([string]$Url, [string]$Name) {
    $msi = Join-Path $env:TEMP ([System.IO.Path]::GetFileName($Url))
    Write-Info "Downloading $Name ..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $Url -OutFile $msi -UseBasicParsing
    $sig = Get-AuthenticodeSignature -FilePath $msi
    if (-not $sig -or $sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'Microsoft') {
        Remove-Item -LiteralPath $msi -Force -ErrorAction SilentlyContinue
        Fail "$Name download failed its Microsoft signature check."
    }
    $p = Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /qn /norestart" -Wait -PassThru
    Remove-Item -LiteralPath $msi -Force -ErrorAction SilentlyContinue
    if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { Fail "$Name installer returned exit code $($p.ExitCode)." }
}

function Assert-IisPrerequisites {
    if (Get-Command Get-WindowsFeature -ErrorAction SilentlyContinue) {
        $features = @('Web-Server', 'Web-Common-Http', 'Web-Static-Content', 'Web-Default-Doc', 'Web-Http-Errors',
                      'Web-Stat-Compression', 'Web-Filtering', 'Web-Mgmt-Console', 'Web-Scripting-Tools')
        $missing = @($features | Where-Object { -not (Get-WindowsFeature -Name $_).Installed })
        if ($missing.Count -gt 0) {
            Write-Info "Installing IIS features: $($missing -join ', ')"
            Install-WindowsFeature -Name $missing | Out-Null
        }
    } else {
        $features = @('IIS-WebServerRole', 'IIS-WebServer', 'IIS-CommonHttpFeatures', 'IIS-StaticContent', 'IIS-DefaultDocument',
                      'IIS-HttpErrors', 'IIS-HttpCompressionStatic', 'IIS-RequestFiltering', 'IIS-ManagementConsole',
                      'IIS-ManagementScriptingTools')
        foreach ($f in $features) {
            $feat = Get-WindowsOptionalFeature -Online -FeatureName $f -ErrorAction SilentlyContinue
            if ($feat -and $feat.State -ne 'Enabled') {
                Write-Info "Enabling Windows feature $f"
                Enable-WindowsOptionalFeature -Online -FeatureName $f -All -NoRestart | Out-Null
            }
        }
    }
    Write-Ok 'IIS web server features'

    $inetsrv = Join-Path $env:WINDIR 'System32\inetsrv'
    if (-not ((Test-Path 'HKLM:\SOFTWARE\Microsoft\IIS Extensions\URL Rewrite') -or (Test-Path (Join-Path $inetsrv 'rewrite.dll')))) {
        if (-not $AllowOnlinePrerequisiteDownload) {
            Fail 'IIS URL Rewrite 2.1 is not installed. Run Install-Prerequisites.ps1 first (or this script with -InstallPrerequisites).'
        }
        Install-SignedMsi 'https://download.microsoft.com/download/1/2/8/128E2E03-C533-4BB4-A56E-E2DE6F18431E/rewrite_amd64_en-US.msi' 'IIS URL Rewrite 2.1'
    }
    Write-Ok 'IIS URL Rewrite'

    if (-not ((Test-Path 'HKLM:\SOFTWARE\Microsoft\IIS Extensions\Application Request Routing') -or (Test-Path (Join-Path $inetsrv 'requestRouter.dll')))) {
        if (-not $AllowOnlinePrerequisiteDownload) {
            Fail 'IIS Application Request Routing (ARR) 3.0 is not installed. Run Install-Prerequisites.ps1 first (or this script with -InstallPrerequisites).'
        }
        Install-SignedMsi 'https://download.microsoft.com/download/E/9/8/E9849D6A-020E-47E4-9FD0-A023E99B54EB/requestRouter_amd64.msi' 'IIS Application Request Routing 3.0'
    }
    Write-Ok 'IIS Application Request Routing'
    Import-Module WebAdministration
}

# ------------------------------------------------------------------------------------------------
# Windows service host (compiled locally with the .NET Framework compiler; no third-party tools)
# ------------------------------------------------------------------------------------------------
$Script:ServiceHostSource = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.ServiceProcess;

public class AssetPlusServiceHost : ServiceBase
{
    private static Dictionary<string, string> Config;
    private Process child;
    private volatile bool stopping;
    private readonly object logLock = new object();

    public AssetPlusServiceHost(string name)
    {
        ServiceName = name;
        CanStop = true;
        CanShutdown = true;
        AutoLog = false;
    }

    private static Dictionary<string, string> LoadConfig()
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        string file = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "AssetPlusService.ini");
        foreach (string raw in File.ReadAllLines(file))
        {
            string line = raw.Trim();
            if (line.Length == 0 || line.StartsWith("#")) continue;
            int eq = line.IndexOf('=');
            if (eq > 0) result[line.Substring(0, eq).Trim()] = line.Substring(eq + 1).Trim();
        }
        return result;
    }

    protected override void OnStart(string[] args)
    {
        stopping = false;
        PruneLogs();
        Log("host", "Starting AssetPlus server: " + Config["NodePath"] + " " + Config["Script"]);
        var psi = new ProcessStartInfo(Config["NodePath"], "\"" + Config["Script"] + "\"");
        psi.WorkingDirectory = Config["WorkingDirectory"];
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        child = new Process();
        child.StartInfo = psi;
        child.EnableRaisingEvents = true;
        child.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { Log("out", e.Data); };
        child.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { Log("err", e.Data); };
        child.Exited += OnChildExited;
        child.Start();
        child.BeginOutputReadLine();
        child.BeginErrorReadLine();
    }

    private void OnChildExited(object sender, EventArgs e)
    {
        if (stopping) return;
        int code = -1;
        try { code = child.ExitCode; } catch { }
        Log("host", "AssetPlus server stopped unexpectedly (exit code " + code + "). Windows will restart the service.");
        // Ending the process without reporting STOPPED makes the Service Control Manager apply its recovery actions.
        Environment.Exit(1);
    }

    protected override void OnStop()
    {
        stopping = true;
        Log("host", "Stopping AssetPlus server.");
        try
        {
            if (child != null && !child.HasExited)
            {
                var kill = new ProcessStartInfo("taskkill.exe", "/PID " + child.Id + " /T /F");
                kill.CreateNoWindow = true;
                kill.UseShellExecute = false;
                Process.Start(kill).WaitForExit(20000);
                child.WaitForExit(10000);
            }
        }
        catch (Exception ex) { Log("host", "Stop error: " + ex.Message); }
    }

    protected override void OnShutdown() { OnStop(); }

    private void Log(string stream, string line)
    {
        if (line == null) return;
        try
        {
            lock (logLock)
            {
                string file = Path.Combine(Config["LogDirectory"], "assetplus-" + DateTime.Now.ToString("yyyy-MM-dd") + ".log");
                File.AppendAllText(file, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " [" + stream + "] " + line + Environment.NewLine);
            }
        }
        catch { }
    }

    private void PruneLogs()
    {
        try
        {
            int days = 30;
            string v;
            if (Config.TryGetValue("LogRetentionDays", out v)) int.TryParse(v, out days);
            foreach (string f in Directory.GetFiles(Config["LogDirectory"], "assetplus-*.log"))
            {
                if (File.GetLastWriteTime(f) < DateTime.Now.AddDays(-days)) File.Delete(f);
            }
        }
        catch { }
    }

    public static void Main()
    {
        Config = LoadConfig();
        string name;
        if (!Config.TryGetValue("ServiceName", out name)) name = "AssetPlus";
        ServiceBase.Run(new AssetPlusServiceHost(name));
    }
}
'@

function Build-ServiceHost {
    $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    if (-not (Test-Path -LiteralPath $csc)) { Fail ".NET Framework 4.x compiler not found at $csc." }
    New-Item -ItemType Directory -Path $Script:ServiceHostDir -Force | Out-Null
    $src = Join-Path $Script:ServiceHostDir 'AssetPlusService.cs'
    [System.IO.File]::WriteAllText($src, $Script:ServiceHostSource, (New-Object System.Text.UTF8Encoding($false)))
    $out = & $csc /nologo /target:exe /optimize+ /platform:anycpu "/out:$($Script:ServiceExe)" /reference:System.ServiceProcess.dll $src 2>&1
    if ($LASTEXITCODE -ne 0) { Fail "Could not compile the service host:`n$out" }
    Remove-Item -LiteralPath $src -Force
}

function Write-ServiceConfig([string]$NodePath) {
    $ini = @(
        '# AssetPlus Windows service host settings (written by INAssetPlus.ps1)',
        "ServiceName=$ServiceName",
        "NodePath=$NodePath",
        "Script=$(Join-Path $InstallPath 'dist\server.js')",
        "WorkingDirectory=$InstallPath",
        "LogDirectory=$LogDir",
        'LogRetentionDays=30'
    )
    [System.IO.File]::WriteAllLines((Join-Path $Script:ServiceHostDir 'AssetPlusService.ini'), $ini, (New-Object System.Text.UTF8Encoding($false)))
}

function Register-AssetPlusService {
    $quotedExe = '"' + $Script:ServiceExe + '"'
    $existing = Get-CimInstance -ClassName Win32_Service -Filter "Name='$ServiceName'" -ErrorAction SilentlyContinue
    if (-not $existing) {
        New-Service -Name $ServiceName -BinaryPathName $quotedExe -DisplayName $Script:ProductName -StartupType Automatic | Out-Null
    } else {
        $r = Invoke-CimMethod -InputObject $existing -MethodName Change -Arguments @{ PathName = $quotedExe; DisplayName = $Script:ProductName }
        if ($r.ReturnValue -ne 0) { Fail "Updating the service path failed (Win32_Service.Change returned $($r.ReturnValue))." }
    }
    Invoke-Native 'sc.exe' @('config', $ServiceName, 'start=', 'delayed-auto', 'obj=', $Script:ServiceIdentity) 'Setting the service account'
    Invoke-Native 'sc.exe' @('description', $ServiceName, 'AssetPlus Enterprise application server (Node.js). Users reach it through the IIS site.') 'Setting the service description'
    # Restart after 5 s, 15 s, then every 60 s; reset the failure count after a day.
    Invoke-Native 'sc.exe' @('failure', $ServiceName, 'reset=', '86400', 'actions=', 'restart/5000/restart/15000/restart/60000') 'Setting service recovery actions'
    Invoke-Native 'sc.exe' @('failureflag', $ServiceName, '1') 'Setting the service recovery flag'
}

function Wait-ServiceState([string]$State, [int]$Seconds = 60) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
        if (-not $svc -or [string]$svc.Status -eq $State) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Stop-AssetPlusService {
    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($svc -and $svc.Status -ne 'Stopped') {
        Write-Info "Stopping service $ServiceName ..."
        Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
        if (-not (Wait-ServiceState 'Stopped' 60)) { Fail "Service $ServiceName did not stop within 60 seconds." }
    }
}

function Test-Backend([int]$Seconds = 90) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        try {
            $req = [System.Net.HttpWebRequest]::Create("http://127.0.0.1:$BackendPort/api/health")
            $req.Timeout = 5000
            $req.Proxy = $null
            $resp = $req.GetResponse()
            $code = [int]$resp.StatusCode
            $resp.Close()
            return $code
        } catch [System.Net.WebException] {
            if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode }
        } catch { }
        $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
        if ($svc -and $svc.Status -eq 'Stopped') { return -1 }
        Start-Sleep -Seconds 2
    }
    return 0
}

function Test-ViaIis {
    $hostHeader = if ($HostName) { $HostName } else { 'localhost' }
    try {
        $req = [System.Net.HttpWebRequest]::Create("http://127.0.0.1:$HttpPort/api/health")
        $req.Host = $hostHeader
        $req.Timeout = 10000
        $req.Proxy = $null
        $resp = $req.GetResponse()
        $code = [int]$resp.StatusCode
        $resp.Close()
        return $code
    } catch [System.Net.WebException] {
        if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode }
    } catch { }
    return 0
}

function Get-LatestLogTail {
    $latest = Get-ChildItem -LiteralPath $LogDir -Filter 'assetplus-*.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($latest) { return (Get-Content -LiteralPath $latest.FullName -Tail 25) -join "`n" }
    return '(no service log yet)'
}

# ------------------------------------------------------------------------------------------------
# IIS
# ------------------------------------------------------------------------------------------------
function Configure-Iis {
    Set-WebConfigurationProperty -PSPath 'MACHINE/WEBROOT/APPHOST' -Filter 'system.webServer/proxy' -Name 'enabled' -Value 'True'
    Set-WebConfigurationProperty -PSPath 'MACHINE/WEBROOT/APPHOST' -Filter 'system.webServer/proxy' -Name 'preserveHostHeader' -Value 'True'
    Set-WebConfigurationProperty -PSPath 'MACHINE/WEBROOT/APPHOST' -Filter 'system.webServer/proxy' -Name 'includePortInXForwardedFor' -Value 'False' -ErrorAction SilentlyContinue
    Set-WebConfigurationProperty -PSPath 'MACHINE/WEBROOT/APPHOST' -Filter 'system.webServer/proxy' -Name 'timeout' -Value '00:10:00' -ErrorAction SilentlyContinue
    $allowed = @(Get-WebConfigurationProperty -PSPath 'MACHINE/WEBROOT/APPHOST' -Filter 'system.webServer/rewrite/allowedServerVariables' -Name 'collection' -ErrorAction SilentlyContinue)
    if (-not ($allowed | Where-Object { $_.name -eq 'HTTP_X_FORWARDED_PROTO' })) {
        Add-WebConfigurationProperty -PSPath 'MACHINE/WEBROOT/APPHOST' -Filter 'system.webServer/rewrite/allowedServerVariables' -Name '.' -Value @{ name = 'HTTP_X_FORWARDED_PROTO' }
    }
    Write-Ok 'ARR reverse proxy (real client IP forwarded, 10 minute timeout for backups)'

    if (-not (Test-Path "IIS:\AppPools\$AppPoolName")) { New-WebAppPool -Name $AppPoolName | Out-Null }
    Set-ItemProperty "IIS:\AppPools\$AppPoolName" -Name managedRuntimeVersion -Value ''
    Set-ItemProperty "IIS:\AppPools\$AppPoolName" -Name processModel.identityType -Value 'ApplicationPoolIdentity'
    Set-ItemProperty "IIS:\AppPools\$AppPoolName" -Name startMode -Value 'AlwaysRunning'
    Write-Ok "App pool $AppPoolName (no managed code)"

    # Port/host conflicts with another site
    foreach ($b in @(Get-WebBinding -Protocol http -Port $HttpPort -ErrorAction SilentlyContinue)) {
        $owner = ($b.ItemXPath -replace ".*name='([^']+)'.*", '$1')
        $bHost = ($b.bindingInformation -split ':')[2]
        if ($owner -ne $SiteName -and $bHost -eq $HostName) {
            if ($owner -eq 'Default Web Site' -and $StopDefaultWebSite) {
                Stop-Website -Name 'Default Web Site' -ErrorAction SilentlyContinue
                Set-ItemProperty 'IIS:\Sites\Default Web Site' -Name serverAutoStart -Value $false
                Remove-WebBinding -Name 'Default Web Site' -Protocol http -Port $HttpPort -HostHeader $bHost -ErrorAction SilentlyContinue
                Write-Info "Stopped 'Default Web Site' and removed its port $HttpPort binding."
            } else {
                Fail "IIS site '$owner' already uses port $HttpPort$(if ($HostName) { " for $HostName" }). Use -HostName, another -HttpPort, or -StopDefaultWebSite."
            }
        }
    }

    if (Get-Website -Name $SiteName -ErrorAction SilentlyContinue) {
        Set-ItemProperty "IIS:\Sites\$SiteName" -Name physicalPath -Value $InstallPath
        Set-ItemProperty "IIS:\Sites\$SiteName" -Name applicationPool -Value $AppPoolName
        if (-not (Get-WebBinding -Name $SiteName -Protocol http -Port $HttpPort -HostHeader $HostName -ErrorAction SilentlyContinue)) {
            New-WebBinding -Name $SiteName -Protocol http -Port $HttpPort -HostHeader $HostName | Out-Null
        }
    } else {
        New-Website -Name $SiteName -Port $HttpPort -HostHeader $HostName -PhysicalPath $InstallPath -ApplicationPool $AppPoolName -Force | Out-Null
    }

    if ($CertificateThumbprint) {
        $thumb = ($CertificateThumbprint -replace '[^0-9A-Fa-f]', '').ToUpperInvariant()
        $cert = Get-Item -LiteralPath "Cert:\LocalMachine\My\$thumb" -ErrorAction SilentlyContinue
        if (-not $cert) { Fail "Certificate $thumb was not found in LocalMachine\My." }
        $sslFlags = if ($HostName) { 1 } else { 0 }
        if (-not (Get-WebBinding -Name $SiteName -Protocol https -Port $HttpsPort -HostHeader $HostName -ErrorAction SilentlyContinue)) {
            New-WebBinding -Name $SiteName -Protocol https -Port $HttpsPort -HostHeader $HostName -SslFlags $sslFlags | Out-Null
        }
        $binding = Get-WebBinding -Name $SiteName -Protocol https -Port $HttpsPort -HostHeader $HostName
        $binding.AddSslCertificate($thumb, 'My')
        Write-Ok "HTTPS binding on port $HttpsPort with certificate $($cert.Subject)"
    } else {
        Add-Warning 'No -CertificateThumbprint given: the site is HTTP only. Add an HTTPS binding before users sign in over the network.'
    }

    Start-WebAppPool -Name $AppPoolName -ErrorAction SilentlyContinue
    Start-Website -Name $SiteName -ErrorAction SilentlyContinue
    Write-Ok "IIS site $SiteName -> $InstallPath (http port $HttpPort$(if ($HostName) { ", host $HostName" }))"
}

function Set-WebConfigBackendPort {
    $wc = Join-Path $InstallPath 'web.config'
    if (-not (Test-Path -LiteralPath $wc)) { Fail "web.config is missing from $InstallPath." }
    $text = [System.IO.File]::ReadAllText($wc)
    $updated = [regex]::Replace($text, 'http://127\.0\.0\.1:\d+/api/', "http://127.0.0.1:$BackendPort/api/")
    if ($updated -ne $text) { [System.IO.File]::WriteAllText($wc, $updated, (New-Object System.Text.UTF8Encoding($false))) }
}

# ------------------------------------------------------------------------------------------------
# Actions
# ------------------------------------------------------------------------------------------------
function Resolve-Package {
    $src = Get-FullPath $SourcePath
    $server = Join-Path $src 'dist\server.js'
    $index = Join-Path $src 'dist\public\index.html'
    if ((Test-Path -LiteralPath $server) -and (Test-Path -LiteralPath $index) -and (Test-Path -LiteralPath (Join-Path $src 'web.config'))) {
        return $src
    }
    $packager = Join-Path $src 'scripts\package-production.ps1'
    if ((Test-Path -LiteralPath (Join-Path $src 'server.ts')) -and (Test-Path -LiteralPath $packager)) {
        Write-Info 'Source folder detected: building a release package first (npm run build) ...'
        $out = Join-Path $env:TEMP ("assetplus-release-" + (Get-Date -Format 'yyyyMMddHHmmss'))
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $packager -Edition $Edition -OutDir $out | Out-Host
        if ($LASTEXITCODE -ne 0) { Fail 'Building the release package failed.' }
        return $out
    }
    Fail "No AssetPlus release package found in $src. Run this script from the extracted package folder, or pass -SourcePath."
}

function Invoke-Install {
    Write-Banner "$Script:ProductName - Windows installer"
    Assert-Administrator

    $InstallPathFull = Get-FullPath $InstallPath
    foreach ($p in @($DataDir, $KeystoreDir, $LogDir)) {
        if (Test-PathInside $p $InstallPathFull) { Fail "$p must be outside the web folder $InstallPathFull." }
    }
    if (Test-PathInside $KeystoreDir $DataDir) { Fail 'The key-store folder must be outside the data folder.' }

    Write-Step '1/10  Release package'
    $pkg = Resolve-Package
    if ((Get-FullPath $pkg) -eq $InstallPathFull) { Fail 'Run the installer from the extracted release package folder, not from the installed copy.' }
    $pkgJson = Get-Content -LiteralPath (Join-Path $pkg 'package.json') -Raw | ConvertFrom-Json
    $version = [string]$pkgJson.version
    Write-Ok "AssetPlus $version from $pkg"
    $record = Read-InstallRecord
    $isUpgrade = Test-Path -LiteralPath (Join-Path $InstallPath 'dist\server.js')
    $isNewData = -not ((Test-Path -LiteralPath (Join-Path $DataDir 'installation-state.json')) -or (Test-Path -LiteralPath (Join-Path $DataDir 'inasset.db')))
    if ($isUpgrade) { Write-Info "Existing installation found$(if ($record) { " (version $($record.version))" }): upgrading." }

    Write-Step '2/10  Prerequisites'
    if ($InstallPrerequisites) {
        $prereqScript = Join-Path $pkg 'Install-Prerequisites.ps1'
        if (-not (Test-Path -LiteralPath $prereqScript)) { $prereqScript = Join-Path $PSScriptRoot 'Install-Prerequisites.ps1' }
        if (-not (Test-Path -LiteralPath $prereqScript)) { Fail 'Install-Prerequisites.ps1 was not found next to the installer.' }
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $prereqScript -PrerequisitePath (Join-Path $pkg 'prerequisites') | Out-Host
        if ($LASTEXITCODE -eq 3010) { Fail 'Prerequisites are installed but Windows needs a restart. Restart the server and run the installer again.' }
        if ($LASTEXITCODE -ne 0) { Fail 'Installing prerequisites failed (see the messages above).' }
        $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    }
    $node = Assert-Node (Join-Path $pkg 'package.json')
    Assert-IisPrerequisites
    $listener = Get-NetTCPConnection -LocalPort $BackendPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($listener) {
        $proc = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
        $ours = (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) -and $proc -and $proc.ProcessName -eq 'node'
        if (-not $ours) { Fail "Port $BackendPort is already used by $($proc.ProcessName) (PID $($listener.OwningProcess)). Free it or pass -BackendPort." }
    }
    Write-Ok "Backend port $BackendPort available"

    Write-Step '3/10  Stop running version and back up'
    Stop-AssetPlusService
    if ($isUpgrade) {
        Invoke-Robocopy $InstallPath $Script:PreviousDir @('/MIR', '/XD', 'node_modules', '/XF', '.env')
        Set-ProtectedAcl $Script:PreviousDir @{}
        Write-Ok "Previous version kept in $($Script:PreviousDir)"
        $dbFiles = @(Get-ChildItem -LiteralPath $DataDir -Filter '*.db*' -File -ErrorAction SilentlyContinue)
        if ($dbFiles.Count -gt 0) {
            $snap = Join-Path $DataDir ("backups\pre-upgrade-" + ($(if ($record) { $record.version } else { 'unknown' })) + '-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
            New-Item -ItemType Directory -Path $snap -Force | Out-Null
            foreach ($f in $dbFiles) { Copy-Item -LiteralPath $f.FullName -Destination $snap -Force }
            Write-Ok "Database copied to $snap"
        } else {
            Write-Info 'No SQLite database in the data folder (SQL Server deployments: back up the database in SQL Server first).'
        }
    } else {
        Write-Info 'New installation: nothing to stop.'
    }

    Write-Step '4/10  Copy application files'
    New-Item -ItemType Directory -Path $InstallPath -Force | Out-Null
    Invoke-Robocopy (Join-Path $pkg 'dist') (Join-Path $InstallPath 'dist') @('/MIR')
    if (Test-Path -LiteralPath (Join-Path $pkg 'public')) {
        Invoke-Robocopy (Join-Path $pkg 'public') (Join-Path $InstallPath 'public') @('/MIR')
    }
    if (Test-Path -LiteralPath (Join-Path $pkg 'scripts')) {
        Invoke-Robocopy (Join-Path $pkg 'scripts') (Join-Path $InstallPath 'scripts') @('/E')
    }
    foreach ($f in @('package.json', 'package-lock.json', 'web.config', '.env.example', 'release-manifest.json', 'IIS_DEPLOYMENT_GUIDE.md', 'INAssetPlus.ps1', 'INAssetPlus.cmd', 'INSTALL.txt')) {
        $s = Join-Path $pkg $f
        if (Test-Path -LiteralPath $s) { Copy-Item -LiteralPath $s -Destination (Join-Path $InstallPath $f) -Force }
    }
    Set-WebConfigBackendPort
    Write-Ok "Files copied to $InstallPath"

    Write-Step '5/10  Runtime dependencies'
    $lockHash = Get-FileSha256 (Join-Path $InstallPath 'package-lock.json')
    if (Test-Path -LiteralPath (Join-Path $pkg 'node_modules')) {
        Invoke-Robocopy (Join-Path $pkg 'node_modules') (Join-Path $InstallPath 'node_modules') @('/MIR')
        Write-Ok 'Bundled node_modules copied (offline package)'
    } elseif ($SkipDependencyInstall) {
        Write-Info 'Skipped (-SkipDependencyInstall).'
    } elseif ($record -and $record.dependencyLockSha256 -eq $lockHash -and (Test-Path -LiteralPath (Join-Path $InstallPath 'node_modules\express'))) {
        Write-Ok 'Dependencies unchanged since the last install'
    } else {
        $npm = Join-Path (Split-Path -Parent $node.Path) 'npm.cmd'
        if (-not (Test-Path -LiteralPath $npm)) { $npm = 'npm.cmd' }
        Push-Location $InstallPath
        try {
            Write-Info 'npm ci --omit=dev (needs access to the npm registry; use an offline package otherwise) ...'
            & $npm ci --omit=dev --no-audit --no-fund --loglevel=error
            if ($LASTEXITCODE -ne 0) { Fail 'npm ci failed. Check internet/proxy access to registry.npmjs.org, or build an offline package with package-production.ps1 -IncludeDependencies.' }
        } finally { Pop-Location }
        Write-Ok 'Dependencies installed'
    }

    Write-Step '6/10  Windows service'
    Build-ServiceHost
    Write-ServiceConfig $node.Path
    Register-AssetPlusService
    Write-Ok "Service '$ServiceName' runs as $($Script:ServiceIdentity) (delayed automatic start, restarts on failure)"

    Write-Step '7/10  Folders and permissions'
    foreach ($d in @($DataDir, (Join-Path $DataDir 'asset-documents'), (Join-Path $DataDir 'backups'), (Join-Path $DataDir 'migration-jobs'), $KeystoreDir, $LogDir)) {
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
    if (-not (Test-Path "IIS:\AppPools\$AppPoolName")) { New-WebAppPool -Name $AppPoolName | Out-Null }
    Set-ProtectedAcl $DataDir @{ $Script:ServiceIdentity = 'Modify, Synchronize' }
    Set-ProtectedAcl $LogDir @{ $Script:ServiceIdentity = 'Modify, Synchronize' }
    Set-ProtectedAcl $KeystoreDir @{ $Script:ServiceIdentity = 'FullControl' }
    Set-ProtectedAcl $InstallPath @{
        $Script:ServiceIdentity = 'ReadAndExecute, Synchronize'
        'BUILTIN\IIS_IUSRS' = 'ReadAndExecute, Synchronize'
        "IIS AppPool\$AppPoolName" = 'ReadAndExecute, Synchronize'
    }
    Write-Ok "Data $DataDir, keys $KeystoreDir, logs $LogDir (SYSTEM, Administrators and the service only)"

    Write-Step '8/10  Settings (.env)'
    $values = Read-EnvFile $Script:EnvFile
    $managed = [ordered]@{
        NODE_ENV = 'production'
        PORT = [string]$BackendPort
        ASSETPLUS_BIND_HOST = '127.0.0.1'
        INASSET_DATA_DIR = (Get-FullPath $DataDir)
        INDOZUKI_KEYSTORE_DIR = (Get-FullPath $KeystoreDir)
        INDOZUKI_WINDOWS_SERVICE_IDENTITY = $Script:ServiceIdentity
    }
    foreach ($k in $managed.Keys) { $values[$k] = $managed[$k] }
    $defaults = [ordered]@{ ASSETPLUS_EDITION = $Edition; ASSETPLUS_COOKIE_SAMESITE = 'lax' }
    foreach ($k in $defaults.Keys) { if (-not $values.Contains($k)) { $values[$k] = $defaults[$k] } }

    $setupToken = $null
    if ($isNewData) {
        $bytes = New-Object byte[] 24
        $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
        $rng.GetBytes($bytes); $rng.Dispose()
        $setupToken = 'hst_setup_' + (-join ($bytes | ForEach-Object { $_.ToString('x2') }))
        $tokenFile = Join-Path $DataDir '.setup-bootstrap.token'
        [System.IO.File]::WriteAllText($tokenFile, "$setupToken`n", (New-Object System.Text.UTF8Encoding($false)))
        $values['INDOZUKI_SETUP_BOOTSTRAP_TOKEN_FILE'] = $tokenFile
        $values['INDOZUKI_SETUP_TOKEN_TTL_SECONDS'] = '3600'
        $values['INASSET_ALLOW_NEW_PRODUCTION_INSTALL'] = 'true'
    }
    Write-EnvFile $Script:EnvFile $values
    Set-ProtectedAcl $Script:EnvFile @{ $Script:ServiceIdentity = 'Read, Synchronize' }

    # Machine-wide variables from the older installer would override .env; remove the ones .env now owns.
    foreach ($k in @('INASSET_DATA_DIR', 'NODE_ENV', 'ASSETPLUS_BIND_HOST', 'ASSETPLUS_COOKIE_SAMESITE', 'INDOZUKI_SETUP_BOOTSTRAP_TOKEN_FILE',
                     'INDOZUKI_SETUP_TOKEN_TTL_SECONDS', 'INASSET_ALLOW_NEW_PRODUCTION_INSTALL', 'PORT')) {
        $machine = [Environment]::GetEnvironmentVariable($k, 'Machine')
        if ($null -ne $machine) {
            if (-not $values.Contains($k)) { $values[$k] = $machine; Write-EnvFile $Script:EnvFile $values }
            [Environment]::SetEnvironmentVariable($k, $null, 'Machine')
            Write-Info "Moved machine-wide setting $k into .env"
        }
    }
    Sync-ServiceEnvironment
    Write-Ok "$($Script:EnvFile) (readable by Administrators and the service only)"

    Write-Step '9/10  IIS site and firewall'
    Configure-Iis
    if (-not $NoFirewallRule) {
        Get-NetFirewallRule -Group 'AssetPlus' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
        $ports = @($HttpPort)
        if ($CertificateThumbprint) { $ports += $HttpsPort }
        New-NetFirewallRule -DisplayName "AssetPlus web (TCP $($ports -join ', '))" -Group 'AssetPlus' -Direction Inbound -Protocol TCP -LocalPort $ports -Action Allow -Profile Domain, Private | Out-Null
        Write-Ok "Firewall allows TCP $($ports -join ', ') on Domain/Private networks (backend port $BackendPort is not opened)"
    }

    Write-Step '10/10 Start and verify'
    Start-Service -Name $ServiceName
    $code = Test-Backend 120
    if ($code -le 0) {
        Write-Host (Get-LatestLogTail) -ForegroundColor DarkGray
        Fail "The AssetPlus service did not answer on 127.0.0.1:$BackendPort. See the log above and $LogDir.$(if ($isUpgrade) { " To go back: .\INAssetPlus.ps1 -Action Rollback" })"
    }
    Write-Ok "Backend answering on 127.0.0.1:$BackendPort (HTTP $code$(if ($code -eq 503) { ' - waiting for first-run setup' }))"
    $iis = Test-ViaIis
    if ($iis -gt 0 -and $iis -ne 502) { Write-Ok "IIS forwards /api to the backend (HTTP $iis)" }
    else { Add-Warning "IIS did not forward /api correctly (HTTP $iis). Check that ARR proxy is enabled and the site is started." }

    $installRecord = [ordered]@{
        product = $Script:ProductName
        version = $version
        edition = $Edition
        installedAt = (Get-Date).ToString('o')
        installPath = (Get-FullPath $InstallPath)
        dataDir = (Get-FullPath $DataDir)
        keystoreDir = (Get-FullPath $KeystoreDir)
        logDir = (Get-FullPath $LogDir)
        serviceName = $ServiceName
        serviceIdentity = $Script:ServiceIdentity
        siteName = $SiteName
        appPool = $AppPoolName
        httpPort = $HttpPort
        httpsPort = $(if ($CertificateThumbprint) { $HttpsPort } else { $null })
        hostName = $HostName
        backendPort = $BackendPort
        nodeVersion = $node.Raw
        dependencyLockSha256 = $lockHash
        previousVersion = $(if ($record) { $record.version } else { $null })
    }
    $installRecord | ConvertTo-Json | Set-Content -LiteralPath $Script:InstallRecordPath -Encoding UTF8

    $url = if ($CertificateThumbprint) { "https://$(if ($HostName) { $HostName } else { $env:COMPUTERNAME })$(if ($HttpsPort -ne 443) { ":$HttpsPort" })/" } else { "http://$(if ($HostName) { $HostName } else { $env:COMPUTERNAME })$(if ($HttpPort -ne 80) { ":$HttpPort" })/" }
    Write-Banner "$Script:ProductName $version $(if ($isUpgrade) { 'upgraded' } else { 'installed' })"
    Write-Host "  Open:      $url" -ForegroundColor White
    Write-Host "  Service:   $ServiceName ($($Script:ServiceIdentity))   Logs: $LogDir" -ForegroundColor Gray
    Write-Host "  Data:      $DataDir   Keys: $KeystoreDir" -ForegroundColor Gray
    if ($setupToken) {
        Write-Host ''
        Write-Host '  FIRST-RUN SETUP (single use, valid 60 minutes):' -ForegroundColor Yellow
        Write-Host "  Setup token: $setupToken" -ForegroundColor White
        Write-Host '  Open the URL above, enter the token, and complete the setup wizard.' -ForegroundColor Gray
        Write-Host '  Afterwards run:  .\INAssetPlus.ps1 -Action CompleteSetup' -ForegroundColor Gray
        Write-Host '  Token expired?   .\INAssetPlus.ps1 -Action NewSetupToken' -ForegroundColor Gray
        Write-Host '  IMPORTANT: in the wizard, download the Protected Key Backup and store it off this server.' -ForegroundColor Gray
    }
    foreach ($w in $Script:Warnings) { Write-Host "  Note: $w" -ForegroundColor DarkYellow }
}

function Invoke-CompleteSetup {
    Assert-Administrator
    if (-not (Test-Path -LiteralPath $Script:EnvFile)) { Fail "No installation found at $InstallPath." }
    $values = Read-EnvFile $Script:EnvFile
    $tokenFile = $values['INDOZUKI_SETUP_BOOTSTRAP_TOKEN_FILE']
    if ($tokenFile -and (Test-Path -LiteralPath $tokenFile)) { Remove-Item -LiteralPath $tokenFile -Force }
    $stale = Join-Path $DataDir '.setup-bootstrap.token'
    if (Test-Path -LiteralPath $stale) { Remove-Item -LiteralPath $stale -Force }
    foreach ($k in @('INDOZUKI_SETUP_BOOTSTRAP_TOKEN_FILE', 'INDOZUKI_SETUP_TOKEN_TTL_SECONDS')) { $values.Remove($k) }
    $values['INASSET_ALLOW_NEW_PRODUCTION_INSTALL'] = 'false'
    Write-EnvFile $Script:EnvFile $values
    Set-ProtectedAcl $Script:EnvFile @{ $Script:ServiceIdentity = 'Read, Synchronize' }
    Sync-ServiceEnvironment
    Restart-Service -Name $ServiceName
    $code = Test-Backend 90
    Write-Ok "Setup token removed and new-install mode turned off. Service restarted (HTTP $code)."
}

function Invoke-NewSetupToken {
    Assert-Administrator
    if (-not (Test-Path -LiteralPath $Script:EnvFile)) { Fail "No installation found at $InstallPath." }
    if (Test-Path -LiteralPath (Join-Path $DataDir 'installation-state.json')) {
        $state = Get-Content -LiteralPath (Join-Path $DataDir 'installation-state.json') -Raw | ConvertFrom-Json
        if ($state.state -eq 'PROVISIONED') { Fail 'Setup is already complete; a setup token is not needed.' }
    }
    $bytes = New-Object byte[] 24
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes); $rng.Dispose()
    $token = 'hst_setup_' + (-join ($bytes | ForEach-Object { $_.ToString('x2') }))
    $tokenFile = Join-Path $DataDir '.setup-bootstrap.token'
    [System.IO.File]::WriteAllText($tokenFile, "$token`n", (New-Object System.Text.UTF8Encoding($false)))
    $values = Read-EnvFile $Script:EnvFile
    $values['INDOZUKI_SETUP_BOOTSTRAP_TOKEN_FILE'] = $tokenFile
    $values['INDOZUKI_SETUP_TOKEN_TTL_SECONDS'] = '3600'
    $values['INASSET_ALLOW_NEW_PRODUCTION_INSTALL'] = 'true'
    Write-EnvFile $Script:EnvFile $values
    Set-ProtectedAcl $Script:EnvFile @{ $Script:ServiceIdentity = 'Read, Synchronize' }
    Sync-ServiceEnvironment
    Restart-Service -Name $ServiceName
    [void](Test-Backend 90)
    Write-Host ''
    Write-Host "  New setup token (single use, valid 60 minutes): $token" -ForegroundColor White
}

function Invoke-Recover {
    Assert-Administrator
    if (-not $User) { Fail 'Give the account name: -Action Recover -User <username> [-ResetMfa]' }
    $node = Get-NodeInfo
    if (-not $node) { Fail 'Node.js not found on PATH.' }
    $script = Join-Path $InstallPath 'scripts\issue-access-recovery.mjs'
    if (-not (Test-Path -LiteralPath $script)) { Fail "Recovery script not found at $script." }
    $env:INASSET_DATA_DIR = (Get-FullPath $DataDir)
    $argsList = @($script, '--user', $User)
    if ($ResetMfa) { $argsList += '--reset-mfa' }
    Push-Location $InstallPath
    try { & $node.Path @argsList } finally { Pop-Location }
}

function Invoke-Status {
    $record = Read-InstallRecord
    Write-Banner "$Script:ProductName - status"
    if ($record) {
        Write-Host "  Version:   $($record.version) ($($record.edition)), installed $($record.installedAt)"
        if ($record.previousVersion) { Write-Host "  Previous:  $($record.previousVersion)" }
    } else {
        Write-Host '  No install record found.'
    }
    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    Write-Host "  Service:   $(if ($svc) { $svc.Status } else { 'not installed' })"
    if ($svc -and $svc.Status -eq 'Running') {
        $code = Test-Backend 10
        Write-Host "  Backend:   HTTP $code on 127.0.0.1:$BackendPort$(if ($code -eq 503) { ' (setup not finished or database unavailable)' })"
        Write-Host "  Via IIS:   HTTP $(Test-ViaIis)"
    }
    Import-Module WebAdministration -ErrorAction SilentlyContinue
    $site = Get-Website -Name $SiteName -ErrorAction SilentlyContinue
    Write-Host "  IIS site:  $(if ($site) { "$($site.State) -> $($site.PhysicalPath)" } else { 'not found' })"
    Write-Host "  Logs:      $LogDir"
    Write-Host ''
    Write-Host (Get-LatestLogTail) -ForegroundColor DarkGray
}

function Invoke-Rollback {
    Assert-Administrator
    if (-not (Test-Path -LiteralPath (Join-Path $Script:PreviousDir 'dist\server.js'))) { Fail "No previous version found in $($Script:PreviousDir)." }
    Write-Banner 'Rolling back to the previous version'
    Stop-AssetPlusService
    $currentEnv = Read-EnvFile $Script:EnvFile
    Invoke-Robocopy $Script:PreviousDir $InstallPath @('/MIR', '/XD', 'node_modules', '/XF', '.env')
    $node = Get-NodeInfo
    if (-not $node) { Fail 'Node.js not found on PATH.' }
    if (-not (Test-Path -LiteralPath (Join-Path $Script:PreviousDir 'node_modules'))) {
        $npm = Join-Path (Split-Path -Parent $node.Path) 'npm.cmd'
        Push-Location $InstallPath
        try {
            & $npm ci --omit=dev --no-audit --no-fund --loglevel=error
            if ($LASTEXITCODE -ne 0) { Fail 'npm ci failed while restoring the previous version.' }
        } finally { Pop-Location }
    }
    Write-EnvFile $Script:EnvFile $currentEnv
    Set-ProtectedAcl $Script:EnvFile @{ $Script:ServiceIdentity = 'Read, Synchronize' }
    Sync-ServiceEnvironment
    Start-Service -Name $ServiceName
    $code = Test-Backend 120
    Write-Ok "Previous version restored (HTTP $code)."
    $snap = Get-ChildItem -LiteralPath (Join-Path $DataDir 'backups') -Directory -Filter 'pre-upgrade-*' -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
    if ($snap) {
        Write-Info "If the newer version already changed the database, stop the service and copy the files from"
        Write-Info "$($snap.FullName) back into $DataDir, then start the service."
    }
}

function Invoke-Uninstall {
    Assert-Administrator
    Write-Banner "Uninstalling $Script:ProductName"
    if ($RemoveData -and -not $Force) {
        Write-Host "  This deletes $DataDir, $KeystoreDir and $LogDir. Without the key store, backups cannot be decrypted." -ForegroundColor Red
        $answer = Read-Host "  Type DELETE to confirm"
        if ($answer -ne 'DELETE') { Fail 'Uninstall cancelled.' }
    }
    Stop-AssetPlusService
    if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) { Invoke-Native 'sc.exe' @('delete', $ServiceName) 'Deleting the service' }
    Import-Module WebAdministration -ErrorAction SilentlyContinue
    if (Get-Website -Name $SiteName -ErrorAction SilentlyContinue) { Remove-Website -Name $SiteName }
    if (Test-Path "IIS:\AppPools\$AppPoolName") { Remove-WebAppPool -Name $AppPoolName }
    Get-NetFirewallRule -Group 'AssetPlus' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    foreach ($p in @($InstallPath, $Script:PreviousDir)) { if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force } }
    if ($RemoveData) {
        foreach ($p in @($DataDir, $KeystoreDir, $LogDir, $Script:InstallRecordPath)) { if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force } }
        Write-Ok 'Application, data, keys and logs removed.'
    } else {
        Write-Ok "Application removed. Data ($DataDir), keys ($KeystoreDir) and logs ($LogDir) were kept."
    }
}

# ------------------------------------------------------------------------------------------------
# Entry point
# ------------------------------------------------------------------------------------------------
$transcript = $null
if ($Action -in @('Install', 'Rollback', 'Uninstall')) {
    try {
        New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
        $transcript = Join-Path $LogDir ("installer-$($Action.ToLower())-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
        Start-Transcript -Path $transcript | Out-Null
    } catch { $transcript = $null }
}
try {
    switch ($Action) {
        'Install' { Invoke-Install }
        'Status' { Invoke-Status }
        'CompleteSetup' { Invoke-CompleteSetup }
        'NewSetupToken' { Invoke-NewSetupToken }
        'Recover' { Invoke-Recover }
        'Rollback' { Invoke-Rollback }
        'Uninstall' { Invoke-Uninstall }
    }
    $exitCode = 0
} catch {
    Write-Host ''
    Write-Host $_.Exception.Message -ForegroundColor Red
    if ($transcript) { Write-Host "Full log: $transcript" -ForegroundColor Gray }
    $exitCode = 1
} finally {
    if ($transcript) { try { Stop-Transcript | Out-Null } catch { } }
}
exit $exitCode
