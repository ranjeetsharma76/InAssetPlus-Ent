# Windows SQL Server Express 2022 Test Environment Setup Guide (Phase 2.5A)

This guide configures a local **Microsoft SQL Server 2022 Express** (or Standard / Enterprise / Developer, SQL Server 2017+) instance on Windows for live integration testing of `server/mssqlIntegration.test.ts` and `server/dbMigration.mssql.test.ts`.

---

## 1. Install SQL Server 2022 Express (Windows)

1. Download **Microsoft SQL Server 2022 Express** (`Basic` or `Custom` installer) from Microsoft.
2. During installation (or via Custom setup):
   - **Instance Name:** Default (`SQLEXPRESS`) or default unnamed instance (`MSSQLSERVER`).
   - **Authentication Mode:** Select **Mixed Mode (SQL Server authentication and Windows authentication)** and set a strong `sa` password.
   - **Collation:** Keep default `SQL_Latin1_General_CP1_CI_AS`.
3. Optional: Install **SQL Server Management Studio (SSMS)** or `sqlcmd` (`winget install Microsoft.Sqlcmd`).

---

## 2. Enable TCP/IP & Fixed Port 1433

Node.js (`mssql` / `tedious`) connects over **TCP/IP**, which is disabled by default on SQL Server Express.

1. Open **SQL Server Configuration Manager** (`SQLServerManager16.msc` for SQL Server 2022).
2. Expand **SQL Server Network Configuration** → **Protocols for SQLEXPRESS** (or `MSSQLSERVER`).
3. Right-click **TCP/IP** → **Enable**.
4. Right-click **TCP/IP** → **Properties** → **IP Addresses** tab:
   - Scroll to **IPAll**.
   - Clear **TCP Dynamic Ports** (set to blank — do **not** leave `0`).
   - Set **TCP Port** to `1433`.
   - Click **OK**.
5. Go to **SQL Server Services** in the left pane:
   - Right-click **SQL Server (SQLEXPRESS)** → **Restart**.
   - *(Optional if using named instance dynamic port instead of fixed `1433`)*: Start **SQL Server Browser** and set Startup Mode to **Automatic** (uses UDP port `1434`).
6. *(Only if connecting from another machine/container on a private test network)*: Allow inbound **TCP 1433** in Windows Defender Firewall (`New-NetFirewallRule -DisplayName "SQL Server Test TCP 1433" -Direction Inbound -Protocol TCP -LocalPort 1433 -Action Allow`). Keep localhost-only (`127.0.0.1`) whenever tests run on the same Windows host.

---

## 3. Enable Mixed Mode Authentication (if missed during install)

If SQL Server was installed with Windows Authentication only:

```sql
-- Run in SSMS or sqlcmd as a Windows sysadmin, then restart SQL Server service
EXEC xp_instance_regwrite
  N'HKEY_LOCAL_MACHINE',
  N'Software\Microsoft\MSSQLServer\MSSQLServer',
  N'LoginMode',
  REG_DWORD,
  2;
```

Restart **SQL Server (SQLEXPRESS)** afterward.

---

## 4. Create a Dedicated Least-Privilege Test Login (Do Not Use `sa`)

Connect as an administrator (`sqlcmd -S localhost,1433 -E -C`) and create a dedicated test login that can create and drop its own isolated `InAsset_Test_*` databases without full `sysadmin` privileges:

```sql
-- Replace with a strong unique test password (never commit credentials)
CREATE LOGIN [inasset_test_runner]
  WITH PASSWORD = N'<STRONG_UNIQUE_TEST_PASSWORD>',
       CHECK_EXPIRATION = OFF,
       CHECK_POLICY = ON;
GO

-- Required so the test runner can create and clean up its own isolated InAsset_Test_* databases
ALTER SERVER ROLE [dbcreator] ADD MEMBER [inasset_test_runner];
GO
```

> **Security Note:** A `dbcreator` login automatically becomes `db_owner` of databases it creates (allowing full DDL, `IDENTITY_INSERT`, `DBCC CHECKIDENT`, `DBCC CHECKCONSTRAINTS`, and `sp_getapplock`) while remaining unable to alter server configuration or drop unrelated pre-existing databases.

---

## 5. Set Environment Variables (PowerShell — Credential-Safe)

Prompt for the password interactively so it is never saved in PowerShell command history:

```powershell
$env:NODE_ENV = "development"
$env:MSSQL_TEST_SERVER = "localhost"
$env:MSSQL_TEST_PORT = "1433"
# Leave MSSQL_TEST_INSTANCE unset when fixed TCP port 1433 is configured on IPAll.
# Set $env:MSSQL_TEST_INSTANCE = "SQLEXPRESS" only if using SQL Browser dynamic ports.
$env:MSSQL_TEST_USER = "inasset_test_runner"
$secPwd = Read-Host "Enter MSSQL_TEST_PASSWORD" -AsSecureString
$env:MSSQL_TEST_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
  [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPwd)
)
$env:MSSQL_TEST_ENCRYPT = "true"
$env:MSSQL_TEST_TRUST_CERT = "true"   # Self-signed local dev cert; use "false" with trusted CA cert
```

*(If targeting a dedicated non-production test server on another host, also set `$env:MSSQL_TEST_ALLOW_REMOTE = "true"` after verifying it is not a production server.)*

---

## 6. Run Credential-Safe Connection & Test-DB Readiness Probe

```powershell
npx tsx server/scripts/testMssqlConnection.ts
```

This probe:
- Never prints or logs `MSSQL_TEST_PASSWORD`.
- Blocks execution if `NODE_ENV=production` or if a non-test database name is supplied.
- Verifies TCP/TLS connectivity, SQL Server version (`>= 14.0` / SQL Server 2017+), edition, collation, and `CREATE DATABASE` permission.
- Creates a uniquely named `InAsset_Test_ConnProbe_*` database, tests DDL/DML, and drops **only** that tracked test database.

---

## 7. Run Live SQL Server Integration Test Suites

```powershell
npx tsx --test server/mssqlIntegration.test.ts server/dbMigration.mssql.test.ts
```

Every test creates an isolated `InAsset_Test_<Suite>_<timestamp>_<rand>` database and cleans up **strictly** the databases created and tracked during that run.
