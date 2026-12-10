/**
 * InAsset Full-Stack Express Server (Phase 4C Provider-Independent Bootstrap)
 *
 * Startup dependency order:
 *   1. Secret Management / Vault initialization
 *   2. Runtime database configuration resolution (zero eager SQLite open)
 *   3. Active database provider activation (SQLite OR Microsoft SQL Server) + versioned migrations
 *   4. Provider-neutral idempotent baseline reference seeding
 *   5. Readiness gate release + background schedulers (only when provider status is READY)
 *   6. HTTP listener binding (Vite dev middleware or static production bundle)
 */

import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import { handleRouteError } from './server/authHelpers.ts';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import fs from 'node:fs';
import path from 'node:path';
import {
  sessionHydrationMiddleware,
  apiAuthGuard,
  requireAuth,
  requireRole,
  requireCompanyScope,
  requireAppAccess,
  requirePermission,
} from './server/middleware/authMiddleware.ts';
import { apiRbacGuard } from './server/rbac/routeAuthorizationRegistry.ts';
import { registerSecurityMiddleware } from './server/middleware/securityHeadersAndRateLimit.ts';
import {
  createRestoreLockMiddleware,
  waitForSchedulersToDrain,
} from './server/services/backupRestoreService.ts';
import {
  bootstrapApplicationDatabase,
  createStartupReadinessMiddleware,
  getActiveDataDir,
  getInstallationLifecycleState,
  getLastStartupReport,
  getStartupState,
  isBusinessApiReady,
  isStartupReady,
  registerBusinessReadyListener,
} from './server/database/startupBootstrap.ts';
import {
  getActiveDialect,
  getProviderStatus,
  shutdownDatabaseProviders,
} from './server/database/providerRegistry.ts';
import {
  createMigrationCutoverBarrierMiddleware,
  drainInFlightWrites,
  isMigrationMaintenanceBarrierActive,
} from './server/migration/migrationEngine.ts';

// Modular Domain Route Registrars
import { setupVerificationRoutes } from './server/verificationRoutes.ts';
import { registerAuthRoutes } from './server/routes/authRoutes.ts';
import { registerEnterpriseAuthRoutes } from './server/routes/enterpriseAuthRoutes.ts';
import { registerRbacRoutes } from './server/routes/rbacRoutes.ts';
import { registerMasterDataRoutes } from './server/routes/masterDataRoutes.ts';
import { registerEnterpriseMasterDataRoutes } from './server/routes/enterpriseMasterDataRoutes.ts';
import { registerAssetRoutes } from './server/routes/assetRoutes.ts';
import { registerAssetLifecycleRoutes } from './server/routes/assetLifecycleRoutes.ts';
import { registerCatalogRoutes } from './server/routes/catalogRoutes.ts';
import { registerReportRoutes } from './server/routes/reportRoutes.ts';
import { registerReportGovernanceRoutes } from './server/routes/reportGovernanceRoutes.ts';
import { registerDisposalBuybackRoutes } from './server/routes/disposalBuybackRoutes.ts';
import { registerFinancialRoutes } from './server/routes/financialRoutes.ts';
import { registerEnterpriseFinanceTaxRoutes } from './server/routes/enterpriseFinanceTaxRoutes.ts';
import { registerYearCloseRoutes } from './server/routes/yearCloseRoutes.ts';
import { registerDocumentRoutes } from './server/routes/documentRoutes.ts';
import { registerAlertRoutes } from './server/routes/alertRoutes.ts';
import { registerAdminBackupRoutes } from './server/routes/adminBackupRoutes.ts';
import { registerDbMigrationRoutes } from './server/routes/dbMigrationRoutes.ts';
import { registerSecretManagementRoutes } from './server/routes/secretManagementRoutes.ts';
import { registerPlatformRoutes } from './server/platformRoutes.ts';
import { registerItamRoutes } from './server/itamRoutes.ts';
import { registerEamRoutes } from './server/eamRoutes.ts';
import { registerBudgetRoutes } from './server/budgetRoutes.ts';
import { registerProvisioningRoutes } from './server/routes/provisioningRoutes.ts';
import { registerAppearanceRoutes } from './server/routes/appearanceRoutes.ts';
import { registerDemoRoutes } from './server/routes/demoRoutes.ts';
import { getServerEditionProfile } from './shared/editionProfile.ts';
import { registerAutomationIntegrationRoutes } from './server/routes/automationIntegrationRoutes.ts';
import { startAlertScheduler, stopAlertScheduler } from './server/services/alertEngine.ts';
import { startReportScheduler, stopReportScheduler } from './server/services/reportGovernanceService.ts';
import { startAutomationScheduler, stopAutomationScheduler } from './server/services/automationIntegrationService.ts';
import { startBackupScheduler, stopBackupScheduler } from './server/services/backupSchedulerService.ts';

