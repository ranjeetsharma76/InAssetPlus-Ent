/**
 * Shared SQL Server Test Environment Safety Guardrails (Phase 2.5A)
 *
 * Ensures live SQL Server integration tests and connection probes:
 *  1. Never execute when NODE_ENV === 'production'.
 *  2. Never accidentally target a production or system database.
 *  3. Require explicit opt-in (MSSQL_TEST_ALLOW_REMOTE=true) for non-local SQL Server hosts.
 *  4. Only create and clean up uniquely named InAsset_Test_* databases tracked by the current run.
 *  5. Never log or expose SQL Server credentials in output or error messages.
 */

import crypto from 'node:crypto';
import mssql from 'mssql';
import { assertSafeMssqlDatabaseName } from '../migration/tsqlSchemaGenerator.ts';
import { buildMssqlPoolConfig, ensureMssqlDatabaseExists } from './mssqlProvider.ts';
import { MssqlConnectionConfig } from './types.ts';

export const TEST_DB_PREFIX = 'InAsset_Test_';
const TEST_DB_NAME_REGEX = /^InAsset_Test_[A-Za-z0-9_]{8,90}$/;
const RESERVED_SYSTEM_DBS = new Set(['master', 'model', 'msdb', 'tempdb', 'resource']);

const CREATED_TEST_DATABASES = new Set<string>();

export interface MssqlTestEnvSummary {
  configured: boolean;
  missingVars: string[];
  server: string;
  port: number;
  instanceName?: string;
  username: string;
  passwordConfigured: boolean;
  encrypt: boolean;
  trustServerCertificate: boolean;
  isLocalTarget: boolean;
  allowRemote: boolean;
}

export function isLocalSqlServerHost(serverRaw: string): boolean {
  const normalized = (serverRaw || '').trim().toLowerCase();
  if (!normalized) return false;
  // Strip optional "\INSTANCE" suffix for host check
  const hostOnly = normalized.split('\\')[0].trim();
  return (
    hostOnly === 'localhost' ||
    hostOnly === '127.0.0.1' ||
    hostOnly === '::1' ||
    hostOnly === '.' ||
    hostOnly === '(local)' ||
    hostOnly === '(localdb)' ||
    hostOnly === 'host.docker.internal'
  );
}

export function getMssqlTestEnvSummary(env: NodeJS.ProcessEnv = process.env): MssqlTestEnvSummary {
  const server = (env.MSSQL_TEST_SERVER || '').trim();
  const username = (env.MSSQL_TEST_USER || '').trim();
  const password = env.MSSQL_TEST_PASSWORD || '';
  const instanceName = (env.MSSQL_TEST_INSTANCE || '').trim() || undefined;
  const rawPort = (env.MSSQL_TEST_PORT || '').trim();
  const port = rawPort ? Number(rawPort) : 1433;
  const trustCertEnv = env.MSSQL_TEST_TRUST_CERT ?? env.MSSQL_TEST_TRUST_SERVER_CERT;

  const missingVars: string[] = [];
  if (!server) missingVars.push('MSSQL_TEST_SERVER');
  if (!username) missingVars.push('MSSQL_TEST_USER');
  if (!password) missingVars.push('MSSQL_TEST_PASSWORD');

  return {
    configured: missingVars.length === 0,
    missingVars,
    server,
    port: Number.isFinite(port) && port > 0 ? port : 1433,
    instanceName,
    username,
    passwordConfigured: password.length > 0,
    encrypt: env.MSSQL_TEST_ENCRYPT !== 'false',
    trustServerCertificate: trustCertEnv !== 'false',
    isLocalTarget: isLocalSqlServerHost(server),
    allowRemote: env.MSSQL_TEST_ALLOW_REMOTE === 'true',
  };
}

export function hasLiveMssqlTestConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  return getMssqlTestEnvSummary(env).configured;
}

export function getLiveMssqlSkipReason(env: NodeJS.ProcessEnv = process.env): string | false {
  const summary = getMssqlTestEnvSummary(env);
  if (!summary.configured) {
    return `Live SQL Server not configured (missing: ${summary.missingVars.join(', ')})`;
  }
  return false;
}

/**
 * Enforces strict production-protection guardrails before any SQL Server test connects.
 */
export function assertSafeMssqlTestEnvironment(env: NodeJS.ProcessEnv = process.env): MssqlTestEnvSummary {
  if ((env.NODE_ENV || '').trim().toLowerCase() === 'production') {
    throw new Error(
      'SAFETY BLOCK: Refusing to execute SQL Server integration tests while NODE_ENV=production.'
    );
  }

  const summary = getMssqlTestEnvSummary(env);
  if (!summary.configured) {
    throw new Error(
      `SQL Server test environment is incomplete. Missing environment variable(s): ${summary.missingVars.join(', ')}.`
    );
  }

  // Reject any explicitly supplied MSSQL_TEST_DATABASE that could target a real/production DB
  const explicitDb = (env.MSSQL_TEST_DATABASE || '').trim();
  if (explicitDb) {
    if (
      RESERVED_SYSTEM_DBS.has(explicitDb.toLowerCase()) ||
      !TEST_DB_NAME_REGEX.test(explicitDb)
    ) {
      throw new Error(
        `SAFETY BLOCK: MSSQL_TEST_DATABASE ("${explicitDb}") is rejected. Tests only use uniquely generated "${TEST_DB_PREFIX}*" databases and cannot target production or system databases.`
      );
    }
  }

  // Prevent accidentally targeting a remote production SQL Server without explicit acknowledgement
  if (!summary.isLocalTarget && !summary.allowRemote) {
    throw new Error(
      `SAFETY BLOCK: MSSQL_TEST_SERVER ("${summary.server}") is not a local SQL Server host. ` +
        `Set MSSQL_TEST_ALLOW_REMOTE=true ONLY after confirming this host is a dedicated non-production test server.`
    );
  }

  return summary;
}

