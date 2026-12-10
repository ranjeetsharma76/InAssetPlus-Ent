/**
 * AssetPlus Enterprise Edition — Wave 6E EAM & Maintenance Management Service
 *
 * Provider-independent (SQLite + Microsoft SQL Server) service implementing:
 *  - Preventive Maintenance (PM) Schedule Plans (TIME_BASED, METER_BASED, COMBINED)
 *    with idempotent due-WO generation & duplicate open-WO suppression.
 *  - Monotonic Meter Reading Validation, explicit Rollover handling, and automatic
 *    meter-threshold PM work order triggering.
 *  - Controlled Work-Order State Machine, Checklist Tasks, Downtime & Failure Tracking,
 *    and exact-BigInt labor + spare-parts total maintenance cost rollups.
 *  - Atomic Spare-Parts Issue, Return & Restock with durable `eam_spare_part_movements`
 *    ledger and strict same-company tenant isolation.
 *  - Equipment Reliability KPIs (MTBF, MTTR, PM Compliance %, Downtime, Low-Stock Queue).
 *  - RMA Asset-Status Synchronization & Batch Manufacturer Recall Campaigns.
 */

import crypto from 'crypto';
import { HttpError } from '../authHelpers.ts';
import { buildUpsertSql } from '../database/dialectSql.ts';
import { IDatabaseProvider, ITransactionContext } from '../database/types.ts';
import { recordMasterAudit } from './enterpriseMasterDataService.ts';
import { paiseToFixed, paiseToNumber, toPaise } from './itamEnterpriseService.ts';

export type WoStatus =
  | 'OPEN'
  | 'DISPATCHED'
  | 'IN_PROGRESS'
  | 'ON_HOLD'
  | 'COMPLETED'
  | 'CLOSED';

const VALID_WO_TRANSITIONS: Record<WoStatus, WoStatus[]> = {
  OPEN: ['OPEN', 'DISPATCHED', 'IN_PROGRESS', 'ON_HOLD', 'COMPLETED', 'CLOSED'],
  DISPATCHED: ['DISPATCHED', 'IN_PROGRESS', 'ON_HOLD', 'COMPLETED', 'CLOSED'],
  IN_PROGRESS: ['IN_PROGRESS', 'ON_HOLD', 'COMPLETED', 'CLOSED'],
  ON_HOLD: ['ON_HOLD', 'DISPATCHED', 'IN_PROGRESS', 'CLOSED'],
  COMPLETED: ['COMPLETED', 'CLOSED'],
  CLOSED: ['CLOSED'],
};

const VALID_PM_WO_TYPES = new Set(['PREVENTIVE', 'CALIBRATION', 'SAFETY_INSPECTION']);
const VALID_TRIGGER_TYPES = new Set(['TIME_BASED', 'METER_BASED', 'COMBINED']);
const VALID_PRIORITIES = new Set(['EMERGENCY', 'HIGH', 'MEDIUM', 'LOW']);

function addDaysIso(baseDateStr: string, days: number): string {
  const d = new Date(`${baseDateStr.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) {
    const fallback = new Date();
    fallback.setUTCDate(fallback.getUTCDate() + days);
    return fallback.toISOString().slice(0, 10);
  }
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function nextSequenceCode(
  tx: ITransactionContext,
  companyId: number,
  seqName: string,
  prefix: string
): Promise<string> {
  const now = new Date().toISOString();
  const row = await tx.queryOne<{ last_value: number }>(
    `SELECT last_value FROM asset_number_sequences WHERE company_id = ? AND sequence_name = ?`,
    [companyId, seqName]
  );
  const nextVal = (Number(row?.last_value) || 0) + 1;
  const upsert = buildUpsertSql(tx.dialect, {
    table: 'asset_number_sequences',
    columns: ['company_id', 'sequence_name', 'last_value', 'updated_at'],
    conflictColumns: ['company_id', 'sequence_name'],
  });
  await tx.execute(
    upsert.sql,
    upsert.buildParams({
      company_id: companyId,
      sequence_name: seqName,
      last_value: nextVal,
      updated_at: now,
    })
  );
  return `${prefix}-${String(nextVal).padStart(4, '0')}`;
}

export async function createPmSchedule(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    assetId: number;
    title: string;
    woType?: string;
    triggerType?: string;
    frequencyDays?: number | null;
    nextDueDate?: string | null;
    meterInterval?: number | null;
    nextDueMeter?: number | null;
    leadTimeDays?: number;
    estimatedHours?: number;
    priority?: string;
    checklist?: string[];
    actorUserId: number;
  }
) {
  const { companyId, assetId, actorUserId } = params;
  const title = String(params.title || '').trim();
  if (!title) throw new HttpError(400, 'PM schedule title is required.');

  const woType = String(params.woType || 'PREVENTIVE').toUpperCase();
  const triggerType = String(params.triggerType || 'TIME_BASED').toUpperCase();
  const priority = String(params.priority || 'MEDIUM').toUpperCase();
  if (!VALID_PM_WO_TYPES.has(woType)) throw new HttpError(400, `Invalid PM work order type "${woType}".`);
  if (!VALID_TRIGGER_TYPES.has(triggerType)) throw new HttpError(400, `Invalid trigger_type "${triggerType}".`);
  if (!VALID_PRIORITIES.has(priority)) throw new HttpError(400, `Invalid priority "${priority}".`);

  const frequencyDays =
    params.frequencyDays !== undefined && params.frequencyDays !== null && String(params.frequencyDays) !== ''
      ? Math.floor(Number(params.frequencyDays))
      : null;
  const meterInterval =
    params.meterInterval !== undefined && params.meterInterval !== null && String(params.meterInterval) !== ''
      ? Number(params.meterInterval)
      : null;

  if ((triggerType === 'TIME_BASED' || triggerType === 'COMBINED') && (!frequencyDays || frequencyDays < 1)) {
    throw new HttpError(400, 'frequency_days (>= 1) is required for TIME_BASED or COMBINED PM schedules.');
  }
  if ((triggerType === 'METER_BASED' || triggerType === 'COMBINED') && (!meterInterval || meterInterval <= 0)) {
    throw new HttpError(400, 'meter_interval (> 0) is required for METER_BASED or COMBINED PM schedules.');
  }

  return db.withTransaction(async (tx) => {
    const asset = await tx.queryOne<{ id: number; asset_number: string; name: string; asset_domain?: string }>(
      `SELECT id, asset_number, name, asset_domain FROM assets WHERE id = ? AND company_id = ?`,
      [assetId, companyId]
    );
    if (!asset) {
      throw new HttpError(404, 'Equipment asset not found in this company.');
    }
    if (String(asset.asset_domain || 'ITAM').toUpperCase() !== 'EAM') {
      throw new HttpError(400, 'PM schedules can only be created for EAM industrial/facility assets.');
    }

    const profile = await tx.queryOne<{ current_meter_reading: number }>(
      `SELECT current_meter_reading FROM eam_asset_profiles WHERE asset_id = ?`,
      [assetId]
    );
    const currentMeter = Number(profile?.current_meter_reading || 0);
    const todayIso = new Date().toISOString().slice(0, 10);

    const nextDueDate =
      triggerType === 'TIME_BASED' || triggerType === 'COMBINED'
        ? params.nextDueDate
          ? String(params.nextDueDate).slice(0, 10)
          : addDaysIso(todayIso, frequencyDays!)
        : null;

    const nextDueMeter =
      triggerType === 'METER_BASED' || triggerType === 'COMBINED'
        ? params.nextDueMeter !== undefined && params.nextDueMeter !== null
          ? Number(params.nextDueMeter)
          : currentMeter + meterInterval!
        : null;

    const leadTimeDays = Math.max(0, Math.floor(Number(params.leadTimeDays ?? 7)));
    const estimatedHours = Math.max(0.25, Number(params.estimatedHours ?? 2));
    const checklistClean = Array.isArray(params.checklist)
      ? params.checklist.map((s) => String(s || '').trim()).filter(Boolean)
      : [];

    const now = new Date().toISOString();
    const scheduleCode = await nextSequenceCode(tx, companyId, 'EAM_PM_SCHEDULE', 'PMS-2026');

    const id = Number(
      await tx.executeInsert(
        `INSERT INTO eam_pm_schedules
         (company_id, schedule_code, asset_id, title, wo_type, trigger_type, frequency_days, next_due_date, meter_interval, last_triggered_meter, next_due_meter, lead_time_days, estimated_hours, priority, checklist_json, is_active, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [
          companyId,
          scheduleCode,
          assetId,
          title,
          woType,
          triggerType,
          frequencyDays,
          nextDueDate,
          meterInterval,
          currentMeter,
          nextDueMeter,
          leadTimeDays,
          estimatedHours,
          priority,
          checklistClean.length > 0 ? JSON.stringify(checklistClean) : null,
          actorUserId,
          now,
          now,
        ]
      )
    );

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'EAM_PM_SCHEDULE',
      targetId: id,
      eventType: 'PM_SCHEDULE_CREATED',
      actorUserId,
      reason: `${scheduleCode}: ${title} (${triggerType})`,
      after: { schedule_code: scheduleCode, asset_id: assetId, trigger_type: triggerType, next_due_date: nextDueDate, next_due_meter: nextDueMeter },
    });

    return tx.queryOne(`SELECT * FROM eam_pm_schedules WHERE id = ?`, [id]);
  });
}