// Re-export auth middlewares for backward compatibility
export { requireAuth, requireRole, requireCompanyScope, requireAppAccess, requirePermission };

const RESTRICTED_STATIC_PATH_PATTERNS = [
  /(^|\/)\./i, // dotfiles (.env, .git, etc.)
  /^\/assets\/aistudio(\/|$)/i,
  /^\/(docs|archive|data|recovery-checkpoints|server|scripts|extracted_docs|shared)(\/|$)/i,
  /^\/dist\/server\.js(\/|$)/i,
  /^\/(web\.config|web\.iisnode\.config|ecosystem\.config\.cjs|package\.json|package-lock\.json|release-manifest\.json|bun\.lock|tsconfig\.json|vite\.config\.ts|server\.ts|server\.js|metadata\.json)$/i,
  /\.(zip|tar|tgz|gz|db|sqlite|sqlite3|bak|inasset-backup|inasset-db|md|env|pem|key|enc\.json|log|ps1|cjs)$/i,
];

function blockRestrictedStaticArtifacts(req: Request, res: Response, next: express.NextFunction) {
  if (req.path.startsWith('/api/')) {
    return next();
  }
  let decodedPath = req.path;
  try {
    decodedPath = decodeURIComponent(req.path);
  } catch {
    return res.status(400).json({ error: 'Malformed request path.' });
  }
  const normalized = decodedPath.replace(/\\/g, '/');

  // In development mode, Vite serves pre-bundled ESM dependencies from /node_modules/.vite/deps/
  // and shared isomorphic TypeScript modules from /shared/.
  // Allow only safe bundle/module assets under those exact prefixes while preserving strict dotfile
  // and path-traversal blocking everywhere else (and unconditionally in production).
  const isDevMode = String(process.env.NODE_ENV || '').toLowerCase() !== 'production';
  const isSafeViteDevDep =
    isDevMode &&
    !normalized.includes('..') &&
    /^\/node_modules\/\.vite\/deps\/(?!\.)(?:[^/]+\/)*(?!\.)[^/]+\.(?:m?js|css|map|wasm)$/i.test(normalized);
  const isSafeViteSharedModule =
    isDevMode &&
    !normalized.includes('..') &&
    /^\/shared\/(?!\.)(?:[^/]+\/)*(?!\.)[^/]+\.ts$/i.test(normalized);
  if (isSafeViteDevDep || isSafeViteSharedModule) {
    return next();
  }

  if (RESTRICTED_STATIC_PATH_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return res.status(404).end();
  }
  if (
    String(process.env.NODE_ENV || '').toLowerCase() === 'production' &&
    (/^\/src(\/|$)/i.test(normalized) || /\.(ts|tsx)$/i.test(normalized))
  ) {
    return res.status(404).end();
  }
  return next();
}

