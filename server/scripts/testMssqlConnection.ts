/**
 * Credential-Safe Microsoft SQL Server Connection & Test-Readiness Probe (Phase 2.5A)
 *
 * Usage:
 *   npx tsx server/scripts/testMssqlConnection.ts
 *   npx tsx server/scripts/testMssqlConnection.ts --no-db-probe
 *
 * Safety guarantees:
 *  - Never prints, logs, or echoes MSSQL_TEST_PASSWORD.
 *  - Refuses to run when NODE_ENV=production.
 *  - Requires MSSQL_TEST_ALLOW_REMOTE=true for non-local SQL Server hosts.
 *  - Database probe creates and drops ONLY a uniquely named InAsset_Test_ConnProbe_* database
 *    tracked by this process.
 */

import mssql from 'mssql';
import {
  assertSafeMssqlTestEnvironment,
  buildMssqlTestConfig,
  createTrackedTestDatabase,
  formatSafeMssqlSummary,
  generateUniqueTestDatabaseName,
  getMssqlTestEnvSummary,
  redactMssqlSecrets,
  safeDropTrackedTestDatabase,
} from '../database/mssqlTestSafety.ts';
import { buildMssqlPoolConfig, testMssqlConnection } from '../database/mssqlProvider.ts';

async function main(): Promise<void> {
  const skipDbProbe = process.argv.includes('--no-db-probe');
  const rawSummary = getMssqlTestEnvSummary();

  console.log('=== Microsoft SQL Server Test Readiness Probe (Phase 2.5A) ===');
  console.log('Target Configuration (credentials redacted):');
  console.log(JSON.stringify(formatSafeMssqlSummary(rawSummary), null, 2));

  if (!rawSummary.configured) {
    console.error(
      `\nStatus: NOT CONFIGURED — missing environment variable(s): ${rawSummary.missingVars.join(', ')}`
    );
    console.error(
      'Set MSSQL_TEST_SERVER, MSSQL_TEST_USER, and MSSQL_TEST_PASSWORD (plus optional MSSQL_TEST_PORT, MSSQL_TEST_INSTANCE, MSSQL_TEST_ENCRYPT, MSSQL_TEST_TRUST_CERT) and retry.'
    );
    process.exit(2);
  }

  let probeDbName = '';
  let cfg: ReturnType<typeof buildMssqlTestConfig> | null = null;
  let dbCreated = false;

  try {
    assertSafeMssqlTestEnvironment();
    probeDbName = generateUniqueTestDatabaseName('ConnProbe');
    cfg = buildMssqlTestConfig(probeDbName, {
      connectionTimeoutMs: 15000,
      requestTimeoutMs: 30000,
    });

    // 1. Connectivity, version, edition & permission check against master
    const connResult = await testMssqlConnection(cfg);
    if (!connResult.success) {
      console.error(`\nStatus: CONNECTION FAILED — ${redactMssqlSecrets(connResult.error || 'Unknown error')}`);
      process.exit(1);
    }

    // Query detailed SQL Server engine metadata (version, edition, collation, major version)
    const masterPool = new mssql.ConnectionPool(buildMssqlPoolConfig(cfg, 'master'));
    let engineMeta: Record<string, unknown> = {};
    let majorVersion = 0;
    try {
      await masterPool.connect();
      const metaRes = await masterPool.request().query(`
        SELECT
          CAST(SERVERPROPERTY('ProductVersion') AS NVARCHAR(128)) AS productVersion,
          CAST(SERVERPROPERTY('ProductLevel') AS NVARCHAR(128)) AS productLevel,
          CAST(SERVERPROPERTY('Edition') AS NVARCHAR(256)) AS edition,
          CAST(SERVERPROPERTY('EngineEdition') AS INT) AS engineEdition,
          CAST(SERVERPROPERTY('Collation') AS NVARCHAR(128)) AS serverCollation,
          CAST(SERVERPROPERTY('IsIntegratedSecurityOnly') AS INT) AS windowsAuthOnly,
          CAST(IS_SRVROLEMEMBER('dbcreator') AS INT) AS isDbCreator,
          CAST(HAS_PERMS_BY_NAME(NULL, 'DATABASE', 'CREATE ANY DATABASE') AS INT) AS hasCreateAnyDb
      `);
      const row = metaRes.recordset[0] || {};
      const pv = String(row.productVersion || '');
      majorVersion = Number(pv.split('.')[0] || 0);
      engineMeta = {
        productVersion: pv,
        productLevel: row.productLevel,
        edition: row.edition,
        engineEdition: row.engineEdition,
        serverCollation: row.serverCollation,
        mixedModeAuthEnabled: row.windowsAuthOnly === 0,
        isDbCreatorRole: row.isDbCreator === 1,
        hasCreateAnyDatabasePerm: row.hasCreateAnyDb === 1,
        meetsMinimumVersion2017: majorVersion >= 14,
      };
    } finally {
      await masterPool.close().catch(() => {});
    }

    console.log('\n1. Connection & Server Metadata: PASS');
    console.log(
      JSON.stringify(
        {
          latencyMs: connResult.latencyMs,
          serverVersion: connResult.serverVersion?.split('\n')[0]?.trim(),
          canCreateDatabase: connResult.canCreateDatabase,
          ...engineMeta,
        },
        null,
        2
      )
    );

    if (majorVersion > 0 && majorVersion < 14) {
      console.error(
        `\nStatus: UNSUPPORTED VERSION — SQL Server major version ${majorVersion} detected; minimum supported version is SQL Server 2017 (14.x).`
      );
      process.exit(1);
    }

    if (!connResult.canCreateDatabase) {
      console.error(
        '\nStatus: INSUFFICIENT PERMISSIONS — test login lacks CREATE DATABASE permission (grant dbcreator server role or CREATE ANY DATABASE).'
      );
      process.exit(1);
    }

    // 2. Isolated ephemeral test database create -> DDL/DML -> drop verification
    if (!skipDbProbe) {
      const created = await createTrackedTestDatabase(cfg);
      dbCreated = created.created;
      if (!dbCreated) {
        throw new Error(`Expected new isolated test database "${probeDbName}" to be created.`);
      }

      const testPool = new mssql.ConnectionPool(buildMssqlPoolConfig(cfg));
      try {
        await testPool.connect();
        await testPool.request().batch(`
          CREATE TABLE [dbo].[probe_check] ([id] INT IDENTITY(1,1) NOT NULL PRIMARY KEY, [val] NVARCHAR(64) NOT NULL);
          INSERT INTO [dbo].[probe_check] ([val]) VALUES (N'phase25a_ok');
        `);
        const checkRow = await testPool.request().query(`SELECT [val] FROM [dbo].[probe_check] WHERE [id] = 1`);
        if (checkRow.recordset[0]?.val !== 'phase25a_ok') {
          throw new Error('Probe table read-back mismatch.');
        }
        await testPool.request().batch(`DROP TABLE [dbo].[probe_check];`);
      } finally {
        await testPool.close().catch(() => {});
      }

      await safeDropTrackedTestDatabase(cfg);
      dbCreated = false;
      console.log(`\n2. Isolated Test Database Create / DDL / Cleanup (${probeDbName}): PASS`);
    } else {
      console.log('\n2. Isolated Test Database Probe: SKIPPED (--no-db-probe)');
    }

    console.log('\nStatus: READY FOR LIVE SQL SERVER INTEGRATION TESTING');
    process.exit(0);
  } catch (err: any) {
    console.error(`\nStatus: FAILED — ${redactMssqlSecrets(err?.message || String(err))}`);
    process.exit(1);
  } finally {
    if (dbCreated && cfg) {
      await safeDropTrackedTestDatabase(cfg).catch((cleanupErr) => {
        console.error(
          `Cleanup warning for ${probeDbName}: ${redactMssqlSecrets(cleanupErr?.message || String(cleanupErr))}`
        );
      });
    }
  }
}

main();
