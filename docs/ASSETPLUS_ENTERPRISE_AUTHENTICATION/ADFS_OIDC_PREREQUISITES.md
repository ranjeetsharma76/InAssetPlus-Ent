# AD FS OpenID Connect Prerequisites & Configuration Guide (Wave 4E)

AssetPlus integrates with on-premises Active Directory Federation Services (AD FS) exclusively through the centralized OpenID Connect (OIDC) Authorization Code Flow engine (shared with Microsoft Entra ID). SAML and raw LDAP password binds are not enabled in Wave 4.

## Supported AD FS Versions & Prerequisites

1. **Supported Server Versions**
   - **Windows Server 2019 / 2022 AD FS (Recommended):** Supports OIDC Authorization Code Flow with PKCE (`S256`), discovery metadata (`/.well-known/openid-configuration`), JWKS key rotation, and RP-initiated logout.
   - **Windows Server 2016 AD FS:** Supported for OIDC Authorization Code Flow; if PKCE is unsupported on your patch level, you may toggle PKCE off in the AD FS provider settings while retaining confidential client secret + `state` + `nonce` protection.

2. **Trusted HTTPS & TLS Certificates (Strict Validation)**
   - The AD FS federation server URL (e.g., `https://adfs.corp.example.com/adfs`) MUST use HTTPS with a valid certificate chain trusted by the AssetPlus Node.js host OS / `NODE_EXTRA_CA_CERTS`.
   - AssetPlus NEVER disables TLS certificate verification and rejects insecure `http://` federation endpoints.

3. **AD FS Application Group Registration**
   - Open **AD FS Management → Application Groups → Add Application Group**.
   - Select **Server application accessing a web API** (confidential client) or **Native application** (public client with PKCE).
   - Register the exact **Redirect URI** shown in AssetPlus Administration:
     `https://<your-assetplus-host>/api/auth/oidc/ADFS_OIDC/callback`
   - Copy the generated **Client ID** and **Client Secret** (for confidential clients) into AssetPlus. The client secret is encrypted in the Enterprise Secret Vault (`auth.adfs.client_secret`).
   - Ensure the Web API / Issuance Transform Rules issue `openid`, `profile`, `email` claims and an immutable subject identifier (`sub`, `objectguid`, or `upn`).

4. **Identity Mapping & Least Privilege**
   - Link each authorized AD FS identity (`issuer` + immutable `subject`) to an existing active internal AssetPlus user in **Directory & SSO → External Identity Mappings**.
   - Directory group-to-role mapping remains disabled by default; authorization is always enforced through centralized Enterprise RBAC.