/**
 * Generates a collision-resistant, uniquely named test database strictly under the InAsset_Test_ prefix.
 */
export function generateUniqueTestDatabaseName(suiteTag: string): string {
  const cleanTag = (suiteTag || 'Suite').replace(/[^A-Za-z0-9]/g, '').slice(0, 18) || 'Suite';
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  const dbName = `${TEST_DB_PREFIX}${cleanTag}_${ts}_${rand}`;
  assertSafeMssqlDatabaseName(dbName);
  if (!TEST_DB_NAME_REGEX.test(dbName)) {
    throw new Error(`Generated test database name "${dbName}" failed safety pattern check.`);
  }
  return dbName;
}

export function assertValidTestDatabaseName(dbName: string): string {
  const trimmed = (dbName || '').trim();
  if (!trimmed || RESERVED_SYSTEM_DBS.has(trimmed.toLowerCase()) || !TEST_DB_NAME_REGEX.test(trimmed)) {
    throw new Error(
      `SAFETY BLOCK: Database "${dbName}" is not a valid isolated test database name (must match ${TEST_DB_PREFIX}*).`
    );
  }
  return assertSafeMssqlDatabaseName(trimmed);
}

export function buildMssqlTestConfig(
  databaseName: string,
  overrides?: Partial<MssqlConnectionConfig>,
  env: NodeJS.ProcessEnv = process.env
): MssqlConnectionConfig {
  const summary = assertSafeMssqlTestEnvironment(env);
  const safeDbName = assertValidTestDatabaseName(databaseName);
  const cfg: MssqlConnectionConfig = {
    server: summary.server,
    port: summary.port,
    database: safeDbName,
    instanceName: summary.instanceName,
    authMode: 'sql',
    username: summary.username,
    password: env.MSSQL_TEST_PASSWORD || '',
    encrypt: summary.encrypt,
    trustServerCertificate: summary.trustServerCertificate,
    connectionTimeoutMs: 15000,
    requestTimeoutMs: 90000,
    poolMax: 10,
    ...overrides,
  };
  return cfg;
}

/**
 * Registers a test database name as created by this test run so cleanup is strictly scoped to it.
 */
export function trackCreatedTestDatabase(dbName: string): string {
  const safeDb = assertValidTestDatabaseName(dbName);
  CREATED_TEST_DATABASES.add(safeDb);
  return safeDb;
}

export function isTrackedTestDatabase(dbName: string): boolean {
  return CREATED_TEST_DATABASES.has(dbName);
}

/**
 * Creates a uniquely named test database and tracks it so cleanup can only drop databases created by this run.
 */
export async function createTrackedTestDatabase(
  cfg: MssqlConnectionConfig
): Promise<{ created: boolean; database: string }> {
  const safeDb = assertValidTestDatabaseName(cfg.database);
  const res = await ensureMssqlDatabaseExists({ ...cfg, database: safeDb });
  if (res.created) {
    CREATED_TEST_DATABASES.add(safeDb);
  }
  return { created: res.created, database: safeDb };
}

/**
 * Drops ONLY a uniquely named InAsset_Test_* database that was explicitly created and tracked
 * during the current test execution. Refuses to touch any other database.
 */
export async function safeDropTrackedTestDatabase(cfg: MssqlConnectionConfig): Promise<boolean> {
  const safeDb = assertValidTestDatabaseName(cfg.database);
  if (!CREATED_TEST_DATABASES.has(safeDb)) {
    throw new Error(
      `SAFETY BLOCK: Refusing to drop database "${safeDb}" because it was not created and tracked by this test process.`
    );
  }

  const masterPool = new mssql.ConnectionPool(buildMssqlPoolConfig(cfg, 'master'));
  try {
    await masterPool.connect();
    const bracketed = safeDb.replace(/\]/g, ']]');
    const literal = safeDb.replace(/'/g, "''");
    await masterPool.request().batch(`
      IF DB_ID(N'${literal}') IS NOT NULL
      BEGIN
        ALTER DATABASE [${bracketed}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
        DROP DATABASE [${bracketed}];
      END;
    `);
    CREATED_TEST_DATABASES.delete(safeDb);
    return true;
  } finally {
    await masterPool.close().catch(() => {});
  }
}

/**
 * Redacts SQL Server passwords and credential patterns before logging or error reporting.
 */
export function redactMssqlSecrets(input: string, secretPassword?: string): string {
  let out = String(input || '');
  const pwd = secretPassword ?? process.env.MSSQL_TEST_PASSWORD ?? '';
  if (pwd && pwd.length >= 3) {
    out = out.split(pwd).join('***REDACTED***');
  }
  out = out.replace(/(password|pwd)\s*=\s*[^;\s,'"]+/gi, '$1=***REDACTED***');
  return out;
}

export function formatSafeMssqlSummary(summary: MssqlTestEnvSummary): Record<string, unknown> {
  return {
    server: summary.server || '(not set)',
    port: summary.instanceName && !(process.env.MSSQL_TEST_PORT || '').trim()
      ? '(dynamic via SQL Browser)'
      : summary.port,
    instanceName: summary.instanceName || '(default instance)',
    username: summary.username || '(not set)',
    password: summary.passwordConfigured ? '***SET***' : '***MISSING***',
    encrypt: summary.encrypt,
    trustServerCertificate: summary.trustServerCertificate,
    isLocalTarget: summary.isLocalTarget,
    allowRemote: summary.allowRemote,
  };
}
