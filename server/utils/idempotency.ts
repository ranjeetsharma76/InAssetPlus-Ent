import crypto from 'node:crypto';
import { Request, Response } from 'express';
import { getActiveDb } from '../database/providerRegistry.ts';

const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const inFlightKeys = new Map<
  string,
  { requestHash: string; promise: Promise<IdempotencyOutcome> }
>();

export interface IdempotencyOutcome {
  status: number;
  body: unknown;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`)
    .join(',')}}`;
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function readRawIdempotencyKey(req: Request): string | null {
  const headerVal = req.header('Idempotency-Key') || req.header('idempotency-key');
  if (!headerVal) return null;
  const trimmed = String(headerVal).trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 128);
}

/**
 * Wraps a mutation handler with optional durable `Idempotency-Key` replay protection.
 * - Requests without `Idempotency-Key` execute normally (zero breaking change).
 * - Requests replaying the same key + payload within 24h return the stored 2xx JSON response
 *   with `X-Idempotent-Replay: true` without re-running the mutation.
 * - Requests reusing a key with a different JSON body return HTTP 409 Conflict.
 */
export async function withIdempotency(
  req: Request,
  res: Response,
  scope: string,
  userId: number,
  handler: () => Promise<IdempotencyOutcome>,
  ttlMs = DEFAULT_IDEMPOTENCY_TTL_MS
): Promise<Response> {
  const rawKey = readRawIdempotencyKey(req);
  if (!rawKey) {
    const result = await handler();
    return res.status(result.status).json(result.body);
  }

  const db = getActiveDb();
  const keyHash = sha256Hex(rawKey);
  const requestHash = sha256Hex(canonicalStringify(req.body ?? {}));
  const nowMs = Date.now();
  const inFlightId = `${scope}::${userId}::${keyHash}`;

  const lookupCached = async (): Promise<Response | null> => {
    const existing = await db.queryOne<{
      request_hash: string;
      status_code: number;
      response_json: string;
      expires_at: number;
    }>(
      `SELECT request_hash, status_code, response_json, expires_at
       FROM idempotency_keys
       WHERE scope = ? AND key_hash = ? AND user_id = ?`,
      [scope, keyHash, userId]
    );
    if (!existing) return null;
    if (Number(existing.expires_at) <= nowMs) {
      await db.execute(
        `DELETE FROM idempotency_keys WHERE scope = ? AND key_hash = ? AND user_id = ?`,
        [scope, keyHash, userId]
      );
      return null;
    }
    if (existing.request_hash !== requestHash) {
      return res.status(409).json({
        error: 'Conflict: Idempotency-Key was already used with a different request payload.',
      });
    }
    res.setHeader('X-Idempotent-Replay', 'true');
    const parsedBody = JSON.parse(existing.response_json);
    return res.status(Number(existing.status_code)).json(parsedBody);
  };

  const cachedResponse = await lookupCached();
  if (cachedResponse) return cachedResponse;

  // Deduplicate simultaneous in-flight requests carrying the same key in this process
  const pending = inFlightKeys.get(inFlightId);
  if (pending) {
    if (pending.requestHash !== requestHash) {
      return res.status(409).json({
        error: 'Conflict: Idempotency-Key was already used with a different request payload.',
      });
    }
    const sharedOutcome = await pending.promise;
    res.setHeader('X-Idempotent-Replay', 'true');
    return res.status(sharedOutcome.status).json(sharedOutcome.body);
  }

  const runPromise = handler();
  inFlightKeys.set(inFlightId, { requestHash, promise: runPromise });

  try {
    const outcome = await runPromise;
    if (outcome.status >= 200 && outcome.status < 300) {
      const expiresAt = nowMs + ttlMs;
      const nowIso = new Date(nowMs).toISOString();
      const serialized = JSON.stringify(outcome.body ?? {});
      try {
        await db.execute(
          `INSERT INTO idempotency_keys (
             scope, key_hash, user_id, request_hash, status_code, response_json, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [scope, keyHash, userId, requestHash, outcome.status, serialized, nowIso, expiresAt]
        );
      } catch {
        // Race with another process inserting the same key: verify cached outcome
        const raced = await lookupCached();
        if (raced) return raced;
      }
      // Best-effort cleanup of stale entries
      await db
        .execute(`DELETE FROM idempotency_keys WHERE expires_at <= ?`, [nowMs])
        .catch(() => {});
    }
    return res.status(outcome.status).json(outcome.body);
  } finally {
    inFlightKeys.delete(inFlightId);
  }
}