export async function listPmSchedules(db: IDatabaseProvider, companyId: number) {
  return db.queryAll(
    `SELECT ps.*, a.asset_number, a.name as asset_name, ep.current_meter_reading, ep.meter_unit,
            (SELECT COUNT(*) FROM eam_work_orders wo WHERE wo.pm_schedule_id = ps.id AND wo.status NOT IN ('COMPLETED','CLOSED')) as open_wo_count
     FROM eam_pm_schedules ps
     JOIN assets a ON a.id = ps.asset_id
     LEFT JOIN eam_asset_profiles ep ON ep.asset_id = ps.asset_id
     WHERE ps.company_id = ?
     ORDER BY ps.is_active DESC, ps.next_due_date ASC, ps.id DESC`,
    [companyId]
  );
}

async function generateWorkOrderForScheduleTx(
  tx: ITransactionContext,
  schedule: any,
  scheduledDate: string,
  triggerReason: string,
  actorUserId: number
): Promise<{ created: boolean; work_order_id?: number; wo_number?: string; skipped_reason?: string }> {
  // Duplicate open-WO suppression
  const existingOpen = await tx.queryOne<{ id: number; wo_number: string }>(
    `SELECT id, wo_number FROM eam_work_orders
     WHERE pm_schedule_id = ? AND status NOT IN ('COMPLETED','CLOSED')`,
    [schedule.id]
  );
  if (existingOpen) {
    return {
      created: false,
      work_order_id: Number(existingOpen.id),
      wo_number: existingOpen.wo_number,
      skipped_reason: `Active work order ${existingOpen.wo_number} already open for schedule ${schedule.schedule_code}`,
    };
  }

  const now = new Date().toISOString();
  const woNumber = await nextSequenceCode(tx, Number(schedule.company_id), 'EAM_WORK_ORDER', 'WO-2026');

  const woId = Number(
    await tx.executeInsert(
      `INSERT INTO eam_work_orders
       (company_id, wo_number, asset_id, pm_schedule_id, wo_type, priority, status, scheduled_date, estimated_hours, actual_hours, labor_cost, parts_cost, total_cost, downtime_hours, summary, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, 0, 0, 0, 0, 0, ?, ?, ?, ?)`,
      [
        Number(schedule.company_id),
        woNumber,
        Number(schedule.asset_id),
        Number(schedule.id),
        schedule.wo_type,
        schedule.priority,
        scheduledDate,
        Number(schedule.estimated_hours || 2),
        `[${schedule.schedule_code}] ${schedule.title} (${triggerReason})`,
        actorUserId,
        now,
        now,
      ]
    )
  );

  // Seed checklist tasks from schedule template
  let checklistItems: string[] = [];
  if (schedule.checklist_json) {
    try {
      const parsed = JSON.parse(schedule.checklist_json);
      if (Array.isArray(parsed)) {
        checklistItems = parsed.map((s) => String(s || '').trim()).filter(Boolean);
      }
    } catch {
      checklistItems = [];
    }
  }
  for (let i = 0; i < checklistItems.length; i++) {
    await tx.execute(
      `INSERT INTO eam_work_order_tasks (work_order_id, sequence_no, task_title, is_completed)
       VALUES (?, ?, ?, 0)`,
      [woId, i + 1, checklistItems[i]]
    );
  }

  await tx.execute(
    `UPDATE eam_pm_schedules SET last_generated_wo_id = ?, updated_at = ? WHERE id = ?`,
    [woId, now, schedule.id]
  );

  await recordMasterAudit(tx, {
    companyId: Number(schedule.company_id),
    targetType: 'EAM_WORK_ORDER',
    targetId: woId,
    eventType: 'PM_WORK_ORDER_GENERATED',
    actorUserId,
    reason: `${woNumber} generated from ${schedule.schedule_code} (${triggerReason})`,
    after: { wo_number: woNumber, pm_schedule_id: schedule.id, asset_id: schedule.asset_id },
  });

  return { created: true, work_order_id: woId, wo_number: woNumber };
}

