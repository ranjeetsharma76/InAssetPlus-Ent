/**
 * Admin Database Migration Manager API Routes
 * Strictly restricted to Global Administrators (RBAC: Administrator + Admin app entitlement).
 * Exposes connection management, encrypted credential vaulting, dynamic readiness assessment,
 * T-SQL DDL preview/download, resumable batched migration jobs, reconciliation, downloadable
 * JSON/CSV audit reports, controlled cutover, and one-click rollback to SQLite.
 */

import { Express, Request, Response } from 'express';
import { AuthenticatedUser, handleRouteError, isGlobalAdmin } from '../authHelpers.ts';
import {
  clearSavedMssqlProfile,
  getDecryptedMssqlProfile,
  getMasterKeyStatus,
  getSanitizedMssqlProfile,
  readRuntimeConfig,
  saveEncryptedMssqlProfile,
} from '../database/cryptoConfig.ts';
import { testMssqlConnection } from '../database/mssqlProvider.ts';
import {
  getActiveDb,
  getActiveDialect,
  getLastProviderInitError,
  getProviderStatus,
  getSqliteProvider,
} from '../database/providerRegistry.ts';
import { DocumentStorageMode, MssqlConnectionConfig } from '../database/types.ts';
import { getAppliedMigrations } from '../database/versionedMigrations.ts';
import { DB_PATH, DOCS_DIR } from '../database/paths.ts';
import {
  buildMigrationReportCsv,
  cancelEnterpriseMigrationJob,
  createEnterpriseMigrationJob,
  createEnterpriseRecoveryCheckpoint,
  CutoverRecoveryResolutionAction,
  detectAndMarkInterruptedMigrations,
  enableDestinationBusinessWrites,
  executeEnterpriseCutover,
  executeEnterpriseMigrationTransfer,
  executeEnterpriseRollback,
  getEnterpriseMigrationControlSummary,
  getEnterpriseMigrationJob,
  getMigrationJob,
  isMigrationMaintenanceBarrierActive,
  listEnterpriseMigrationJobs,
  listMigrationJobs,
  listOutOfBandMigrationAuditEvents,
  MigrationExecutionMode,
  MigrationGateError,
  reconcileEnterpriseJob,
  reconcileMigration,
  requestCancelMigrationJob,
  resolveInterruptedCutoverRecovery,
  resolveJobDestinationIdentity,
  resolveJobSourceIdentity,
  resumeMigrationJob,
  runEnterpriseDryRun,
  runEnterpriseMigrationAssessment,
  startMigrationJob,
  validateAndAssessEnterpriseJob,
} from '../migration/migrationEngine.ts';
import { runReadinessAssessment } from '../migration/readinessAssessor.ts';
import { introspectSqliteDatabase } from '../migration/sqliteIntrospector.ts';
import {
  assertSafeMssqlDatabaseName,
  generateTsqlMigrationBlueprint,
} from '../migration/tsqlSchemaGenerator.ts';

function handleMigrationRouteError(res: Response, err: unknown, fallbackMessage: string) {
  if (err instanceof MigrationGateError) {
    return res.status(err.statusCode).json({
      error: err.message,
      code: err.gateCode,
    });
  }
  return handleRouteError(res, err, fallbackMessage);
}

function assertGlobalAdmin(req: Request, res: Response): AuthenticatedUser | null {
  const user = (req as any).user as AuthenticatedUser | null;
  if (!user) {
    res.status(401).json({ error: 'Authentication required.' });
    return null;
  }
  if (!isGlobalAdmin(user)) {
    res.status(403).json({
      error: 'Forbidden: Database Migration Manager is strictly restricted to Global Administrators.',
    });
    return null;
  }
  return user;
}

function parseConnectionBody(body: any): MssqlConnectionConfig {
  const server = String(body?.server || '').trim();
  const database = assertSafeMssqlDatabaseName(String(body?.database || '').trim());
  if (!server) throw new Error('SQL Server host / address is required.');

  const authMode = (['sql', 'windows', 'azure_ad_token'].includes(body?.authMode)
    ? body.authMode
    : 'sql') as MssqlConnectionConfig['authMode'];

  return {
    server,
    port: Number(body?.port || 1433),
    database,
    instanceName: body?.instanceName ? String(body.instanceName).trim() : undefined,
    authMode,
    username: body?.username ? String(body.username).trim() : '',
    password: body?.password !== undefined ? String(body.password) : undefined,
    domain: body?.domain ? String(body.domain).trim() : undefined,
    encrypt: body?.encrypt !== false,
    trustServerCertificate: Boolean(body?.trustServerCertificate),
    connectionTimeoutMs: Math.max(3000, Math.min(60000, Number(body?.connectionTimeoutMs || 15000))),
    requestTimeoutMs: Math.max(10000, Math.min(300000, Number(body?.requestTimeoutMs || 60000))),
  };
}

