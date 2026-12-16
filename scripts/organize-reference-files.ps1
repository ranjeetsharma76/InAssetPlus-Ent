<#
.SYNOPSIS
    Moves reference-only and not-for-customer files out of the working project into two folders
    you can keep, archive or move elsewhere:

      _reference\            your reference material (never shipped, never needed to build)
        docs\                guides and delivery reports
        archive\             old release packages
        extracted_docs\      old document pack

      _not-for-customers\    files that must not reach a customer site
        legacy-installers\   install-inasset.ps1 (replaced by INAssetPlus.cmd / INAssetPlus.ps1)
        legacy-hosting\      web.iisnode.config (iisnode) and ecosystem.config.cjs (PM2)
        customer-branding\inteva\   Inteva logos (upload per customer in Enterprise Appearance & Branding)

    Optional -DeleteLeftovers also deletes the unused AI Studio leftovers:
      .aistudio\, src\assets\images\, metadata.json, bun.lock, info, favicon.ico (root copy)

    Safe to run more than once. The app, build, tests and release package do not use any moved file.

.EXAMPLE
    .\scripts\organize-reference-files.ps1
.EXAMPLE
    .\scripts\organize-reference-files.ps1 -DeleteLeftovers
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [switch]$DeleteLeftovers
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $Root

function Move-Into([string]$Source, [string]$TargetDir) {
    $src = Join-Path $Root $Source
    if (-not (Test-Path -LiteralPath $src)) { Write-Host "  skip   $Source (not found)" -ForegroundColor DarkGray; return }
    $dest = Join-Path $Root $TargetDir
    New-Item -ItemType Directory -Path $dest -Force | Out-Null
    $leaf = Split-Path -Leaf $src
    $final = Join-Path $dest $leaf
    if (Test-Path -LiteralPath $final) {
        if ((Get-Item -LiteralPath $src).PSIsContainer) {
            # Merge folder contents, then remove the emptied source
            Get-ChildItem -LiteralPath $src -Force | ForEach-Object { Move-Item -LiteralPath $_.FullName -Destination $final -Force }
            Remove-Item -LiteralPath $src -Recurse -Force
        } else {
            Move-Item -LiteralPath $src -Destination $final -Force
        }
    } else {
        Move-Item -LiteralPath $src -Destination $dest -Force
    }
    Write-Host "  moved  $Source  ->  $TargetDir\$leaf" -ForegroundColor Green
}

function Write-Readme([string]$Dir, [string[]]$Lines) {
    $path = Join-Path (Join-Path $Root $Dir) 'README.md'
    New-Item -ItemType Directory -Path (Split-Path -Parent $path) -Force | Out-Null
    [System.IO.File]::WriteAllLines($path, $Lines, (New-Object System.Text.UTF8Encoding($false)))
}

Write-Host "`nOrganising $Root" -ForegroundColor Cyan

Write-Host "`n_reference (your reference only)" -ForegroundColor Yellow
Move-Into 'docs' '_reference'
Move-Into 'archive' '_reference'
Move-Into 'extracted_docs' '_reference'
Write-Readme '_reference' @(
    '# Reference only',
    '',
    'Material for the product owner and developers. Not needed to build or run AssetPlus and never',
    'included in a release package. Safe to move to another location or archive.',
    '',
    '- `docs/` - current guides (see docs/README.md) and historical delivery reports',
    '- `archive/` - old release packages (do not deploy)',
    '- `extracted_docs/` - old document pack'
)

Write-Host "`n_not-for-customers (must not reach a customer site)" -ForegroundColor Yellow
Move-Into 'scripts\install-inasset.ps1' '_not-for-customers\legacy-installers'
Move-Into 'web.iisnode.config' '_not-for-customers\legacy-hosting'
Move-Into 'ecosystem.config.cjs' '_not-for-customers\legacy-hosting'
foreach ($logo in @('inteva-logo.png', 'inteva-logo-dark.png', 'inteva-logo-white.png')) {
    Move-Into "public\$logo" '_not-for-customers\customer-branding\inteva'
}
Write-Readme '_not-for-customers' @(
    '# Not for customers',
    '',
    'Files kept for your own use that must never be copied to a customer site.',
    '',
    '- `legacy-installers/install-inasset.ps1` - the old installer, replaced by INAssetPlus.cmd / INAssetPlus.ps1.',
    '- `legacy-hosting/web.iisnode.config` - IIS iisnode hosting (not used; AssetPlus runs as a Windows service behind IIS ARR).',
    '- `legacy-hosting/ecosystem.config.cjs` - PM2 process manager settings (not used by the installer).',
    '- `customer-branding/inteva/` - Inteva logos. For the Inteva installation, upload the logo in',
    '  Enterprise Administration > Appearance & Branding (or copy it into C:\inetpub\assetplus\dist\public',
    '  if a company record still points to /inteva-logo.png).'
)

if ($DeleteLeftovers) {
    Write-Host "`nDeleting unused leftovers" -ForegroundColor Yellow
    foreach ($item in @('.aistudio', 'src\assets\images', 'metadata.json', 'bun.lock', 'info', 'favicon.ico')) {
        $p = Join-Path $Root $item
        if (Test-Path -LiteralPath $p) {
            Remove-Item -LiteralPath $p -Recurse -Force
            Write-Host "  deleted $item" -ForegroundColor Green
        }
    }
    $assets = Join-Path $Root 'src\assets'
    if ((Test-Path -LiteralPath $assets) -and -not (Get-ChildItem -LiteralPath $assets -Force)) { Remove-Item -LiteralPath $assets -Force }
}

Write-Host "`nDone. You can now move _reference and _not-for-customers wherever you like." -ForegroundColor Cyan