export function createApp() {
  const app = express();

  // 1. Core Middleware (Gzip Compression, Route-Specific Body Parsers, Cookies, Public Static Assets)
  app.use(compression({ threshold: 1024 }));
  const largePayloadJsonParser = express.json({ limit: '25mb' });
  const largePayloadUrlParser = express.urlencoded({ extended: true, limit: '25mb' });
  const LARGE_BODY_ROUTES = [
    '/api/documents/upload',
    '/api/assets/import-csv',
    '/api/master/companies/import-csv',
    '/api/master/sites/import-csv',
    '/api/master/employees/import-csv',
    '/api/master/vendors/import-csv',
    '/api/master/categories/import-csv',
    '/api/appearance',
    '/api/appearance/organization',
    '/api/appearance/company',
  ];
  for (const largeRoute of LARGE_BODY_ROUTES) {
    app.use(largeRoute, largePayloadJsonParser, largePayloadUrlParser);
  }
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));
  app.use(cookieParser());
  registerSecurityMiddleware(app);
  app.use(blockRestrictedStaticArtifacts);
  app.use(express.static(path.resolve(process.cwd(), 'public'), { dotfiles: 'deny', index: false }));

  // 2. Startup Health Probe (Database-independent, zero secrets)
  app.get('/api/health', (_req: Request, res: Response) => {
    const startupReady = isStartupReady();
    const businessReady = isBusinessApiReady();
    const report = getLastStartupReport();
    const lifecycleState = getInstallationLifecycleState();
    const migrationBarrier = isMigrationMaintenanceBarrierActive();
    res.status(businessReady && !migrationBarrier.active ? 200 : 503).json({
      status:
        migrationBarrier.recoveryRequired
          ? 'migration_recovery_required'
          : migrationBarrier.active
          ? 'migration_maintenance'
          : businessReady
          ? 'ok'
          : startupReady
          ? 'provisioning_required'
          : 'unavailable',
      ready: businessReady && !migrationBarrier.active,
      startupReady,
      businessApiReady: businessReady && !migrationBarrier.active,
      startupState: getStartupState(),
      installationMode: report?.installationMode ?? 'UNAVAILABLE',
      installationLifecycleState: lifecycleState,
      installationOrigin: report?.installationOrigin ?? 'UNSET',
      environmentMode: report?.environmentMode ?? 'STANDARD',
      initialAdminProvisioningRequired: report?.initialAdminProvisioningRequired ?? false,
      organizationSetupRequired: report?.organizationSetupRequired ?? false,
      vaultState: report?.vaultState ?? 'UNINITIALIZED',
      vaultRecoveryRequired: report?.vaultRecoveryRequired ?? false,
      enabledAuthProviders: report?.enabledAuthProviders ?? ['LOCAL_AUTH'],
      providerStatus: getProviderStatus(),
      activeDialect: getActiveDialect(),
      edition: getServerEditionProfile(),
      migrationCutover: {
        phase: migrationBarrier.cutoverState.phase,
        maintenanceModeActive: migrationBarrier.active,
        recoveryRequired: migrationBarrier.recoveryRequired,
        destinationWritesEnabled: migrationBarrier.destinationWritesEnabled,
      },
      interruptedRestore: report?.interruptedRestore
        ? {
            backupId: report.interruptedRestore.backupId,
            backupFilename: report.interruptedRestore.backupFilename,
            phase: report.interruptedRestore.phase,
            startedAt: report.interruptedRestore.startedAt,
            updatedAt: report.interruptedRestore.updatedAt,
          }
        : null,
      storageHealth: report?.storageHealth ?? null,
      completedAt: report?.completedAt ?? null,
    });
  });

  // 3. Startup, Provisioning, Migration Cutover Barrier & Point-in-Time Restore Exclusivity Gates
  app.use('/api', (req, _res, next) => {
    if (req.path === '/health' || !initialBootstrapPromise) {
      return next();
    }
    initialBootstrapPromise.then(
      () => next(),
      () => next()
    );
  });
  app.use('/api', createMigrationCutoverBarrierMiddleware());
  app.use('/api', createRestoreLockMiddleware(() => getActiveDataDir()));
  app.use('/api', createStartupReadinessMiddleware());

  // 4. Session Hydration, Authentication & Centralized Enterprise RBAC Guard (Deny-by-Default)
  app.use(sessionHydrationMiddleware);
  app.use('/api', apiAuthGuard);
  app.use('/api', apiRbacGuard);

  // 5. Register Modular Domain API Routers
  registerProvisioningRoutes(app);
  registerAppearanceRoutes(app);
  setupVerificationRoutes(app);
  registerAuthRoutes(app);
  registerEnterpriseAuthRoutes(app);
  registerRbacRoutes(app);
  registerMasterDataRoutes(app);
  registerEnterpriseMasterDataRoutes(app);
  registerAssetRoutes(app);
  registerAssetLifecycleRoutes(app);
  registerCatalogRoutes(app);
  registerReportRoutes(app);
  registerReportGovernanceRoutes(app);
  registerDisposalBuybackRoutes(app);
  registerFinancialRoutes(app);
  registerEnterpriseFinanceTaxRoutes(app);
  registerYearCloseRoutes(app);
  registerDocumentRoutes(app);
  registerAlertRoutes(app);
  registerAdminBackupRoutes(app);
  registerDbMigrationRoutes(app);
  registerSecretManagementRoutes(app);
  registerPlatformRoutes(app);
  registerItamRoutes(app);
  registerEamRoutes(app);
  registerBudgetRoutes(app);
  registerAutomationIntegrationRoutes(app);
  registerDemoRoutes(app);

  // 6. Global Express Error Handler (prevents stack trace or internal error leakage)
  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      return next(err);
    }
    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      return res.status(400).json({ error: 'Malformed JSON request body.' });
    }
    if (err?.type === 'entity.too.large' || err?.status === 413) {
      return res.status(413).json({ error: 'Request payload exceeds the allowed size limit.' });
    }
    return handleRouteError(res, err, 'An unexpected server error occurred.');
  });

  return app;
}