export async function generateDuePmWorkOrders(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    asOfDate?: string;
    actorUserId: number;
  }
) {
  const { companyId, actorUserId } = params;
  const asOfDate = params.asOfDate
    ? String(params.asOfDate).slice(0, 10)
    : new Date().toISOString().slice(0, 10);

  return db.withTransaction(async (tx) => {
    const schedules = await tx.queryAll<any>(
      `SELECT ps.*, ep.current_meter_reading
       FROM eam_pm_schedules ps
       LEFT JOIN eam_asset_profiles ep ON ep.asset_id = ps.asset_id
       WHERE ps.company_id = ? AND ps.is_active = 1`,
      [companyId]
    );

    const generated: Array<{ schedule_id: number; schedule_code: string; work_order_id: number; wo_number: string; reason: string }> = [];
    const suppressed: Array<{ schedule_id: number; schedule_code: string; existing_wo_number: string; reason: string }> = [];

    for (const sched of schedules) {
      const leadWindowDate = addDaysIso(asOfDate, Number(sched.lead_time_days || 0));
      const timeDue =
        (sched.trigger_type === 'TIME_BASED' || sched.trigger_type === 'COMBINED') &&
        Boolean(sched.next_due_date) &&
        String(sched.next_due_date) <= leadWindowDate;

      const currentMeter = Number(sched.current_meter_reading || 0);
      const meterDue =
        (sched.trigger_type === 'METER_BASED' || sched.trigger_type === 'COMBINED') &&
        sched.next_due_meter !== null &&
        sched.next_due_meter !== undefined &&
        currentMeter >= Number(sched.next_due_meter);

      if (!timeDue && !meterDue) continue;

      const reason =
        timeDue && meterDue
          ? `Time due (${sched.next_due_date}) & meter threshold (${currentMeter} >= ${sched.next_due_meter})`
          : meterDue
            ? `Meter threshold reached (${currentMeter} >= ${sched.next_due_meter})`
            : `Scheduled due date ${sched.next_due_date}`;

      const scheduledDate = timeDue && sched.next_due_date ? String(sched.next_due_date) : asOfDate;
      const outcome = await generateWorkOrderForScheduleTx(tx, sched, scheduledDate, reason, actorUserId);

      if (outcome.created && outcome.work_order_id && outcome.wo_number) {
        generated.push({
          schedule_id: Number(sched.id),
          schedule_code: sched.schedule_code,
          work_order_id: outcome.work_order_id,
          wo_number: outcome.wo_number,
          reason,
        });
      } else if (outcome.wo_number) {
        suppressed.push({
          schedule_id: Number(sched.id),
          schedule_code: sched.schedule_code,
          existing_wo_number: outcome.wo_number,
          reason: outcome.skipped_reason || 'Open work order already exists',
        });
      }
    }

    return {
      as_of_date: asOfDate,
      evaluated_schedules: schedules.length,
      generated_count: generated.length,
      suppressed_duplicate_count: suppressed.length,
      generated_work_orders: generated,
      suppressed_duplicates: suppressed,
    };
  });
}

