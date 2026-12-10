/**
 * AssetPlus Enterprise Edition — Stage 1 Centralized Tamper-Evident Audit Ledger Service
 *
 * Security & Integrity Guarantees:
 *  1. Concurrency-safe serialized append (`appendAuditLog`) for both standalone DB calls
 *     and active transactions (`ITransactionContext`), supporting SQLite and SQL Server.
 *  2. Deterministic canonical JSON serialization + SHA-256 hash chaining (`chain_seq`,
 *     `prev_hash`, `event_hash`, `chain_version = 1`).
 *  3. Independently keyed HMAC-SHA256 trusted checkpoints persisted in BOTH:
 *       - `audit_ledger_checkpoints` table inside the database
 *       - External signed anchor file under centralized persistent `INASSET_DATA_DIR`
 *         (`audit-ledger-checkpoints.json`) to detect full-table truncation/rewrite.
 *     Checkpoint signing keys are protected via SecretManagementService v2 (RMK/DEK vault)
 *     when unlocked, with optional explicit env/test key override for isolated test fixtures.
 *  4. Honest historical classification: pre-existing legacy rows (`chain_version IS NULL`)
 *     are NEVER retroactively hashed or falsely certified; verification explicitly distinguishes
 *     legacy unanchored history from newly protected chained events and flags any rogue
 *     unanchored row inserted AFTER chain activation.
 *  5. Verification NEVER returns unconditional success.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IDatabaseProvider, ITransactionContext } from '../database/types.ts';
import { resolveRuntimeStoragePaths } from '../database/paths.ts';
import {
  getSecretManagementService,
  SYSTEM_SECRET_IDS,
} from '../secrets/secretManagementService.ts';

export const AUDIT_CHAIN_VERSION = 1;
export const AUDIT_GENESIS_PREV_HASH = 'GENESIS_ANCHORED_V1';
const CHECKPOINT_INTERVAL_EVENTS = 25;

const CRITICAL_CHECKPOINT_EVENT_PREFIXES = [
  'ACCOUNT_LOCKED',
  'ACCOUNT_UNLOCKED',
  'ALL_SESSIONS_REVOKED',
  'BACKUP_',
  'DB_MIGRATION_',
  'DEMO_',
  'EMERGENCY_',
  'EXTERNAL_IDENTITY_',
  'PASSWORD_',
  'RBAC_',
  'RESTORE_',
  'ROLE_',
  'SECRET_',
  'SECURITY_',
  'SESSION_REVOKED',
  'USER_CREATED',
  'USER_UPDATED',
];

export type AuditDbExecutor = IDatabaseProvider | ITransactionContext;

export interface AuditLogAppendInput {
  companyId?: number | null;
  siteId?: number | null;
  targetType: string;
  targetId: number;
  eventType: string;
  actorUserId?: number | null;
  occurredAt?: string;
  beforeJson?: unknown;
  afterJson?: unknown;
  /** Convenience alias for beforeJson */
  before?: unknown;
  /** Convenience alias for afterJson */
  after?: unknown;
  reason?: string | null;
  correlationId?: string | null;
  /** Force immediate trusted checkpoint emission after append */
  forceCheckpoint?: boolean;
  /** Optional isolated test overrides */
  checkpointOptions?: AuditCheckpointOptions;
}

export interface AuditLogAppendResult {
  id: number;
  chainSeq: number;
  prevHash: string;
  eventHash: string;
  chainVersion: number;
  occurredAt: string;
}

export interface AuditCheckpointOptions {
  /** Override checkpoint anchor file path (for isolated tests) */
  externalAnchorPath?: string;
  /** Override HMAC secret hex (for isolated tests) */
  hmacKeyHex?: string;
  /** Disable external anchor file write (only if explicitly requested) */
  skipExternalAnchor?: boolean;
  /** Logical ledger scope ID stored in external anchor to match this DB instance */
  ledgerInstanceId?: string;
}

export interface AuditCheckpointRecord {
  id?: number;
  checkpointSeq: number;
  lastAuditId: number;
  lastChainSeq: number;
  lastEventHash: string;
  anchoredEventCount: number;
  legacyUnanchoredCount: number;
  hmacSignature: string;
  keyFingerprint: string;
  keySource: string;
  createdAt: string;
  actorUserId: number | null;
  ledgerInstanceId?: string;
}

export interface AuditLedgerAnomaly {
  code:
    | 'CHAIN_SEQ_GAP'
    | 'PREV_HASH_MISMATCH'
    | 'EVENT_HASH_MISMATCH'
    | 'ROGUE_UNANCHORED_POST_ACTIVATION'
    | 'CHECKPOINT_SIGNATURE_INVALID'
    | 'CHECKPOINT_HEAD_MISSING'
    | 'CHECKPOINT_HASH_MISMATCH'
    | 'EXTERNAL_ANCHOR_SIGNATURE_INVALID'
    | 'EXTERNAL_ANCHOR_ROLLBACK_OR_TRUNCATION'
    | 'NO_TRUSTED_CHECKPOINT';
  auditId?: number;
  chainSeq?: number;
  checkpointSeq?: number;
  message: string;
}

export type AuditLedgerVerificationStatus =
  | 'VERIFIED'
  | 'VERIFIED_WITH_LEGACY_HISTORY'
  | 'UNANCHORED_ONLY'
  | 'UNCHECKPOINTED'
  | 'TAMPERED';

export interface AuditLedgerVerificationResult {
  verified: boolean;
  status: AuditLedgerVerificationStatus;
  tamperDetected: boolean;
  totalEntries: number;
  totalEntriesVerified: number;
  anchoredCount: number;
  legacyUnanchoredCount: number;
  legacyHistoryUnanchored: boolean;
  rogueUnanchoredCount: number;
  checkpointCount: number;
  checkpointVerified: boolean;
  externalAnchorChecked: boolean;
  externalAnchorMatched: boolean | null;
  ledgerRootHash: string | null;
  latestChainSeq: number | null;
  latestCheckpoint: {
    checkpointSeq: number;
    lastAuditId: number;
    lastChainSeq: number;
    lastEventHash: string;
    keyFingerprint: string;
    keySource: string;
    createdAt: string;
  } | null;
  algorithm: string;
  verifiedAt: string;
  anomalies: AuditLedgerAnomaly[];
  message: string;
}