let initialBootstrapPromise: Promise<unknown> | null = null;

const app = createApp();

function resolveListenPort(): number | string {
  const portArgIndex = process.argv.indexOf('--port');
  const cliPort = portArgIndex !== -1 ? parseInt(process.argv[portArgIndex + 1], 10) : NaN;
  if (!isNaN(cliPort)) return cliPort;

  const envPort = process.env.PORT?.trim();
  // IIS named pipe support
  if (envPort && envPort.startsWith('\\\\.\\pipe')) return envPort;

  // In containerized reverse-proxy environments (e.g., nginx on PORT=8080, app on DEFAULT_APP_PORT=3000),
  // avoid colliding with NGINX_PORT when PORT mirrors the external proxy port.
  const nginxPort = process.env.NGINX_PORT?.trim();
  const defaultAppPort = process.env.DEFAULT_APP_PORT?.trim();
  if (envPort && nginxPort && envPort === nginxPort) {
    const fallbackPort = defaultAppPort ? parseInt(defaultAppPort, 10) : 3000;
    return !isNaN(fallbackPort) ? fallbackPort : 3000;
  }

  if (envPort) {
    return isNaN(Number(envPort)) ? envPort : parseInt(envPort, 10);
  }
  const parsedDefault = defaultAppPort ? parseInt(defaultAppPort, 10) : 3000;
  return !isNaN(parsedDefault) ? parsedDefault : 3000;
}

const PORT: number | string = resolveListenPort();