export async function recordMeterReadingAndEvaluateTriggers(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    assetId: number;
    readingValue: number;
    meterUnit?: string;
    isRollover?: boolean;
    notes?: string;
    actorUserId: number;
  }
) {
  const { companyId, assetId, actorUserId } = params;
  const reading = Number(params.readingValue);
  if (!Number.isFinite(reading) || reading < 0) {
    throw new HttpError(400, 'reading_value must be a non-negative finite number.');
  }
  const isRollover = Boolean(params.isRollover);
  const notes = params.notes ? String(params.notes).trim() : '';

  return db.withTransaction(async (tx) => {
    const asset = await tx.queryOne<{ id: number; company_id: number; asset_number: string }>(
      `SELECT id, company_id, asset_number FROM assets WHERE id = ? AND company_id = ?`,
      [assetId, companyId]
    );
    if (!asset) {
      throw new HttpError(404, 'Equipment asset not found in this company.');
    }

    const profile = await tx.queryOne<{ current_meter_reading: number; meter_unit: string | null }>(
      `SELECT current_meter_reading, meter_unit FROM eam_asset_profiles WHERE asset_id = ?`,
      [assetId]
    );

    const previousReading = profile ? Number(profile.current_meter_reading || 0) : 0;
    if (profile && reading < previousReading && !isRollover) {
      throw new HttpError(
        400,
        `Meter reading (${reading}) cannot be lower than previous reading (${previousReading}). Set is_rollover=true with a reason if the meter was replaced or reset.`
      );
    }
    if (isRollover && !notes) {
      throw new HttpError(400, 'A reason in notes is required when recording a meter rollover/reset.');
    }

    const deltaValue = isRollover ? reading : Math.max(0, Number((reading - previousReading).toFixed(4)));
    const meterUnit = String(params.meterUnit || profile?.meter_unit || 'hrs').trim() || 'hrs';
    const now = new Date().toISOString();

    const readingId = Number(
      await tx.executeInsert(
        `INSERT INTO eam_meter_readings
         (company_id, asset_id, reading_value, meter_unit, recorded_at, recorded_by_user_id, notes, is_rollover, previous_reading, delta_value)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          companyId,
          assetId,
          reading,
          meterUnit,
          now,
          actorUserId,
          notes || null,
          isRollover ? 1 : 0,
          previousReading,
          deltaValue,
        ]
      )
    );

    if (profile) {
      await tx.execute(
        `UPDATE eam_asset_profiles SET current_meter_reading = ?, meter_unit = ?, updated_at = ? WHERE asset_id = ?`,
        [reading, meterUnit, now, assetId]
      );
    } else {
      await tx.execute(
        `INSERT INTO eam_asset_profiles (asset_id, eam_class, criticality, meter_type, current_meter_reading, meter_unit, updated_at)
         VALUES (?, 'MACHINERY', 'MEDIUM', 'HOURS', ?, ?, ?)`,
        [assetId, reading, meterUnit, now]
      );
    }

    // Evaluate meter-based / combined PM schedules for this asset
    const meterSchedules = await tx.queryAll<any>(
      `SELECT * FROM eam_pm_schedules
       WHERE company_id = ? AND asset_id = ? AND is_active = 1
         AND trigger_type IN ('METER_BASED','COMBINED')
         AND next_due_meter IS NOT NULL`,
      [companyId, assetId]
    );

    const triggeredWorkOrders: Array<{ schedule_code: string; work_order_id: number; wo_number: string }> = [];
    const todayIso = now.slice(0, 10);

    for (const sched of meterSchedules) {
      if (reading >= Number(sched.next_due_meter)) {
        const outcome = await generateWorkOrderForScheduleTx(
          tx,
          sched,
          todayIso,
          `Meter reading ${reading} ${meterUnit} reached threshold ${sched.next_due_meter}`,
          actorUserId
        );
        if (outcome.created && outcome.work_order_id && outcome.wo_number) {
          triggeredWorkOrders.push({
            schedule_code: sched.schedule_code,
            work_order_id: outcome.work_order_id,
            wo_number: outcome.wo_number,
          });
        }
      }
    }

    return {
      id: readingId,
      asset_id: assetId,
      previous_reading: previousReading,
      reading_value: reading,
      delta_value: deltaValue,
      is_rollover: isRollover,
      meter_unit: meterUnit,
      triggered_work_orders: triggeredWorkOrders,
    };
  });
}

export async function transitionWorkOrderLifecycle(
  db: IDatabaseProvider,
  params: {
    workOrderId: number;
    companyId: number;
    status?: string;
    actualHours?: number;
    laborCost?: number;
    downtimeHours?: number;
    failureCode?: string;
    rootCause?: string;
    completionNotes?: string;
    cancelledReason?: string;
    technicianName?: string;
    actorUserId: number;
  }
) {
  const { workOrderId, companyId, actorUserId } = params;

  return db.withTransaction(async (tx) => {
    const wo = await tx.queryOne<any>(
      `SELECT * FROM eam_work_orders WHERE id = ? AND company_id = ?`,
      [workOrderId, companyId]
    );
    if (!wo) {
      throw new HttpError(404, 'Work order not found in this company.');
    }

    const currentStatus = String(wo.status || 'OPEN').toUpperCase() as WoStatus;
    const nextStatus = (params.status ? String(params.status).toUpperCase() : currentStatus) as WoStatus;

    const allowedNext = VALID_WO_TRANSITIONS[currentStatus] || [];
    if (!allowedNext.includes(nextStatus)) {
      throw new HttpError(
        409,
        `Invalid work order transition from ${currentStatus} to ${nextStatus}.`
      );
    }

    const now = new Date().toISOString();
    const dispatchedAt =
      nextStatus === 'DISPATCHED' || nextStatus === 'IN_PROGRESS'
        ? wo.dispatched_at || now
        : wo.dispatched_at;
    const completedAt =
      nextStatus === 'COMPLETED' || nextStatus === 'CLOSED'
        ? wo.completed_at || now
        : wo.completed_at;

    const nextActualHours =
      params.actualHours !== undefined ? Math.max(0, Number(params.actualHours)) : Number(wo.actual_hours || 0);
    const nextDowntimeHours =
      params.downtimeHours !== undefined ? Math.max(0, Number(params.downtimeHours)) : Number(wo.downtime_hours || 0);

    const laborPaise =
      params.laborCost !== undefined ? toPaise(Math.max(0, Number(params.laborCost))) : toPaise(wo.labor_cost);
    const partsPaise = toPaise(wo.parts_cost);
    const totalPaise = laborPaise + partsPaise;

    await tx.execute(
      `UPDATE eam_work_orders
       SET status = ?,
           dispatched_at = ?,
           completed_at = ?,
           actual_hours = ?,
           downtime_hours = ?,
           labor_cost = ?,
           total_cost = ?,
           failure_code = COALESCE(?, failure_code),
           root_cause = COALESCE(?, root_cause),
           completion_notes = COALESCE(?, completion_notes),
           cancelled_reason = COALESCE(?, cancelled_reason),
           technician_name = COALESCE(?, technician_name),
           updated_at = ?
       WHERE id = ?`,
      [
        nextStatus,
        dispatchedAt,
        completedAt,
        nextActualHours,
        nextDowntimeHours,
        paiseToNumber(laborPaise),
        paiseToNumber(totalPaise),
        params.failureCode ?? null,
        params.rootCause ?? null,
        params.completionNotes ?? null,
        params.cancelledReason ?? null,
        params.technicianName ?? null,
        now,
        workOrderId,
      ]
    );

    const isCompleting =
      (nextStatus === 'COMPLETED' || nextStatus === 'CLOSED') &&
      currentStatus !== 'COMPLETED' &&
      currentStatus !== 'CLOSED' &&
      !params.cancelledReason;

    if (isCompleting) {
      const todayIso = now.slice(0, 10);
      const profile = await tx.queryOne<any>(
        `SELECT * FROM eam_asset_profiles WHERE asset_id = ?`,
        [wo.asset_id]
      );

      // Advance linked PM schedule if present
      if (wo.pm_schedule_id) {
        const sched = await tx.queryOne<any>(
          `SELECT * FROM eam_pm_schedules WHERE id = ?`,
          [wo.pm_schedule_id]
        );
        if (sched) {
          const nextDueDate =
            sched.frequency_days && Number(sched.frequency_days) > 0
              ? addDaysIso(todayIso, Number(sched.frequency_days))
              : sched.next_due_date;
          const currentMeter = Number(profile?.current_meter_reading || 0);
          const nextDueMeter =
            sched.meter_interval && Number(sched.meter_interval) > 0
              ? currentMeter + Number(sched.meter_interval)
              : sched.next_due_meter;

          await tx.execute(
            `UPDATE eam_pm_schedules
             SET next_due_date = ?, last_triggered_meter = ?, next_due_meter = ?, last_completed_at = ?, updated_at = ?
             WHERE id = ?`,
            [nextDueDate, currentMeter, nextDueMeter, now, now, sched.id]
          );
        }
      }

      if (profile) {
        if (wo.wo_type === 'PREVENTIVE') {
          const freq = Number(profile.pm_frequency_days) || 90;
          const nextDue = addDaysIso(todayIso, freq);
          await tx.execute(
            `UPDATE eam_asset_profiles SET last_pm_date = ?, next_pm_due_date = ?, updated_at = ? WHERE asset_id = ?`,
            [todayIso, nextDue, now, wo.asset_id]
          );
        } else if (wo.wo_type === 'CALIBRATION') {
          const nextCal = addDaysIso(todayIso, 365);
          await tx.execute(
            `UPDATE eam_asset_profiles SET last_calibration_date = ?, next_calibration_due_date = ?, updated_at = ? WHERE asset_id = ?`,
            [todayIso, nextCal, now, wo.asset_id]
          );
        } else if (wo.wo_type === 'SAFETY_INSPECTION') {
          const nextSafety = addDaysIso(todayIso, 365);
          await tx.execute(
            `UPDATE eam_asset_profiles SET safety_inspection_due_date = ?, safety_compliance_status = 'CERTIFIED', updated_at = ? WHERE asset_id = ?`,
            [nextSafety, now, wo.asset_id]
          );
        }
      }
    }

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'EAM_WORK_ORDER',
      targetId: workOrderId,
      eventType: `WO_TRANSITION_${nextStatus}`,
      actorUserId,
      reason: `${wo.wo_number}: ${currentStatus} -> ${nextStatus} (total_cost=${paiseToFixed(totalPaise)})`,
      after: {
        status: nextStatus,
        actual_hours: nextActualHours,
        downtime_hours: nextDowntimeHours,
        total_cost_exact: paiseToFixed(totalPaise),
      },
    });

    return tx.queryOne(`SELECT * FROM eam_work_orders WHERE id = ?`, [workOrderId]);
  });
}

export async function listWorkOrderTasks(
  db: IDatabaseProvider,
  companyId: number,
  workOrderId: number
) {
  const wo = await db.queryOne<{ id: number }>(
    `SELECT id FROM eam_work_orders WHERE id = ? AND company_id = ?`,
    [workOrderId, companyId]
  );
  if (!wo) throw new HttpError(404, 'Work order not found in this company.');

  return db.queryAll(
    `SELECT t.*, u.display_name as completed_by_name
     FROM eam_work_order_tasks t
     LEFT JOIN users u ON u.id = t.completed_by_user_id
     WHERE t.work_order_id = ?
     ORDER BY t.sequence_no ASC, t.id ASC`,
    [workOrderId]
  );
}

export async function addWorkOrderTask(
  db: IDatabaseProvider,
  companyId: number,
  workOrderId: number,
  taskTitle: string,
  notes?: string
) {
  const cleanTitle = String(taskTitle || '').trim();
  if (!cleanTitle) throw new HttpError(400, 'task_title is required.');

  return db.withTransaction(async (tx) => {
    const wo = await tx.queryOne<{ id: number }>(
      `SELECT id FROM eam_work_orders WHERE id = ? AND company_id = ?`,
      [workOrderId, companyId]
    );
    if (!wo) throw new HttpError(404, 'Work order not found in this company.');

    const maxSeq = await tx.queryOne<{ m: number }>(
      `SELECT COALESCE(MAX(sequence_no), 0) as m FROM eam_work_order_tasks WHERE work_order_id = ?`,
      [workOrderId]
    );
    const id = Number(
      await tx.executeInsert(
        `INSERT INTO eam_work_order_tasks (work_order_id, sequence_no, task_title, is_completed, notes)
         VALUES (?, ?, ?, 0, ?)`,
        [workOrderId, Number(maxSeq?.m || 0) + 1, cleanTitle, notes || null]
      )
    );
    return tx.queryOne(`SELECT * FROM eam_work_order_tasks WHERE id = ?`, [id]);
  });
}

export async function updateWorkOrderTask(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    workOrderId: number;
    taskId: number;
    isCompleted: boolean;
    notes?: string;
    actorUserId: number;
  }
) {
  const { companyId, workOrderId, taskId, isCompleted, notes, actorUserId } = params;
  return db.withTransaction(async (tx) => {
    const wo = await tx.queryOne<{ id: number }>(
      `SELECT id FROM eam_work_orders WHERE id = ? AND company_id = ?`,
      [workOrderId, companyId]
    );
    if (!wo) throw new HttpError(404, 'Work order not found in this company.');

    const task = await tx.queryOne<any>(
      `SELECT * FROM eam_work_order_tasks WHERE id = ? AND work_order_id = ?`,
      [taskId, workOrderId]
    );
    if (!task) throw new HttpError(404, 'Work order task not found.');

    const now = new Date().toISOString();
    await tx.execute(
      `UPDATE eam_work_order_tasks
       SET is_completed = ?, completed_by_user_id = ?, completed_at = ?, notes = COALESCE(?, notes)
       WHERE id = ?`,
      [isCompleted ? 1 : 0, isCompleted ? actorUserId : null, isCompleted ? now : null, notes ?? null, taskId]
    );
    return tx.queryOne(`SELECT * FROM eam_work_order_tasks WHERE id = ?`, [taskId]);
  });
}

export async function issueSparePartToWorkOrder(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    workOrderId: number;
    sparePartId: number;
    quantity: number;
    actorUserId: number;
  }
) {
  const { companyId, workOrderId, sparePartId, actorUserId } = params;
  const qty = Math.floor(Number(params.quantity));
  if (!Number.isFinite(qty) || qty < 1) {
    throw new HttpError(400, 'quantity must be a positive integer.');
  }

  return db.withTransaction(async (tx) => {
    const wo = await tx.queryOne<any>(
      `SELECT * FROM eam_work_orders WHERE id = ? AND company_id = ?`,
      [workOrderId, companyId]
    );
    if (!wo) throw new HttpError(404, 'Work order not found in this company.');
    if (wo.status === 'CLOSED') {
      throw new HttpError(409, 'Cannot issue spare parts to a CLOSED work order.');
    }

    const part = await tx.queryOne<any>(
      `SELECT * FROM eam_spare_parts WHERE id = ? AND company_id = ?`,
      [sparePartId, companyId]
    );
    if (!part) {
      throw new HttpError(404, 'Spare part not found in this company.');
    }
    if (Number(part.quantity_on_hand) < qty) {
      throw new HttpError(
        409,
        `Insufficient stock for ${part.name}. On hand: ${part.quantity_on_hand}, requested: ${qty}.`
      );
    }

    const now = new Date().toISOString();
    const balanceAfter = Number(part.quantity_on_hand) - qty;
    const unitCostPaise = toPaise(part.unit_cost);
    const addedPartsPaise = unitCostPaise * BigInt(qty);
    const nextPartsPaise = toPaise(wo.parts_cost) + addedPartsPaise;
    const nextTotalPaise = toPaise(wo.labor_cost) + nextPartsPaise;

    await tx.execute(
      `UPDATE eam_spare_parts SET quantity_on_hand = ?, updated_at = ? WHERE id = ? AND company_id = ?`,
      [balanceAfter, now, sparePartId, companyId]
    );

    await tx.execute(
      `INSERT INTO eam_work_order_parts (work_order_id, spare_part_id, quantity_used, unit_cost_at_use, deducted_at, deducted_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [workOrderId, sparePartId, qty, paiseToNumber(unitCostPaise), now, actorUserId]
    );

    await tx.execute(
      `UPDATE eam_work_orders SET parts_cost = ?, total_cost = ?, updated_at = ? WHERE id = ?`,
      [paiseToNumber(nextPartsPaise), paiseToNumber(nextTotalPaise), now, workOrderId]
    );

    await tx.execute(
      `INSERT INTO eam_spare_part_movements
       (company_id, spare_part_id, work_order_id, movement_type, quantity_delta, balance_after, unit_cost, reference_code, notes, actor_user_id, created_at)
       VALUES (?, ?, ?, 'WO_ISSUE', ?, ?, ?, ?, ?, ?, ?)`,
      [
        companyId,
        sparePartId,
        workOrderId,
        -qty,
        balanceAfter,
        paiseToNumber(unitCostPaise),
        wo.wo_number,
        `Issued ${qty} ${part.unit_of_measure || 'PCS'} to ${wo.wo_number}`,
        actorUserId,
        now,
      ]
    );

    return {
      success: true,
      spare_part_id: sparePartId,
      balance_after: balanceAfter,
      parts_cost: paiseToNumber(nextPartsPaise),
      parts_cost_exact: paiseToFixed(nextPartsPaise),
      total_cost: paiseToNumber(nextTotalPaise),
      total_cost_exact: paiseToFixed(nextTotalPaise),
    };
  });
}

export async function returnSparePartFromWorkOrder(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    workOrderId: number;
    sparePartId: number;
    quantity: number;
    reason?: string;
    actorUserId: number;
  }
) {
  const { companyId, workOrderId, sparePartId, actorUserId } = params;
  const qty = Math.floor(Number(params.quantity));
  if (!Number.isFinite(qty) || qty < 1) {
    throw new HttpError(400, 'quantity must be a positive integer.');
  }

  return db.withTransaction(async (tx) => {
    const wo = await tx.queryOne<any>(
      `SELECT * FROM eam_work_orders WHERE id = ? AND company_id = ?`,
      [workOrderId, companyId]
    );
    if (!wo) throw new HttpError(404, 'Work order not found in this company.');

    const part = await tx.queryOne<any>(
      `SELECT * FROM eam_spare_parts WHERE id = ? AND company_id = ?`,
      [sparePartId, companyId]
    );
    if (!part) throw new HttpError(404, 'Spare part not found in this company.');

    // Compute net issued quantity for this (workOrderId, sparePartId) from movements & work_order_parts
    const issuedRow = await tx.queryOne<{ net_issued: number }>(
      `SELECT COALESCE(SUM(CASE WHEN movement_type = 'WO_ISSUE' THEN -quantity_delta WHEN movement_type = 'WO_RETURN' THEN -quantity_delta ELSE 0 END), 0) as net_issued
       FROM eam_spare_part_movements
       WHERE company_id = ? AND work_order_id = ? AND spare_part_id = ?`,
      [companyId, workOrderId, sparePartId]
    );
    const legacyRow = await tx.queryOne<{ total_used: number }>(
      `SELECT COALESCE(SUM(quantity_used), 0) as total_used
       FROM eam_work_order_parts
       WHERE work_order_id = ? AND spare_part_id = ?`,
      [workOrderId, sparePartId]
    );
    const maxReturnable = Math.max(Number(issuedRow?.net_issued || 0), 0) || Number(legacyRow?.total_used || 0);
    if (qty > maxReturnable) {
      throw new HttpError(
        409,
        `Cannot return ${qty} unit(s); only ${maxReturnable} net unit(s) issued to ${wo.wo_number}.`
      );
    }

    const now = new Date().toISOString();
    const balanceAfter = Number(part.quantity_on_hand) + qty;
    const unitCostPaise = toPaise(part.unit_cost);
    const creditPaise = unitCostPaise * BigInt(qty);
    const currentPartsPaise = toPaise(wo.parts_cost);
    const nextPartsPaise = currentPartsPaise > creditPaise ? currentPartsPaise - creditPaise : 0n;
    const nextTotalPaise = toPaise(wo.labor_cost) + nextPartsPaise;

    await tx.execute(
      `UPDATE eam_spare_parts SET quantity_on_hand = ?, updated_at = ? WHERE id = ? AND company_id = ?`,
      [balanceAfter, now, sparePartId, companyId]
    );
    await tx.execute(
      `UPDATE eam_work_orders SET parts_cost = ?, total_cost = ?, updated_at = ? WHERE id = ?`,
      [paiseToNumber(nextPartsPaise), paiseToNumber(nextTotalPaise), now, workOrderId]
    );
    await tx.execute(
      `INSERT INTO eam_spare_part_movements
       (company_id, spare_part_id, work_order_id, movement_type, quantity_delta, balance_after, unit_cost, reference_code, notes, actor_user_id, created_at)
       VALUES (?, ?, ?, 'WO_RETURN', ?, ?, ?, ?, ?, ?, ?)`,
      [
        companyId,
        sparePartId,
        workOrderId,
        qty,
        balanceAfter,
        paiseToNumber(unitCostPaise),
        wo.wo_number,
        params.reason ? String(params.reason).trim().slice(0, 400) : `Returned unused parts from ${wo.wo_number}`,
        actorUserId,
        now,
      ]
    );

    return {
      success: true,
      spare_part_id: sparePartId,
      balance_after: balanceAfter,
      parts_cost: paiseToNumber(nextPartsPaise),
      parts_cost_exact: paiseToFixed(nextPartsPaise),
      total_cost: paiseToNumber(nextTotalPaise),
      total_cost_exact: paiseToFixed(nextTotalPaise),
    };
  });
}

export async function recordSparePartRestock(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    sparePartId: number;
    quantityAdded: number;
    referenceCode?: string;
    notes?: string;
    actorUserId: number;
  }
) {
  const { companyId, sparePartId, actorUserId } = params;
  const qty = Math.floor(Number(params.quantityAdded));
  if (!Number.isFinite(qty) || qty < 1) {
    throw new HttpError(400, 'quantity_added must be a positive integer.');
  }

  return db.withTransaction(async (tx) => {
    const part = await tx.queryOne<any>(
      `SELECT * FROM eam_spare_parts WHERE id = ? AND company_id = ?`,
      [sparePartId, companyId]
    );
    if (!part) throw new HttpError(404, 'Spare part not found in this company.');

    const now = new Date().toISOString();
    const balanceAfter = Number(part.quantity_on_hand) + qty;
    await tx.execute(
      `UPDATE eam_spare_parts SET quantity_on_hand = ?, updated_at = ? WHERE id = ? AND company_id = ?`,
      [balanceAfter, now, sparePartId, companyId]
    );
    await tx.execute(
      `INSERT INTO eam_spare_part_movements
       (company_id, spare_part_id, work_order_id, movement_type, quantity_delta, balance_after, unit_cost, reference_code, notes, actor_user_id, created_at)
       VALUES (?, ?, NULL, 'RESTOCK', ?, ?, ?, ?, ?, ?, ?)`,
      [
        companyId,
        sparePartId,
        qty,
        balanceAfter,
        Number(part.unit_cost || 0),
        params.referenceCode ? String(params.referenceCode).trim().slice(0, 128) : null,
        params.notes ? String(params.notes).trim().slice(0, 400) : `Restocked ${qty} ${part.unit_of_measure || 'PCS'}`,
        actorUserId,
        now,
      ]
    );

    return tx.queryOne(`SELECT * FROM eam_spare_parts WHERE id = ?`, [sparePartId]);
  });
}

