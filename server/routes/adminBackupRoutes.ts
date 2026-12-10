import { Express, Request, Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveRuntimeStoragePaths,
  validateRuntimeDataDirectory,
} from '../database/paths.ts';
import { getActiveDb, getProviderStatus } from '../database/providerRegistry.ts';
import {
  completeInterruptedRestoreStartupTransition,
  getActiveDataDir,
} from '../database/startupBootstrap.ts';
import { getSecretManagementService } from '../secrets/secretManagementService.ts';
import { buildUpsertSql, paginateQuery } from '../database/dialectSql.ts';
import {
  AuthenticatedUser,
  HttpError,
  handleRouteError,
} from '../authHelpers.ts';
import {
  requireAuth,
  verifyPassword,
  getCookieOptions,
} from '../middleware/authMiddleware.ts';
import {
  assertPermissionInScope,
  resolveAuthorizedScopeForPermission,
  resolveUserAuthorizationContext,
} from '../rbac/authorizationEngine.ts';
import {
  appendAuditLog,
  createAuditCheckpoint,
  verifyAuditLedger,
} from '../services/auditLedgerService.ts';
import {
  escapeCsv,
  sendCsvFile,
} from '../utils/exportHelpers.ts';
import {
  RestoreFailureError,
  calculateFileSha256Raw,
  createVerifiedBackupSnapshot,
  deleteStagedUpload,
  executeSafePointInTimeRestore,
  getInterruptedRestoreMarker,
  getMaxBackupUncompressedBytes,
  getMaxBackupUploadBytes,
  getRecoveryLayerSeparationSummary,
  inspectAndPreviewBackupArchive,
  isRestoreInProgress,
  promoteStagedUploadToBackupsDir,
  receiveStreamedBackupUpload,
  recoverInterruptedRestore,
  resolveStagedUpload,
  verifyAttachmentConsistency,
  verifyBackupArchiveDeep,
} from '../services/backupRestoreService.ts';
import {
  computeNextBackupRunIso,
  countVerifiedRecoverableBackups,
  executeBackupScheduleById,
  getBackupSchedulerStatus,
  validateBackupDestinationDir,
} from '../services/backupSchedulerService.ts';