// =========================================================================
// CANONICAL SERIALIZATION & DETERMINISTIC HASHING
// =========================================================================

function sortJsonKeysDeep(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    return value.map(sortJsonKeysDeep);
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const v = record[key];
      if (v !== undefined) {
        sorted[key] = sortJsonKeysDeep(v);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalizeAuditJson(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return JSON.stringify(sortJsonKeysDeep(parsed));
    } catch {
      return raw;
    }
  }
  return JSON.stringify(sortJsonKeysDeep(raw));
}

export function computeCanonicalAuditEventHash(fields: {
  chainVersion: number;
  chainSeq: number;
  prevHash: string;
  companyId: number | null;
  siteId: number | null;
  targetType: string;
  targetId: number;
  eventType: string;
  actorUserId: number | null;
  occurredAt: string;
  beforeJson: string | null;
  afterJson: string | null;
  reason: string | null;
  correlationId: string | null;
}): string {
  const canonicalPayload = JSON.stringify(
    sortJsonKeysDeep({
      v: fields.chainVersion,
      chain_seq: fields.chainSeq,
      prev_hash: fields.prevHash,
      company_id: fields.companyId ?? null,
      site_id: fields.siteId ?? null,
      target_type: String(fields.targetType),
      target_id: Number(fields.targetId),
      event_type: String(fields.eventType),
      actor_user_id: fields.actorUserId ?? null,
      occurred_at: String(fields.occurredAt),
      before_json: fields.beforeJson ?? null,
      after_json: fields.afterJson ?? null,
      reason: fields.reason ?? null,
      correlation_id: fields.correlationId ?? null,
    })
  );
  return crypto.createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
}

