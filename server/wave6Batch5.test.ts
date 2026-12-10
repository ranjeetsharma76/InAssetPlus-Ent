/**
 * AssetPlus Enterprise Edition — Wave 6 Batch 5 Focused Isolated Verification Suite
 *
 * Strictly isolated temporary SQLite fixture (never touches data/inasset.db or Inteva demo data).
 * - Check 1: Migration 2026.12.005 + historical checksum preservation + SQL Server parity;
 *   SSRF URL validation (loopback, RFC1918, cloud metadata, non-HTTP schemes, embedded creds);
 *   AES-256-GCM secret encryption & API masking + HMAC-SHA256 signing & verification;
 *   event-driven notification rules (severity gating, role/email routing, throttle deduplication,
 *   idempotency deduplication), in-app notification inbox read/read-all, and cross-tenant isolation.
 * - Check 2: Transactional outbox dispatcher with exponential backoff retries -> DEAD_LETTERED (DLQ)
 *   -> endpoint circuit breaker OPEN -> circuit reset & audited DLQ replay -> DELIVERED + immutable
 *   delivery attempt logs; unified lease-locked scheduled automation jobs (idempotent seeding,
 *   maintenance-barrier skip, lease-lock contention skip, live execution of OUTBOX_DELIVERY_DRAIN &
 *   WARRANTY_CONTRACT_EXPIRY_DIGEST & PM_WORK_ORDER_GENERATION & SAM_RECLAMATION_SCAN);
 *   reliability health rollup; and deny-by-default RBAC registration across all Wave 6I routes.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteDatabaseProvider } from './database/sqliteProvider.ts';
import {
  MSSQL_MIGRATIONS,
  SQLITE_MIGRATIONS,
  runPendingMigrations,
  verifyAppliedMigrationChecksums,
} from './database/versionedMigrations.ts';
import { matchRouteAuthorizationRule } from './rbac/routeAuthorizationRegistry.ts';
import {
  OutboundHttpTransport,
  createIntegrationEndpoint,
  createNotificationRule,
  dispatchOutboxEventById,
  ensureDefaultAutomationJobsForCompany,
  getAutomationReliabilityHealth,
  listAutomationJobRuns,
  listAutomationJobs,
  listDeliveryAttempts,
  listIntegrationEndpoints,
  listNotificationRules,
  listOutboxEvents,
  listUserNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  processOutboxQueue,
  publishEnterpriseEvent,
  replayOutboxEvent,
  resetEndpointCircuitBreaker,
  runAutomationJob,
  validateSafeOutboundUrl,
  verifyWebhookSignature,
} from './services/automationIntegrationService.ts';

async function createIsolatedFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-w6b5-'));
  const dbPath = path.join(tmpDir, 'fixture.db');
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('PRAGMA foreign_keys = ON;');
  const db = new SqliteDatabaseProvider(rawDb, dbPath, true);

  const migResult = await runPendingMigrations(db, { appliedBy: 'wave6-b5-test' });
  const now = new Date().toISOString();

  await db.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
  );

  const companyA = Number(
    await db.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('W6B5-A', 'Wave6 Batch5 Alpha', 'Wave6 Batch5 Alpha Ltd', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );
  const companyB = Number(
    await db.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('W6B5-B', 'Wave6 Batch5 Beta', 'Wave6 Batch5 Beta Ltd', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );
  const siteA = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'BLR-A', 'Bengaluru Plant A', 'IND', 1, ?, ?)`,
      [companyA, now, now]
    )
  );
  const catId = Number(
    await db.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
       VALUES ('IT-SRV', 'Enterprise Servers', 1, ?, ?)`,
      [now, now]
    )
  );
  const adminUserA = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, email, password_hash, role_code, company_id, is_active, created_at, updated_at)
       VALUES ('admin_a', 'Alpha Admin', 'admin_a@example.com', 'hash_a', 'Administrator', ?, 1, ?, ?)`,
      [companyA, now, now]
    )
  );
  const managerUserA = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, email, password_hash, role_code, company_id, is_active, created_at, updated_at)
       VALUES ('mgr_a', 'Alpha Manager', 'mgr_a@example.com', 'hash_m', 'AssetManager', ?, 1, ?, ?)`,
      [companyA, now, now]
    )
  );
  const adminUserB = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, email, password_hash, role_code, company_id, is_active, created_at, updated_at)
       VALUES ('admin_b', 'Beta Admin', 'admin_b@example.com', 'hash_b', 'Administrator', ?, 1, ?, ?)`,
      [companyB, now, now]
    )
  );

  return {
    db,
    tmpDir,
    migResult,
    companyA,
    companyB,
    siteA,
    catId,
    adminUserA,
    managerUserA,
    adminUserB,
  };
}

async function cleanupFixture(db: SqliteDatabaseProvider, tmpDir: string) {
  await db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

test('Check 1 — Wave 6I: Migration 2026.12.005, SSRF Guards, Encrypted HMAC Secrets, Notification Rules, Throttling & Tenant Isolation', async () => {
  const fx = await createIsolatedFixture();
  try {
    // 1. Verify Migration 2026.12.005 + MSSQL parity + all historical checksums intact
    assert.ok(
      fx.migResult.applied.includes('2026.12.005'),
      'Migration 2026.12.005 must be applied'
    );
    assert.equal(SQLITE_MIGRATIONS.length, MSSQL_MIGRATIONS.length, 'SQLite and MSSQL migration counts must match');
    assert.ok(
      MSSQL_MIGRATIONS.some((m) => m.version === '2026.12.005'),
      'MSSQL parity migration 2026.12.005 must exist'
    );
    const checksumRes = await verifyAppliedMigrationChecksums(fx.db);
    assert.equal(checksumRes.valid, true, 'All historical + Wave 6 migration checksums must remain valid');
    const rerun = await runPendingMigrations(fx.db, { appliedBy: 'wave6-b5-rerun' });
    assert.equal(rerun.applied.length, 0, 'Idempotent migration re-run must apply 0 new migrations');

    // 2. SSRF URL Validation — block loopback, private RFC1918, cloud metadata, non-HTTP schemes, embedded credentials
    const blockedUrls = [
      'http://127.0.0.1:8080/hook',
      'http://localhost:3000/api/internal',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.1.50/erp',
      'http://172.16.5.20/erp',
      'http://192.168.1.10/erp',
      'http://[::1]:8080/hook',
      'http://metadata.google.internal/computeMetadata/v1/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@erp.example.com/hook',
    ];
    for (const bad of blockedUrls) {
      assert.throws(
        () => validateSafeOutboundUrl(bad),
        /Blocked|Unsupported|Embedded credentials|not a valid/i,
        `Unsafe URL must be blocked: ${bad}`
      );
    }

    // Valid public HTTPS URL succeeds
    const validParsed = validateSafeOutboundUrl('https://erp-gateway.example.com/webhooks/assetplus');
    assert.equal(validParsed.hostname, 'erp-gateway.example.com');

    // 3. Create Integration Endpoint with secret -> verify secret is encrypted at rest and masked in API output
    const rawSecret = 'whsec_test_super_secret_9876';
    const ep = await createIntegrationEndpoint(fx.db, {
      companyId: fx.companyA,
      code: 'SAP_S4_LEDGER',
      name: 'SAP S/4HANA Asset Ledger Hook',
      connectorType: 'SAP_ERP',
      targetUrl: 'https://erp-gateway.example.com/webhooks/assetplus',
      authMode: 'HMAC_SHA256',
      secretValue: rawSecret,
      eventTypes: ['ASSET_CAPITALIZED', 'REPORT_SCHEDULE_COMPLETED'],
      maxRetries: 2,
      actorUserId: fx.adminUserA,
    });
    assert.equal(ep.has_secret, true);
    assert.equal(ep.secret_masked, '••••••••9876');
    assert.equal((ep as any).encrypted_secret_json, undefined, 'Encrypted envelope must never leak in sanitized output');

    // Verify raw SQL never stores plaintext secret
    const rawRow = await fx.db.queryOne<any>(
      `SELECT encrypted_secret_json FROM integration_endpoints WHERE id = ?`,
      [ep.id]
    );
    assert.ok(rawRow.encrypted_secret_json && !String(rawRow.encrypted_secret_json).includes(rawSecret));

    // Cross-tenant isolation: Company B cannot see Company A's endpoint or bind rules to it
    const epListB = await listIntegrationEndpoints(fx.db, fx.companyB);
    assert.equal(epListB.length, 0);
    await assert.rejects(
      () =>
        createNotificationRule(fx.db, {
          companyId: fx.companyB,
          name: 'Cross-tenant hijack attempt',
          eventType: 'ASSET_CAPITALIZED',
          channelType: 'ERP_SYNC',
          webhookEndpointId: ep.id,
          actorUserId: fx.adminUserB,
        }),
      /does not belong to this company/i
    );

    // 4. Create Notification Rules (IN_APP with 60m throttle + EMAIL_DIGEST + ERP_SYNC)
    await createNotificationRule(fx.db, {
      companyId: fx.companyA,
      name: 'Capitalization In-App Alert',
      eventType: 'ASSET_CAPITALIZED',
      severityMin: 'INFO',
      channelType: 'IN_APP',
      recipientRoles: ['Administrator', 'AssetManager'],
      throttleMinutes: 60,
      actorUserId: fx.adminUserA,
    });
    await createNotificationRule(fx.db, {
      companyId: fx.companyA,
      name: 'Critical Finance Email Digest',
      eventType: 'ASSET_CAPITALIZED',
      severityMin: 'WARNING', // Should NOT trigger for INFO event!
      channelType: 'EMAIL_DIGEST',
      recipientEmails: ['cfo@example.com'],
      actorUserId: fx.adminUserA,
    });
    assert.equal((await listNotificationRules(fx.db, fx.companyA)).length, 2);

    // 5. Publish INFO ASSET_CAPITALIZED event -> triggers IN_APP (2 users) + direct SAP endpoint outbox (1), skips WARNING email rule
    const pub1 = await publishEnterpriseEvent(fx.db, {
      companyId: fx.companyA,
      eventType: 'ASSET_CAPITALIZED',
      severity: 'INFO',
      title: 'Asset AST-2026-0001 Capitalized',
      message: 'Precision Server capitalized for INR 105,000.50 via GRN-2026-00001.',
      entityType: 'ASSET',
      entityId: 101,
      idempotencyBaseKey: 'CAP-EVENT-101',
      actorUserId: fx.adminUserA,
      payload: { asset_number: 'AST-2026-0001', amount: '105000.50' },
    });
    assert.equal(pub1.in_app_created, 2, 'Both Administrator and AssetManager in Company A must receive in-app notification');
    assert.equal(pub1.outbox_queued, 1, 'Directly subscribed SAP endpoint must receive 1 outbox event; WARNING email rule must be gated out');

    // Re-publishing same event within throttle window & same idempotency key -> throttled + deduplicated!
    const pub2 = await publishEnterpriseEvent(fx.db, {
      companyId: fx.companyA,
      eventType: 'ASSET_CAPITALIZED',
      severity: 'INFO',
      title: 'Asset AST-2026-0001 Capitalized',
      message: 'Duplicate trigger',
      entityType: 'ASSET',
      entityId: 101,
      idempotencyBaseKey: 'CAP-EVENT-101',
      actorUserId: fx.adminUserA,
    });
    assert.equal(pub2.in_app_created, 0);
    assert.equal(pub2.throttled, 1, 'In-app rule within 60-minute throttle window must suppress duplicate');
    assert.equal(pub2.deduplicated, 1, 'Outbox idempotency key must prevent duplicate ERP queue entry');

    // 6. Verify HMAC-SHA256 signature on dispatched outbound request
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = '';
    const okTransport: OutboundHttpTransport = async (req) => {
      capturedHeaders = req.headers;
      capturedBody = req.body;
      return { ok: true, status: 200, bodyText: '{"ack":true}' };
    };
    const outboxEvents = await listOutboxEvents(fx.db, fx.companyA);
    assert.equal(outboxEvents.length, 1);
    const dispatched = await dispatchOutboxEventById(fx.db, fx.companyA, outboxEvents[0].id, okTransport);
    assert.equal(dispatched.status, 'DELIVERED');
    assert.ok(capturedHeaders['X-AssetPlus-Signature-256'], 'HMAC signature header must be attached');
    assert.equal(
      verifyWebhookSignature(
        rawSecret,
        capturedHeaders['X-AssetPlus-Timestamp'],
        capturedBody,
        capturedHeaders['X-AssetPlus-Signature-256']
      ),
      true,
      'Receiver must be able to verify HMAC-SHA256 signature using shared secret'
    );

    // 7. In-app notification inbox & read/read-all
    const inboxAdmin = await listUserNotifications(fx.db, fx.companyA, fx.adminUserA);
    assert.equal(inboxAdmin.unread_count, 1);
    await markNotificationRead(fx.db, fx.companyA, fx.adminUserA, inboxAdmin.items[0].id);
    assert.equal((await listUserNotifications(fx.db, fx.companyA, fx.adminUserA)).unread_count, 0);

    await markAllNotificationsRead(fx.db, fx.companyA, fx.managerUserA);
    assert.equal((await listUserNotifications(fx.db, fx.companyA, fx.managerUserA)).unread_count, 0);
    // Company B user received zero Company A notifications
    assert.equal((await listUserNotifications(fx.db, fx.companyB, fx.adminUserB)).items.length, 0);
  } finally {
    await cleanupFixture(fx.db, fx.tmpDir);
  }
});

test('Check 2 — Wave 6I: Outbox Retries, Circuit Breaker, DLQ Replay, Lease-Locked Automation Jobs, Maintenance Barrier & RBAC', async () => {
  const fx = await createIsolatedFixture();
  try {
    const now = new Date().toISOString();

    // 1. Create failing ERP endpoint (maxRetries = 2 => 3 total attempts -> DEAD_LETTERED & Circuit OPEN)
    const ep = await createIntegrationEndpoint(fx.db, {
      companyId: fx.companyA,
      code: 'ORACLE_ERP_HOOK',
      name: 'Oracle Fusion ERP Sync',
      connectorType: 'ORACLE_ERP',
      targetUrl: 'https://oracle-erp.example.com/api/v1/assets/events',
      authMode: 'HMAC_SHA256',
      secretValue: 'oracle_secret_key_12345',
      eventTypes: ['WARRANTY_EXPIRING', 'INTEGRATION_TEST_EVENT'],
      maxRetries: 2,
      actorUserId: fx.adminUserA,
    });

    const pub = await publishEnterpriseEvent(fx.db, {
      companyId: fx.companyA,
      eventType: 'INTEGRATION_TEST_EVENT',
      severity: 'INFO',
      title: 'Circuit Breaker & DLQ Test Event',
      message: 'Testing exponential backoff retries and circuit breaker trip.',
      explicitEndpointId: ep.id,
      actorUserId: fx.adminUserA,
    });
    assert.ok(pub.outbox_id);

    const failingTransport: OutboundHttpTransport = async () => ({
      ok: false,
      status: 503,
      bodyText: 'ERP Gateway Unavailable',
    });

    // Attempt 1 -> RETRY_SCHEDULED (failures=1)
    const a1 = await dispatchOutboxEventById(fx.db, fx.companyA, pub.outbox_id!, failingTransport);
    assert.equal(a1.status, 'RETRY_SCHEDULED');
    assert.equal(Number(a1.attempt_count), 1);

    // Attempt 2 -> RETRY_SCHEDULED (failures=2)
    const a2 = await dispatchOutboxEventById(fx.db, fx.companyA, pub.outbox_id!, failingTransport);
    assert.equal(a2.status, 'RETRY_SCHEDULED');
    assert.equal(Number(a2.attempt_count), 2);

    // Attempt 3 (exceeds max_retries=2) -> DEAD_LETTERED & trips circuit breaker OPEN (3 consecutive failures)!
    const a3 = await dispatchOutboxEventById(fx.db, fx.companyA, pub.outbox_id!, failingTransport);
    assert.equal(a3.status, 'DEAD_LETTERED');
    assert.equal(Number(a3.attempt_count), 3);

    const epsAfterTrip = await listIntegrationEndpoints(fx.db, fx.companyA);
    assert.equal(epsAfterTrip[0].circuit_state, 'OPEN', '3 consecutive failures must trip circuit breaker OPEN');

    // Enqueue a second event while circuit is OPEN -> deferred with CIRCUIT_OPEN attempt without hitting downstream
    let transportCalledWhileOpen = false;
    const pubWhileOpen = await publishEnterpriseEvent(fx.db, {
      companyId: fx.companyA,
      eventType: 'INTEGRATION_TEST_EVENT',
      severity: 'INFO',
      title: 'Blocked by open circuit',
      message: 'Should be deferred without HTTP call',
      explicitEndpointId: ep.id,
      actorUserId: fx.adminUserA,
    });
    const openAttempt = await dispatchOutboxEventById(fx.db, fx.companyA, pubWhileOpen.outbox_id!, async () => {
      transportCalledWhileOpen = true;
      return { ok: true, status: 200, bodyText: 'ok' };
    });
    assert.equal(transportCalledWhileOpen, false, 'Open circuit breaker must prevent outbound HTTP calls');
    assert.equal(openAttempt.status, 'RETRY_SCHEDULED');

    // Reset circuit breaker -> replay DLQ event with healthy transport -> DELIVERED!
    const resetEp = await resetEndpointCircuitBreaker(fx.db, fx.companyA, ep.id, fx.adminUserA);
    assert.equal(resetEp.circuit_state, 'CLOSED');

    const healthyTransport: OutboundHttpTransport = async () => ({
      ok: true,
      status: 202,
      bodyText: 'Accepted',
    });
    const replayed = await replayOutboxEvent(fx.db, {
      companyId: fx.companyA,
      outboxEventId: pub.outbox_id!,
      dispatchNow: true,
      transport: healthyTransport,
    });
    assert.equal(replayed.status, 'DELIVERED');
    assert.equal(Number(replayed.replayed_from_dlq_count), 1);

    const attempts = await listDeliveryAttempts(fx.db, fx.companyA, pub.outbox_id!);
    assert.equal(attempts.length, 4, '3 failed attempts + 1 successful replay attempt must be logged immutably');

    // 2. Unified Scheduled Automation Jobs: seeding, maintenance barrier skip, lease-lock contention, and real execution
    await ensureDefaultAutomationJobsForCompany(fx.db, fx.companyA, fx.adminUserA);
    const jobs = await listAutomationJobs(fx.db, fx.companyA);
    assert.equal(jobs.length, 6, 'All 6 standard enterprise automation schedules must be seeded idempotently');

    const digestJob = jobs.find((j) => j.job_type === 'WARRANTY_CONTRACT_EXPIRY_DIGEST')!;
    const outboxJob = jobs.find((j) => j.job_type === 'OUTBOX_DELIVERY_DRAIN')!;
    const pmJob = jobs.find((j) => j.job_type === 'PM_WORK_ORDER_GENERATION')!;
    const samJob = jobs.find((j) => j.job_type === 'SAM_RECLAMATION_SCAN')!;

    // Seed an asset with warranty expiring in 15 days so digest job detects & publishes WARRANTY_EXPIRING
    const expDate = new Date(Date.now() + 15 * 86_400_000).toISOString().slice(0, 10);
    await fx.db.execute(
      `INSERT INTO assets (
        company_id, site_id, category_id, asset_number, name, asset_domain, status,
        acquisition_date, acquisition_cost, currency_code, warranty_end_date,
        created_by_user_id, updated_by_user_id, created_at, updated_at
      ) VALUES (?, ?, ?, 'AST-EXP-001', 'Expiring Edge Switch', 'ITAM', 'IN_USE', '2024-01-01', '75000.00', 'INR', ?, ?, ?, ?, ?)`,
      [fx.companyA, fx.siteA, fx.catId, expDate, fx.adminUserA, fx.adminUserA, now, now]
    );

    // Maintenance barrier active -> SKIPPED_MAINTENANCE
    const maintRun = await runAutomationJob(fx.db, {
      companyId: fx.companyA,
      scheduleId: digestJob.id,
      triggerType: 'SCHEDULED',
      simulateMaintenanceBarrier: true,
    });
    assert.equal(maintRun.status, 'SKIPPED_MAINTENANCE');

    // Lease-lock contention -> SKIPPED_LOCKED
    const futureLock = new Date(Date.now() + 300_000).toISOString();
    await fx.db.execute(
      `UPDATE automation_job_schedules SET locked_by = 'other-worker', lock_expires_at = ? WHERE id = ?`,
      [futureLock, digestJob.id]
    );
    const lockedRun = await runAutomationJob(fx.db, {
      companyId: fx.companyA,
      scheduleId: digestJob.id,
      triggerType: 'SCHEDULED',
    });
    assert.equal(lockedRun.status, 'SKIPPED_LOCKED');

    // Clear lock and execute digest job + outbox drain + PM job + SAM job cleanly
    await fx.db.execute(
      `UPDATE automation_job_schedules SET locked_by = NULL, lock_expires_at = NULL WHERE id = ?`,
      [digestJob.id]
    );
    const digestRun = await runAutomationJob(fx.db, {
      companyId: fx.companyA,
      scheduleId: digestJob.id,
      triggerType: 'MANUAL',
      triggeredByUserId: fx.adminUserA,
    });
    assert.equal(digestRun.status, 'COMPLETED');
    assert.equal(Number(digestRun.items_processed), 1);

    // Outbox drain job delivers queued WARRANTY_EXPIRING event via healthy transport
    const drainRun = await runAutomationJob(fx.db, {
      companyId: fx.companyA,
      scheduleId: outboxJob.id,
      triggerType: 'MANUAL',
      triggeredByUserId: fx.adminUserA,
      transport: healthyTransport,
    });
    assert.equal(drainRun.status, 'COMPLETED');
    assert.ok(Number(drainRun.items_processed) >= 1);

    // Verify PM & SAM automation jobs execute end-to-end without error
    const pmRun = await runAutomationJob(fx.db, {
      companyId: fx.companyA,
      scheduleId: pmJob.id,
      triggerType: 'MANUAL',
      triggeredByUserId: fx.adminUserA,
    });
    assert.equal(pmRun.status, 'COMPLETED');

    const samRun = await runAutomationJob(fx.db, {
      companyId: fx.companyA,
      scheduleId: samJob.id,
      triggerType: 'MANUAL',
      triggeredByUserId: fx.adminUserA,
    });
    assert.equal(samRun.status, 'COMPLETED');

    // Also drain any remaining delayed retry via ignoreScheduleTime
    const sweep = await processOutboxQueue(fx.db, {
      companyId: fx.companyA,
      ignoreScheduleTime: true,
      transport: healthyTransport,
    });
    assert.ok(sweep.delivered >= 1);

    const runsHistory = await listAutomationJobRuns(fx.db, fx.companyA, 20);
    assert.ok(runsHistory.length >= 6);

    const health = await getAutomationReliabilityHealth(fx.db, fx.companyA);
    assert.equal(health.overall_status, 'HEALTHY');
    assert.equal(health.open_circuits, 0);
    assert.equal(health.outbox.DEAD_LETTERED, 0);
    assert.ok(health.outbox.DELIVERED >= 2);

    // 3. Verify deny-by-default RBAC registration across all 22 Wave 6I routes
    const wave6iRoutes: Array<[string, string]> = [
      ['GET', '/automation/health'],
      ['GET', '/automation/notifications'],
      ['POST', '/automation/notifications/read-all'],
      ['POST', '/automation/notifications/1/read'],
      ['GET', '/automation/notification-rules'],
      ['POST', '/automation/notification-rules'],
      ['PUT', '/automation/notification-rules/1'],
      ['DELETE', '/automation/notification-rules/1'],
      ['GET', '/automation/endpoints'],
      ['POST', '/automation/endpoints'],
      ['PUT', '/automation/endpoints/1'],
      ['DELETE', '/automation/endpoints/1'],
      ['POST', '/automation/endpoints/1/test'],
      ['POST', '/automation/endpoints/1/reset-circuit'],
      ['GET', '/automation/outbox'],
      ['GET', '/automation/outbox/1/attempts'],
      ['POST', '/automation/outbox/dispatch'],
      ['POST', '/automation/outbox/1/replay'],
      ['POST', '/automation/events/publish'],
      ['GET', '/automation/jobs'],
      ['GET', '/automation/jobs/runs'],
      ['POST', '/automation/jobs'],
      ['PUT', '/automation/jobs/1'],
      ['POST', '/automation/jobs/1/run'],
    ];
    for (const [method, routePath] of wave6iRoutes) {
      assert.ok(
        matchRouteAuthorizationRule(method, routePath),
        `Wave 6I route ${method} ${routePath} must be registered in RBAC registry`
      );
    }
  } finally {
    await cleanupFixture(fx.db, fx.tmpDir);
  }
});
