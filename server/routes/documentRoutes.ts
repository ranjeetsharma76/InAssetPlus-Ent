import { Express, Request, Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveRuntimeStoragePaths } from '../database/paths.ts';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  hasAnyAppAccess,
} from '../authHelpers.ts';
import {
  getActiveDb,
  getActiveDocumentStorageMode,
} from '../database/providerRegistry.ts';
import {
  assertPermissionInScope,
  hasPermissionInScope,
} from '../rbac/authorizationEngine.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';

const CONTENT_TYPE_BY_EXTENSION: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  // Download only (demo/synthetic and legacy text attachments); uploads remain limited by allowedExts
  txt: 'text/plain; charset=utf-8',
};

/** Magic-byte check for the allowed upload types (PDF, OOXML zip containers, JPEG, PNG). */
export function fileSignatureMatchesExtension(buffer: Buffer, ext: string): boolean {
  const startsWith = (bytes: number[]) =>
    buffer.length >= bytes.length && bytes.every((b, i) => buffer[i] === b);
  switch (ext) {
    case 'pdf':
      // '%PDF' is sometimes preceded by a few bytes in real-world files; accept it within the first 1 KB
      return buffer.subarray(0, 1024).includes(Buffer.from('%PDF'));
    case 'docx':
    case 'xlsx':
      return startsWith([0x50, 0x4b, 0x03, 0x04]);
    case 'jpg':
    case 'jpeg':
      return startsWith([0xff, 0xd8, 0xff]);
    case 'png':
      return startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    default:
      return false;
  }
}

/** Download Content-Type from the stored file's extension; legacy client-supplied values are ignored. */
function resolveServedContentType(storageKey: string | null | undefined): string {
  const ext = path.extname(String(storageKey || '')).toLowerCase().replace('.', '');
  return CONTENT_TYPE_BY_EXTENSION[ext] || 'application/octet-stream';
}

