# AssetPlus Enterprise - Windows Server / IIS deployment guide

AssetPlus runs on Windows Server as two parts:

- **IIS site `AssetPlus`** serves the web app (`dist\public`) and forwards `/api/*` to the backend
  through URL Rewrite + Application Request Routing (ARR). It is the only part users connect to.
- **Windows service `AssetPlus`** runs the Node.js backend (`dist\server.js`) on `127.0.0.1:3000`
  as the virtual account `NT SERVICE\AssetPlus`, restarting automatically if it stops.

The installer `INAssetPlus.ps1` sets all of this up. The manual steps it performs are listed at the
end for reference and troubleshooting.

## 1. Requirements

- Windows Server 2016 or later (or Windows 10/11 Pro), 64-bit, with Windows PowerShell 5.1.
- Installed automatically by `Install-Prerequisites.ps1` (run by `INAssetPlus.cmd`):
  IIS with static content, compression and request filtering; Node.js 22 LTS (22.13 or later);
  IIS URL Rewrite 2.1; IIS Application Request Routing 3.0.
- For HTTPS: a certificate in `LocalMachine\My` (pass its thumbprint to the installer).
- Internet access to nodejs.org, download.microsoft.com and the npm registry - or an offline package
  (`package-production.ps1 -IncludeDependencies -IncludePrerequisites`).

## 2. Build the release package (on a build PC)

```powershell
.\scripts\package-production.ps1 -Zip
```

The package contains the built app, `web.config`, the installers (`INAssetPlus.cmd`,
`INAssetPlus.ps1`, `Install-Prerequisites.ps1`) and `INSTALL.txt`.

## 3. Install

1. Copy the zip to the server and extract it.
2. Right-click **INAssetPlus.cmd > Run as administrator**, or from an Administrator PowerShell:

   ```powershell
   .\INAssetPlus.ps1 -HostName assetplus.corp.local -CertificateThumbprint <thumbprint>
   ```

   Useful options: `-InstallPath`, `-DataDir`, `-KeystoreDir`, `-LogDir`, `-HttpPort`, `-HttpsPort`,
   `-BackendPort`, `-Edition STANDARD|MIDMARKET|ENTERPRISE`, `-StopDefaultWebSite`.
3. A new installation prints a **setup token** (valid 60 minutes). Open the site, enter the token and
   complete the setup wizard. Download the **Protected Key Backup** and store it off the server.
4. Run `.\INAssetPlus.ps1 -Action CompleteSetup` to remove the token and leave new-install mode.

## 4. Upgrade and rollback

Run the installer from the new package. It stops the service, keeps the previous version in
`C:\inetpub\assetplus.previous`, copies the SQLite database to `data\backups\pre-upgrade-*`, installs
the new version and starts it. Data, keys and settings (`.env`) are kept.

- Back up the database in SQL Server first if you use SQL Server.
- If the new version misbehaves: `.\INAssetPlus.ps1 -Action Rollback`. If the new version already
  changed the database, also copy the `pre-upgrade-*` files back while the service is stopped.

## 5. Locations and permissions

| What | Default | Who can access |
|---|---|---|
| Application | `C:\inetpub\assetplus` | Administrators, SYSTEM; read for the service and IIS |
| Settings | `C:\inetpub\assetplus\.env` | Administrators, SYSTEM; read for the service (blocked from the web) |
| Data (database, documents, backups) | `C:\ProgramData\AssetPlus\data` | Administrators, SYSTEM, the service |
| Key store | `C:\ProgramData\AssetPlus\keystore` | Administrators, SYSTEM, the service |
| Logs | `C:\ProgramData\AssetPlus\logs` | Administrators, SYSTEM, the service |

Back up the **data folder and the key store together**: backups and protected settings cannot be
read without the keys.

## 6. Operating

| Task | Command (Administrator PowerShell in `C:\inetpub\assetplus`) |
|---|---|
| Status, health and recent log | `.\INAssetPlus.ps1 -Action Status` |
| Restart | `Restart-Service AssetPlus` |
| Change a setting | edit `.env`, then `Restart-Service AssetPlus` |
| Nobody can sign in | `.\INAssetPlus.ps1 -Action Recover -User <name> [-ResetMfa]` |
| New setup token | `.\INAssetPlus.ps1 -Action NewSetupToken` |
| Uninstall (keeps data and keys) | `.\INAssetPlus.ps1 -Action Uninstall` |

Run more than one backend instance only with `ASSETPLUS_RATE_LIMIT_STORE=database` in `.env`.

## 7. What the installer configures (reference)

- **ARR:** proxy enabled, host header preserved, client IP forwarded without the port
  (`includePortInXForwardedFor=false`), 10-minute proxy timeout for backups and restores.
- **URL Rewrite:** server variable `HTTP_X_FORWARDED_PROTO` allowed (used by `web.config`).
- **App pool `AssetPlusPool`:** no managed code, ApplicationPoolIdentity, always running.
- **Site `AssetPlus`:** physical path = install folder; HTTP binding and optional HTTPS binding.
- **Firewall:** inbound rule for the web port(s) on Domain/Private profiles; the backend port is not
  opened and the backend only listens on 127.0.0.1.
- **Service:** delayed automatic start, recovery = restart after 5 s, 15 s, then every 60 s.
- **web.config:** serves `dist\public`, proxies `/api/*` to the backend, adds security headers and
  returns 404 for server code, data, scripts, settings and installer files.

## 8. Troubleshooting

- **Installer stopped:** the message names the step; the full transcript is in the logs folder
  (`installer-install-*.log`).
- **HTTP 502 from IIS:** the service is not running - `.\INAssetPlus.ps1 -Action Status` and the latest
  `assetplus-*.log` in the logs folder.
- **HTTP 503 from `/api`:** setup not finished, or the database is unreachable (see the service log).
- **Port 80 already used:** pass `-HostName`, another `-HttpPort`, or `-StopDefaultWebSite`.