export async function listSparePartMovements(
  db: IDatabaseProvider,
  companyId: number,
  sparePartId?: number
) {
  const params: number[] = [companyId];
  let where = 'm.company_id = ?';
  if (sparePartId && Number.isInteger(sparePartId)) {
    where += ' AND m.spare_part_id = ?';
    params.push(sparePartId);
  }
  return db.queryAll(
    `SELECT m.*, sp.part_number, sp.name as part_name, sp.unit_of_measure, wo.wo_number, u.display_name as actor_name
     FROM eam_spare_part_movements m
     JOIN eam_spare_parts sp ON sp.id = m.spare_part_id
     LEFT JOIN eam_work_orders wo ON wo.id = m.work_order_id
     LEFT JOIN users u ON u.id = m.actor_user_id
     WHERE ${where}
     ORDER BY m.created_at DESC, m.id DESC`,
    params
  );
}

export async function computeEamReliabilityMetrics(db: IDatabaseProvider, companyId: number) {
  const todayIso = new Date().toISOString().slice(0, 10);

  const workOrders = await db.queryAll<any>(
    `SELECT id, asset_id, wo_type, status, scheduled_date, completed_at, actual_hours, downtime_hours, labor_cost, parts_cost, total_cost, cancelled_reason
     FROM eam_work_orders
     WHERE company_id = ?`,
    [companyId]
  );

  const schedules = await db.queryAll<any>(
    `SELECT id, is_active, next_due_date FROM eam_pm_schedules WHERE company_id = ? AND is_active = 1`,
    [companyId]
  );

  const lowStockParts = await db.queryAll<any>(
    `SELECT id, part_number, name, quantity_on_hand, reorder_point, unit_cost
     FROM eam_spare_parts
     WHERE company_id = ? AND quantity_on_hand <= reorder_point
     ORDER BY (reorder_point - quantity_on_hand) DESC`,
    [companyId]
  );

  const eamAssetCountRow = await db.queryOne<{ c: number }>(
    `SELECT COUNT(*) as c FROM assets WHERE company_id = ? AND asset_domain = 'EAM' AND status != 'DISPOSED'`,
    [companyId]
  );
  const eamAssetCount = Number(eamAssetCountRow?.c || 0);

  let openBacklogCount = 0;
  let completedWoCount = 0;
  let correctiveCompletedCount = 0;
  let totalDowntimeHours = 0;
  let correctiveRepairHours = 0;
  let totalLaborPaise = 0n;
  let totalPartsPaise = 0n;
  let pmCompletedCount = 0;
  let pmOnTimeCount = 0;

  for (const wo of workOrders) {
    const laborP = toPaise(wo.labor_cost);
    const partsP = toPaise(wo.parts_cost);
    totalLaborPaise += laborP;
    totalPartsPaise += partsP;
    const dt = Number(wo.downtime_hours || 0);
    totalDowntimeHours += dt;

    const isDone = wo.status === 'COMPLETED' || wo.status === 'CLOSED';
    if (!isDone) {
      openBacklogCount++;
    } else if (!wo.cancelled_reason) {
      completedWoCount++;
      if (wo.wo_type === 'CORRECTIVE') {
        correctiveCompletedCount++;
        correctiveRepairHours += dt > 0 ? dt : Number(wo.actual_hours || 0);
      }
      if (wo.wo_type === 'PREVENTIVE') {
        pmCompletedCount++;
        const compDate = String(wo.completed_at || '').slice(0, 10);
        if (!compDate || !wo.scheduled_date || compDate <= String(wo.scheduled_date)) {
          pmOnTimeCount++;
        }
      }
    }
  }

  const overduePmSchedules = schedules.filter(
    (s) => s.next_due_date && String(s.next_due_date) < todayIso
  ).length;

  // MTTR = average repair/downtime hours across completed corrective work orders
  const mttrHours =
    correctiveCompletedCount > 0
      ? Number((correctiveRepairHours / correctiveCompletedCount).toFixed(2))
      : 0;

  // MTBF = (operating hours across active EAM assets over 30-day nominal window - downtime) / corrective failures
  const nominalOperatingHours = Math.max(eamAssetCount, 1) * 720;
  const mtbfHours =
    correctiveCompletedCount > 0
      ? Number((Math.max(nominalOperatingHours - totalDowntimeHours, 0) / correctiveCompletedCount).toFixed(2))
      : nominalOperatingHours;

  const pmCompliancePercent =
    pmCompletedCount > 0
      ? Number(((pmOnTimeCount / pmCompletedCount) * 100).toFixed(1))
      : schedules.length > 0
        ? Number((((schedules.length - overduePmSchedules) / schedules.length) * 100).toFixed(1))
        : 100;

  const totalSpendPaise = totalLaborPaise + totalPartsPaise;

  return {
    as_of_date: todayIso,
    active_eam_assets: eamAssetCount,
    open_wo_backlog: openBacklogCount,
    completed_work_orders: completedWoCount,
    corrective_failures: correctiveCompletedCount,
    total_downtime_hours: Number(totalDowntimeHours.toFixed(2)),
    mttr_hours: mttrHours,
    mtbf_hours: mtbfHours,
    pm_compliance_percent: pmCompliancePercent,
    overdue_pm_schedules: overduePmSchedules,
    active_pm_schedules: schedules.length,
    total_labor_cost: paiseToNumber(totalLaborPaise),
    total_parts_cost: paiseToNumber(totalPartsPaise),
    total_maintenance_spend: paiseToNumber(totalSpendPaise),
    total_maintenance_spend_exact: paiseToFixed(totalSpendPaise),
    low_stock_parts_count: lowStockParts.length,
    low_stock_parts: lowStockParts,
  };
}

