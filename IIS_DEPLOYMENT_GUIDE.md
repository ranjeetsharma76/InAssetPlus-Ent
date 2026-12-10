# InAsset Enterprise Platform — Microsoft IIS Deployment Guide

This guide covers deploying the **InAsset Enterprise Asset Management Platform** to **Microsoft Windows Server running Internet Information Services (IIS)**.

---

## 1. System Requirements & Prerequisites

On your Windows Server (2016, 2019, 2022, or Windows 10/11 Pro):

1. **Internet Information Services (IIS)**:
   - Enable IIS via *Server Manager > Add Roles and Features > Web Server (IIS)*.
   - Include **Common HTTP Features** (Static Content, Default Document).
   - Include **Performance Features** (Dynamic Content Compression, Static Content Compression).
2. **IIS URL Rewrite Module 2.1**:
   - Download & install: [IIS URL Rewrite Module](https://www.iis.net/downloads/microsoft/url-rewrite)
3. **Application Request Routing (ARR) 3.0** *(Required for Option 1 Reverse Proxy)*:
   - Download & install: [Application Request Routing](https://www.iis.net/downloads/microsoft/application-request-routing)
   - In IIS Manager, open **Application Request Routing Cache** > click **Server Proxy Settings** > check **Enable proxy** > click **Apply**.
4. **Node.js LTS** (v22.13.0+ x64 or v24.x LTS — unflagged built-in `node:sqlite`):
   - Download & install: [nodejs.org](https://nodejs.org) (ensure `node` and `npm` are in the system `PATH`).
5. **(Optional for Option 2) iisnode**:
   - Download & install: [iisnode Releases](https://github.com/Azure/iisnode/releases) (iisnode-full-v0.2.26-x64.msi).

---

## 2. Publishing the Code (Package Files)

Run the production build on the project:
```bash
npm run build
```
This produces:
- `dist/public/index.html` & `dist/public/assets/` (Isolated Production React SPA served statically by IIS)
- `dist/server.js` (Private Production Node.js backend bundle kept outside static IIS serving)

Copy the following application files (and set `INASSET_DATA_DIR` outside the webroot, e.g., `C:\ProgramData\AssetPlus\data`):
```text
C:\inetpub\inasset\
├── dist\
│   ├── public\            (Static React SPA root served by IIS)
│   └── server.js          (Private backend service entrypoint)
├── public\                (Fallback public branding assets)
├── package.json
├── package-lock.json
├── web.config             (IIS ARR reverse-proxy & security filtering)
├── ecosystem.config.cjs   (PM2 Windows service configuration)
└── .env                   (Optional environment configuration)
```

In `C:\inetpub\inasset`, install runtime dependencies:
```cmd
npm install --omit=dev
```

---

## 3. Directory Security & Permissions (Crucial for SQLite)

The InAsset database resides in `data/inasset.db`. IIS and Node.js require **Read & Write** NTFS permissions on the `data` and `public` folders.

1. Open File Explorer to `C:\inetpub\inasset`.
2. Right-click the **`data`** folder > **Properties** > **Security** tab > **Edit**.
3. Click **Add**, type `IIS_IUSRS` (or `IIS AppPool\InAssetPool` if using ApplicationPoolIdentity), and click **Check Names**.
4. Grant **Modify** and **Write** permissions.
5. Repeat for the **`data\asset-documents`** and **`data\backups`** directories.

---

## 4. Architecture Option 1: IIS as Reverse Proxy + PM2 / Windows Service (Recommended)

In this industry-standard architecture, IIS terminates SSL, serves static assets directly from `dist/`, and reverse-proxies `/api/*` to the Node.js backend.

### Step 4.1: Configure IIS Application Request Routing (ARR)
1. Open **IIS Manager** (`inetmgr`).
2. Click on the root **Server Node** in the Connections pane.
3. Double-click **Application Request Routing Cache**.
4. In the right Actions pane, click **Server Proxy Settings**.
5. Check **Enable proxy** and set **HTTP Version** to `Pass through`. Click **Apply**.

### Step 4.2: Create the IIS Website
1. Right-click **Sites** > **Add Website...**
   - **Site name**: `InAsset`
   - **Physical path**: `C:\inetpub\inasset`
   - **Binding**: Port 80 (or 443 with your SSL certificate)
2. Ensure the site's `web.config` matches the provided root `web.config`:
   - It routes `/api/*` to `http://127.0.0.1:3000/api/{R:1}`.
   - It serves `/assets/*` directly from `dist/assets`.
   - It routes all SPA client paths to `dist/index.html`.

### Step 4.3: Start Node.js as a Persistent Windows Service
Install PM2 to run the Node.js backend automatically on Windows startup:
```cmd
npm install -g pm2
npm install -g pm2-windows-service

cd C:\inetpub\inasset
npx pm2 start ecosystem.config.cjs
npx pm2 save
```
*(Alternatively, use [NSSM (Non-Sucking Service Manager)](https://nssm.cc) to install `node C:\inetpub\inasset\dist\server.js` as a native Windows service named `InAssetBackend`).*

---

## 5. Architecture Option 2: Native iisnode Hosting

If your enterprise policy requires hosting Node.js directly inside IIS worker processes (`w3wp.exe`):

1. Rename `web.iisnode.config` to `web.config` in `C:\inetpub\inasset`.
2. In IIS Manager:
   - Create an Application Pool named `InAssetPool`.
   - Set **.NET CLR Version** to `No Managed Code`.
   - Set **Identity** to `ApplicationPoolIdentity` (or custom service account).
3. Create the Website pointing to `C:\inetpub\inasset` using `InAssetPool`.
4. Ensure `iisnode` is installed on the server. `iisnode` will automatically start and supervise `dist\server.js` using named pipes.

---

## 6. Verification & Health Checks

Once deployed:

1. **Frontend Verification**:
   Navigate to `http://localhost/` (or your domain/IP). The InAsset Login and Executive Dashboard should load immediately.
2. **Backend API Health Check**:
   Navigate to `http://localhost/api/auth/me`. It should return:
   ```json
   { "authenticated": false, "user": null, "availableTestUsers": [...] }
   ```
3. **Database Check**:
   Confirm `C:\inetpub\inasset\data\inasset.db` is created and populated.
4. **Physical Verification Module**:
   Navigate to *Asset Lifecycle > Physical Verification* to verify the campaigns and policy engine.
5. **Backup & Restore**:
   Navigate to *Administration > Backup & Restore* and take an on-demand snapshot to verify write access.

---

## 7. Troubleshooting

| Symptom | Root Cause | Resolution |
| :--- | :--- | :--- |
| **HTTP 500.19** | Missing URL Rewrite module or malformed `web.config` | Install Microsoft URL Rewrite Module 2.1 and restart IIS (`iisreset`). |
| **HTTP 502.3 Bad Gateway** on `/api/*` | Backend Node.js process is not running on port 3000 | Verify PM2 or Windows service status: `pm2 status`. Check `node dist/server.js` logs. |
| **HTTP 404** on page refresh | Missing SPA URL Rewrite rule | Verify `SPAFallback` rule is active in `web.config` and points to `dist/index.html`. |
| **SQLITE_CANTOPEN** / Read-only error | Insufficient NTFS permissions on `data` directory | Grant **Modify** and **Write** permissions to `IIS_IUSRS` on `C:\inetpub\inasset\data`. |
| **Upload failure for large files** | IIS request length limit exceeded | Increase `maxAllowedContentLength` in `web.config` `<security><requestFiltering>`. |