export function registerDbMigrationRoutes(app: Express): void {
  // 1. Active Database Status, Source Inventory & Encrypted Profile Summary
  app.get('/api/admin/db-migration/status', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const sqliteHealth = await getSqliteProvider().healthCheck();
      const runtimeConfig = readRuntimeConfig();
      const sanitizedProfile = getSanitizedMssqlProfile();
      const keyStatus = getMasterKeyStatus();
      const providerStatus = getProviderStatus();

      let activeHealth = sqliteHealth;
      let appliedMigrations: Awaited<ReturnType<typeof getAppliedMigrations>> = [];
      if (providerStatus === 'READY') {
        const activeProvider = getActiveDb();
        activeHealth = await activeProvider.healthCheck();
        appliedMigrations = await getAppliedMigrations(activeProvider).catch(() => []);
      } else {
        activeHealth = {
          dialect: getActiveDialect(),
          connected: false,
          version: 'Unavailable',
          databaseName: sanitizedProfile?.database || 'Unknown',
          latencyMs: 0,
          tableCount: 0,
          error: getLastProviderInitError() || 'Configured database provider is unavailable.',
        };
      }

      const sqliteIntrospection = introspectSqliteDatabase(DB_PATH, DOCS_DIR);
      const recentJobs = listMigrationJobs().slice(0, 15).map((j) => ({
        jobId: j.jobId,
        mode: j.mode,
        targetDatabaseName: j.targetDatabaseName,
        targetServer: j.targetServer,
        documentStorageMode: j.documentStorageMode,
        status: j.status,
        progressPercent: j.progressPercent,
        totalTables: j.totalTables,
        totalRows: j.totalRows,
        transferredRows: j.transferredRows,
        createdAt: j.createdAt,
        completedAt: j.completedAt,
        resumedCount: j.resumedCount,
        reconciliationPassed: j.reconciliation?.passed ?? null,
        error: j.error,
      }));

      res.json({
        activeProvider: getActiveDialect(),
        activeHealth,
        lastProviderInitError: getLastProviderInitError(),
        documentStorageMode: runtimeConfig.documentStorageMode,
        sourceSqlite: {
          path: DB_PATH,
          docsDir: DOCS_DIR,
          health: sqliteHealth,
          fileSizeBytes: sqliteIntrospection.fileSizeBytes,
          integrityCheckOk: sqliteIntrospection.integrityCheckOk,
          foreignKeyViolationsCount: sqliteIntrospection.foreignKeyViolationsCount,
          tableCount: sqliteIntrospection.tables.length,
          totalRows: sqliteIntrospection.totalRows,
          totalForeignKeys: sqliteIntrospection.totalForeignKeys,
          totalIndexes: sqliteIntrospection.totalIndexes,
          documents: {
            total: sqliteIntrospection.documents.totalDocumentRecords,
            presentOnDisk: sqliteIntrospection.documents.filesPresentOnDisk,
            missingOnDisk: sqliteIntrospection.documents.filesMissingOnDisk,
            totalBytes: sqliteIntrospection.documents.totalBytesOnDisk,
          },
        },
        mssqlProfile: sanitizedProfile,
        encryptionKeyStatus: keyStatus,
        appliedMigrations,
        cutoverHistory: runtimeConfig.cutoverHistory || [],
        lastSuccessfulJobId: runtimeConfig.lastSuccessfulJobId || null,
        lastCutoverAt: runtimeConfig.lastCutoverAt || null,
        lastRollbackAt: runtimeConfig.lastRollbackAt || null,
        recentJobs,
        enterprise: getEnterpriseMigrationControlSummary(),
      });
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Failed to load database migration status');
    }
  });

  // 2. Test Live SQL Server Connection & Privileges
  app.post('/api/admin/db-migration/connection/test', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const parsed = parseConnectionBody(req.body);
      // Use saved encrypted password if caller omitted password while testing saved profile
      if (!parsed.password) {
        const saved = getDecryptedMssqlProfile();
        if (saved && saved.server === parsed.server) {
          parsed.password = saved.password;
        }
      }

      const result = await testMssqlConnection(parsed);

      if (req.body?.saveOnSuccess && result.success) {
        saveEncryptedMssqlProfile(parsed, {
          testedAt: new Date().toISOString(),
          success: true,
          serverVersion: result.serverVersion,
        });
      }

      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to test SQL Server connection');
    }
  });

  // 3. Save Encrypted SQL Server Connection Profile (AES-256-GCM)
  app.put('/api/admin/db-migration/connection', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const parsed = parseConnectionBody(req.body);
      const saved = saveEncryptedMssqlProfile(parsed);
      res.json({ success: true, profile: saved });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to save encrypted SQL Server profile');
    }
  });

  // 4. Clear Saved SQL Server Profile
  app.delete('/api/admin/db-migration/connection', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      clearSavedMssqlProfile();
      res.json({ success: true });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to clear SQL Server profile');
    }
  });

  // 5. Run Dynamic Readiness & Compatibility Assessment
  app.post('/api/admin/db-migration/assess', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const documentStorageMode: DocumentStorageMode =
        req.body?.documentStorageMode === 'filesystem' ? 'filesystem' : 'mssql_blob';
      const targetDatabaseName = req.body?.targetDatabaseName
        ? String(req.body.targetDatabaseName).trim()
        : undefined;
      const testTargetConnection = Boolean(req.body?.testTargetConnection);

      const { report } = await runReadinessAssessment({
        targetDatabaseName,
        documentStorageMode,
        testTargetConnection,
      });

      res.json(report);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to run readiness assessment');
    }
  });

  // 6. Preview or Download Dynamically Generated T-SQL DDL Script
  app.get('/api/admin/db-migration/ddl-preview', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const documentStorageMode: DocumentStorageMode =
        req.query.documentStorageMode === 'filesystem' ? 'filesystem' : 'mssql_blob';
      const saved = getSanitizedMssqlProfile();
      const targetDatabaseName = assertSafeMssqlDatabaseName(
        String(req.query.database || saved?.database || 'InAssetProd').trim()
      );

      const introspection = introspectSqliteDatabase(DB_PATH, DOCS_DIR);
      const blueprint = generateTsqlMigrationBlueprint(introspection, {
        targetDatabaseName,
        documentStorageMode,
      });

      if (req.query.download === 'true') {
        const filename = `inasset_mssql_schema_${targetDatabaseName}_${new Date().toISOString().slice(0, 10)}.sql`;
        res.setHeader('Content-Type', 'application/sql; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return res.send(blueprint.fullDdlScript);
      }

      res.json({
        generatedAt: blueprint.generatedAt,
        targetDatabaseName,
        documentStorageMode,
        tableCount: blueprint.tablePlans.length,
        topologicalOrder: blueprint.topologicalOrder,
        findingsCount: blueprint.findings.length,
        ddlScript: blueprint.fullDdlScript,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to generate T-SQL DDL preview');
    }
  });

  // 7. Start Legacy Dry-Run Job (Live SQL Server migrations must use the Enterprise Migration Centre workflow)
  app.post('/api/admin/db-migration/jobs', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const mode: MigrationExecutionMode =
        req.body?.mode === 'dry_run_verify' ? 'dry_run_verify' : 'mssql';
      if (mode === 'mssql') {
        return res.status(409).json({
          error:
            'Legacy direct live SQL Server migration endpoint is disabled to prevent bypassing assessment, recovery checkpoint, and deterministic reconciliation safeguards. Use POST /api/admin/db-migration/enterprise/jobs instead.',
          code: 'LEGACY_MIGRATION_BYPASS_BLOCKED',
          redirectEndpoint: '/api/admin/db-migration/enterprise/jobs',
        });
      }

      const documentStorageMode: DocumentStorageMode =
        req.body?.documentStorageMode === 'filesystem' ? 'filesystem' : 'mssql_blob';
      const batchSize = Math.max(50, Math.min(10000, Number(req.body?.batchSize || 1000)));
      const autoCreateDatabase = req.body?.autoCreateDatabase !== false;
      const targetDocumentsDir = req.body?.targetDocumentsDir
        ? String(req.body.targetDocumentsDir).trim()
        : undefined;
      const targetDatabaseName = req.body?.targetDatabaseName
        ? String(req.body.targetDatabaseName).trim()
        : undefined;

      const { job } = startMigrationJob({
        mode,
        batchSize,
        documentStorageMode,
        autoCreateDatabase,
        targetDocumentsDir,
        targetDatabaseName,
        initiatedBy: user.username || user.display_name || 'Administrator',
      });

      res.status(202).json(job);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to start migration job');
    }
  });

  // 8. List All Migration Jobs
  app.get('/api/admin/db-migration/jobs', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      res.json(listMigrationJobs());
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list migration jobs');
    }
  });

  // 9. Get Detailed Migration Job Status, Checkpoints, Logs & Reconciliation
  app.get('/api/admin/db-migration/jobs/:jobId', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const job = getMigrationJob(req.params.jobId);
      if (!job) return res.status(404).json({ error: 'Migration job not found.' });
      res.json(job);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch migration job details');
    }
  });

  // 10. Pause / Cancel Running Migration Job Safely at Checkpoint Boundary
  app.post('/api/admin/db-migration/jobs/:jobId/cancel', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const job = requestCancelMigrationJob(req.params.jobId);
      if (!job) return res.status(404).json({ error: 'Migration job not found.' });
      res.json(job);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to pause migration job');
    }
  });

  // 11. Resume Paused / Failed Migration Job From Persisted Checkpoint
  app.post('/api/admin/db-migration/jobs/:jobId/resume', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const { job } = resumeMigrationJob(req.params.jobId);
      res.status(202).json(job);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to resume migration job');
    }
  });

  // 12. Re-Run Source-vs-Destination Reconciliation
  app.post('/api/admin/db-migration/jobs/:jobId/reconcile', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const job = getMigrationJob(req.params.jobId);
      if (!job) return res.status(404).json({ error: 'Migration job not found.' });

      const summary = await reconcileMigration(job);
      res.json({ job: getMigrationJob(job.jobId), reconciliation: summary });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to run reconciliation');
    }
  });

  // 13. Download Full Migration Audit Report (JSON or CSV)
  app.get('/api/admin/db-migration/jobs/:jobId/report', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const job = getMigrationJob(req.params.jobId);
      if (!job) return res.status(404).json({ error: 'Migration job not found.' });

      const format = String(req.query.format || 'json').toLowerCase();
      const safeJobId = job.jobId.replace(/[^a-zA-Z0-9_-]/g, '');
      if (format === 'csv') {
        const csv = buildMigrationReportCsv(job);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="inasset_migration_report_${safeJobId}.csv"`);
        return res.send(csv);
      }

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="inasset_migration_report_${safeJobId}.json"`);
      return res.send(JSON.stringify(job, null, 2));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export migration report');
    }
  });

  // 14. Legacy Cutover Route — Permanently Disabled to Prevent Bypassing Wave 5E Safeguards
  app.post('/api/admin/db-migration/cutover', async (req: Request, res: Response) => {
    const user = assertGlobalAdmin(req, res);
    if (!user) return;
    return res.status(409).json({
      error:
        'Legacy cutover endpoint is disabled. Controlled cutover requires the Wave 5E enterprise lifecycle (CUTOVER_READY, recovery checkpoint, Wave 5D reconciliation, write barrier, and Global Administrator password re-authentication) via POST /api/admin/db-migration/enterprise/jobs/:jobId/cutover.',
      code: 'LEGACY_CUTOVER_BYPASS_BLOCKED',
      redirectEndpoint: '/api/admin/db-migration/enterprise/jobs/:jobId/cutover',
    });
  });

  // 15. Legacy Rollback Route — Permanently Disabled to Prevent Bypassing Post-Write Rollback Protections
  app.post('/api/admin/db-migration/rollback', async (req: Request, res: Response) => {
    const user = assertGlobalAdmin(req, res);
    if (!user) return;
    return res.status(409).json({
      error:
        'Legacy rollback endpoint is disabled to protect post-cutover data integrity. Use the Wave 5E controlled rollback endpoint POST /api/admin/db-migration/enterprise/rollback with administrator re-authentication.',
      code: 'LEGACY_ROLLBACK_BYPASS_BLOCKED',
      redirectEndpoint: '/api/admin/db-migration/enterprise/rollback',
    });
  });

  // =========================================================================
  // WAVE 5A + 5B ENTERPRISE DATABASE MIGRATION CENTRE ROUTES (GLOBAL ADMIN ONLY)
  // =========================================================================

  // 16. Supported Pathways, Excluded Runtime Tables & Authorized Storage Roots
  app.get('/api/admin/db-migration/enterprise/pathways', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;
      const summary = getEnterpriseMigrationControlSummary();
      res.json({
        supportedPathways: summary.supportedPathways,
        excludedRuntimeTables: summary.excludedRuntimeTables,
        ephemeralArtifactsExcluded: summary.ephemeralArtifactsExcluded,
        authorizedSqliteRoots: summary.authorizedSqliteRoots,
        batchGates: summary.batchGates,
      });
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Failed to load supported migration pathways');
    }
  });

  // 17. List Durable Enterprise Migration Jobs & Out-of-Band Cutover State
  app.get('/api/admin/db-migration/enterprise/jobs', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;
      const { interruptedJobs, cutoverState } = detectAndMarkInterruptedMigrations();
      const jobs = listEnterpriseMigrationJobs();
      res.json({
        jobs,
        cutoverState,
        interruptedJobIds: interruptedJobs.map((j) => j.jobId),
      });
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Failed to list enterprise migration jobs');
    }
  });

  // 18. Create Durable Wave 5 Migration Job (DRAFT) with Source/Destination Validation
  app.post('/api/admin/db-migration/enterprise/jobs', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;
      const job = createEnterpriseMigrationJob({
        pathway: req.body?.pathway,
        source: req.body?.source,
        destination: req.body?.destination,
        batchSize: req.body?.batchSize,
        isDryRunOnly: Boolean(req.body?.isDryRunOnly),
        initiatedBy: user.username || user.display_name || 'Administrator',
        initiatedByUserId: user.id,
      });
      res.status(201).json(job);
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Failed to create enterprise migration job');
    }
  });

  // 19. Get Detailed Durable Enterprise Migration Job
  app.get('/api/admin/db-migration/enterprise/jobs/:jobId', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;
      detectAndMarkInterruptedMigrations();
      const job = getEnterpriseMigrationJob(req.params.jobId);
      if (!job) {
        return res.status(404).json({ error: 'Enterprise migration job not found.' });
      }
      res.json(job);
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Failed to load enterprise migration job');
    }
  });

  // 20. Run Wave 5B Compatibility, Schema Version, Vault & Destination Safety Assessment
  app.post('/api/admin/db-migration/enterprise/jobs/:jobId/assess', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;
      const updated = await validateAndAssessEnterpriseJob(req.params.jobId, {
        actor: user.username || user.display_name || 'Administrator',
        actorUserId: user.id,
        testTargetConnection: Boolean(req.body?.testTargetConnection),
      });
      res.json(updated);
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Failed to run enterprise migration assessment');
    }
  });

  // 21. Standalone Ad-Hoc Wave 5B Compatibility Assessment (Read-Only, Non-Destructive)
  app.post('/api/admin/db-migration/enterprise/assess', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;
      const { report } = await runEnterpriseMigrationAssessment({
        pathway: req.body?.pathway,
        source: req.body?.source,
        destination: req.body?.destination,
        batchSize: req.body?.batchSize,
        testTargetConnection: Boolean(req.body?.testTargetConnection),
      });
      res.json(report);
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Failed to run standalone migration compatibility assessment');
    }
  });

  // 22. Cancel Enterprise Migration Job Safely via Validated State Machine
  app.post('/api/admin/db-migration/enterprise/jobs/:jobId/cancel', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;
      const cancelled = cancelEnterpriseMigrationJob(
        req.params.jobId,
        user.username || user.display_name || 'Administrator',
        req.body?.reason ? String(req.body.reason).trim() : undefined
      );
      res.json(cancelled);
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Failed to cancel enterprise migration job');
    }
  });

  // 23. Wave 5C — Isolated Staging Dry-Run Execution (Non-Destructive)
  app.post('/api/admin/db-migration/enterprise/jobs/:jobId/dry-run', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;
      const updated = await runEnterpriseDryRun(req.params.jobId, {
        actor: user.username || user.display_name || 'Administrator',
        actorUserId: user.id,
      });
      res.json(updated);
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Enterprise staging dry-run failed');
    }
  });

  // 24. Wave 5C — Create Verified Consistent Recovery Checkpoint (VACUUM INTO + SHA-256)
  app.post('/api/admin/db-migration/enterprise/jobs/:jobId/checkpoint', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;
      const updated = await createEnterpriseRecoveryCheckpoint(req.params.jobId, {
        actor: user.username || user.display_name || 'Administrator',
        actorUserId: user.id,
      });
      res.json(updated);
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Failed to create recovery checkpoint');
    }
  });

  // 25. Wave 5C + 5D — Execute Checkpointed Batched Transfer & Automatic Reconciliation
  app.post('/api/admin/db-migration/enterprise/jobs/:jobId/execute', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;
      const job = getEnterpriseMigrationJob(req.params.jobId);
      if (!job) {
        return res.status(404).json({ error: 'Enterprise migration job not found.' });
      }
      const updated = await executeEnterpriseMigrationTransfer(req.params.jobId, {
        actor: user.username || user.display_name || 'Administrator',
        actorUserId: user.id,
      });
      res.json(updated);
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Enterprise migration execution failed');
    }
  });

  // 26. Wave 5C — Resume Interrupted / Failed Checkpointed Transfer Safely Without Duplicates
  app.post('/api/admin/db-migration/enterprise/jobs/:jobId/resume', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;
      const job = getEnterpriseMigrationJob(req.params.jobId);
      if (!job) {
        return res.status(404).json({ error: 'Enterprise migration job not found.' });
      }
      if (!['FAILED', 'RECOVERY_REQUIRED', 'CHECKPOINT_CREATED'].includes(job.state)) {
        return res.status(409).json({
          error: `Job "${job.jobId}" in state "${job.state}" cannot be resumed.`,
          code: 'INVALID_RESUME_STATE',
        });
      }
      const updated = await executeEnterpriseMigrationTransfer(req.params.jobId, {
        actor: user.username || user.display_name || 'Administrator',
        actorUserId: user.id,
      });
      res.json(updated);
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Failed to resume enterprise migration job');
    }
  });

  // 27. Wave 5D — Run / Re-Run Deterministic Source-vs-Destination Reconciliation
  app.post('/api/admin/db-migration/enterprise/jobs/:jobId/reconcile', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;
      const updated = await reconcileEnterpriseJob(req.params.jobId, {
        actor: user.username || user.display_name || 'Administrator',
        actorUserId: user.id,
      });
      res.json(updated);
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Deterministic reconciliation failed');
    }
  });

  // 28. Wave 5E — Controlled Enterprise Cutover (CUTOVER_READY + Re-Auth + Write Barrier + Post-Barrier Verification)
  app.post('/api/admin/db-migration/enterprise/jobs/:jobId/cutover', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const adminPassword = typeof req.body?.adminPassword === 'string' ? req.body.adminPassword : '';
      const confirmDestinationIdentity = String(req.body?.confirmDestinationIdentity || '').trim();
      const confirmSourceIdentity = req.body?.confirmSourceIdentity
        ? String(req.body.confirmSourceIdentity).trim()
        : undefined;
      const notes = req.body?.notes ? String(req.body.notes).trim() : undefined;
      const enableDestinationWritesImmediately = Boolean(req.body?.enableDestinationWritesImmediately);

      const result = await executeEnterpriseCutover(req.params.jobId, {
        actorUserId: user.id,
        actorUsername: user.username || user.display_name || 'Administrator',
        isGlobalAdmin: isGlobalAdmin(user),
        adminPassword,
        confirmDestinationIdentity,
        confirmSourceIdentity,
        notes,
        enableDestinationWritesImmediately,
      });

      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        ...result,
        message: enableDestinationWritesImmediately
          ? 'Controlled cutover completed and destination business writes are enabled. All prior sessions have been invalidated; sign in again.'
          : 'Controlled cutover completed in safe verification hold. Verify destination reads, then explicitly enable destination business writes or roll back safely.',
      });
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Controlled enterprise cutover failed');
    }
  });

  // 29. Wave 5E — Explicitly Enable Destination Business Writes (Persisted Independently Out-of-Band)
  app.post('/api/admin/db-migration/enterprise/cutover/enable-writes', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const notes = req.body?.notes ? String(req.body.notes).trim() : undefined;
      const cutoverState = await enableDestinationBusinessWrites({
        actorUserId: user.id,
        actorUsername: user.username || user.display_name || 'Administrator',
        isGlobalAdmin: isGlobalAdmin(user),
        notes,
      });

      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        cutoverState,
        barrier: isMigrationMaintenanceBarrierActive(),
        message:
          'Destination business writes enabled. Automatic rollback to the prior source database is now prohibited.',
      });
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Failed to enable destination business writes');
    }
  });

  // 30. Wave 5E — Controlled Rollback (Safe Pre-Write Rollback; Post-Write Automatic Rollback Prohibited)
  app.post('/api/admin/db-migration/enterprise/rollback', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const adminPassword = typeof req.body?.adminPassword === 'string' ? req.body.adminPassword : '';
      const notes = req.body?.notes ? String(req.body.notes).trim() : undefined;
      const explicitPostWriteReconciliationConfirmed = Boolean(
        req.body?.explicitPostWriteReconciliationConfirmed
      );
      const confirmPotentialDataLoss = req.body?.confirmPotentialDataLoss
        ? String(req.body.confirmPotentialDataLoss).trim()
        : undefined;
      const recoveryReason = req.body?.recoveryReason
        ? String(req.body.recoveryReason).trim()
        : undefined;

      const result = await executeEnterpriseRollback({
        actorUserId: user.id,
        actorUsername: user.username || user.display_name || 'Administrator',
        isGlobalAdmin: isGlobalAdmin(user),
        adminPassword,
        notes,
        explicitPostWriteReconciliationConfirmed,
        confirmPotentialDataLoss,
        recoveryReason,
      });

      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        ...result,
        message:
          'Controlled rollback to preserved original source database completed. All active sessions have been invalidated.',
      });
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Controlled enterprise rollback failed');
    }
  });

  // 31. Wave 5E — Resolve Interrupted Cutover (`RECOVERY_REQUIRED` -> Rollback to Source or Complete Forward)
  app.post('/api/admin/db-migration/enterprise/recovery/resolve', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const rawResolution = String(req.body?.resolution || '').trim().toUpperCase();
      if (rawResolution !== 'ROLLBACK_TO_SOURCE' && rawResolution !== 'COMPLETE_TO_DESTINATION') {
        return res.status(400).json({
          error: 'Resolution must be either "ROLLBACK_TO_SOURCE" or "COMPLETE_TO_DESTINATION".',
          code: 'INVALID_RECOVERY_RESOLUTION',
        });
      }

      const result = await resolveInterruptedCutoverRecovery({
        resolution: rawResolution as CutoverRecoveryResolutionAction,
        actorUserId: user.id,
        actorUsername: user.username || user.display_name || 'Administrator',
        isGlobalAdmin: isGlobalAdmin(user),
        adminPassword: typeof req.body?.adminPassword === 'string' ? req.body.adminPassword : '',
        reason: String(req.body?.reason || '').trim(),
        enableDestinationWrites: Boolean(req.body?.enableDestinationWrites),
      });

      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        ...result,
        message:
          rawResolution === 'ROLLBACK_TO_SOURCE'
            ? 'Interrupted cutover resolved by rolling back to the preserved original source database.'
            : 'Interrupted cutover verified and completed forward to the destination database.',
      });
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Failed to resolve interrupted cutover recovery');
    }
  });

  // 32. Wave 5F — Download Sanitized Enterprise Migration & Reconciliation Report (JSON or CSV, Zero Secrets)
  app.get('/api/admin/db-migration/enterprise/jobs/:jobId/report', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const job = getEnterpriseMigrationJob(req.params.jobId);
      if (!job) {
        return res.status(404).json({ error: 'Enterprise migration job not found.' });
      }

      const format = String(req.query.format || 'json').toLowerCase();
      const safeJobId = job.jobId.replace(/[^a-zA-Z0-9_-]/g, '');

      if (format === 'csv') {
        const csvEscape = (v: unknown) => {
          const s = v === null || v === undefined ? '' : String(v);
          return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const pct =
          job.totalPersistentRows > 0
            ? Math.min(100, Math.round((job.transferredRows / job.totalPersistentRows) * 100))
            : job.state === 'COMPLETED' || job.state === 'CUTOVER_READY'
            ? 100
            : 0;
        const lines: string[] = [];
        lines.push('SECTION,KEY,SOURCE_VALUE,DESTINATION_VALUE,STATUS,DETAIL');
        lines.push(
          [
            'JOB',
            job.jobId,
            resolveJobSourceIdentity(job),
            resolveJobDestinationIdentity(job),
            job.state,
            `${job.pathway} (${pct}%)`,
          ]
            .map(csvEscape)
            .join(',')
        );
        if (job.reconciliation) {
          lines.push(
            [
              'RECONCILIATION_SUMMARY',
              job.reconciliation.reconciledAt,
              job.reconciliation.summary.totalPersistentSourceRows,
              job.reconciliation.summary.totalPersistentTargetRows,
              job.reconciliation.passed ? 'PASS' : 'FAIL',
              `Unexpected discrepancies: ${job.reconciliation.summary.unexpectedDiscrepanciesCount}`,
            ]
              .map(csvEscape)
              .join(',')
          );
          for (const t of job.reconciliation.tableResults) {
            lines.push(
              [
                'TABLE',
                t.tableName,
                t.sourceRowCount,
                t.targetRowCount,
                t.passed ? 'PASS' : 'FAIL',
                `Treatment=${t.treatment}; DigestMatch=${t.digestMatch}; PKMatch=${t.pkBoundsMatch}`,
              ]
                .map(csvEscape)
                .join(',')
            );
          }
          for (const f of job.reconciliation.financialIntegrity.monetaryComparisons) {
            lines.push(
              [
                'FINANCIAL',
                f.metric,
                f.sourceFormatted,
                f.targetFormatted,
                f.matched ? 'PASS' : 'FAIL',
                `${f.tableName} minorSrc=${f.sourceMinorUnits} minorDst=${f.targetMinorUnits}`,
              ]
                .map(csvEscape)
                .join(',')
            );
          }
          lines.push(
            [
              'GL_BALANCE',
              'Debits vs Credits',
              `D=${job.reconciliation.financialIntegrity.sourceGlDebitFormatted} C=${job.reconciliation.financialIntegrity.sourceGlCreditFormatted}`,
              `D=${job.reconciliation.financialIntegrity.targetGlDebitFormatted} C=${job.reconciliation.financialIntegrity.targetGlCreditFormatted}`,
              job.reconciliation.financialIntegrity.glDebitCreditBalancedOnTarget ? 'PASS' : 'FAIL',
              `FinancialIntegrity=${job.reconciliation.financialIntegrity.passed}`,
            ]
              .map(csvEscape)
              .join(',')
          );
          lines.push(
            [
              'ATTACHMENTS',
              job.destination.documentStorageMode,
              job.reconciliation.documentIntegrity.documentsChecked,
              job.reconciliation.documentIntegrity.documentsVerified,
              job.reconciliation.documentIntegrity.passed ? 'PASS' : 'FAIL',
              `Missing=${job.reconciliation.documentIntegrity.documentsMissingPhysical}; Mismatched=${job.reconciliation.documentIntegrity.documentsMismatched}`,
            ]
              .map(csvEscape)
              .join(',')
          );
        }

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="assetplus_enterprise_migration_${safeJobId}.csv"`
        );
        return res.send(lines.join('\n'));
      }

      const sanitizedReport = {
        exportedAt: new Date().toISOString(),
        exportedBy: user.username || user.display_name || 'Administrator',
        sourceIdentity: resolveJobSourceIdentity(job),
        destinationIdentity: resolveJobDestinationIdentity(job),
        job,
      };
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="assetplus_enterprise_migration_${safeJobId}.json"`
      );
      return res.send(JSON.stringify(sanitizedReport, null, 2));
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Failed to export enterprise migration report');
    }
  });

  // 33. Out-of-Band Migration Control Audit Trail (Always Available During DB Outages)
  app.get('/api/admin/db-migration/enterprise/audit', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;
      const limit = Math.max(1, Math.min(500, Number(req.query.limit || 100)));
      res.json({
        events: listOutOfBandMigrationAuditEvents(limit),
      });
    } catch (err) {
      return handleMigrationRouteError(res, err, 'Failed to load migration audit events');
    }
  });
}
