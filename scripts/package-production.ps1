<#
.SYNOPSIS
  Stage a clean, runtime-only production deployment bundle for AssetPlus Enterprise.

.DESCRIPTION
  Builds (unless -SkipBuild is passed) and packages strictly the compiled frontend
  (dist/public), compiled Node.js backend (dist/server.js), public static assets,
  runtime dependency manifests, IIS/PM2 deployment configuration, and the Windows
  installer script into a clean staging directory.

  The package root holds INAssetPlus.ps1 / INAssetPlus.cmd: copy the folder (or the .zip made with
  -Zip) to the server and run INAssetPlus.cmd as Administrator.

  -IncludeDependencies  installs production node_modules into the package so the server needs no
                        internet access (offline / air-gapped install).
  -IncludePrerequisites  downloads the Node.js, URL Rewrite and ARR installers into the package
                        (prerequisites folder) so the server needs no internet for those either.
  -Zip                  also writes AssetPlus-<version>-<edition>.zip next to the package folder.

  Strictly excludes and asserts absence of:
    - src/, server/, data/, .aistudio/, .git/, _reference/, _not-for-customers/
    - .env files, *.key, *.pem, *.sqlite*, *.db, *.inasset-backup, .demo-credentials*
#>
[CmdletBinding()]
param(
  [ValidateSet('STANDARD', 'MIDMARKET', 'ENTERPRISE')]
  [string]$Edition = 'ENTERPRISE',
  [switch]$SkipBuild,
  [switch]$IncludeDependencies,
  [switch]$IncludePrerequisites,
  [switch]$Zip,
  [string]$OutDir = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$NormalizedEdition = $Edition.ToUpperInvariant()

if (-not $SkipBuild) {
  Write-Host "[Package] Building production bundles for edition $NormalizedEdition..."
  Push-Location $RepoRoot
  try {
    & npm run build
    if ($LASTEXITCODE -ne 0) {
      throw "Production build failed with exit code $LASTEXITCODE"
    }
  } finally {
    Pop-Location
  }
}

$CompiledServer = Join-Path $RepoRoot 'dist\server.js'
$PublicDistDir = Join-Path $RepoRoot 'dist\public'
$PublicIndexHtml = Join-Path $PublicDistDir 'index.html'

if (-not (Test-Path -LiteralPath $CompiledServer)) {
  throw "Compiled backend not found at $CompiledServer. Run npm run build first."
}
if (-not (Test-Path -LiteralPath $PublicIndexHtml)) {
  throw "Compiled frontend entry not found at $PublicIndexHtml. Run npm run build first."
}

$TargetDir = if ([string]::IsNullOrWhiteSpace($OutDir)) {
  Join-Path $RepoRoot ("dist\release-" + $NormalizedEdition.ToLowerInvariant())
} else {
  [System.IO.Path]::GetFullPath($OutDir)
}

if (Test-Path -LiteralPath $TargetDir) {
  Remove-Item -LiteralPath $TargetDir -Recurse -Force
}

New-Item -ItemType Directory -Path (Join-Path $TargetDir 'dist') -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $TargetDir 'scripts') -Force | Out-Null

# 1. Copy compiled frontend & backend runtime artifacts
Copy-Item -LiteralPath $CompiledServer -Destination (Join-Path $TargetDir 'dist\server.js') -Force
Copy-Item -LiteralPath $PublicDistDir -Destination (Join-Path $TargetDir 'dist\public') -Recurse -Force

$PublicStaticDir = Join-Path $RepoRoot 'public'
if (Test-Path -LiteralPath $PublicStaticDir) {
  Copy-Item -LiteralPath $PublicStaticDir -Destination (Join-Path $TargetDir 'public') -Recurse -Force
}

# 2. Copy root runtime configuration & deployment manifests
$RuntimeRootFiles = @(
  'package.json',
  'package-lock.json',
  'web.config',
  '.env.example',
  'IIS_DEPLOYMENT_GUIDE.md'
)
foreach ($RelFile in $RuntimeRootFiles) {
  $SrcPath = Join-Path $RepoRoot $RelFile
  if (Test-Path -LiteralPath $SrcPath) {
    Copy-Item -LiteralPath $SrcPath -Destination (Join-Path $TargetDir $RelFile) -Force
  }
}

# 3. Copy Windows host installer & setup token helper scripts
$IssueTokenSrc = Join-Path $RepoRoot 'scripts\issue-setup-token.mjs'
if (Test-Path -LiteralPath $IssueTokenSrc) {
  Copy-Item -LiteralPath $IssueTokenSrc -Destination (Join-Path $TargetDir 'scripts\issue-setup-token.mjs') -Force
}
# Break-glass password / two-step reset without email (npm run access:recover)
$AccessRecoverySrc = Join-Path $RepoRoot 'scripts\issue-access-recovery.mjs'
if (-not (Test-Path -LiteralPath $AccessRecoverySrc)) {
  throw "Missing access recovery script at $AccessRecoverySrc"
}
Copy-Item -LiteralPath $AccessRecoverySrc -Destination (Join-Path $TargetDir 'scripts\issue-access-recovery.mjs') -Force