// 6. Provider-Aware Initialization & HTTP Binding
async function startServer() {
  const startSchedulersWhenReady = () => {
    if (isBusinessApiReady()) {
      startAlertScheduler();
      startReportScheduler();
      startAutomationScheduler();
      startBackupScheduler();
    }
  };
  registerBusinessReadyListener(startSchedulersWhenReady);

  let viteServer: { close: () => Promise<void>; middlewares: any } | null = null;
  let viteReadyPromise: Promise<{ close: () => Promise<void>; middlewares: any }> | null = null;

  if (process.env.INASSET_DISABLE_VITE !== 'true') {
    if (process.env.NODE_ENV === 'production') {
      const publicDistDir = path.resolve(process.cwd(), 'dist', 'public');
      const staticRoot = fs.existsSync(path.join(publicDistDir, 'index.html'))
        ? publicDistDir
        : path.resolve(process.cwd(), 'dist');
      app.use(express.static(staticRoot, { dotfiles: 'deny', index: false }));
      app.get('*', (req: Request, res: Response) => {
        if (req.path.startsWith('/api/')) {
          return res.status(404).json({ error: 'API endpoint not found.' });
        }
        return res.sendFile(path.join(staticRoot, 'index.html'));
      });
    } else {
      // Initialize Vite asynchronously so port 3000 binds immediately (preventing cold-start
      // dev-server probe timeouts), allow proxied preview hosts, and disable Vite's WS listener.
      viteReadyPromise = import('vite')
        .then(({ createServer: createViteServer }) =>
          createViteServer({
            server: { middlewareMode: true, hmr: false, ws: false, allowedHosts: true },
            appType: 'spa',
          })
        )
        .then((vite) => {
          viteServer = vite;
          return vite;
        });

      viteReadyPromise.catch((err) => {
        console.error('[Startup] Vite middleware initialization failed:', err?.message || err);
      });

      app.use((req, res, next) => {
        if (viteServer) {
          viteServer.middlewares(req, res, next);
          return;
        }
        viteReadyPromise!
          .then((vite) => vite.middlewares(req, res, next))
          .catch((err) => next(err));
      });
    }
  }

  // Kick off database bootstrap concurrently while binding HTTP immediately.
  // Non-health /api/* requests wait for initial bootstrap and remain protected by
  // createStartupReadinessMiddleware() fail-closed 503 gates.
  initialBootstrapPromise = bootstrapApplicationDatabase()
    .then((boot) => {
      if (boot.businessApiReady) {
        startSchedulersWhenReady();
      } else {
        console.error(
          `[Startup] Server starting in gated state (startup=${boot.state}, lifecycle=${boot.installationLifecycleState}); background schedulers paused and ordinary business API routes gated with HTTP 503.`
        );
      }
      return boot;
    })
    .catch((err: any) => {
      console.error('[Startup] Fatal database bootstrap failure:', err?.message || err);
      process.exitCode = 1;
    })
    .finally(() => {
      initialBootstrapPromise = null;
    });

  const server =
    typeof PORT === 'string' && PORT.startsWith('\\\\.\\pipe')
      ? app.listen(PORT, () => {
          console.log(`InAsset Platform server running on IIS named pipe ${PORT}`);
        })
      : app.listen(Number(PORT), '0.0.0.0', () => {
          console.log(`InAsset Platform server running on http://0.0.0.0:${PORT}`);
        });

  server.on('error', (err: any) => {
    console.error('Server listen error:', err);
  });

  let shuttingDown = false;
  const handleShutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopAlertScheduler();
    stopReportScheduler();
    stopAutomationScheduler();
    stopBackupScheduler();

    // Stop accepting new HTTP connections and wait (bounded) for active requests & scheduler ticks to drain
    await Promise.race([
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
      new Promise<void>((resolve) => setTimeout(resolve, 5000)),
    ]);
    await waitForSchedulersToDrain(5000).catch(() => {});
    await drainInFlightWrites(3000).catch(() => {});

    if (viteServer) {
      await viteServer.close().catch(() => {});
    }
    await shutdownDatabaseProviders().catch(() => {});
    process.exit(0);
  };
  process.once('SIGTERM', () => {
    void handleShutdown();
  });
  process.once('SIGINT', () => {
    void handleShutdown();
  });
}

if (process.env.INASSET_SKIP_AUTO_START !== 'true') {
  void startServer();
}
