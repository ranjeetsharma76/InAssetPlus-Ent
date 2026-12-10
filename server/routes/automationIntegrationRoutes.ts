/**
 * AssetPlus Enterprise Edition — Wave 6I API Routes
 * Notifications, Webhook/ERP Integrations, Transactional Outbox / DLQ & Scheduled Automation
 */

import { Express, Request, Response } from 'express';
import { getActiveDb } from '../database/providerRegistry.ts';
import {
  AuthenticatedUser,
  handleRouteError,
  resolveTenantCompanyId,
} from '../authHelpers.ts';
import {
  ENTERPRISE_EVENT_TYPES,
  createIntegrationEndpoint,
  createNotificationRule,
  createOrUpdateAutomationJob,
  deleteIntegrationEndpoint,
  deleteNotificationRule,
  dispatchOutboxEventById,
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
  updateIntegrationEndpoint,
  updateNotificationRule,
} from '../services/automationIntegrationService.ts';

function parseRequiredCompanyId(user: AuthenticatedUser, rawCompanyId: any): number {
  const companyId = resolveTenantCompanyId(user, rawCompanyId, true);
  if (!companyId) {
    throw Object.assign(new Error('An operating company context is required.'), { status: 400 });
  }
  return companyId;
}

export function registerAutomationIntegrationRoutes(app: Express) {
  // =========================================================================
  // 1. AUTOMATION RELIABILITY HEALTH & CATALOG
  // =========================================================================
  app.get('/api/automation/health', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.query.company_id);
      const health = await getAutomationReliabilityHealth(db, companyId);
      res.json({
        ...health,
        supported_event_types: ENTERPRISE_EVENT_TYPES,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load automation reliability health');
    }
  });

  // =========================================================================
  // 2. NOTIFICATION RULES
  // =========================================================================
  app.get('/api/automation/notification-rules', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.query.company_id);
      const rules = await listNotificationRules(db, companyId);
      res.json({ rules, supported_event_types: ENTERPRISE_EVENT_TYPES });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load notification rules');
    }
  });

  app.post('/api/automation/notification-rules', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.body?.company_id ?? req.query.company_id);
      const rule = await createNotificationRule(db, {
        companyId,
        name: req.body?.name,
        eventType: req.body?.event_type,
        severityMin: req.body?.severity_min,
        channelType: req.body?.channel_type,
        recipientRoles: req.body?.recipient_roles,
        recipientEmails: req.body?.recipient_emails,
        webhookEndpointId: req.body?.webhook_endpoint_id,
        throttleMinutes: req.body?.throttle_minutes,
        isEnabled: req.body?.is_enabled,
        actorUserId: user.id,
      });
      res.status(201).json({ rule });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create notification rule');
    }
  });

  app.put('/api/automation/notification-rules/:id', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.body?.company_id ?? req.query.company_id);
      const ruleId = Number(req.params.id);
      if (!Number.isInteger(ruleId) || ruleId <= 0) {
        return res.status(400).json({ error: 'Invalid notification rule ID' });
      }
      const rule = await updateNotificationRule(db, {
        companyId,
        ruleId,
        name: req.body?.name,
        severityMin: req.body?.severity_min,
        recipientRoles: req.body?.recipient_roles,
        recipientEmails: req.body?.recipient_emails,
        throttleMinutes: req.body?.throttle_minutes,
        isEnabled: req.body?.is_enabled,
      });
      res.json({ rule });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update notification rule');
    }
  });

  app.delete('/api/automation/notification-rules/:id', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.query.company_id);
      const ruleId = Number(req.params.id);
      if (!Number.isInteger(ruleId) || ruleId <= 0) {
        return res.status(400).json({ error: 'Invalid notification rule ID' });
      }
      const result = await deleteNotificationRule(db, companyId, ruleId);
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete notification rule');
    }
  });

  // =========================================================================
  // 3. IN-APP NOTIFICATION INBOX (CURRENT USER)
  // =========================================================================
  app.get('/api/automation/notifications', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.query.company_id);
      const unreadOnly = req.query.unread_only === 'true';
      const limit = Math.min(200, Math.max(5, Number(req.query.limit) || 50));
      const inbox = await listUserNotifications(db, companyId, user.id, unreadOnly, limit);
      res.json(inbox);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load user notifications');
    }
  });

  app.post('/api/automation/notifications/read-all', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.body?.company_id ?? req.query.company_id);
      const result = await markAllNotificationsRead(db, companyId, user.id);
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to mark all notifications read');
    }
  });

  app.post('/api/automation/notifications/:id/read', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.body?.company_id ?? req.query.company_id);
      const notificationId = Number(req.params.id);
      if (!Number.isInteger(notificationId) || notificationId <= 0) {
        return res.status(400).json({ error: 'Invalid notification ID' });
      }
      const result = await markNotificationRead(db, companyId, user.id, notificationId);
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to mark notification read');
    }
  });

  // =========================================================================
  // 4. WEBHOOK & ERP INTEGRATION CONNECTORS
  // =========================================================================
  app.get('/api/automation/endpoints', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.query.company_id);
      const endpoints = await listIntegrationEndpoints(db, companyId);
      res.json({ endpoints });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load integration endpoints');
    }
  });

  app.post('/api/automation/endpoints', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.body?.company_id ?? req.query.company_id);
      const endpoint = await createIntegrationEndpoint(db, {
        companyId,
        code: req.body?.code,
        name: req.body?.name,
        connectorType: req.body?.connector_type,
        targetUrl: req.body?.target_url,
        httpMethod: req.body?.http_method,
        eventTypes: req.body?.event_types,
        authMode: req.body?.auth_mode,
        authHeaderName: req.body?.auth_header_name,
        secretValue: req.body?.secret_value,
        secretVaultRef: req.body?.secret_vault_ref,
        customHeaders: req.body?.custom_headers,
        timeoutMs: req.body?.timeout_ms,
        maxRetries: req.body?.max_retries,
        isEnabled: req.body?.is_enabled,
        actorUserId: user.id,
      });
      res.status(201).json({ endpoint });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create integration endpoint');
    }
  });

  app.put('/api/automation/endpoints/:id', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.body?.company_id ?? req.query.company_id);
      const endpointId = Number(req.params.id);
      if (!Number.isInteger(endpointId) || endpointId <= 0) {
        return res.status(400).json({ error: 'Invalid integration endpoint ID' });
      }
      const endpoint = await updateIntegrationEndpoint(db, {
        companyId,
        endpointId,
        name: req.body?.name,
        targetUrl: req.body?.target_url,
        httpMethod: req.body?.http_method,
        eventTypes: req.body?.event_types,
        authMode: req.body?.auth_mode,
        authHeaderName: req.body?.auth_header_name,
        secretValue: req.body?.secret_value,
        customHeaders: req.body?.custom_headers,
        timeoutMs: req.body?.timeout_ms,
        maxRetries: req.body?.max_retries,
        isEnabled: req.body?.is_enabled,
        actorUserId: user.id,
      });
      res.json({ endpoint });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update integration endpoint');
    }
  });

  app.delete('/api/automation/endpoints/:id', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.query.company_id);
      const endpointId = Number(req.params.id);
      if (!Number.isInteger(endpointId) || endpointId <= 0) {
        return res.status(400).json({ error: 'Invalid integration endpoint ID' });
      }
      const result = await deleteIntegrationEndpoint(db, companyId, endpointId);
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete integration endpoint');
    }
  });

  app.post('/api/automation/endpoints/:id/reset-circuit', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.body?.company_id ?? req.query.company_id);
      const endpointId = Number(req.params.id);
      if (!Number.isInteger(endpointId) || endpointId <= 0) {
        return res.status(400).json({ error: 'Invalid integration endpoint ID' });
      }
      const endpoint = await resetEndpointCircuitBreaker(db, companyId, endpointId, user.id);
      res.json({ endpoint });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to reset endpoint circuit breaker');
    }
  });

  app.post('/api/automation/endpoints/:id/test', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.body?.company_id ?? req.query.company_id);
      const endpointId = Number(req.params.id);
      if (!Number.isInteger(endpointId) || endpointId <= 0) {
        return res.status(400).json({ error: 'Invalid integration endpoint ID' });
      }
      const published = await publishEnterpriseEvent(db, {
        companyId,
        eventType: 'INTEGRATION_TEST_EVENT',
        severity: 'INFO',
        title: 'AssetPlus Integration Connectivity Test',
        message: `Test webhook/ERP event triggered by ${user.display_name || user.username}.`,
        entityType: 'INTEGRATION_ENDPOINT',
        entityId: endpointId,
        explicitEndpointId: endpointId,
        actorUserId: user.id,
        payload: {
          triggered_by: user.username,
          test_mode: true,
        },
      });
      const delivery =
        published.outbox_id && req.body?.dispatch_now !== false
          ? await dispatchOutboxEventById(db, companyId, published.outbox_id)
          : null;
      res.json({ published, delivery });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to dispatch test integration event');
    }
  });

  // =========================================================================
  // 5. TRANSACTIONAL OUTBOX, DELIVERY ATTEMPTS, EVENT PUBLISH & DLQ REPLAY
  // =========================================================================
  app.get('/api/automation/outbox', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.query.company_id);
      const events = await listOutboxEvents(db, companyId, {
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        eventType: typeof req.query.event_type === 'string' ? req.query.event_type : undefined,
        limit: Number(req.query.limit) || 100,
      });
      res.json({ events });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load outbox events');
    }
  });

  app.get('/api/automation/outbox/:id/attempts', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.query.company_id);
      const outboxId = Number(req.params.id);
      if (!Number.isInteger(outboxId) || outboxId <= 0) {
        return res.status(400).json({ error: 'Invalid outbox event ID' });
      }
      const attempts = await listDeliveryAttempts(db, companyId, outboxId);
      res.json({ attempts });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load delivery attempts');
    }
  });

  app.post('/api/automation/outbox/dispatch', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.body?.company_id ?? req.query.company_id);
      const result = await processOutboxQueue(db, {
        companyId,
        limit: Math.min(50, Math.max(1, Number(req.body?.limit) || 25)),
        ignoreScheduleTime: Boolean(req.body?.ignore_schedule_time),
      });
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to process outbox queue');
    }
  });

  app.post('/api/automation/outbox/:id/replay', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.body?.company_id ?? req.query.company_id);
      const outboxId = Number(req.params.id);
      if (!Number.isInteger(outboxId) || outboxId <= 0) {
        return res.status(400).json({ error: 'Invalid outbox event ID' });
      }
      const event = await replayOutboxEvent(db, {
        companyId,
        outboxEventId: outboxId,
        dispatchNow: req.body?.dispatch_now !== false,
      });
      res.json({ event });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to replay outbox event');
    }
  });

  app.post('/api/automation/events/publish', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.body?.company_id ?? req.query.company_id);
      const result = await publishEnterpriseEvent(db, {
        companyId,
        eventType: req.body?.event_type,
        severity: req.body?.severity,
        title: req.body?.title,
        message: req.body?.message,
        entityType: req.body?.entity_type,
        entityId: req.body?.entity_id ? Number(req.body.entity_id) : null,
        actionUrl: req.body?.action_url,
        payload: req.body?.payload,
        idempotencyBaseKey: req.body?.idempotency_key,
        actorUserId: user.id,
      });
      res.status(201).json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to publish enterprise event');
    }
  });

  // =========================================================================
  // 6. SCHEDULED AUTOMATION JOBS & EXECUTION HISTORY
  // =========================================================================
  app.get('/api/automation/jobs', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.query.company_id);
      const jobs = await listAutomationJobs(db, companyId);
      res.json({ jobs });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load automation job schedules');
    }
  });

  app.get('/api/automation/jobs/runs', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.query.company_id);
      const runs = await listAutomationJobRuns(db, companyId, Number(req.query.limit) || 50);
      res.json({ runs });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load automation job run history');
    }
  });

  app.post('/api/automation/jobs', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.body?.company_id ?? req.query.company_id);
      const job = await createOrUpdateAutomationJob(db, {
        companyId,
        jobKey: req.body?.job_key,
        name: req.body?.name,
        jobType: req.body?.job_type,
        intervalMinutes: req.body?.interval_minutes,
        isEnabled: req.body?.is_enabled,
        actorUserId: user.id,
      });
      res.status(201).json({ job });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create automation job schedule');
    }
  });

  app.put('/api/automation/jobs/:id', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.body?.company_id ?? req.query.company_id);
      const jobId = Number(req.params.id);
      if (!Number.isInteger(jobId) || jobId <= 0) {
        return res.status(400).json({ error: 'Invalid automation job ID' });
      }
      const job = await createOrUpdateAutomationJob(db, {
        companyId,
        jobId,
        name: req.body?.name,
        intervalMinutes: req.body?.interval_minutes,
        isEnabled: req.body?.is_enabled,
        actorUserId: user.id,
      });
      res.json({ job });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update automation job schedule');
    }
  });

  app.post('/api/automation/jobs/:id/run', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const companyId = parseRequiredCompanyId(user, req.body?.company_id ?? req.query.company_id);
      const jobId = Number(req.params.id);
      if (!Number.isInteger(jobId) || jobId <= 0) {
        return res.status(400).json({ error: 'Invalid automation job ID' });
      }
      const run = await runAutomationJob(db, {
        companyId,
        scheduleId: jobId,
        triggerType: 'MANUAL',
        triggeredByUserId: user.id,
      });
      res.json({ run });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to execute automation job');
    }
  });
}