export async function initiateRecallCampaign(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    recallReference: string;
    manufacturer: string;
    model?: string;
    issueSummary: string;
    vendorId?: number | null;
    notes?: string;
    actorUserId: number;
  }
) {
  const { companyId, actorUserId } = params;
  const recallRef = String(params.recallReference || '').trim();
  const manufacturer = String(params.manufacturer || '').trim();
  const issueSummary = String(params.issueSummary || '').trim();
  if (!recallRef || !manufacturer || !issueSummary) {
    throw new HttpError(400, 'recall_reference, manufacturer, and issue_summary are required.');
  }

  return db.withTransaction(async (tx) => {
    const queryParams: Array<string | number> = [companyId, manufacturer];
    let sql = `SELECT id, asset_number, name, model, serial_number FROM assets
               WHERE company_id = ? AND asset_domain = 'EAM' AND LOWER(manufacturer) = LOWER(?) AND status != 'DISPOSED'`;
    if (params.model && String(params.model).trim()) {
      sql += ` AND LOWER(model) = LOWER(?)`;
      queryParams.push(String(params.model).trim());
    }

    const matchingAssets = await tx.queryAll<{
      id: number;
      asset_number: string;
      name: string;
      model: string | null;
      serial_number: string | null;
    }>(sql, queryParams);

    const now = new Date().toISOString();
    const createdRecords: Array<{ id: number; rma_number: string; asset_id: number; asset_number: string }> = [];
    let skippedCount = 0;

    for (const asset of matchingAssets) {
      const existing = await tx.queryOne<{ id: number }>(
        `SELECT id FROM eam_rma_recalls
         WHERE company_id = ? AND asset_id = ? AND recall_reference = ? AND status != 'CLOSED'`,
        [companyId, asset.id, recallRef]
      );
      if (existing) {
        skippedCount++;
        continue;
      }

      const rmaNum = await nextSequenceCode(tx, companyId, 'EAM_RMA', 'RCL-2026');
      const rmaId = Number(
        await tx.executeInsert(
          `INSERT INTO eam_rma_recalls
           (company_id, rma_number, record_type, asset_id, vendor_id, recall_reference, issue_summary, status, opened_at, notes, updated_at)
           VALUES (?, ?, 'MANUFACTURER_RECALL', ?, ?, ?, ?, 'INITIATED', ?, ?, ?)`,
          [
            companyId,
            rmaNum,
            asset.id,
            params.vendorId ? Number(params.vendorId) : null,
            recallRef,
            issueSummary,
            now,
            params.notes || null,
            now,
          ]
        )
      );
      createdRecords.push({
        id: rmaId,
        rma_number: rmaNum,
        asset_id: asset.id,
        asset_number: asset.asset_number,
      });
    }

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'EAM_RMA_RECALL',
      targetId: createdRecords[0]?.id ?? matchingAssets[0]?.id ?? companyId,
      eventType: 'MANUFACTURER_RECALL_CAMPAIGN',
      actorUserId,
      reason: `Recall ${recallRef} (${manufacturer}): ${createdRecords.length} created, ${skippedCount} already tracked`,
      after: {
        recall_reference: recallRef,
        matched_assets: matchingAssets.length,
        created_count: createdRecords.length,
        skipped_count: skippedCount,
      },
    });

    return {
      recall_reference: recallRef,
      manufacturer,
      model: params.model || null,
      matched_assets_count: matchingAssets.length,
      created_count: createdRecords.length,
      skipped_existing_count: skippedCount,
      created_records: createdRecords,
    };
  });
}