# One-step installer at the package root
foreach ($InstallerFile in @('INAssetPlus.ps1', 'INAssetPlus.cmd', 'Install-Prerequisites.ps1', 'INSTALL.txt')) {
  $InstallerPath = Join-Path $RepoRoot $InstallerFile
  if (-not (Test-Path -LiteralPath $InstallerPath)) {
    throw "Missing installer $InstallerPath"
  }
  Copy-Item -LiteralPath $InstallerPath -Destination (Join-Path $TargetDir $InstallerFile) -Force
}

# Optional: bundle production dependencies for servers without internet access
if ($IncludeDependencies) {
  Write-Host "[Package] Installing production dependencies into the package (npm ci --omit=dev)..."
  Push-Location $TargetDir
  try {
    & npm ci --omit=dev --no-audit --no-fund --loglevel=error
    if ($LASTEXITCODE -ne 0) {
      throw "npm ci failed with exit code $LASTEXITCODE"
    }
  } finally {
    Pop-Location
  }
}

# Optional: bundle prerequisite installers (Node.js, IIS URL Rewrite, ARR)
if ($IncludePrerequisites) {
  Write-Host "[Package] Downloading prerequisite installers into the package..."
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $TargetDir 'Install-Prerequisites.ps1') -DownloadOnly -PrerequisitePath (Join-Path $TargetDir 'prerequisites')
  if ($LASTEXITCODE -ne 0) {
    throw "Downloading prerequisites failed with exit code $LASTEXITCODE"
  }
}

# 4. Write release metadata
$PkgJson = Get-Content -LiteralPath (Join-Path $RepoRoot 'package.json') -Raw | ConvertFrom-Json
$Manifest = [ordered]@{
  application  = 'AssetPlus Enterprise'
  version      = $PkgJson.version
  edition      = $NormalizedEdition
  packagedAt   = (Get-Date).ToUniversalTime().ToString('o')
  nodeEngines  = $PkgJson.engines.node
  entrypoint   = 'dist/server.js'
  publicRoot   = 'dist/public'
  installScript = 'INAssetPlus.ps1'
  includesDependencies = [bool]$IncludeDependencies
  includesPrerequisites = [bool]$IncludePrerequisites
}
$Manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $TargetDir 'release-manifest.json') -Encoding UTF8

# 5. Strict runtime hygiene verification
$ForbiddenDirs = @('src', 'server', 'data', '.aistudio', '.git', 'docs', 'shared', '_reference', '_not-for-customers', 'archive', 'extracted_docs')
if (-not $IncludeDependencies) { $ForbiddenDirs += 'node_modules' }
foreach ($DirName in $ForbiddenDirs) {
  $CheckDir = Join-Path $TargetDir $DirName
  if (Test-Path -LiteralPath $CheckDir) {
    throw "Packaging hygiene violation: forbidden directory '$DirName' found in $TargetDir"
  }
}

$ForbiddenPatterns = @(
  '^\.env$',
  '\.key$',
  '\.pem$',
  '\.sqlite',
  '\.db$',
  '\.inasset-backup$',
  '\.inasset-db$',
  '\.demo-credentials',
  '^tsconfig\.json$',
  '^vite\.config\.ts$',
  '^server\.ts$'
)

# Customer-specific branding never ships in the generic package (customers upload their own logo)
$CustomerBranding = @(Get-ChildItem -LiteralPath (Join-Path $TargetDir 'public') -Recurse -File -Filter 'inteva-*' -ErrorAction SilentlyContinue)
$CustomerBranding += @(Get-ChildItem -LiteralPath (Join-Path $TargetDir 'dist\public') -Recurse -File -Filter 'inteva-*' -ErrorAction SilentlyContinue)
foreach ($BrandFile in $CustomerBranding) { Remove-Item -LiteralPath $BrandFile.FullName -Force }

$AllPackagedFiles = Get-ChildItem -LiteralPath $TargetDir -Recurse -File -Force
$NodeModulesPrefix = (Join-Path $TargetDir 'node_modules') + '\'
foreach ($File in $AllPackagedFiles) {
  # Third-party packages may ship test fixtures with these names; only our own files are checked
  if ($File.FullName.StartsWith($NodeModulesPrefix, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
  $Name = $File.Name
  foreach ($Pattern in $ForbiddenPatterns) {
    if ($Name -imatch $Pattern) {
      throw "Packaging hygiene violation: forbidden file '$($File.FullName)' matched rule '$Pattern'"
    }
  }
}

$ZipPath = $null
if ($Zip) {
  $ZipPath = Join-Path (Split-Path -Parent $TargetDir) ("AssetPlus-" + $PkgJson.version + "-" + $NormalizedEdition.ToLowerInvariant() + ".zip")
  if (Test-Path -LiteralPath $ZipPath) { Remove-Item -LiteralPath $ZipPath -Force }
  Compress-Archive -Path (Join-Path $TargetDir '*') -DestinationPath $ZipPath -CompressionLevel Optimal
}

$Summary = [ordered]@{
  status        = 'PACKAGED'
  edition       = $NormalizedEdition
  targetDir     = $TargetDir
  fileCount     = $AllPackagedFiles.Count
  nodeEngines   = $PkgJson.engines.node
  zip           = $ZipPath
  nextStep      = "Copy the package (or zip) to the server, extract it, and run INAssetPlus.cmd as Administrator (or: .\INAssetPlus.ps1 -Edition $NormalizedEdition)"
}

$Summary | ConvertTo-Json -Depth 3