export function registerDocumentRoutes(app: Express) {
  function getResolvedDocsDir(): string {
    const dir = path.resolve(resolveRuntimeStoragePaths().docsDir);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    return dir;
  }

  function resolveConfinedDocPath(storageKey: string): string {
    const docsRoot = getResolvedDocsDir();
    const resolved = path.resolve(docsRoot, storageKey);
    if (!resolved.startsWith(docsRoot + path.sep)) {
      throw new HttpError(400, 'Invalid document storage key');
    }
    return resolved;
  }

  function sanitizeDownloadFilename(name: string): string {
    return String(name || 'document').replace(/[\r\n"\\/]/g, '_').replace(/[^\x20-\x7E]/g, '_');
  }

  function assertDocumentDomainAccess(user: AuthenticatedUser, assetDomain: string | null | undefined): void {
    if (user.authz?.isGlobalAdmin) return;
    const domain = String(assetDomain || '').toUpperCase();
    if (domain === 'ITAM' && !hasAnyAppAccess(user, ['itam', 'finance'])) {
      throw new HttpError(403, 'Forbidden: ITAM asset documents require ITAM or Finance domain authorization.');
    }
    if (domain === 'EAM' && !hasAnyAppAccess(user, ['eam', 'finance'])) {
      throw new HttpError(403, 'Forbidden: EAM asset documents require EAM or Finance domain authorization.');
    }
  }

  // ==========================================
  // 6. DOCUMENT MANAGEMENT (GROUP D) — ASYNC & DUAL-MODE (BLOB / FILESYSTEM)
  // ==========================================

  // Upload document with metadata, SHA-256 checksum, and dual-mode persistence
  app.post('/api/documents/upload', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'documents.upload');

      const { asset_id, document_category, original_filename, content_type, base64_content, notes } = req.body;

      if (!asset_id || !document_category || !original_filename || !base64_content) {
        return res.status(400).json({ error: 'Missing required document fields' });
      }

      const activeDb = getActiveDb();
      const asset = await activeDb.queryOne<{
        company_id: number;
        site_id?: number | null;
        asset_domain?: string | null;
        assigned_employee_id?: number | null;
      }>(
        'SELECT company_id, site_id, asset_domain, assigned_employee_id FROM assets WHERE id = ?',
        [asset_id]
      );
      if (!asset) return res.status(404).json({ error: 'Asset not found' });
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });
      assertPermissionInScope(currentUser, 'documents.upload', {
        companyId: asset.company_id,
        siteId: asset.site_id ?? null,
      });
      assertDocumentDomainAccess(currentUser, asset.asset_domain);

      // Validate extension (FR-D-003)
      const ext = path.extname(original_filename).toLowerCase().replace('.', '');
      const allowedExts = ['pdf', 'docx', 'xlsx', 'jpg', 'jpeg', 'png'];
      if (!allowedExts.includes(ext)) {
        return res.status(400).json({ error: `File type .${ext} not allowed. Supported: PDF, DOCX, XLSX, JPG, PNG.` });
      }

      // File size validation (15MB maximum per FR-D-004)
      const buffer = Buffer.from(base64_content, 'base64');
      if (buffer.length > 15 * 1024 * 1024) {
        return res.status(400).json({ error: 'FR-D-004: Maximum file size is 15 MB.' });
      }

      // A-12: the stored and served Content-Type comes from the validated extension, never from the
      // client, and the file's leading bytes must match that type (blocks renamed HTML/script files).
      if (!fileSignatureMatchesExtension(buffer, ext)) {
        return res.status(400).json({
          error: `File content does not match its .${ext} extension. Please upload a genuine ${ext.toUpperCase()} file.`,
        });
      }
      const safeContentType = CONTENT_TYPE_BY_EXTENSION[ext] || 'application/octet-stream';

      const storageKey = `doc_${crypto.randomUUID()}.${ext}`;
      const hash = crypto.createHash('sha256').update(buffer).digest('hex');
      const now = new Date().toISOString();
      const storageMode = getActiveDocumentStorageMode();
      const writesToFilesystem = storageMode === 'filesystem' || activeDb.dialect === 'sqlite';
      let stagedTempPath: string | null = null;
      let finalFilePath: string | null = null;

      if (writesToFilesystem) {
        finalFilePath = resolveConfinedDocPath(storageKey);
        stagedTempPath = `${finalFilePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        const fd = fs.openSync(stagedTempPath, 'w', 0o600);
        try {
          fs.writeSync(fd, buffer);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(stagedTempPath, finalFilePath);
        stagedTempPath = null;
      }

      let docId: number | bigint;
      try {
        docId = await activeDb.withTransaction(async (tx) => {
          const insertedId = await tx.executeInsert(
            `INSERT INTO asset_documents (
              company_id, asset_id, document_category, original_filename, storage_key,
              content_type, file_size_bytes, sha256_hash, document_date, notes,
              uploaded_by_user_id, uploaded_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              asset.company_id,
              asset_id,
              document_category,
              original_filename,
              storageKey,
              safeContentType,
              buffer.length,
              hash,
              now.split('T')[0],
              notes || null,
              currentUser.id,
              now,
            ]
          );

          // When SQL Server VARBINARY(MAX) blob storage is active, store binary atomically inside DB
          if (insertedId && storageMode === 'mssql_blob') {
            await tx.execute(
              `INSERT INTO asset_document_blobs (
                document_id, storage_key, content_type, file_size_bytes, sha256_hash, blob_content, migrated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [
                insertedId,
                storageKey,
                safeContentType,
                buffer.length,
                hash,
                buffer,
                now,
              ]
            );
          }

          await appendAuditLog(tx, {
            companyId: asset.company_id,
            siteId: asset.site_id ?? null,
            targetType: 'ASSET',
            targetId: Number(asset_id),
            eventType: 'DOCUMENT_UPLOADED',
            actorUserId: currentUser.id,
            occurredAt: now,
            reason: `Uploaded ${document_category}: ${original_filename}`,
          });

          if (insertedId == null) {
            throw new Error('Failed to create asset document record.');
          }
          return insertedId;
        });
      } catch (txErr) {
        // Atomic orphan cleanup: remove staged or final filesystem file if DB transaction rolls back
        for (const p of [stagedTempPath, finalFilePath]) {
          if (p && fs.existsSync(p)) {
            try {
              fs.unlinkSync(p);
            } catch {
              // Best-effort cleanup
            }
          }
        }
        throw txErr;
      }

      res.status(201).json({
        id: Number(docId),
        originalFilename: original_filename,
        size: buffer.length,
        storageMode,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to upload document');
    }
  });

  // Download document (FR-D-008) — supports SQL Server VARBINARY(MAX) blob + filesystem transparently
  app.get('/api/documents/:id/download', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const docId = Number(req.params.id);
      const activeDb = getActiveDb();
      const doc = await activeDb.queryOne<any>(
        `SELECT d.*, a.asset_domain, a.assigned_employee_id, a.site_id
         FROM asset_documents d
         LEFT JOIN assets a ON a.id = d.asset_id
         WHERE d.id = ? AND d.deleted_at IS NULL`,
        [docId]
      );
      if (!doc) return res.status(404).json({ error: 'Document not found or deleted' });
      assertTenantAccess(currentUser, doc.company_id, 'document', { siteId: doc.site_id });
      const canDownloadSelf =
        doc.assigned_employee_id != null &&
        hasPermissionInScope(currentUser, 'assets.self.read', {
          companyId: doc.company_id,
          allowSiteScopedWithinCompany: true,
          ownerEmployeeId: doc.assigned_employee_id,
        });

      if (!canDownloadSelf) {
        const canDownloadGeneral =
          hasPermissionInScope(currentUser, 'documents.read', {
            companyId: doc.company_id,
            siteId: doc.site_id ?? null,
          }) &&
          hasPermissionInScope(currentUser, 'assets.read', {
            companyId: doc.company_id,
            siteId: doc.site_id ?? null,
          });
        if (!canDownloadGeneral) {
          throw new HttpError(403, 'Forbidden: You are not authorized to download this asset document.');
        }
        assertDocumentDomainAccess(currentUser, doc.asset_domain);
      }

      const safeDownloadName = sanitizeDownloadFilename(doc.original_filename);

      // 1. Prefer database BLOB store when present (e.g., after SQL Server BLOB migration)
      try {
        const blobRow = await activeDb.queryOne<{ blob_content: Buffer; content_type: string }>(
          'SELECT blob_content, content_type FROM asset_document_blobs WHERE document_id = ?',
          [docId]
        );
        if (blobRow && blobRow.blob_content) {
          res.setHeader('Cache-Control', 'private, no-store');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Content-Type', resolveServedContentType(doc.storage_key));
          res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadName}"`);
          return res.send(Buffer.from(blobRow.blob_content));
        }
      } catch {
        // Table may not exist on older snapshots; fall through safely to filesystem
      }

      // 2. Fallback to filesystem directory (with strict path confinement)
      const filePath = resolveConfinedDocPath(doc.storage_key);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (!fs.existsSync(filePath)) {
        return res.status(404).json({
          error: `Document file "${safeDownloadName}" is missing from attachment storage.`,
          code: 'DOCUMENT_FILE_MISSING',
          documentId: docId,
        });
      }

      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', resolveServedContentType(doc.storage_key));
      res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadName}"`);
      res.sendFile(filePath);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to download document');
    }
  });

  // Delete document (FR-D-009: Admin only)
  app.delete('/api/documents/:id', async (req: Request, res: Response) => {
    try {
      const docId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;

      const activeDb = getActiveDb();
      const doc = await activeDb.queryOne<any>(
        `SELECT d.*, a.site_id
         FROM asset_documents d
         LEFT JOIN assets a ON a.id = d.asset_id
         WHERE d.id = ?`,
        [docId]
      );
      if (!doc) return res.status(404).json({ error: 'Document not found' });
      assertPermissionInScope(currentUser, 'documents.delete', {
        companyId: doc.company_id,
        siteId: doc.site_id ?? null,
      });

      const now = new Date().toISOString();
      await activeDb.withTransaction(async (tx) => {
        await tx.execute('UPDATE asset_documents SET deleted_by_user_id = ?, deleted_at = ? WHERE id = ?', [
          currentUser.id,
          now,
          docId,
        ]);
        await appendAuditLog(tx, {
          companyId: doc.company_id,
          siteId: doc.site_id ?? null,
          targetType: 'ASSET',
          targetId: Number(doc.asset_id),
          eventType: 'DOCUMENT_DELETED',
          actorUserId: currentUser.id,
          occurredAt: now,
          reason: `Deleted document: ${doc.original_filename}`,
        });
      });

      res.json({ success: true });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete document');
    }
  });
}
