# AssetPlus Enterprise

Enterprise asset management and asset finance suite by Indozuki: unified asset register, IT asset
management (hardware, software, CMDB), equipment maintenance (EAM), multi-book depreciation and
statutory reporting, physical verification, budgets, and enterprise administration.

- **Stack:** Node.js 22 + Express + TypeScript API, React 19 + Vite SPA, SQLite (built-in `node:sqlite`)
  or Microsoft SQL Server.
- **Production hosting:** Windows Server, IIS (static SPA + reverse proxy) in front of the Node.js
  backend running as the `AssetPlus` Windows service.

## Develop

```powershell
npm install
npm run dev          # http://localhost:3000 (API and SPA on one server)
npm run typecheck    # TypeScript check
npm test             # core regression suites (npm run test:all for everything)
```

Settings come from `.env` (see `.env.example` for every option). Development data lives in `data\`.

## Build a release and install it on a server

```powershell
.\scripts\package-production.ps1 -Zip                                          # online server
.\scripts\package-production.ps1 -IncludeDependencies -IncludePrerequisites -Zip   # offline server
```

Copy the zip to the server, extract it and run **INAssetPlus.cmd as Administrator**. It installs the
prerequisites (IIS, Node.js, URL Rewrite, ARR), the application, the Windows service and the IIS site.
Details: `INSTALL.txt` in the package, or [IIS_DEPLOYMENT_GUIDE.md](IIS_DEPLOYMENT_GUIDE.md).

## Useful commands on a server

| Task | Command (Administrator PowerShell in `C:\inetpub\assetplus`) |
|---|---|
| Status, health and recent log | `.\INAssetPlus.ps1 -Action Status` |
| Finish first-run setup | `.\INAssetPlus.ps1 -Action CompleteSetup` |
| New setup token | `.\INAssetPlus.ps1 -Action NewSetupToken` |
| Nobody can sign in (break-glass reset) | `.\INAssetPlus.ps1 -Action Recover -User <name> [-ResetMfa]` |
| Back to the previous version | `.\INAssetPlus.ps1 -Action Rollback` |
| Remove (keeps data and keys) | `.\INAssetPlus.ps1 -Action Uninstall` |

## Documentation

Guides and the archive of delivery reports are kept in `_reference/docs/` (see
[_reference/docs/README.md](_reference/docs/README.md)). Files that must never go to a customer site are
kept in `_not-for-customers/`. Neither folder is needed to build or run the app.