function computeCheckpointHmac(
  keyBytes: Buffer,
  fields: {
    checkpointSeq: number;
    lastAuditId: number;
    lastChainSeq: number;
    lastEventHash: string;
    anchoredEventCount: number;
    legacyUnanchoredCount: number;
    createdAt: string;
    actorUserId: number | null;
  }
): string {
  const canonical = JSON.stringify(
    sortJsonKeysDeep({
      v: AUDIT_CHAIN_VERSION,
      checkpoint_seq: fields.checkpointSeq,
      last_audit_id: fields.lastAuditId,
      last_chain_seq: fields.lastChainSeq,
      last_event_hash: fields.lastEventHash,
      anchored_event_count: fields.anchoredEventCount,
      legacy_unanchored_count: fields.legacyUnanchoredCount,
      created_at: fields.createdAt,
      actor_user_id: fields.actorUserId ?? null,
    })
  );
  return crypto.createHmac('sha256', keyBytes).update(canonical, 'utf8').digest('hex');
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

// =========================================================================
// INDEPENDENT CHECKPOINT KEY CUSTODY & EXTERNAL ANCHOR FILE
// =========================================================================

interface ResolvedCheckpointKey {
  keyBytes: Buffer;
  keyFingerprint: string;
  keySource: string;
}

function resolveCheckpointHmacKey(options?: AuditCheckpointOptions): ResolvedCheckpointKey {
  // 1. Explicit test/caller override
  if (options?.hmacKeyHex && options.hmacKeyHex.trim().length >= 32) {
    const keyBytes = crypto
      .createHash('sha256')
      .update(options.hmacKeyHex.trim(), 'utf8')
      .digest();
    return {
      keyBytes,
      keyFingerprint: crypto.createHash('sha256').update(keyBytes).digest('hex').slice(0, 16).toUpperCase(),
      keySource: 'explicit_override',
    };
  }

  // 2. Explicit environment variable (production HSM / external secret injection)
  const envKey = String(process.env.INASSET_AUDIT_HMAC_KEY || '').trim();
  if (envKey.length >= 32) {
    const keyBytes = crypto.createHash('sha256').update(envKey, 'utf8').digest();
    return {
      keyBytes,
      keyFingerprint: crypto.createHash('sha256').update(keyBytes).digest('hex').slice(0, 16).toUpperCase(),
      keySource: 'env_audit_hmac_key',
    };
  }

  // 3. Centralized Secret Management Service v2 (RMK/DEK Vault) — primary production custody
  try {
    const svc = getSecretManagementService();
    if (svc.isUnlocked()) {
      const existing = svc.getDecryptedSecretInternal(SYSTEM_SECRET_IDS.AUDIT_LEDGER_HMAC_KEY);
      if (existing?.sensitiveValues?.hmacKeyHex) {
        const keyBytes = Buffer.from(existing.sensitiveValues.hmacKeyHex, 'hex');
        if (keyBytes.length === 32) {
          return {
            keyBytes,
            keyFingerprint: crypto.createHash('sha256').update(keyBytes).digest('hex').slice(0, 16).toUpperCase(),
            keySource: 'secret_vault_v2',
          };
        }
      }
      const generated = crypto.randomBytes(32);
      svc.upsertSecretSync({
        id: SYSTEM_SECRET_IDS.AUDIT_LEDGER_HMAC_KEY,
        name: 'Audit Ledger Checkpoint HMAC Key',
        category: 'custom',
        description: '256-bit HMAC-SHA256 signing key for independent tamper-evident audit ledger checkpoints.',
        metadata: {
          algorithm: 'HMAC-SHA256',
          purpose: 'audit_ledger_checkpoints',
        },
        sensitiveValues: {
          hmacKeyHex: generated.toString('hex'),
        },
        preserveExistingSensitiveFields: false,
        actor: 'system:audit_ledger',
      });
      return {
        keyBytes: generated,
        keyFingerprint: crypto.createHash('sha256').update(generated).digest('hex').slice(0, 16).toUpperCase(),
        keySource: 'secret_vault_v2',
      };
    }
  } catch {
    // Vault may not yet be initialized in isolated unit test harnesses
  }

  // 4. Dedicated mode-0600 keyfile inside centralized data directory (strictly when vault is uninitialized)
  const paths = resolveRuntimeStoragePaths();
  const keyFilePath = options?.externalAnchorPath
    ? `${options.externalAnchorPath}.key`
    : path.resolve(paths.dataDir, '.audit-checkpoint-hmac.key');
  const dir = path.dirname(keyFilePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (fs.existsSync(keyFilePath)) {
    const rawHex = fs.readFileSync(keyFilePath, 'utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(rawHex)) {
      const keyBytes = Buffer.from(rawHex, 'hex');
      return {
        keyBytes,
        keyFingerprint: crypto.createHash('sha256').update(keyBytes).digest('hex').slice(0, 16).toUpperCase(),
        keySource: 'data_dir_keyfile',
      };
    }
  }
  const freshKey = crypto.randomBytes(32);
  const tmpKey = `${keyFilePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpKey, freshKey.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpKey, keyFilePath);
  try {
    fs.chmodSync(keyFilePath, 0o600);
  } catch {
    // Ignore on Windows NTFS
  }
  return {
    keyBytes: freshKey,
    keyFingerprint: crypto.createHash('sha256').update(freshKey).digest('hex').slice(0, 16).toUpperCase(),
    keySource: 'data_dir_keyfile',
  };
}

interface ExternalCheckpointAnchorFile {
  version: number;
  updatedAt: string;
  ledgers: Record<string, AuditCheckpointRecord[]>;
}

function resolveExternalAnchorPath(options?: AuditCheckpointOptions): string {
  if (options?.externalAnchorPath) {
    return path.resolve(options.externalAnchorPath);
  }
  return resolveRuntimeStoragePaths().auditCheckpointPath;
}

async function resolveLedgerInstanceId(
  dbOrTx: AuditDbExecutor,
  options?: AuditCheckpointOptions
): Promise<string> {
  if (options?.ledgerInstanceId) return options.ledgerInstanceId;
  // Bind external anchor to the genesis anchored event (first anchored audit id + event_hash)
  // or fallback to the active data path identifier so distinct test databases never collide.
  try {
    const firstAnchored = await dbOrTx.queryOne<{ id: number; occurred_at: string }>(
      `SELECT id, occurred_at FROM audit_logs WHERE chain_seq = 1`
    );
    if (firstAnchored) {
      return crypto
        .createHash('sha256')
        .update(`audit-ledger-v1|${firstAnchored.id}|${firstAnchored.occurred_at}`)
        .digest('hex')
        .slice(0, 24);
    }
  } catch {
    // Fallback below
  }
  return crypto
    .createHash('sha256')
    .update(resolveRuntimeStoragePaths().sqliteDbPath)
    .digest('hex')
    .slice(0, 24);
}

function readExternalCheckpointAnchors(anchorPath: string): ExternalCheckpointAnchorFile {
  try {
    if (!fs.existsSync(anchorPath)) {
      return { version: 1, updatedAt: new Date().toISOString(), ledgers: {} };
    }
    const raw = fs.readFileSync(anchorPath, 'utf8');
    const parsed = JSON.parse(raw) as ExternalCheckpointAnchorFile;
    if (!parsed || typeof parsed !== 'object' || !parsed.ledgers || typeof parsed.ledgers !== 'object') {
      return { version: 1, updatedAt: new Date().toISOString(), ledgers: {} };
    }
    return parsed;
  } catch {
    return { version: 1, updatedAt: new Date().toISOString(), ledgers: {} };
  }
}

function writeExternalCheckpointAnchor(
  anchorPath: string,
  ledgerInstanceId: string,
  record: AuditCheckpointRecord
): void {
  try {
    const dir = path.dirname(anchorPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const fileData = readExternalCheckpointAnchors(anchorPath);
    const list = Array.isArray(fileData.ledgers[ledgerInstanceId])
      ? fileData.ledgers[ledgerInstanceId]
      : [];
    const filtered = list.filter((c) => c.checkpointSeq !== record.checkpointSeq);
    filtered.push({ ...record, ledgerInstanceId });
    filtered.sort((a, b) => a.checkpointSeq - b.checkpointSeq);
    // Keep up to the latest 250 checkpoints per ledger instance
    fileData.ledgers[ledgerInstanceId] = filtered.slice(-250);
    fileData.updatedAt = new Date().toISOString();

    const tmpPath = `${anchorPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(fileData, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, anchorPath);
    try {
      fs.chmodSync(anchorPath, 0o600);
    } catch {
      // Ignore on Windows NTFS
    }
  } catch {
    // Non-fatal if read-only test dir; DB checkpoint still persisted and verifier checks external anchor honestly
  }
}

// =========================================================================
// SCHEMA CAPABILITY DETECTION (SAFE FOR PRE-2026.12.007 BACKUP SNAPSHOTS)
// =========================================================================

async function hasAuditChainColumns(dbOrTx: AuditDbExecutor): Promise<boolean> {
  try {
    if (dbOrTx.dialect === 'mssql') {
      const row = await dbOrTx.queryOne<{ present: number }>(
        `SELECT CASE WHEN COL_LENGTH(N'dbo.audit_logs', N'chain_seq') IS NOT NULL THEN 1 ELSE 0 END AS present`
      );
      return Number(row?.present || 0) === 1;
    }
    const cols = await dbOrTx.queryAll<{ name: string }>(`PRAGMA table_info(audit_logs)`);
    return cols.some((c) => c.name === 'chain_seq') && cols.some((c) => c.name === 'event_hash');
  } catch {
    return false;
  }
}

async function hasCheckpointsTable(dbOrTx: AuditDbExecutor): Promise<boolean> {
  try {
    if (dbOrTx.dialect === 'mssql') {
      const row = await dbOrTx.queryOne<{ present: number }>(
        `SELECT CASE WHEN OBJECT_ID(N'[dbo].[audit_ledger_checkpoints]', N'U') IS NOT NULL THEN 1 ELSE 0 END AS present`
      );
      return Number(row?.present || 0) === 1;
    }
    const row = await dbOrTx.queryOne<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'audit_ledger_checkpoints'`
    );
    return Boolean(row);
  } catch {
    return false;
  }
}

// =========================================================================
// CONCURRENCY-SAFE SERIALIZED APPEND
// =========================================================================

let appendMutexTail: Promise<unknown> = Promise.resolve();

function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = appendMutexTail.then(fn, fn);
  appendMutexTail = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function isDatabaseProvider(executor: AuditDbExecutor): executor is IDatabaseProvider {
  return typeof (executor as IDatabaseProvider).withTransaction === 'function';
}

function isCriticalCheckpointEvent(eventType: string): boolean {
  const upper = String(eventType || '').toUpperCase();
  return CRITICAL_CHECKPOINT_EVENT_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

async function insertAnchoredAuditRowInTx(
  tx: ITransactionContext,
  input: AuditLogAppendInput
): Promise<AuditLogAppendResult> {
  const occurredAt = input.occurredAt || new Date().toISOString();
  const companyId =
    input.companyId !== undefined && input.companyId !== null && Number.isFinite(Number(input.companyId))
      ? Number(input.companyId)
      : null;
  const siteId =
    input.siteId !== undefined && input.siteId !== null && Number.isFinite(Number(input.siteId))
      ? Number(input.siteId)
      : null;
  const actorUserId =
    input.actorUserId !== undefined && input.actorUserId !== null && Number.isFinite(Number(input.actorUserId))
      ? Number(input.actorUserId)
      : null;
  const targetType = String(input.targetType || 'SYSTEM').trim().toUpperCase();
  const targetId = Number.isFinite(Number(input.targetId)) ? Number(input.targetId) : 0;
  const eventType = String(input.eventType || 'EVENT').trim().toUpperCase();
  const beforeJson = canonicalizeAuditJson(input.beforeJson !== undefined ? input.beforeJson : input.before);
  const afterJson = canonicalizeAuditJson(input.afterJson !== undefined ? input.afterJson : input.after);
  const reason = input.reason !== undefined && input.reason !== null ? String(input.reason) : null;
  const correlationId =
    input.correlationId !== undefined && input.correlationId !== null
      ? String(input.correlationId)
      : null;

  const chainSupported = await hasAuditChainColumns(tx);
  if (!chainSupported) {
    // Graceful compatibility only if operating on an unmigrated pre-2026.12.007 snapshot
    const legacyId = await tx.executeInsert(
      `INSERT INTO audit_logs (
         company_id, target_type, target_id, event_type, actor_user_id,
         occurred_at, before_json, after_json, reason, correlation_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        companyId,
        targetType,
        targetId,
        eventType,
        actorUserId,
        occurredAt,
        beforeJson,
        afterJson,
        reason,
        correlationId,
      ]
    );
    return {
      id: Number(legacyId),
      chainSeq: 0,
      prevHash: '',
      eventHash: '',
      chainVersion: 0,
      occurredAt,
    };
  }

  // Read latest anchored chain head (using UPDLOCK/HOLDLOCK on MSSQL for cross-node serialization)
  const headQuery =
    tx.dialect === 'mssql'
      ? `SELECT TOP 1 chain_seq, event_hash
         FROM audit_logs WITH (UPDLOCK, HOLDLOCK)
         WHERE chain_seq IS NOT NULL
         ORDER BY chain_seq DESC`
      : `SELECT chain_seq, event_hash
         FROM audit_logs
         WHERE chain_seq IS NOT NULL
         ORDER BY chain_seq DESC
         LIMIT 1`;

  const head = await tx.queryOne<{ chain_seq: number; event_hash: string }>(headQuery);
  const nextSeq = head ? Number(head.chain_seq) + 1 : 1;
  const prevHash = head?.event_hash || AUDIT_GENESIS_PREV_HASH;

  const eventHash = computeCanonicalAuditEventHash({
    chainVersion: AUDIT_CHAIN_VERSION,
    chainSeq: nextSeq,
    prevHash,
    companyId,
    siteId,
    targetType,
    targetId,
    eventType,
    actorUserId,
    occurredAt,
    beforeJson,
    afterJson,
    reason,
    correlationId,
  });

  const insertedId = await tx.executeInsert(
    `INSERT INTO audit_logs (
       company_id, site_id, target_type, target_id, event_type, actor_user_id,
       occurred_at, before_json, after_json, reason, correlation_id,
       chain_seq, prev_hash, event_hash, chain_version
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      companyId,
      siteId,
      targetType,
      targetId,
      eventType,
      actorUserId,
      occurredAt,
      beforeJson,
      afterJson,
      reason,
      correlationId,
      nextSeq,
      prevHash,
      eventHash,
      AUDIT_CHAIN_VERSION,
    ]
  );

  const shouldEmitCheckpoint =
    Boolean(input.forceCheckpoint) ||
    nextSeq === 1 ||
    nextSeq % CHECKPOINT_INTERVAL_EVENTS === 0 ||
    isCriticalCheckpointEvent(eventType);

  if (shouldEmitCheckpoint) {
    try {
      await createAuditCheckpointInTx(tx, {
        actorUserId,
        options: input.checkpointOptions,
      });
    } catch {
      // Never lose the primary audit record if external checkpoint disk is transiently unavailable;
      // verifyAuditLedger will honestly report missing/unverified checkpoint state.
    }
  }

  return {
    id: Number(insertedId),
    chainSeq: nextSeq,
    prevHash,
    eventHash,
    chainVersion: AUDIT_CHAIN_VERSION,
    occurredAt,
  };
}

/**
 * Concurrency-safe centralized audit append.
 * Accepts either an `IDatabaseProvider` (executes inside serialized transaction)
 * or an active `ITransactionContext` (executes atomically inside caller's transaction).
 */
export async function appendAuditLog(
  dbOrTx: AuditDbExecutor,
  input: AuditLogAppendInput
): Promise<AuditLogAppendResult> {
  if (isDatabaseProvider(dbOrTx)) {
    return runSerialized(async () => {
      let attempt = 0;
      while (true) {
        try {
          return await dbOrTx.withTransaction(async (tx) => insertAnchoredAuditRowInTx(tx, input));
        } catch (err: any) {
          attempt++;
          const msg = String(err?.message || '');
          const isRetryableSeqConflict =
            attempt < 5 &&
            (msg.includes('ux_audit_logs_chain_seq') ||
              msg.includes('UNIQUE constraint failed: audit_logs.chain_seq') ||
              msg.includes('SQLITE_BUSY'));
          if (!isRetryableSeqConflict) throw err;
          await new Promise((r) => setTimeout(r, 10 * attempt));
        }
      }
    });
  }

  return insertAnchoredAuditRowInTx(dbOrTx, input);
}

// =========================================================================
// TRUSTED CHECKPOINT CREATION (DB + INDEPENDENT EXTERNAL ANCHOR)
// =========================================================================

async function createAuditCheckpointInTx(
  tx: ITransactionContext,
  params?: {
    actorUserId?: number | null;
    options?: AuditCheckpointOptions;
  }
): Promise<AuditCheckpointRecord | null> {
  if (!(await hasAuditChainColumns(tx)) || !(await hasCheckpointsTable(tx))) {
    return null;
  }

  const headQuery =
    tx.dialect === 'mssql'
      ? `SELECT TOP 1 id, chain_seq, event_hash
         FROM audit_logs
         WHERE chain_seq IS NOT NULL AND event_hash IS NOT NULL
         ORDER BY chain_seq DESC`
      : `SELECT id, chain_seq, event_hash
         FROM audit_logs
         WHERE chain_seq IS NOT NULL AND event_hash IS NOT NULL
         ORDER BY chain_seq DESC
         LIMIT 1`;

  const head = await tx.queryOne<{ id: number; chain_seq: number; event_hash: string }>(headQuery);
  if (!head) {
    return null;
  }

  const counts = await tx.queryOne<{ anchored_count: number; legacy_count: number }>(
    `SELECT
       SUM(CASE WHEN chain_seq IS NOT NULL AND chain_version IS NOT NULL THEN 1 ELSE 0 END) AS anchored_count,
       SUM(CASE WHEN chain_seq IS NULL OR chain_version IS NULL THEN 1 ELSE 0 END) AS legacy_count
     FROM audit_logs`
  );

  const lastCpQuery =
    tx.dialect === 'mssql'
      ? `SELECT TOP 1 checkpoint_seq, last_chain_seq, last_event_hash
         FROM audit_ledger_checkpoints
         ORDER BY checkpoint_seq DESC`
      : `SELECT checkpoint_seq, last_chain_seq, last_event_hash
         FROM audit_ledger_checkpoints
         ORDER BY checkpoint_seq DESC
         LIMIT 1`;

  const lastCp = await tx.queryOne<{
    checkpoint_seq: number;
    last_chain_seq: number;
    last_event_hash: string;
  }>(lastCpQuery);

  // Avoid creating duplicate consecutive checkpoints for the exact same head hash
  if (
    lastCp &&
    Number(lastCp.last_chain_seq) === Number(head.chain_seq) &&
    lastCp.last_event_hash === head.event_hash
  ) {
    const existingRow = await tx.queryOne<any>(
      `SELECT * FROM audit_ledger_checkpoints WHERE checkpoint_seq = ?`,
      [lastCp.checkpoint_seq]
    );
    if (existingRow) {
      const mapped: AuditCheckpointRecord = {
        id: Number(existingRow.id),
        checkpointSeq: Number(existingRow.checkpoint_seq),
        lastAuditId: Number(existingRow.last_audit_id),
        lastChainSeq: Number(existingRow.last_chain_seq),
        lastEventHash: existingRow.last_event_hash,
        anchoredEventCount: Number(existingRow.anchored_event_count),
        legacyUnanchoredCount: Number(existingRow.legacy_unanchored_count),
        hmacSignature: existingRow.hmac_signature,
        keyFingerprint: existingRow.key_fingerprint,
        keySource: existingRow.key_source,
        createdAt: existingRow.created_at,
        actorUserId: existingRow.actor_user_id ? Number(existingRow.actor_user_id) : null,
      };
      if (!params?.options?.skipExternalAnchor) {
        const instanceId = await resolveLedgerInstanceId(tx, params?.options);
        writeExternalCheckpointAnchor(resolveExternalAnchorPath(params?.options), instanceId, mapped);
      }
      return mapped;
    }
  }

  const nextCheckpointSeq = lastCp ? Number(lastCp.checkpoint_seq) + 1 : 1;
  const createdAt = new Date().toISOString();
  const actorUserId = params?.actorUserId ?? null;
  const anchoredEventCount = Number(counts?.anchored_count || 0);
  const legacyUnanchoredCount = Number(counts?.legacy_count || 0);

  const keyInfo = resolveCheckpointHmacKey(params?.options);
  const hmacSignature = computeCheckpointHmac(keyInfo.keyBytes, {
    checkpointSeq: nextCheckpointSeq,
    lastAuditId: Number(head.id),
    lastChainSeq: Number(head.chain_seq),
    lastEventHash: head.event_hash,
    anchoredEventCount,
    legacyUnanchoredCount,
    createdAt,
    actorUserId,
  });

  const cpId = await tx.executeInsert(
    `INSERT INTO audit_ledger_checkpoints (
       checkpoint_seq, last_audit_id, last_chain_seq, last_event_hash,
       anchored_event_count, legacy_unanchored_count,
       hmac_signature, key_fingerprint, key_source, created_at, actor_user_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      nextCheckpointSeq,
      Number(head.id),
      Number(head.chain_seq),
      head.event_hash,
      anchoredEventCount,
      legacyUnanchoredCount,
      hmacSignature,
      keyInfo.keyFingerprint,
      keyInfo.keySource,
      createdAt,
      actorUserId,
    ]
  );

  const record: AuditCheckpointRecord = {
    id: Number(cpId),
    checkpointSeq: nextCheckpointSeq,
    lastAuditId: Number(head.id),
    lastChainSeq: Number(head.chain_seq),
    lastEventHash: head.event_hash,
    anchoredEventCount,
    legacyUnanchoredCount,
    hmacSignature,
    keyFingerprint: keyInfo.keyFingerprint,
    keySource: keyInfo.keySource,
    createdAt,
    actorUserId,
  };

  if (!params?.options?.skipExternalAnchor) {
    const instanceId = await resolveLedgerInstanceId(tx, params?.options);
    writeExternalCheckpointAnchor(resolveExternalAnchorPath(params?.options), instanceId, record);
  }

  return record;
}

export async function createAuditCheckpoint(
  db: IDatabaseProvider,
  params?: {
    actorUserId?: number | null;
    options?: AuditCheckpointOptions;
  }
): Promise<AuditCheckpointRecord | null> {
  return runSerialized(async () =>
    db.withTransaction(async (tx) => createAuditCheckpointInTx(tx, params))
  );
}

// =========================================================================
// REAL CRYPTOGRAPHIC AUDIT LEDGER VERIFICATION (NEVER UNCONDITIONAL)
// =========================================================================

export async function verifyAuditLedger(
  db: IDatabaseProvider,
  options?: AuditCheckpointOptions
): Promise<AuditLedgerVerificationResult> {
  const verifiedAt = new Date().toISOString();
  const anomalies: AuditLedgerAnomaly[] = [];

  const chainSupported = await hasAuditChainColumns(db);
  const checkpointsSupported = await hasCheckpointsTable(db);

  if (!chainSupported) {
    const countRow = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM audit_logs');
    const totalEntries = Number(countRow?.cnt || 0);
    return {
      verified: false,
      status: 'UNANCHORED_ONLY',
      tamperDetected: false,
      totalEntries,
      totalEntriesVerified: 0,
      anchoredCount: 0,
      legacyUnanchoredCount: totalEntries,
      legacyHistoryUnanchored: totalEntries > 0,
      rogueUnanchoredCount: 0,
      checkpointCount: 0,
      checkpointVerified: false,
      externalAnchorChecked: false,
      externalAnchorMatched: null,
      ledgerRootHash: null,
      latestChainSeq: null,
      latestCheckpoint: null,
      algorithm: 'SHA-256 Canonical Hash Chain + HMAC-SHA256 Checkpoints (v1)',
      verifiedAt,
      anomalies: [],
      message:
        'Audit ledger schema has not been upgraded to migration 2026.12.007; existing records are legacy unanchored history and cannot be cryptographically certified.',
    };
  }

  const allRows = await db.queryAll<any>(
    `SELECT id, company_id, site_id, target_type, target_id, event_type, actor_user_id,
            occurred_at, before_json, after_json, reason, correlation_id,
            chain_seq, prev_hash, event_hash, chain_version
     FROM audit_logs
     ORDER BY id ASC`
  );

  // Separate pre-activation legacy history from newly protected events
  let firstAnchoredId: number | null = null;
  for (const row of allRows) {
    if (row.chain_version !== null && row.chain_version !== undefined) {
      firstAnchoredId = Number(row.id);
      break;
    }
  }

  const legacyUnanchoredRows: any[] = [];
  const rogueUnanchoredRows: any[] = [];
  const anchoredRows: any[] = [];

  for (const row of allRows) {
    const hasChain =
      row.chain_version !== null &&
      row.chain_version !== undefined &&
      row.chain_seq !== null &&
      row.chain_seq !== undefined &&
      typeof row.event_hash === 'string' &&
      row.event_hash.length === 64;

    if (!hasChain) {
      if (firstAnchoredId !== null && Number(row.id) > firstAnchoredId) {
        rogueUnanchoredRows.push(row);
        anomalies.push({
          code: 'ROGUE_UNANCHORED_POST_ACTIVATION',
          auditId: Number(row.id),
          message: `Unanchored audit row #${row.id} (${row.event_type}) was inserted after hash-chain activation (audit ID #${firstAnchoredId}), indicating a direct bypass or hash stripping.`,
        });
      } else {
        legacyUnanchoredRows.push(row);
      }
    } else {
      anchoredRows.push(row);
    }
  }

  // Sort anchored rows by chain_seq ascending and verify continuity + canonical hashes
  anchoredRows.sort((a, b) => Number(a.chain_seq) - Number(b.chain_seq));
  const hashByChainSeq = new Map<number, { auditId: number; eventHash: string }>();

  let expectedSeq = 1;
  let expectedPrevHash = AUDIT_GENESIS_PREV_HASH;
  let verifiedAnchoredCount = 0;

  for (const row of anchoredRows) {
    const rowSeq = Number(row.chain_seq);
    const rowId = Number(row.id);
    let rowValid = true;

    if (rowSeq !== expectedSeq) {
      rowValid = false;
      anomalies.push({
        code: 'CHAIN_SEQ_GAP',
        auditId: rowId,
        chainSeq: rowSeq,
        message: `Expected chain_seq ${expectedSeq} at audit row #${rowId}, but found ${rowSeq} (missing or deleted ledger entries).`,
      });
      expectedSeq = rowSeq;
    }

    if (row.prev_hash !== expectedPrevHash) {
      rowValid = false;
      anomalies.push({
        code: 'PREV_HASH_MISMATCH',
        auditId: rowId,
        chainSeq: rowSeq,
        message: `Chain link broken at chain_seq ${rowSeq} (audit #${rowId}): stored prev_hash does not match prior event_hash.`,
      });
    }

    const recomputed = computeCanonicalAuditEventHash({
      chainVersion: Number(row.chain_version),
      chainSeq: rowSeq,
      prevHash: String(row.prev_hash || ''),
      companyId: row.company_id !== null && row.company_id !== undefined ? Number(row.company_id) : null,
      siteId: row.site_id !== null && row.site_id !== undefined ? Number(row.site_id) : null,
      targetType: String(row.target_type),
      targetId: Number(row.target_id),
      eventType: String(row.event_type),
      actorUserId:
        row.actor_user_id !== null && row.actor_user_id !== undefined ? Number(row.actor_user_id) : null,
      occurredAt: String(row.occurred_at),
      beforeJson: row.before_json ?? null,
      afterJson: row.after_json ?? null,
      reason: row.reason ?? null,
      correlationId: row.correlation_id ?? null,
    });

    if (!timingSafeHexEqual(recomputed, String(row.event_hash || ''))) {
      rowValid = false;
      anomalies.push({
        code: 'EVENT_HASH_MISMATCH',
        auditId: rowId,
        chainSeq: rowSeq,
        message: `Stored event_hash mismatch at chain_seq ${rowSeq} (audit #${rowId}): record fields were modified after append.`,
      });
    }

    if (rowValid) {
      verifiedAnchoredCount++;
    }

    hashByChainSeq.set(rowSeq, { auditId: rowId, eventHash: String(row.event_hash || '') });
    expectedPrevHash = String(row.event_hash || '');
    expectedSeq = rowSeq + 1;
  }

  // Verify DB trusted checkpoints (HMAC signature + DB correspondence)
  const dbCheckpoints = checkpointsSupported
    ? await db.queryAll<any>(`SELECT * FROM audit_ledger_checkpoints ORDER BY checkpoint_seq ASC`)
    : [];

  let checkpointVerified = false;
  let latestValidCheckpoint: AuditLedgerVerificationResult['latestCheckpoint'] = null;
  const keyInfo = resolveCheckpointHmacKey(options);

  if (dbCheckpoints.length > 0) {
    let allDbCheckpointsValid = true;
    for (const cp of dbCheckpoints) {
      const cpSeq = Number(cp.checkpoint_seq);
      const expectedSig = computeCheckpointHmac(keyInfo.keyBytes, {
        checkpointSeq: cpSeq,
        lastAuditId: Number(cp.last_audit_id),
        lastChainSeq: Number(cp.last_chain_seq),
        lastEventHash: String(cp.last_event_hash),
        anchoredEventCount: Number(cp.anchored_event_count),
        legacyUnanchoredCount: Number(cp.legacy_unanchored_count),
        createdAt: String(cp.created_at),
        actorUserId:
          cp.actor_user_id !== null && cp.actor_user_id !== undefined ? Number(cp.actor_user_id) : null,
      });

      if (!timingSafeHexEqual(expectedSig, String(cp.hmac_signature || ''))) {
        allDbCheckpointsValid = false;
        const storedFp = String(cp.key_fingerprint || '').trim();
        const keyMismatch = storedFp.length > 0 && storedFp !== keyInfo.keyFingerprint;
        anomalies.push({
          code: 'CHECKPOINT_SIGNATURE_INVALID',
          checkpointSeq: cpSeq,
          chainSeq: Number(cp.last_chain_seq),
          message: keyMismatch
            ? `Trusted checkpoint #${cpSeq} was signed with key fingerprint ${storedFp}, which differs from active host key ${keyInfo.keyFingerprint} (forged checkpoint or cross-host DR restore without source Vault/audit HMAC key).`
            : `Trusted checkpoint #${cpSeq} failed HMAC-SHA256 signature verification (forged or modified checkpoint, or wrong signing key).`,
        });
        continue;
      }

      const anchoredAtCp = hashByChainSeq.get(Number(cp.last_chain_seq));
      if (!anchoredAtCp) {
        allDbCheckpointsValid = false;
        anomalies.push({
          code: 'CHECKPOINT_HEAD_MISSING',
          checkpointSeq: cpSeq,
          chainSeq: Number(cp.last_chain_seq),
          message: `Trusted checkpoint #${cpSeq} references chain_seq ${cp.last_chain_seq}, which no longer exists in audit_logs (truncation or rollback detected).`,
        });
        continue;
      }

      if (
        anchoredAtCp.auditId !== Number(cp.last_audit_id) ||
        !timingSafeHexEqual(anchoredAtCp.eventHash, String(cp.last_event_hash))
      ) {
        allDbCheckpointsValid = false;
        anomalies.push({
          code: 'CHECKPOINT_HASH_MISMATCH',
          checkpointSeq: cpSeq,
          chainSeq: Number(cp.last_chain_seq),
          message: `Trusted checkpoint #${cpSeq} hash does not match audit_logs at chain_seq ${cp.last_chain_seq} (ledger rewrite detected).`,
        });
        continue;
      }

      latestValidCheckpoint = {
        checkpointSeq: cpSeq,
        lastAuditId: Number(cp.last_audit_id),
        lastChainSeq: Number(cp.last_chain_seq),
        lastEventHash: String(cp.last_event_hash),
        keyFingerprint: String(cp.key_fingerprint),
        keySource: String(cp.key_source),
        createdAt: String(cp.created_at),
      };
    }

    checkpointVerified = allDbCheckpointsValid && latestValidCheckpoint !== null;
  } else if (anchoredRows.length > 0) {
    anomalies.push({
      code: 'NO_TRUSTED_CHECKPOINT',
      message: `Found ${anchoredRows.length} chained audit event(s) with zero signed trusted checkpoints.`,
    });
  }

  // Verify independently persisted external anchor file (detects full DB table wipe + fake chain rebuild)
  let externalAnchorChecked = false;
  let externalAnchorMatched: boolean | null = null;
  if (!options?.skipExternalAnchor) {
    const anchorPath = resolveExternalAnchorPath(options);
    if (fs.existsSync(anchorPath)) {
      const fileData = readExternalCheckpointAnchors(anchorPath);
      const instanceId = await resolveLedgerInstanceId(db, options);
      const extList = fileData.ledgers[instanceId];
      if (Array.isArray(extList) && extList.length > 0) {
        externalAnchorChecked = true;
        const latestExt = extList[extList.length - 1];
        const expectedExtSig = computeCheckpointHmac(keyInfo.keyBytes, {
          checkpointSeq: latestExt.checkpointSeq,
          lastAuditId: latestExt.lastAuditId,
          lastChainSeq: latestExt.lastChainSeq,
          lastEventHash: latestExt.lastEventHash,
          anchoredEventCount: latestExt.anchoredEventCount,
          legacyUnanchoredCount: latestExt.legacyUnanchoredCount,
          createdAt: latestExt.createdAt,
          actorUserId: latestExt.actorUserId ?? null,
        });
        if (!timingSafeHexEqual(expectedExtSig, latestExt.hmacSignature)) {
          externalAnchorMatched = false;
          checkpointVerified = false;
          anomalies.push({
            code: 'EXTERNAL_ANCHOR_SIGNATURE_INVALID',
            checkpointSeq: latestExt.checkpointSeq,
            message: `External trusted checkpoint anchor #${latestExt.checkpointSeq} failed HMAC-SHA256 verification.`,
          });
        } else {
          const matchingRow = hashByChainSeq.get(latestExt.lastChainSeq);
          const headSeq = anchoredRows.length > 0 ? Number(anchoredRows[anchoredRows.length - 1].chain_seq) : 0;
          if (
            !matchingRow ||
            matchingRow.auditId !== latestExt.lastAuditId ||
            !timingSafeHexEqual(matchingRow.eventHash, latestExt.lastEventHash) ||
            headSeq < latestExt.lastChainSeq
          ) {
            externalAnchorMatched = false;
            checkpointVerified = false;
            anomalies.push({
              code: 'EXTERNAL_ANCHOR_ROLLBACK_OR_TRUNCATION',
              checkpointSeq: latestExt.checkpointSeq,
              chainSeq: latestExt.lastChainSeq,
              message: `Database audit ledger does not match externally persisted trusted checkpoint #${latestExt.checkpointSeq} (expected chain_seq >= ${latestExt.lastChainSeq} with matching hash). Possible database rollback, truncation, or full-table rewrite.`,
            });
          } else {
            externalAnchorMatched = true;
          }
        }
      }
    }
  }

  const headRow = anchoredRows.length > 0 ? anchoredRows[anchoredRows.length - 1] : null;
  const ledgerRootHash = headRow ? String(headRow.event_hash) : null;
  const latestChainSeq = headRow ? Number(headRow.chain_seq) : null;

  const tamperAnomalies = anomalies.filter((a) => a.code !== 'NO_TRUSTED_CHECKPOINT');
  const tamperDetected = tamperAnomalies.length > 0;
  const legacyUnanchoredCount = legacyUnanchoredRows.length;
  const legacyHistoryUnanchored = legacyUnanchoredCount > 0;

  let status: AuditLedgerVerificationStatus;
  let verified: boolean;
  let message: string;

  if (tamperDetected) {
    status = 'TAMPERED';
    verified = false;
    message = `Audit ledger integrity failure: detected ${tamperAnomalies.length} cryptographic or checkpoint anomaly(ies).`;
  } else if (anchoredRows.length === 0) {
    status = 'UNANCHORED_ONLY';
    verified = false;
    message =
      legacyUnanchoredCount > 0
        ? `Ledger contains ${legacyUnanchoredCount} legacy unanchored historical record(s) and 0 hash-chained events. Historical records are preserved as-is and are NOT certified as tamper-evident.`
        : 'Audit ledger is currently empty (0 anchored events).';
  } else if (!checkpointVerified) {
    status = 'UNCHECKPOINTED';
    verified = false;
    message = `Verified ${verifiedAnchoredCount} chained event(s), but no valid independently signed trusted checkpoint exists yet.`;
  } else if (legacyHistoryUnanchored) {
    status = 'VERIFIED_WITH_LEGACY_HISTORY';
    verified = true;
    message = `All ${verifiedAnchoredCount} protected hash-chained audit record(s) and trusted HMAC checkpoints verified cleanly. ${legacyUnanchoredCount} pre-existing legacy historical record(s) remain unanchored and are explicitly excluded from cryptographic certification.`;
  } else {
    status = 'VERIFIED';
    verified = true;
    message = `All ${verifiedAnchoredCount} protected hash-chained audit record(s) and independently signed trusted checkpoints verified cleanly with 0 anomalies.`;
  }

  return {
    verified,
    status,
    tamperDetected,
    totalEntries: allRows.length,
    totalEntriesVerified: verifiedAnchoredCount,
    anchoredCount: anchoredRows.length,
    legacyUnanchoredCount,
    legacyHistoryUnanchored,
    rogueUnanchoredCount: rogueUnanchoredRows.length,
    checkpointCount: dbCheckpoints.length,
    checkpointVerified,
    externalAnchorChecked,
    externalAnchorMatched,
    ledgerRootHash,
    latestChainSeq,
    latestCheckpoint: latestValidCheckpoint,
    algorithm: 'SHA-256 Canonical Hash Chain + HMAC-SHA256 Checkpoints (v1)',
    verifiedAt,
    anomalies,
    message,
  };
}