export async function syncAssetStatusForRmaTx(
  tx: ITransactionContext,
  assetId: number,
  rmaStatus: string,
  actorUserId: number
) {
  const now = new Date().toISOString();
  const asset = await tx.queryOne<{ id: number; status: string; assigned_employee_id: number | null }>(
    `SELECT id, status, assigned_employee_id FROM assets WHERE id = ?`,
    [assetId]
  );
  if (!asset || asset.status === 'DISPOSED') return;

  if (rmaStatus === 'SHIPPED_TO_VENDOR' || rmaStatus === 'IN_REPAIR') {
    await tx.execute(
      `UPDATE assets SET status = 'IN_REPAIR', updated_at = ?, updated_by_user_id = ? WHERE id = ?`,
      [now, actorUserId, assetId]
    );
  } else if ((rmaStatus === 'REPLACED' || rmaStatus === 'CLOSED') && asset.status === 'IN_REPAIR') {
    const restoredStatus = asset.assigned_employee_id ? 'IN_USE' : 'IN_STOCK';
    await tx.execute(
      `UPDATE assets SET status = ?, updated_at = ?, updated_by_user_id = ? WHERE id = ?`,
      [restoredStatus, now, actorUserId, assetId]
    );
  }
}

export function generateTempRecallReference(prefix = 'OEM-RCL'): string {
  return `${prefix}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}
