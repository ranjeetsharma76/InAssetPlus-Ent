# IIS Windows Authentication Deployment Guide (Wave 4C)

AssetPlus Enterprise Edition supports IIS Integrated Windows Authentication (Kerberos / NTLM) exclusively behind a hardened Windows Server IIS reverse proxy (ARR / HttpPlatformHandler / iisnode).

> **Security Rule:** AssetPlus NEVER trusts client-supplied `X-Remote-User`, `X-Windows-User`, `REMOTE_USER`, or `LOGON_USER` headers, and NEVER activates Windows Authentication merely because an identity header is present.

## Required Deployment Controls

1. **Network Isolation (Block Direct Backend Access)**
   - Bind the AssetPlus Node.js process strictly to loopback (`127.0.0.1:3000`) or an IIS named pipe (`\\.\pipe\assetplus`).
   - Block direct client traffic to port `3000` in Windows Defender Firewall so external browsers can reach AssetPlus only through IIS over HTTPS.

2. **Strip Spoofed Incoming Headers in IIS (`web.config` / URL Rewrite)**
   - Configure IIS URL Rewrite inbound rules to **clear or overwrite** `HTTP_X_IIS_LOGON_USER`, `HTTP_X_ASSETPLUS_IIS_PROXY_TOKEN`, `HTTP_X_ASSETPLUS_IIS_PROXY_TS`, `HTTP_X_REMOTE_USER`, and `HTTP_X_WINDOWS_USER` on every incoming browser request before forwarding.

3. **Enable IIS Windows Authentication & Forward Verified Identity**
   - Disable Anonymous Authentication on `/api/auth/iis/login` (or the site if Windows-only) and enable **Windows Authentication** (Negotiate/Kerberos preferred).
   - Forward IIS server variable `{LOGON_USER}` into the configured identity header (default: `X-IIS-Logon-User`).

4. **Authenticate the Trusted Proxy Channel**
   - Generate a high-entropy secret (at least 32 random bytes) and save it in AssetPlus **Administration → Directory & SSO → IIS Windows Authentication** (stored encrypted in the Enterprise Secret Vault under `auth.iis.proxy_secret`).
   - **Recommended (`hmac_sha256`):** Compute `HMAC-SHA256(secret, "<unix_timestamp_seconds>|<LOGON_USER>")` in your IIS reverse-proxy module / ARR outbound rule and send:
     - `X-IIS-Logon-User: CORP\jdoe`
     - `X-AssetPlus-IIS-Proxy-Ts: <unix_seconds>` (enforced within ±120 seconds)
     - `X-AssetPlus-IIS-Proxy-Token: <hex_hmac_sha256>`
   - **Shared Secret (`shared_secret`):** Send the exact Vault secret in `X-AssetPlus-IIS-Proxy-Token` over loopback/named-pipe TLS-terminated IIS reverse proxy.

5. **Map Active Directory Identities to Internal AssetPlus Accounts**
   - Link each authorized Windows identity (`DOMAIN\username`) to an active internal AssetPlus user in **Directory & SSO → External Identity Mappings**.
   - External authentication alone never creates accounts or grants roles; all authorization continues to flow through Enterprise RBAC.
   - IIS Windows Authentication is completely independent of SQL Server database authentication.