export function registerAdminBackupRoutes(app: Express) {
  // ==========================================
  // 6.5. ADMINISTRATION: BACKUP, RESTORE, AUDIT & SECURITY
  // ==========================================

  function getActiveStorage() {
    return resolveRuntimeStoragePaths(getActiveDataDir());
  }

  function resolveConfinedBackupPath(candidatePath: string, allowedDirs?: string[]): string {
    const resolved = path.resolve(candidatePath);
    const active = getActiveStorage();
    const bases = [active.backupsDir, ...(allowedDirs || [])].map((b) => path.resolve(b));
    for (const base of bases) {
      if (resolved.startsWith(base + path.sep)) {
        return resolved;
      }
    }
    throw new HttpError(400, 'Invalid backup archive path outside permitted backup storage.');
  }

  async function resolveAllowedBackupDirsForActiveDb(activeDb: ReturnType<typeof getActiveDb>): Promise<string[]> {
    const dirs: string[] = [getActiveStorage().backupsDir];
    try {
      const scheds = await activeDb.queryAll<{ destination_dir?: string | null }>(
        'SELECT destination_dir FROM backup_schedules WHERE destination_dir IS NOT NULL'
      );
      for (const s of scheds) {
        if (s.destination_dir && String(s.destination_dir).trim()) {
          dirs.push(path.resolve(String(s.destination_dir).trim()));
        }
      }
    } catch {
      // Older schemas without destination_dir
    }
    return dirs;
  }

  function sanitizeBackupFilename(name: string): string {
    return String(name || 'backup.inasset-db').replace(/[\r\n"\\/]/g, '_');
  }

  function assertSameOriginCsrfForBinaryUpload(req: Request): void {
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (origin && host) {
      try {
        const originHost = new URL(String(origin)).host;
        if (originHost.toLowerCase() !== String(host).toLowerCase()) {
          throw new HttpError(403, 'Cross-origin backup upload blocked by CSRF origin verification.');
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(403, 'Malformed Origin header rejected for backup upload.');
      }
    }
  }

  // Granular Enterprise RBAC permissions on /api/admin/* are enforced centrally by apiRbacGuard.

  // 1. GET /api/admin/backups
  app.get('/api/admin/backups', async (_req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const rows = await activeDb.queryAll(
        `SELECT b.*, u.display_name as creator_name, u.username as creator_username
         FROM backups b
         LEFT JOIN users u ON b.created_by_user_id = u.id
         ORDER BY b.id DESC`
      );
      res.json(rows);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load backups');
    }
  });

  // 1A. GET /api/admin/storage-health (Wave 6K Data Storage & Persistence Dashboard)
  app.get('/api/admin/storage-health', async (_req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const storage = getActiveStorage();
      const validation = validateRuntimeDataDirectory({
        dataDir: storage.dataDir,
        createIfMissing: false,
        explicitEnvConfigured: storage.configuredViaEnv,
      });

      const sqliteExists = activeDb.dialect === 'sqlite' && fs.existsSync(storage.sqliteDbPath);
      const sqliteFileSizeBytes = sqliteExists ? fs.statSync(storage.sqliteDbPath).size : null;
      const walFileSizeBytes =
        activeDb.dialect === 'sqlite' && fs.existsSync(storage.sqliteWalPath)
          ? fs.statSync(storage.sqliteWalPath).size
          : 0;

      const docsExists = fs.existsSync(storage.docsDir);
      let attachmentConsistency = null;
      try {
        attachmentConsistency = await verifyAttachmentConsistency(activeDb, storage.docsDir);
      } catch {
        // Non-fatal
      }

      let vaultSummary = {
        vaultState: 'UNINITIALIZED',
        protectorDisplayName: 'Unavailable',
        productionGrade: false,
        activeRmkVersion: 0,
        activeDekVersion: 0,
        hasProtectedKeyBackup: false,
        lastKeyBackupExportedAt: null as string | null,
      };
      try {
        const vs = getSecretManagementService().getStatus();
        vaultSummary = {
          vaultState: vs.vaultState,
          protectorDisplayName: vs.protector.displayName,
          productionGrade: Boolean(vs.protector.productionGrade),
          activeRmkVersion: vs.activeRmkVersion,
          activeDekVersion: vs.activeDekVersion,
          hasProtectedKeyBackup: Boolean(vs.lastBackupAt),
          lastKeyBackupExportedAt: vs.lastBackupAt ?? null,
        };
      } catch {
        // Non-fatal
      }

      const defaultBackupDest = validateBackupDestinationDir(null, storage.dataDir);
      const latestBackup = await activeDb
        .queryOne<any>(
          `SELECT id, filename, file_size_bytes, created_at, includes_documents, backup_type, schema_version
           FROM backups WHERE status = 'COMPLETED' ORDER BY id DESC LIMIT 1`
        )
        .catch(() => null);
      const latestVerifiedBackup = await activeDb
        .queryOne<any>(
          `SELECT id, filename, sha256_hash, created_at, last_verified_at, verification_status, schema_version
           FROM backups
           WHERE status = 'COMPLETED' AND (verification_status = 'VERIFIED' OR last_verified_at IS NOT NULL)
           ORDER BY COALESCE(last_verified_at, created_at) DESC LIMIT 1`
        )
        .catch(() => null);
      const verifiedBackupCount = await countVerifiedRecoverableBackups(activeDb).catch(() => 0);
      const marker = getInterruptedRestoreMarker(storage.dataDir);

      res.json({
        activeProvider: activeDb.dialect,
        providerStatus: getProviderStatus(),
        configuredViaEnv: storage.configuredViaEnv,
        sanitizedStoragePath: validation.sanitizedPathDisplay,
        storageClassification: validation.classification.classification,
        isEphemeral: validation.classification.isEphemeral,
        filesystemType: validation.classification.filesystemType,
        sqliteCompatible: validation.classification.sqliteCompatible,
        sqliteCompatibilityReason: validation.classification.sqliteCompatibilityReason,
        insideAppSourceTree: validation.classification.insideAppSourceTree,
        storageExplanation: validation.classification.explanation,
        databaseReadiness: {
          ready: getProviderStatus() === 'READY' && (activeDb.dialect !== 'sqlite' || sqliteExists),
          sqliteFileExists: sqliteExists,
          sqliteFileSizeBytes,
          walFileSizeBytes,
        },
        attachmentStorageReadiness: {
          ready: docsExists && validation.writable,
          directoryExists: docsExists,
          totalDocumentsTracked: attachmentConsistency?.totalActiveDocuments ?? 0,
          missingCount: attachmentConsistency?.missingCount ?? 0,
          corruptedCount: attachmentConsistency?.corruptedCount ?? 0,
        },
        vaultReadiness: vaultSummary,
        diskSpace: validation.diskSpace,
        backupDestination: {
          sanitizedPathDisplay: defaultBackupDest.sanitizedPathDisplay,
          classification: defaultBackupDest.classification.classification,
          isEphemeral: defaultBackupDest.classification.isEphemeral,
          writable: defaultBackupDest.writable,
        },
        lastSuccessfulBackup: latestBackup
          ? {
              id: Number(latestBackup.id),
              filename: latestBackup.filename,
              sizeBytes: Number(latestBackup.file_size_bytes || 0),
              createdAt: latestBackup.created_at,
              includesDocuments: Boolean(latestBackup.includes_documents),
              backupType: latestBackup.backup_type,
            }
          : null,
        lastVerifiedBackup: latestVerifiedBackup
          ? {
              id: Number(latestVerifiedBackup.id),
              filename: latestVerifiedBackup.filename,
              verifiedAt: latestVerifiedBackup.last_verified_at || latestVerifiedBackup.created_at,
              sha256Prefix: String(latestVerifiedBackup.sha256_hash || '').slice(0, 16),
              schemaVersion: latestVerifiedBackup.schema_version || null,
            }
          : null,
        recoveryReadiness: {
          ready:
            validation.ready &&
            !marker &&
            vaultSummary.vaultState !== 'LOCKED_RECOVERY_REQUIRED' &&
            verifiedBackupCount > 0,
          verifiedBackupCount,
          interruptedRestoreDetected: Boolean(marker),
          schedulerStatus: getBackupSchedulerStatus(),
        },
        uploadLimits: {
          maxUploadMb: Math.round(getMaxBackupUploadBytes() / (1024 * 1024)),
          maxUncompressedMb: Math.round(getMaxBackupUncompressedBytes() / (1024 * 1024)),
        },
        warnings: validation.warnings,
        errors: validation.errors,
        checkedAt: validation.checkedAt,
      });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load storage health status');
    }
  });

  // 2. POST /api/admin/backups/generate (Unified Verified Snapshot Engine)
  app.post('/api/admin/backups/generate', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      if (activeDb.dialect !== 'sqlite') {
        return res.status(501).json({
          error:
            'Local binary snapshot backup (VACUUM INTO) is only available when SQLite is the active database engine. For Microsoft SQL Server, use SQL Server BACKUP DATABASE, SSMS, or managed cloud backup policies.',
          code: 'BACKUP_UNSUPPORTED_FOR_DIALECT',
          dialect: activeDb.dialect,
        });
      }

      const { backup_name, scope = 'FULL', includes_documents = 1, notes = '' } = req.body || {};
      const actorUserId = (req as any).user.id;
      const storage = getActiveStorage();

      const snap = await createVerifiedBackupSnapshot({
        activeDb,
        backupsDir: storage.backupsDir,
        docsDir: storage.docsDir,
        backupType: 'MANUAL',
        scope: String(scope || 'FULL'),
        includesDocuments: Boolean(includes_documents),
        backupName: typeof backup_name === 'string' && backup_name.trim() ? backup_name.trim() : undefined,
        notes: typeof notes === 'string' ? notes.trim() : '',
        actorUserId,
        sourceOrigin: 'SERVER_GENERATED',
      });

      const newRecord = await activeDb.queryOne('SELECT * FROM backups WHERE id = ?', [snap.backupId]);
      res.json({ success: true, backup: newRecord, verified: snap.verified, verifiedAt: snap.verifiedAt });
    } catch (err: any) {
      console.error('Backup generation error:', err);
      return handleRouteError(res, err, 'Backup generation failed');
    }
  });

  // 2B. GET /api/admin/backups/:id/preview (Comprehensive Pre-Restore Preview for Server Backup)
  app.get('/api/admin/backups/:id/preview', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const backupId = Number(req.params.id);
      const backup = await activeDb.queryOne<any>('SELECT * FROM backups WHERE id = ?', [backupId]);
      if (!backup) {
        return res.status(404).json({ error: 'Backup record not found' });
      }
      const allowedDirs = await resolveAllowedBackupDirsForActiveDb(activeDb);
      const safePath = resolveConfinedBackupPath(backup.file_path, allowedDirs);
      if (!fs.existsSync(safePath)) {
        return res.status(404).json({ error: 'Backup archive not found on disk' });
      }
      const storage = getActiveStorage();
      const preview = await inspectAndPreviewBackupArchive({
        archivePath: safePath,
        expectedSha256: String(backup.sha256_hash || '') || null,
        docsDirName: path.basename(storage.docsDir),
        displayName: String(backup.filename),
        sourceOrigin: 'SERVER_BACKUP',
        backupId,
        liveDb: activeDb,
      });
      res.json(preview);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to inspect backup archive for restore preview');
    }
  });

  // 2C. POST /api/admin/backups/upload-stage (Bounded Streamed Upload from Local Computer + Full Preview)
  app.post('/api/admin/backups/upload-stage', async (req: Request, res: Response) => {
    try {
      assertSameOriginCsrfForBinaryUpload(req);
      const currentUser: AuthenticatedUser = (req as any).user;
      assertPermissionInScope(currentUser, 'backups.restore.execute');

      const activeDb = getActiveDb();
      if (activeDb.dialect !== 'sqlite') {
        return res.status(501).json({
          error:
            'Local backup archive upload & restore is only supported when SQLite is the active database engine. For Microsoft SQL Server, use SQL Server RESTORE DATABASE workflows.',
          code: 'RESTORE_UNSUPPORTED_FOR_DIALECT',
        });
      }

      const storage = getActiveStorage();
      const rawFilename =
        (typeof req.headers['x-backup-filename'] === 'string' && req.headers['x-backup-filename']) ||
        (typeof req.query?.filename === 'string' && req.query.filename) ||
        'local-backup.inasset-backup';

      const stagedMeta = await receiveStreamedBackupUpload({
        stream: req,
        dataDir: storage.dataDir,
        originalFilename: rawFilename,
        uploadedBy: currentUser.username || `user:${currentUser.id}`,
        channel: 'ADMIN',
      });

      try {
        const preview = await inspectAndPreviewBackupArchive({
          archivePath: stagedMeta.storedFilePath,
          expectedSha256: stagedMeta.sha256,
          docsDirName: path.basename(storage.docsDir),
          displayName: stagedMeta.originalDisplayName,
          sourceOrigin: 'LOCAL_UPLOAD',
          uploadId: stagedMeta.uploadId,
          liveDb: activeDb,
        });

        // If archive has fatal blocking security/integrity errors, purge staging immediately
        if (!preview.readyToRestore) {
          deleteStagedUpload(storage.dataDir, stagedMeta.uploadId);
          return res.status(400).json({
            success: false,
            error:
              preview.blockingErrors[0] ||
              'Uploaded backup archive failed validation and cannot be restored.',
            preview,
          });
        }

        return res.status(200).json({
          success: true,
          uploadId: stagedMeta.uploadId,
          expiresAt: stagedMeta.expiresAt,
          preview,
        });
      } catch (inspectErr: any) {
        deleteStagedUpload(storage.dataDir, stagedMeta.uploadId);
        throw inspectErr;
      }
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to upload and validate local backup archive');
    }
  });

  // 2D. DELETE /api/admin/backups/upload-stage/:uploadId (Safe Cleanup of Cancelled Staged Upload)
  app.delete('/api/admin/backups/upload-stage/:uploadId', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      assertPermissionInScope(currentUser, 'backups.restore.execute');
      const storage = getActiveStorage();
      const deleted = deleteStagedUpload(storage.dataDir, String(req.params.uploadId || ''));
      res.json({ success: true, deleted });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to clean up staged backup upload');
    }
  });

  // 2E. POST /api/admin/backups/restore-uploaded (Confirmed Restore of Staged Local Upload via Unified Engine)
  app.post('/api/admin/backups/restore-uploaded', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const { upload_id, admin_password, confirm_restore } = req.body || {};
      const currentUser: AuthenticatedUser = (req as any).user;
      const actorUserId = currentUser.id;

      assertPermissionInScope(currentUser, 'backups.restore.execute');

      const isExplicitlyConfirmed =
        confirm_restore === true ||
        String(confirm_restore || '').trim().toUpperCase() === 'CONFIRM_RESTORE';
      if (!isExplicitlyConfirmed) {
        return res.status(400).json({
          success: false,
          error: 'Explicit restore confirmation is required before replacing operational data.',
        });
      }

      if (!admin_password || typeof admin_password !== 'string') {
        return res.status(400).json({
          success: false,
          error: 'Administrator authorization password is required to execute restore.',
        });
      }

      const targetAdmin = await activeDb.queryOne<any>(
        'SELECT id, password_hash FROM users WHERE id = ? AND is_active = 1',
        [currentUser.id]
      );
      const isPasswordValid = Boolean(
        targetAdmin?.password_hash && verifyPassword(admin_password, targetAdmin.password_hash)
      );
      if (!isPasswordValid) {
        return res.status(401).json({
          success: false,
          error: 'Invalid administrator authorization password.',
        });
      }

      if (activeDb.dialect !== 'sqlite') {
        return res.status(501).json({
          success: false,
          error:
            'Local SQLite point-in-time restore is only available when SQLite is the active database engine.',
          code: 'RESTORE_UNSUPPORTED_FOR_DIALECT',
        });
      }

      const uploadId = String(upload_id || '').trim();
      if (!uploadId) {
        return res.status(400).json({
          success: false,
          error: 'A valid staged upload_id is required.',
        });
      }

      const storage = getActiveStorage();
      const stagedMeta = resolveStagedUpload(storage.dataDir, uploadId, 'ADMIN');

      // Re-run isolated validation preview right before promotion
      const preview = await inspectAndPreviewBackupArchive({
        archivePath: stagedMeta.storedFilePath,
        expectedSha256: stagedMeta.sha256,
        docsDirName: path.basename(storage.docsDir),
        displayName: stagedMeta.originalDisplayName,
        sourceOrigin: 'LOCAL_UPLOAD',
        uploadId,
        liveDb: activeDb,
      });
      if (!preview.readyToRestore) {
        deleteStagedUpload(storage.dataDir, uploadId);
        return res.status(400).json({
          success: false,
          error: preview.blockingErrors[0] || 'Uploaded backup failed final pre-restore verification.',
        });
      }

      // Promote into authorized backups directory & catalog as LOCAL_UPLOAD, then invoke the ONE unified restore engine
      const promoted = promoteStagedUploadToBackupsDir({
        dataDir: storage.dataDir,
        backupsDir: storage.backupsDir,
        uploadId,
        expectedChannel: 'ADMIN',
        prefix: 'LocalUpload',
      });

      const nowIso = new Date().toISOString();
      const catalogBackupId = await activeDb.executeInsert(
        `INSERT INTO backups (
           filename, file_path, file_size_bytes, sha256_hash, backup_type,
           scope, includes_documents, notes, created_by_user_id, created_at, status,
           last_verified_at, verification_status, source_origin, schema_version
         ) VALUES (?, ?, ?, ?, 'MANUAL', 'FULL', ?, ?, ?, ?, 'COMPLETED', ?, 'VERIFIED', 'LOCAL_UPLOAD', ?)`,
        [
          promoted.filename,
          promoted.filePath,
          promoted.sizeBytes,
          promoted.sha256,
          preview.includesDocuments ? 1 : 0,
          `Uploaded from local computer (${promoted.originalDisplayName}) for verified restore`,
          actorUserId,
          nowIso,
          preview.inspectedAt,
          preview.backupSchemaVersion,
        ]
      );

      const result = await executeSafePointInTimeRestore({
        activeDb,
        backupRecord: {
          id: Number(catalogBackupId),
          filename: promoted.filename,
          file_path: promoted.filePath,
          sha256_hash: promoted.sha256,
          includes_documents: preview.includesDocuments ? 1 : 0,
        },
        actorUserId,
        backupsDir: storage.backupsDir,
        docsDir: storage.docsDir,
      });

      const cookieOpts = getCookieOptions(req);
      res.clearCookie('InAsset.Auth.SessionToken', cookieOpts);
      res.clearCookie('InAsset.Auth.UserId', cookieOpts);

      return res.json({
        ...result,
        uploadedBackupId: Number(catalogBackupId),
        uploadedFilename: promoted.filename,
        originalDisplayName: promoted.originalDisplayName,
      });
    } catch (err: any) {
      if (err instanceof RestoreFailureError) {
        return res.status(err.status).json({
          success: false,
          error: err.message,
          code: err.code,
          rolledBack: err.rolledBack,
          safetyBackupId: err.safetyBackupId ?? null,
          safetyFileName: err.safetyFileName ?? null,
        });
      }
      return handleRouteError(res, err, 'Failed to restore uploaded backup archive');
    }
  });

  // 3. GET /api/admin/backups/:id/download (Secure External Backup Export)
  app.get('/api/admin/backups/:id/download', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const backup = await activeDb.queryOne<any>('SELECT * FROM backups WHERE id = ?', [Number(req.params.id)]);
      if (!backup) {
        return res.status(404).json({ error: 'Backup archive not found on disk' });
      }
      const allowedDirs = await resolveAllowedBackupDirsForActiveDb(activeDb);
      const safePath = resolveConfinedBackupPath(backup.file_path, allowedDirs);
      if (!fs.existsSync(safePath)) {
        return res.status(404).json({ error: 'Backup archive not found on disk' });
      }
      const actualHash = calculateFileSha256Raw(safePath);
      if (backup.sha256_hash && actualHash.toLowerCase() !== String(backup.sha256_hash).toLowerCase()) {
        return res.status(409).json({
          error: 'Backup export blocked: archive SHA-256 integrity mismatch detected on disk.',
          code: 'BACKUP_CHECKSUM_MISMATCH',
        });
      }

      const actorUserId = (req as any).user?.id ?? null;
      await appendAuditLog(activeDb, {
        companyId: null,
        targetType: 'SYSTEM_BACKUP',
        targetId: Number(backup.id),
        eventType: 'BACKUP_EXPORTED',
        actorUserId,
        reason: `Administrator exported verified backup "${backup.filename}" externally (SHA-256: ${actualHash.slice(0, 16)}...).`,
      });

      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('X-Backup-SHA256', actualHash);
      res.setHeader(
        'X-Backup-Layer-Scope',
        Number(backup.includes_documents) ? 'DATABASE_AND_ATTACHMENTS_ONLY' : 'DATABASE_ONLY'
      );
      res.download(safePath, sanitizeBackupFilename(backup.filename));
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to download backup');
    }
  });

  // 4. DELETE /api/admin/backups/:id (Protects Last Verified Recoverable Backup Copy)
  app.delete('/api/admin/backups/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const backupId = Number(req.params.id);
      const backup = await activeDb.queryOne<any>('SELECT * FROM backups WHERE id = ?', [backupId]);
      if (!backup) {
        return res.status(404).json({ error: 'Backup record not found' });
      }

      const isThisVerified =
        String(backup.verification_status || '').toUpperCase() === 'VERIFIED' ||
        Boolean(backup.last_verified_at);
      const forceDeleteLast = String(req.query?.force_delete_last_verified || '').toLowerCase() === 'true';
      if (isThisVerified && !forceDeleteLast) {
        const verifiedCount = await countVerifiedRecoverableBackups(activeDb);
        if (verifiedCount <= 1) {
          return res.status(409).json({
            error:
              'Deletion blocked: this is the last verified recoverable backup copy on disk. Create and verify a new backup first before deleting this copy.',
            code: 'LAST_VERIFIED_BACKUP_PROTECTED',
          });
        }
      }

      const allowedDirs = await resolveAllowedBackupDirsForActiveDb(activeDb);
      const safePath = resolveConfinedBackupPath(backup.file_path, allowedDirs);
      if (fs.existsSync(safePath)) {
        try {
          fs.unlinkSync(safePath);
        } catch {}
      }

      const actorUserId = (req as any).user.id;
      const nowIso = new Date().toISOString();
      await activeDb.withTransaction(async (tx) => {
        await tx.execute('DELETE FROM backups WHERE id = ?', [backupId]);
        await appendAuditLog(tx, {
          companyId: null,
          targetType: 'SYSTEM_BACKUP',
          targetId: backupId,
          eventType: 'BACKUP_PURGED',
          actorUserId,
          occurredAt: nowIso,
          reason: `Backup archive purged: ${backup.filename}`,
        });
      });

      res.json({ success: true, message: 'Backup snapshot deleted successfully' });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to delete backup');
    }
  });

  // 5. POST /api/admin/backups/:id/verify (Deep SHA-256 + Archive + SQLite Integrity Check + Persist Verification)
  app.post('/api/admin/backups/:id/verify', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const backupId = Number(req.params.id);
      const backup = await activeDb.queryOne<any>('SELECT * FROM backups WHERE id = ?', [backupId]);
      if (!backup) {
        return res.status(404).json({ error: 'Backup record not found' });
      }
      const allowedDirs = await resolveAllowedBackupDirsForActiveDb(activeDb);
      const safePath = resolveConfinedBackupPath(backup.file_path, allowedDirs);
      if (!fs.existsSync(safePath)) {
        return res.status(400).json({ verified: false, error: 'File missing from storage disk' });
      }
      const storage = getActiveStorage();
      const expectedScope =
        String(backup.scope || '').toUpperCase() === 'FULL' && Number(backup.includes_documents || 0) === 1
          ? 'FULL'
          : undefined;
      const deep = verifyBackupArchiveDeep(
        safePath,
        String(backup.sha256_hash || ''),
        path.basename(storage.docsDir),
        expectedScope
      );
      const newStatus =
        deep.verified &&
        deep.dbIntegrityOk &&
        deep.foreignKeyViolations === 0 &&
        deep.verificationClassification !== 'FAILED'
          ? 'VERIFIED'
          : 'FAILED';
      await activeDb
        .execute(
          `UPDATE backups SET last_verified_at = ?, verification_status = ? WHERE id = ?`,
          [deep.checkedAt, newStatus, backupId]
        )
        .catch(() => {});
      res.json(deep);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to verify backup');
    }
  });

  // 5B. GET /api/admin/backups/attachment-consistency
  app.get('/api/admin/backups/attachment-consistency', async (_req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const storage = getActiveStorage();
      const report = await verifyAttachmentConsistency(activeDb, storage.docsDir);
      res.json(report);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to verify attachment consistency');
    }
  });

  // 5C. GET /api/admin/backups/recovery-status
  app.get('/api/admin/backups/recovery-status', async (_req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const storage = getActiveStorage();
      const marker = getInterruptedRestoreMarker(storage.dataDir);
      const attachmentConsistency = await verifyAttachmentConsistency(activeDb, storage.docsDir);
      const recoveryLayers = getRecoveryLayerSeparationSummary(storage.dataDir);

      res.json({
        restoreInProgress: isRestoreInProgress(),
        interruptedRestoreDetected: Boolean(marker),
        interruptedRestore: marker
          ? {
              backupId: marker.backupId,
              backupFilename: marker.backupFilename,
              phase: marker.phase,
              startedAt: marker.startedAt,
              updatedAt: marker.updatedAt,
              canRollback: Boolean(marker.safetyFilePath && fs.existsSync(marker.safetyFilePath)),
              canCompleteForward:
                marker.phase === 'SWAPPING_DOCUMENTS' || marker.phase === 'VERIFYING_DATABASE',
              hasDocsRollbackCopy: Boolean(
                marker.docsBackupSwapDir && fs.existsSync(marker.docsBackupSwapDir)
              ),
            }
          : null,
        attachmentConsistency,
        recoveryLayers,
      });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load recovery status');
    }
  });

  // 5D. POST /api/admin/backups/recovery-reconcile
  app.post('/api/admin/backups/recovery-reconcile', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const { action, admin_password } = req.body || {};
      const currentUser: AuthenticatedUser = (req as any).user;

      assertPermissionInScope(currentUser, 'backups.recovery.reconcile');
      if (action !== 'ROLLBACK' && action !== 'COMPLETE_FORWARD') {
        return res.status(400).json({
          error: 'action must be either ROLLBACK or COMPLETE_FORWARD.',
        });
      }
      if (!admin_password || typeof admin_password !== 'string') {
        return res.status(400).json({
          error: 'Administrator authorization password is required to reconcile recovery.',
        });
      }

      const targetAdmin = await activeDb.queryOne<any>(
        'SELECT id, password_hash FROM users WHERE id = ? AND is_active = 1',
        [currentUser.id]
      );
      const isPasswordValid = Boolean(
        targetAdmin?.password_hash && verifyPassword(admin_password, targetAdmin.password_hash)
      );
      if (!isPasswordValid) {
        return res.status(401).json({ error: 'Invalid administrator authorization password.' });
      }

      const storage = getActiveStorage();
      const result = await recoverInterruptedRestore({
        action,
        activeDb,
        dataDir: storage.dataDir,
        backupsDir: storage.backupsDir,
        docsDir: storage.docsDir,
        actorUserId: currentUser.id,
      });

      completeInterruptedRestoreStartupTransition();

      if (result.sessionsInvalidated) {
        const cookieOpts = getCookieOptions(req);
        res.clearCookie('InAsset.Auth.SessionToken', cookieOpts);
        res.clearCookie('InAsset.Auth.UserId', cookieOpts);
      }

      return res.json(result);
    } catch (err: any) {
      if (err instanceof RestoreFailureError) {
        return res.status(err.status).json({
          success: false,
          error: err.message,
          code: err.code,
          rolledBack: err.rolledBack,
        });
      }
      return handleRouteError(res, err, 'Failed to reconcile interrupted restore');
    }
  });

  // 6. POST /api/admin/backups/restore (Restore from Server Backup)
  app.post('/api/admin/backups/restore', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const { backup_id, admin_password } = req.body || {};
      const currentUser: AuthenticatedUser = (req as any).user;
      const actorUserId = currentUser.id;

      // RBAC: Requires explicit backups.restore.execute permission
      assertPermissionInScope(currentUser, 'backups.restore.execute');

      if (!admin_password || typeof admin_password !== 'string') {
        return res.status(400).json({
          error: 'Administrator authorization password is required to execute restore',
        });
      }

      const targetAdmin = await activeDb.queryOne<any>(
        'SELECT id, password_hash FROM users WHERE id = ? AND is_active = 1',
        [currentUser.id]
      );
      const isPasswordValid = Boolean(
        targetAdmin?.password_hash && verifyPassword(admin_password, targetAdmin.password_hash)
      );

      if (!isPasswordValid) {
        return res.status(401).json({ error: 'Invalid administrator authorization password.' });
      }

      if (activeDb.dialect !== 'sqlite') {
        return res.status(501).json({
          error:
            'Local SQLite point-in-time restore is only available when SQLite is the active database engine. For Microsoft SQL Server, restore using SQL Server RESTORE DATABASE or managed cloud restore workflows.',
          code: 'RESTORE_UNSUPPORTED_FOR_DIALECT',
          dialect: activeDb.dialect,
        });
      }

      const backupIdNum = Number(backup_id);
      if (!Number.isInteger(backupIdNum) || backupIdNum <= 0) {
        return res.status(400).json({
          success: false,
          error: 'A valid backup_id is required to execute restore.',
        });
      }

      const backup = await activeDb.queryOne<any>('SELECT * FROM backups WHERE id = ?', [backupIdNum]);
      if (!backup) {
        return res.status(404).json({
          success: false,
          error: 'Target backup archive not found',
        });
      }

      const storage = getActiveStorage();
      const allowedDirs = await resolveAllowedBackupDirsForActiveDb(activeDb);
      const safePath = resolveConfinedBackupPath(backup.file_path, allowedDirs);
      const effectiveBackupsDir = path.dirname(safePath);

      const result = await executeSafePointInTimeRestore({
        activeDb,
        backupRecord: {
          id: Number(backup.id),
          filename: String(backup.filename),
          file_path: safePath,
          sha256_hash: String(backup.sha256_hash || ''),
          includes_documents: Number(backup.includes_documents ?? 0),
        },
        actorUserId,
        backupsDir: effectiveBackupsDir,
        docsDir: storage.docsDir,
      });

      // Strictly clear browser session cookies after all server-side sessions were invalidated
      const cookieOpts = getCookieOptions(req);
      res.clearCookie('InAsset.Auth.SessionToken', cookieOpts);
      res.clearCookie('InAsset.Auth.UserId', cookieOpts);

      return res.json(result);
    } catch (err: any) {
      if (err instanceof RestoreFailureError) {
        return res.status(err.status).json({
          success: false,
          error: err.message,
          code: err.code,
          rolledBack: err.rolledBack,
          safetyBackupId: err.safetyBackupId ?? null,
          safetyFileName: err.safetyFileName ?? null,
        });
      }
      if (err instanceof HttpError) {
        return res.status(err.status).json({
          success: false,
          error: err.message,
          rolledBack: false,
        });
      }
      console.error('Restore error:', err);
      return res.status(500).json({
        success: false,
        error: 'Point-in-time restore failed.',
        rolledBack: false,
      });
    }
  });

  // 7. Backup Schedules: GET, PUT, RUN-NOW (with destination classification & automated scheduler telemetry)
  app.get('/api/admin/backup-schedules', async (_req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const storage = getActiveStorage();
      const schedules = await activeDb.queryAll<any>('SELECT * FROM backup_schedules ORDER BY id ASC');
      const enriched = schedules.map((s) => {
        let destInfo = null;
        try {
          const v = validateBackupDestinationDir(s.destination_dir, storage.dataDir);
          destInfo = {
            sanitizedPathDisplay: v.sanitizedPathDisplay,
            classification: v.classification.classification,
            isEphemeral: v.classification.isEphemeral,
            writable: v.writable,
          };
        } catch {
          destInfo = {
            sanitizedPathDisplay: String(s.destination_dir || '<default>'),
            classification: 'UNKNOWN',
            isEphemeral: false,
            writable: false,
          };
        }
        return {
          ...s,
          destination_info: destInfo,
        };
      });
      res.json(enriched);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load backup schedules');
    }
  });

  app.put('/api/admin/backup-schedules/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const schedId = Number(req.params.id);
      const existing = await activeDb.queryOne<any>('SELECT * FROM backup_schedules WHERE id = ?', [schedId]);
      if (!existing) {
        return res.status(404).json({ error: 'Backup schedule not found' });
      }

      const {
        frequency,
        time_of_day,
        retention_count,
        retention_days,
        destination_dir,
        is_enabled,
        scope,
        includes_documents,
      } = req.body || {};

      const storage = getActiveStorage();
      let cleanDestDir: string | null | undefined = undefined;
      if (destination_dir !== undefined) {
        const trimmed = String(destination_dir || '').trim();
        if (!trimmed) {
          cleanDestDir = null;
        } else {
          const check = validateBackupDestinationDir(trimmed, storage.dataDir);
          if (!check.valid) {
            return res.status(400).json({
              error: `Backup destination directory is not writable or unavailable: ${check.error || 'invalid path'}`,
            });
          }
          cleanDestDir = check.resolvedPath;
        }
      }

      const nextFreq = frequency ? String(frequency).toUpperCase() : String(existing.frequency || 'DAILY');
      const nextTime = time_of_day ? String(time_of_day).trim() : String(existing.time_of_day || '02:00');
      const cleanRetCount =
        retention_count !== undefined
          ? Math.max(1, Math.min(365, Number(retention_count) || 7))
          : null;
      const cleanRetDays =
        retention_days !== undefined
          ? Math.max(1, Math.min(3650, Number(retention_days) || 30))
          : null;
      const nextRunAt = computeNextBackupRunIso(nextFreq, nextTime);
      const nowIso = new Date().toISOString();

      await activeDb.execute(
        `UPDATE backup_schedules
         SET frequency = ?,
             time_of_day = ?,
             retention_count = COALESCE(?, retention_count),
             retention_days = COALESCE(?, retention_days),
             destination_dir = ${cleanDestDir === undefined ? 'destination_dir' : '?'},
             is_enabled = COALESCE(?, is_enabled),
             scope = COALESCE(?, scope),
             includes_documents = COALESCE(?, includes_documents),
             next_run_at = ?,
             updated_at = ?
         WHERE id = ?`,
        cleanDestDir === undefined
          ? [
              nextFreq,
              nextTime,
              cleanRetCount,
              cleanRetDays,
              is_enabled !== undefined ? (is_enabled ? 1 : 0) : null,
              scope ?? null,
              includes_documents !== undefined ? (includes_documents ? 1 : 0) : null,
              nextRunAt,
              nowIso,
              schedId,
            ]
          : [
              nextFreq,
              nextTime,
              cleanRetCount,
              cleanRetDays,
              cleanDestDir,
              is_enabled !== undefined ? (is_enabled ? 1 : 0) : null,
              scope ?? null,
              includes_documents !== undefined ? (includes_documents ? 1 : 0) : null,
              nextRunAt,
              nowIso,
              schedId,
            ]
      );
      const updated = await activeDb.queryOne<any>('SELECT * FROM backup_schedules WHERE id = ?', [schedId]);
      const destVal = validateBackupDestinationDir(updated?.destination_dir, storage.dataDir);
      res.json({
        ...updated,
        destination_info: {
          sanitizedPathDisplay: destVal.sanitizedPathDisplay,
          classification: destVal.classification.classification,
          isEphemeral: destVal.classification.isEphemeral,
          writable: destVal.writable,
        },
      });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to update backup schedule');
    }
  });

  app.post('/api/admin/backup-schedules/:id/run-now', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const schedId = Number(req.params.id);
      const actorUserId = (req as any).user.id;
      const storage = getActiveStorage();
      const result = await executeBackupScheduleById(activeDb, schedId, {
        actorUserId,
        triggerType: 'MANUAL',
        activeDataDir: storage.dataDir,
        docsDir: storage.docsDir,
      });
      res.json(result);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to execute backup schedule');
    }
  });

  // 8. Security Metrics & Settings
  app.get('/api/admin/security/metrics', async (_req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const now = new Date();
      const nowIso = now.toISOString();
      const past24h = new Date(now.getTime() - 86400000).toISOString();

      const events24h = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM audit_logs WHERE occurred_at >= ?', [past24h]))
          ?.count || 0
      );
      const totalAuditCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM audit_logs'))?.count || 0
      );
      const failedLogins = Number(
        (
          await activeDb.queryOne<any>(
            "SELECT COUNT(*) as count FROM audit_logs WHERE event_type LIKE '%LOGIN_FAILED%' AND occurred_at >= ?",
            [past24h]
          )
        )?.count || 0
      );
      const activeSessionsCount = Number(
        (
          await activeDb.queryOne<any>(
            'SELECT COUNT(*) as count FROM user_sessions WHERE revoked_at IS NULL AND expires_at > ? AND (absolute_expires_at IS NULL OR absolute_expires_at > ?)',
            [nowIso, nowIso]
          )
        )?.count || 0
      );
      const lockedAccountsCount = Number(
        (
          await activeDb.queryOne<any>(
            'SELECT COUNT(*) as count FROM users WHERE is_active = 0 OR (locked_until IS NOT NULL AND locked_until > ?)',
            [nowIso]
          )
        )?.count || 0
      );
      const activeUsersCount = Number(
        (await activeDb.queryOne<any>('SELECT COUNT(*) as count FROM users WHERE is_active = 1'))?.count || 0
      );
      const settings = await activeDb.queryOne<any>('SELECT * FROM system_security_settings WHERE id = 1');
      const latestBackup = await activeDb.queryOne<any>(
        'SELECT created_at, filename FROM backups ORDER BY id DESC LIMIT 1'
      );
      const latestAudit = await activeDb.queryOne<any>(
        'SELECT occurred_at, event_type FROM audit_logs ORDER BY id DESC LIMIT 1'
      );

      const formatRelativeTime = (iso?: string | null): string => {
        if (!iso) return 'Not recorded';
        const diffMs = Math.max(0, now.getTime() - new Date(iso).getTime());
        const mins = Math.floor(diffMs / 60000);
        if (mins < 1) return 'Just now';
        if (mins < 60) return `${mins} min${mins === 1 ? '' : 's'} ago`;
        const hrs = Math.floor(mins / 60);
        if (hrs < 24) return `${hrs} hour${hrs === 1 ? '' : 's'} ago`;
        const days = Math.floor(hrs / 24);
        return `${days} day${days === 1 ? '' : 's'} ago`;
      };

      const maxFailed = Number(settings?.max_failed_logins || 5);
      const minPasswordLen = Number(settings?.min_password_length || 8);
      const maintenanceActive = Boolean(settings?.emergency_maintenance_mode);

      let score = 100;
      if (maintenanceActive) score -= 20;
      if (failedLogins >= maxFailed) score -= 15;
      else if (failedLogins > 0) score -= Math.min(10, failedLogins * 2);
      if (!latestBackup) score -= 10;
      else {
        const backupAgeDays = (now.getTime() - new Date(latestBackup.created_at).getTime()) / 86400000;
        if (backupAgeDays > 7) score -= 8;
      }
      if (minPasswordLen < 8) score -= 10;
      if (!settings?.require_special_char) score -= 5;
      const securityHealthScore = Math.max(25, Math.min(100, score));

      const threatAlerts: Array<{ id: string; level: string; title: string; desc: string; time: string }> = [];

      if (maintenanceActive) {
        threatAlerts.push({
          id: 'maint-mode',
          level: 'CRITICAL',
          title: 'Emergency Lockout Mode Active',
          desc: 'Non-administrator sessions are currently blocked while maintenance mode is enabled.',
          time: formatRelativeTime(settings?.updated_at),
        });
      }

      if (failedLogins > 0) {
        threatAlerts.push({
          id: 'failed-logins',
          level: failedLogins >= maxFailed ? 'WARNING' : 'INFO',
          title: `${failedLogins} Failed Sign-In Attempt${failedLogins === 1 ? '' : 's'} (24h)`,
          desc: `Lockout threshold is configured at ${maxFailed} consecutive failures per account.`,
          time: 'Last 24 hours',
        });
      } else {
        threatAlerts.push({
          id: 'auth-healthy',
          level: 'NORMAL',
          title: 'Zero Failed Login Attempts (24h)',
          desc: `${activeUsersCount} active user account${activeUsersCount === 1 ? '' : 's'} (${lockedAccountsCount} inactive/disabled) with ${activeSessionsCount} live session${activeSessionsCount === 1 ? '' : 's'}.`,
          time: formatRelativeTime(latestAudit?.occurred_at),
        });
      }

      threatAlerts.push({
        id: 'backup-posture',
        level: latestBackup ? 'NORMAL' : 'WARNING',
        title: latestBackup ? 'Verified Backup Snapshot Available' : 'No Database Backup Recorded',
        desc: latestBackup
          ? `Latest archive: ${latestBackup.filename}`
          : 'Create an on-demand snapshot in Backup & Restore to protect against data loss.',
        time: formatRelativeTime(latestBackup?.created_at),
      });

      threatAlerts.push({
        id: 'audit-ledger',
        level: 'NORMAL',
        title: 'Tamper-Evident Audit Ledger Active',
        desc: `${totalAuditCount.toLocaleString('en-IN')} total recorded events (${events24h} in the last 24h).`,
        time: formatRelativeTime(latestAudit?.occurred_at),
      });

      res.json({
        events24h,
        failedLogins,
        activeSessions: activeSessionsCount,
        emergencyMaintenanceMode: maintenanceActive,
        securityHealthScore,
        lastBackupTime: latestBackup?.created_at || 'Never',
        lastBackupName: latestBackup?.filename || null,
        threatAlerts,
      });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load security metrics');
    }
  });

  app.get('/api/admin/security/settings', async (_req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      let settings = await activeDb.queryOne<any>('SELECT * FROM system_security_settings WHERE id = 1');
      if (!settings) {
        await activeDb.execute(
          `INSERT INTO system_security_settings (
             id, session_timeout_minutes, min_password_length, require_special_char,
             max_failed_logins, lockout_duration_minutes, emergency_maintenance_mode, updated_at
           ) VALUES (1, 60, 8, 1, 5, 15, 0, ?)`,
          [new Date().toISOString()]
        );
        settings = await activeDb.queryOne<any>('SELECT * FROM system_security_settings WHERE id = 1');
      }
      res.json(settings);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load security settings');
    }
  });

  app.put('/api/admin/security/settings', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const {
        session_timeout_minutes,
        min_password_length,
        require_special_char,
        max_failed_logins,
        lockout_duration_minutes,
      } = req.body;
      const actorUserId = (req as any).user.id;
      const nowIso = new Date().toISOString();

      const validateRange = (val: unknown, label: string, min: number, max: number): number | null => {
        if (val === undefined || val === null) return null;
        const n = Number(val);
        if (!Number.isInteger(n) || n < min || n > max) {
          throw new Error(`${label} must be an integer between ${min} and ${max}.`);
        }
        return n;
      };

      let cleanTimeout: number | null;
      let cleanMinPwd: number | null;
      let cleanMaxFailed: number | null;
      let cleanLockoutMins: number | null;
      try {
        cleanTimeout = validateRange(session_timeout_minutes, 'session_timeout_minutes', 1, 1440);
        cleanMinPwd = validateRange(min_password_length, 'min_password_length', 8, 128);
        cleanMaxFailed = validateRange(max_failed_logins, 'max_failed_logins', 3, 20);
        cleanLockoutMins = validateRange(lockout_duration_minutes, 'lockout_duration_minutes', 1, 1440);
      } catch (valErr: any) {
        return res.status(400).json({ error: valErr.message });
      }

      await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          `UPDATE system_security_settings
           SET session_timeout_minutes = COALESCE(?, session_timeout_minutes),
               min_password_length = COALESCE(?, min_password_length),
               require_special_char = COALESCE(?, require_special_char),
               max_failed_logins = COALESCE(?, max_failed_logins),
               lockout_duration_minutes = COALESCE(?, lockout_duration_minutes),
               updated_at = ?
           WHERE id = 1`,
          [
            cleanTimeout,
            cleanMinPwd,
            require_special_char !== undefined ? (require_special_char ? 1 : 0) : null,
            cleanMaxFailed,
            cleanLockoutMins,
            nowIso,
          ]
        );

        await appendAuditLog(tx, {
          companyId: null,
          targetType: 'SECURITY_POLICY',
          targetId: 1,
          eventType: 'POLICY_UPDATED',
          actorUserId,
          occurredAt: nowIso,
          reason: 'System security policy and session timeouts reconfigured.',
        });
      });

      const updated = await activeDb.queryOne('SELECT * FROM system_security_settings WHERE id = 1');
      res.json(updated);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to update security settings');
    }
  });

  // Emergency Maintenance Lockout Toggle
  app.post('/api/admin/security/maintenance-mode', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const { enabled, reason = 'Scheduled maintenance or security verification in progress.' } = req.body;
      const isMode = enabled ? 1 : 0;
      const actorUserId = (req as any).user.id;
      const nowIso = new Date().toISOString();

      await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          `UPDATE system_security_settings
           SET emergency_maintenance_mode = ?, updated_at = ?
           WHERE id = 1`,
          [isMode, nowIso]
        );

        await appendAuditLog(tx, {
          companyId: null,
          targetType: 'SYSTEM_LOCKOUT',
          targetId: 1,
          eventType: isMode ? 'EMERGENCY_LOCKOUT_ENABLED' : 'EMERGENCY_LOCKOUT_DISABLED',
          actorUserId,
          occurredAt: nowIso,
          reason,
        });
      });

      res.json({
        success: true,
        emergencyMaintenanceMode: Boolean(isMode),
        message: isMode
          ? 'Emergency Maintenance Lockout is now ACTIVE. Non-admin logins restricted.'
          : 'Emergency Maintenance Lockout has been DISABLED.',
      });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to toggle maintenance mode');
    }
  });

  // Helper: Builds SQL WHERE clause enforcing strict company + site audit isolation
  // and restricting platform/global authentication events strictly to Global Administrators.
  function buildAuditScopeSql(
    currentUser: AuthenticatedUser,
    permissionCode: 'audit.logs.read' | 'audit.logs.export',
    query: { company_id?: unknown; site_id?: unknown }
  ): { clause: string; params: any[]; empty: boolean } {
    const isGlobalAdmin = Boolean(currentUser?.authz?.isGlobalAdmin);
    const scope = resolveAuthorizedScopeForPermission(currentUser, permissionCode, {
      requestedCompanyId: query.company_id,
      requestedSiteId: query.site_id,
    });

    if (isGlobalAdmin && scope.isUnrestrictedGlobal) {
      const clauses: string[] = [];
      const params: any[] = [];
      if (query.company_id && String(query.company_id).toUpperCase() !== 'ALL') {
        clauses.push('a.company_id = ?');
        params.push(Number(query.company_id));
      }
      if (query.site_id && String(query.site_id).toUpperCase() !== 'ALL') {
        clauses.push('a.site_id = ?');
        params.push(Number(query.site_id));
      }
      return {
        clause: clauses.length > 0 ? clauses.join(' AND ') : '1=1',
        params,
        empty: false,
      };
    }

    // Non-Global Admins (even with global non-admin audit permissions) MUST NEVER see platform or global auth events
    // (`company_id IS NULL` or platform target types).
    const platformRestrictedTargets = `'AUTH','AUTH_PROVIDER','SYSTEM_BACKUP','SECURITY_POLICY','SYSTEM_LOCKOUT','DB_MIGRATION','DEMO_DATA','SECRET_VAULT','SYSTEM_PROVISIONING'`;
    const conditions: string[] = [
      'a.company_id IS NOT NULL',
      `a.target_type NOT IN (${platformRestrictedTargets})`,
    ];
    const params: any[] = [];

    if (!scope.isUnrestrictedGlobal) {
      const companyParts: string[] = [];
      if (scope.companyWideIds.length > 0) {
        companyParts.push(`a.company_id IN (${scope.companyWideIds.map(() => '?').join(',')})`);
        params.push(...scope.companyWideIds);
      }
      if (scope.sitePairs.length > 0) {
        const siteByComp = new Map<number, number[]>();
        for (const pair of scope.sitePairs) {
          if (!siteByComp.has(pair.companyId)) siteByComp.set(pair.companyId, []);
          siteByComp.get(pair.companyId)!.push(pair.siteId);
        }
        for (const [cid, siteIds] of siteByComp.entries()) {
          if (siteIds.length > 0) {
            companyParts.push(
              `(a.company_id = ? AND a.site_id IN (${siteIds.map(() => '?').join(',')}))`
            );
            params.push(cid, ...siteIds);
          }
        }
      }
      if (companyParts.length === 0) {
        return { clause: '1=0', params: [], empty: true };
      }
      conditions.push(`(${companyParts.join(' OR ')})`);
    }

    if (query.company_id && String(query.company_id).toUpperCase() !== 'ALL') {
      conditions.push('a.company_id = ?');
      params.push(Number(query.company_id));
    }
    if (query.site_id && String(query.site_id).toUpperCase() !== 'ALL') {
      conditions.push('a.site_id = ?');
      params.push(Number(query.site_id));
    }

    return {
      clause: conditions.join(' AND '),
      params,
      empty: false,
    };
  }

  // 9. Audit Logs: Query, Export CSV & Real Cryptographic Ledger Verification
  app.get('/api/admin/audit-logs', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const { event_type, target_type, user_id, search, limit = 150, company_id, site_id } = req.query;

      const scopeFilter = buildAuditScopeSql(currentUser, 'audit.logs.read', {
        company_id,
        site_id,
      });
      if (scopeFilter.empty) {
        return res.json([]);
      }

      let baseQuery = `
        SELECT a.*, u.display_name as actor_name, u.username as actor_username, u.email as actor_email, u.role_code as actor_role
        FROM audit_logs a
        LEFT JOIN users u ON a.actor_user_id = u.id
        WHERE ${scopeFilter.clause}
      `;
      const params: any[] = [...scopeFilter.params];

      if (event_type && event_type !== 'ALL') {
        baseQuery += ' AND a.event_type = ?';
        params.push(event_type);
      }
      if (target_type && target_type !== 'ALL') {
        baseQuery += ' AND a.target_type = ?';
        params.push(target_type);
      }
      if (user_id && user_id !== 'ALL') {
        baseQuery += ' AND a.actor_user_id = ?';
        params.push(Number(user_id));
      }
      if (search) {
        baseQuery +=
          ' AND (a.reason LIKE ? OR a.event_type LIKE ? OR a.target_type LIKE ? OR u.display_name LIKE ? OR u.username LIKE ?)';
        const term = `%${search}%`;
        params.push(term, term, term, term, term);
      }

      const safeLimit = Math.min(5000, Math.max(1, Number(limit) || 150));
      const paged = paginateQuery(activeDb.dialect, baseQuery, {
        orderBy: 'a.id DESC',
        limit: safeLimit,
        offset: 0,
        existingParams: params,
      });

      const rows = await activeDb.queryAll(paged.sql, paged.params);
      res.json(rows);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load audit logs');
    }
  });

  app.get('/api/admin/audit-logs/export.csv', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const scopeFilter = buildAuditScopeSql(currentUser, 'audit.logs.export', {
        company_id: req.query.company_id,
        site_id: req.query.site_id,
      });

      if (scopeFilter.empty) {
        return sendCsvFile(
          res,
          'InAsset_Audit_Log.csv',
          'ID,Occurred At,Event Type,Target Type,Target ID,Actor Username,Actor Name,Actor Role,Reason,Correlation ID\n'
        );
      }

      const paged = paginateQuery(
        activeDb.dialect,
        `SELECT a.id, a.occurred_at, a.event_type, a.target_type, a.target_id,
                u.username as actor_username, u.display_name as actor_name, u.role_code as actor_role,
                a.reason, a.correlation_id
         FROM audit_logs a
         LEFT JOIN users u ON a.actor_user_id = u.id
         WHERE ${scopeFilter.clause}`,
        {
          orderBy: 'a.id DESC',
          limit: 1000,
          offset: 0,
          existingParams: scopeFilter.params,
        }
      );

      const rows = await activeDb.queryAll<any>(paged.sql, paged.params);

      if (rows.length === 0) {
        return sendCsvFile(
          res,
          'InAsset_Audit_Log.csv',
          'ID,Occurred At,Event Type,Target Type,Target ID,Actor Username,Actor Name,Actor Role,Reason,Correlation ID\n'
        );
      }

      const headers = [
        'ID',
        'Occurred At',
        'Event Type',
        'Target Type',
        'Target ID',
        'Actor Username',
        'Actor Name',
        'Actor Role',
        'Reason',
        'Correlation ID',
      ];
      let csv = headers.join(',') + '\n';
      for (const r of rows) {
        csv +=
          [
            r.id,
            escapeCsv(r.occurred_at),
            escapeCsv(r.event_type),
            escapeCsv(r.target_type),
            r.target_id || '',
            escapeCsv(r.actor_username || 'System'),
            escapeCsv(r.actor_name || 'System Service'),
            escapeCsv(r.actor_role || 'SYSTEM'),
            escapeCsv(r.reason || ''),
            escapeCsv(r.correlation_id || ''),
          ].join(',') + '\n';
      }
      sendCsvFile(res, `InAsset_Audit_Ledger_${new Date().toISOString().slice(0, 10)}.csv`, csv);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to export audit logs');
    }
  });

  // Real Cryptographic Tamper-Evident Ledger Verification (NEVER returns unconditional success)
  app.post('/api/admin/audit-logs/verify-ledger', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;

      // Optional explicit checkpoint anchoring only if requested by a Global Administrator AND ledger currently has zero tamper anomalies
      if (req.body?.createCheckpoint === true && currentUser?.authz?.isGlobalAdmin) {
        const preCheck = await verifyAuditLedger(activeDb);
        if (!preCheck.tamperDetected && preCheck.anchoredCount > 0) {
          await createAuditCheckpoint(activeDb, { actorUserId: currentUser.id });
        }
      }

      const result = await verifyAuditLedger(activeDb);
      res.status(result.tamperDetected ? 409 : 200).json(result);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to verify audit ledger');
    }
  });

  // 10. Active Sessions & Kill-Switch (Company-Isolated + Global Admin Protected)
  app.get('/api/admin/sessions', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const currentSessionId = Number((req as any).currentSessionId || 0);
      const nowMs = Date.now();

      const isGlobalAdmin = Boolean(currentUser?.authz?.isGlobalAdmin);
      const scope = resolveAuthorizedScopeForPermission(currentUser, 'platform.sessions.read', {
        requestedCompanyId: req.query.company_id,
      });

      let whereSql = '1=1';
      const params: any[] = [];
      if (!isGlobalAdmin) {
        if (scope.allCompanyIds.length === 0) {
          return res.json([]);
        }
        const ph = scope.allCompanyIds.map(() => '?').join(',');
        whereSql = `(
          u.company_id IN (${ph})
          AND NOT EXISTS (
            SELECT 1 FROM rbac_user_role_assignments gura
            JOIN rbac_roles gr ON gr.id = gura.role_id
            WHERE gura.user_id = u.id AND gura.is_active = 1 AND gr.code = 'GLOBAL_ADMIN'
          )
        )`;
        params.push(...scope.allCompanyIds);
      }

      const sessions = await activeDb.queryAll<any>(
        `SELECT s.id, s.session_public_id, s.user_id, s.ip_address, s.user_agent,
                s.created_at, s.last_seen_at, s.expires_at, s.absolute_expires_at, s.revoked_at,
                u.username, u.display_name as full_name, u.email, u.role_code, u.company_id, c.name as company_name
         FROM user_sessions s
         JOIN users u ON s.user_id = u.id
         LEFT JOIN companies c ON u.company_id = c.id
         WHERE ${whereSql}
         ORDER BY s.id DESC`,
        params
      );

      const enriched = sessions.map((s) => {
        const isRevoked = Boolean(s.revoked_at);
        const isIdleExpired = s.expires_at ? new Date(s.expires_at).getTime() <= nowMs : false;
        const isAbsExpired = s.absolute_expires_at
          ? new Date(s.absolute_expires_at).getTime() <= nowMs
          : false;
        const status: 'REVOKED' | 'EXPIRED' | 'ACTIVE' = isRevoked
          ? 'REVOKED'
          : isIdleExpired || isAbsExpired
          ? 'EXPIRED'
          : 'ACTIVE';

        return {
          id: s.id,
          session_public_id: s.session_public_id || `sid_${s.id}`,
          user_id: s.user_id,
          username: s.username,
          full_name: s.full_name,
          email: s.email,
          role_code: s.role_code,
          company_id: s.company_id ?? null,
          company_name: s.company_name,
          ip_address: s.ip_address,
          user_agent: s.user_agent,
          created_at: s.created_at,
          last_seen_at: s.last_seen_at,
          expires_at: s.expires_at,
          absolute_expires_at: s.absolute_expires_at ?? null,
          revoked_at: s.revoked_at ?? null,
          status,
          is_current: currentSessionId > 0 ? s.id === currentSessionId : false,
        };
      });

      res.json(enriched);
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load sessions');
    }
  });

  app.post('/api/admin/sessions/:id/revoke', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const sessionId = Number(req.params.id);
      if (!Number.isInteger(sessionId) || sessionId <= 0) {
        return res.status(400).json({ error: 'Invalid session identifier' });
      }
      const session = await activeDb.queryOne<any>(
        `SELECT s.id, s.user_id, s.session_public_id, s.revoked_at, u.company_id
         FROM user_sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.id = ?`,
        [sessionId]
      );
      if (!session) return res.status(404).json({ error: 'Session not found' });

      // Enforce target-user tenant & Global Admin protection
      if (!currentUser.authz?.isGlobalAdmin) {
        const targetAuthz = await resolveUserAuthorizationContext(Number(session.user_id), activeDb);
        if (targetAuthz.isGlobalAdmin || targetAuthz.globalPermissions.size > 0) {
          return res.status(403).json({
            error: 'Forbidden: Only Global Administrators can revoke a Global Administrator or globally scoped session.',
          });
        }
        const targetCompanies = new Set<number>(targetAuthz.authorizedCompanyIds);
        if (session.company_id !== null && session.company_id !== undefined) {
          targetCompanies.add(Number(session.company_id));
        }
        if (targetCompanies.size === 0) {
          return res.status(403).json({
            error: 'Forbidden: Only Global Administrators can revoke sessions for unassigned accounts.',
          });
        }
        for (const cid of targetCompanies) {
          assertPermissionInScope(currentUser, 'platform.sessions.revoke', {
            companyId: cid,
            requiresCompanyWide: true,
          });
        }
      }

      const actorUserId = currentUser.id;
      const nowIso = new Date().toISOString();

      await activeDb.withTransaction(async (tx) => {
        await tx.execute('UPDATE user_sessions SET revoked_at = ? WHERE id = ?', [nowIso, sessionId]);
        await appendAuditLog(tx, {
          companyId: session.company_id ?? null,
          targetType: 'USER_SESSION',
          targetId: sessionId,
          eventType: 'SESSION_REVOKED',
          actorUserId,
          occurredAt: nowIso,
          reason: `Admin revoked active session #${sessionId} (${session.session_public_id || 'legacy'}) for user ID ${session.user_id}`,
        });
      });

      const isCurrentSession = Number((req as any).currentSessionId || 0) === sessionId;

      if (isCurrentSession) {
        res.clearCookie('InAsset.Auth.SessionToken', getCookieOptions(req));
        res.clearCookie('InAsset.Auth.UserId', getCookieOptions(req));
      }

      res.json({
        success: true,
        isCurrentSession: Boolean(isCurrentSession),
        message: isCurrentSession
          ? 'Your session was revoked. You will be logged out.'
          : 'User session has been revoked immediately.',
      });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to revoke session');
    }
  });

  app.post('/api/admin/sessions/revoke-all-others', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUserId = (req as any).user.id;
      const currentSessionId = Number((req as any).currentSessionId || -1);
      const nowIso = new Date().toISOString();

      await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          `UPDATE user_sessions
           SET revoked_at = ?
           WHERE revoked_at IS NULL AND id != ?`,
          [nowIso, currentSessionId]
        );

        await appendAuditLog(tx, {
          companyId: null,
          targetType: 'USER_SESSION',
          targetId: 0,
          eventType: 'ALL_SESSIONS_REVOKED',
          actorUserId: currentUserId,
          occurredAt: nowIso,
          reason: 'Kill-switch triggered: all other user sessions terminated.',
        });
      });

      res.json({ success: true, message: 'All other user sessions terminated across the enterprise.' });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to revoke sessions');
    }
  });

  // --- User Isolated Preferences Endpoints ---
  app.get('/api/user/preferences', requireAuth, async (req: Request, res: Response) => {
    const user = (req as any).user;
    try {
      const activeDb = getActiveDb();
      const rows = await activeDb.queryAll<any>(
        'SELECT preference_key, preference_value FROM user_preferences WHERE user_id = ?',
        [user.id]
      );
      const prefs: Record<string, any> = {};
      for (const r of rows) {
        try {
          prefs[r.preference_key] = JSON.parse(r.preference_value);
        } catch {
          prefs[r.preference_key] = r.preference_value;
        }
      }
      res.json({ preferences: prefs });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to load user preferences');
    }
  });

  app.post('/api/user/preferences', requireAuth, async (req: Request, res: Response) => {
    const user = (req as any).user;
    const { preference_key, preference_value } = req.body;
    if (!preference_key) {
      return res.status(400).json({ error: 'preference_key is required' });
    }
    try {
      const activeDb = getActiveDb();
      const valStr = typeof preference_value === 'string' ? preference_value : JSON.stringify(preference_value);
      const now = new Date().toISOString();
      const upsert = buildUpsertSql(activeDb.dialect, {
        table: 'user_preferences',
        columns: ['user_id', 'preference_key', 'preference_value', 'updated_at'],
        conflictColumns: ['user_id', 'preference_key'],
      });
      await activeDb.execute(upsert.sql, [user.id, preference_key, valStr, now]);
      res.json({ success: true, preference_key });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to save user preference');
    }
  });

  app.delete('/api/user/preferences/:key', requireAuth, async (req: Request, res: Response) => {
    const user = (req as any).user;
    const { key } = req.params;
    try {
      const activeDb = getActiveDb();
      await activeDb.execute(
        'DELETE FROM user_preferences WHERE user_id = ? AND preference_key = ?',
        [user.id, key]
      );
      res.json({ success: true });
    } catch (err: any) {
      return handleRouteError(res, err, 'Failed to delete user preference');
    }
  });
}
