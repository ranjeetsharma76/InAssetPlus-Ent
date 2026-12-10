<#
.SYNOPSIS
  Stage a clean, runtime-only production deployment bundle for AssetPlus Enterprise.

.DESCRIPTION
  Builds (unless -SkipBuild is passed) and packages strictly the compiled frontend
  (dist/public), compiled Node.js backend (dist/server.js), public static assets,
  runtime dependency manifests, IIS/PM2 deployment configuration, and the Windows
  installer script into a clean staging directory.

  Strictly excludes and asserts absence of:
    - src/, server/, data/, .aistudio/, .git/
    - .env files, *.key, *.pem, *.sqlite*, *.db, *.inasset-backup, .demo-credentials*
#>
[CmdletBinding()]
param(
  [ValidateSet('STANDARD', 'MIDMARKET', 'ENTERPRISE')]
  [string]$Edition = 'ENTERPRISE',
  [switch]$SkipBuild,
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
  'web.iisnode.config',
  'ecosystem.config.cjs',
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
$InstallerSrc = Join-Path $RepoRoot 'scripts\install-inasset.ps1'
if (-not (Test-Path -LiteralPath $InstallerSrc)) {
  throw "Missing installer script at $InstallerSrc"
}
Copy-Item -LiteralPath $InstallerSrc -Destination (Join-Path $TargetDir 'scripts\install-inasset.ps1') -Force
$IssueTokenSrc = Join-Path $RepoRoot 'scripts\issue-setup-token.mjs'
if (Test-Path -LiteralPath $IssueTokenSrc) {
  Copy-Item -LiteralPath $IssueTokenSrc -Destination (Join-Path $TargetDir 'scripts\issue-setup-token.mjs') -Force
}

# 4. Write release metadata
$PkgJson = Get-Content -LiteralPath (Join-Path $RepoRoot 'package.json') -Raw | ConvertFrom-Json
$Manifest = [ordered]@{
  application  = 'AssetPlus Enterprise'
  edition      = $NormalizedEdition
  packagedAt   = (Get-Date).ToUniversalTime().ToString('o')
  nodeEngines  = $PkgJson.engines.node
  entrypoint   = 'dist/server.js'
  publicRoot   = 'dist/public'
  installScript = 'scripts/install-inasset.ps1'
}
$Manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $TargetDir 'release-manifest.json') -Encoding UTF8

# 5. Strict runtime hygiene verification
$ForbiddenDirs = @('src', 'server', 'data', '.aistudio', '.git', 'node_modules', 'docs', 'shared')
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

$AllPackagedFiles = Get-ChildItem -LiteralPath $TargetDir -Recurse -File -Force
foreach ($File in $AllPackagedFiles) {
  $Name = $File.Name
  foreach ($Pattern in $ForbiddenPatterns) {
    if ($Name -imatch $Pattern) {
      throw "Packaging hygiene violation: forbidden file '$($File.FullName)' matched rule '$Pattern'"
    }
  }
}

$Summary = [ordered]@{
  status        = 'PACKAGED'
  edition       = $NormalizedEdition
  targetDir     = $TargetDir
  fileCount     = $AllPackagedFiles.Count
  nodeEngines   = $PkgJson.engines.node
  nextStep      = "Copy bundle to target host, run npm ci --omit=dev, set ASSETPLUS_EDITION=$NormalizedEdition in environment/.env, and run elevated .\scripts\install-inasset.ps1 -InstallPath `"C:\inetpub\assetplus`" -DataDir `"C:\ProgramData\AssetPlus\data`""
}

$Summary | ConvertTo-Json -Depth 3
