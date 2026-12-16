/**
 * Module B: Enterprise Asset Management (EAM — Non-IT Physical Assets) Express Routes
 * Parent-Child Asset Hierarchy, Preventive Maintenance Work Orders & Technician Dispatch,
 * Meter Readings, Calibration & Safety, Atomic Spare Parts Deduction, and RMA/Recalls
 */
import { Express, Request, Response } from 'express';
import { getActiveDb } from './database/providerRegistry.ts';
import { ITransactionContext } from './database/types.ts';
import { buildUpsertSql } from './database/dialectSql.ts';
import {
  AuthenticatedUser,
  HttpError,
  resolveTenantCompanyId,
  assertTenantAccess,
  handleRouteError,
} from './authHelpers.ts';
import {
  assertPermissionInScope,
  buildScopedSqlFilter,
} from './rbac/authorizationEngine.ts';
import {
  addWorkOrderTask,
  computeEamReliabilityMetrics,
  createPmSchedule,
  generateDuePmWorkOrders,
  initiateRecallCampaign,
  issueSparePartToWorkOrder,
  listPmSchedules,
  listSparePartMovements,
  listWorkOrderTasks,
  recordMeterReadingAndEvaluateTriggers,
  recordSparePartRestock,
  returnSparePartFromWorkOrder,
  syncAssetStatusForRmaTx,
  transitionWorkOrderLifecycle,
  updateWorkOrderTask,
} from './services/eamMaintenanceService.ts';
import { assertReferenceInCompany, assertVendorInScope } from './security/referenceIntegrity.ts';
import { queryListPage, readListPage } from './utils/listPaging.ts';

async function nextEamCode(
  dbCtx: ITransactionContext,
  companyId: number,
  seqName: string,
  prefix: string
): Promise<string> {
  const now = new Date().toISOString();
  const row = await dbCtx.queryOne<{ last_value: number }>(
    'SELECT last_value FROM asset_number_sequences WHERE company_id = ? AND sequence_name = ?',
    [companyId, seqName]
  );
  const nextVal = (Number(row?.last_value) || 0) + 1;
  const upsert = buildUpsertSql(dbCtx.dialect, {
    table: 'asset_number_sequences',
    columns: ['company_id', 'sequence_name', 'last_value', 'updated_at'],
    conflictColumns: ['company_id', 'sequence_name'],
  });
  await dbCtx.execute(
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

function addDays(isoDate: string, days: number): string {
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) return isoDate;
  d.setDate(d.getDate() + days);
  return d.toISOString().split('T')[0];
}

export function registerEamRoutes(app: Express) {
  // 1. EAM Assets List with Parent-Child Hierarchy Metadata & Profile
  app.get('/api/eam/assets', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const rows = await activeDb.queryAll(
        `
          SELECT
            a.id, a.company_id, a.asset_number, a.asset_tag, a.name, a.description,
            a.serial_number, a.manufacturer, a.model, a.status, a.asset_sub_type,
            a.ownership_type, a.purchase_order_number as po_number, a.stockroom_id,
            a.parent_asset_id, pa.name as parent_asset_name, pa.asset_number as parent_asset_number,
            a.site_id, a.department_id, a.assigned_employee_id, a.acquisition_date,
            CAST(a.acquisition_cost AS DECIMAL(18, 4)) as acquisition_cost, a.warranty_end_date,
            a.current_location_text, a.contract_id,
            ct.contract_number, ct.title as contract_title, ct.contract_type,
            sr.name as stockroom_name,
            s.name as site_name, d.name as department_name, e.display_name as assigned_employee_name,
            c.name as category_name, v.name as vendor_name,
            COALESCE(ep.eam_class, 'EQUIPMENT') as eam_class,
            COALESCE(ep.criticality, 'MEDIUM') as criticality,
            COALESCE(ep.meter_type, 'NONE') as meter_type,
            COALESCE(ep.current_meter_reading, 0) as current_meter_reading,
            COALESCE(ep.meter_unit, '') as meter_unit,
            ep.pm_frequency_days, ep.pm_frequency_meter,
            ep.last_pm_date, ep.next_pm_due_date,
            ep.last_calibration_date, ep.next_calibration_due_date,
            ep.safety_inspection_due_date,
            COALESCE(ep.safety_compliance_status, 'CERTIFIED') as safety_compliance_status,
            (SELECT COUNT(*) FROM eam_work_orders wo WHERE wo.asset_id = a.id AND wo.status IN ('OPEN','DISPATCHED','IN_PROGRESS','ON_HOLD')) as open_work_orders
          FROM assets a
          LEFT JOIN eam_asset_profiles ep ON ep.asset_id = a.id
          LEFT JOIN assets pa ON pa.id = a.parent_asset_id
          LEFT JOIN contracts ct ON ct.id = a.contract_id
          LEFT JOIN stockrooms sr ON sr.id = a.stockroom_id
          LEFT JOIN sites s ON s.id = a.site_id
          LEFT JOIN departments d ON d.id = a.department_id
          LEFT JOIN employees e ON e.id = a.assigned_employee_id
          LEFT JOIN asset_categories c ON c.id = a.category_id
          LEFT JOIN vendors v ON v.id = a.acquisition_vendor_id
          WHERE a.asset_domain = 'EAM' ${companyId ? 'AND a.company_id = ?' : ''}
          ORDER BY CASE WHEN a.parent_asset_id IS NOT NULL THEN 1 ELSE 0 END, a.id ASC
        `,
        companyId ? [companyId] : []
      );
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch EAM assets');
    }
  });

  // Register a new EAM Physical Asset (into Unified Base `assets` + `eam_asset_profiles`)
  app.post('/api/eam/assets', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const {
        name,
        serial_number = null,
        manufacturer = null,
        model = null,
        site_id,
        department_id = null,
        parent_asset_id = null,
        acquisition_date = new Date().toISOString().split('T')[0],
        acquisition_cost = 0,
        warranty_end_date = null,
        current_location_text = '',
        eam_class = 'MACHINERY',
        criticality = 'MEDIUM',
        meter_type = 'HOURS',
        meter_unit = 'hrs',
        pm_frequency_days = 90,
        next_pm_due_date = null,
        next_calibration_due_date = null,
        safety_inspection_due_date = null,
      } = req.body;

      if (!name || !site_id) {
        return res.status(400).json({ error: 'name and site_id are required' });
      }
      // A-05: linked records must belong to the same legal entity
      await assertReferenceInCompany(activeDb, 'sites', site_id, Number(companyId), 'site');
      await assertReferenceInCompany(activeDb, 'departments', department_id, Number(companyId), 'department');

      const now = new Date().toISOString();
      const catCodeMap: Record<string, string[]> = {
        BUILDING: ['CAT-BLDG', 'EAM-FACILITY'],
        FLOOR: ['CAT-BLDG', 'EAM-FACILITY'],
        HVAC: ['CAT-HVAC', 'EAM-HVAC'],
        UTILITY: ['CAT-POWER', 'CAT-HVAC', 'EAM-HVAC'],
        MACHINERY: ['CAT-CNC', 'EAM-MACHINERY'],
        VEHICLE: ['CAT-VEHICLE', 'EAM-VEHICLE'],
        SAFETY_EQUIPMENT: ['CAT-SAFETY', 'EAM-SAFETY'],
      };
      const preferredCodes = catCodeMap[eam_class] || ['CAT-CNC', 'EAM-MACHINERY'];
      let catRow: { id: number } | undefined;
      for (const code of preferredCodes) {
        catRow = await activeDb.queryOne<{ id: number }>(
          'SELECT id FROM asset_categories WHERE code = ?',
          [code]
        );
        if (catRow) break;
      }
      if (!catRow) {
        catRow =
          (await activeDb.queryOne<{ id: number }>(
            "SELECT id FROM asset_categories WHERE code LIKE 'CAT-%' AND code NOT IN ('CAT-LAPTOP','CAT-DESKTOP','CAT-SERVER','CAT-NET','CAT-MOBILE','CAT-SW') ORDER BY id ASC LIMIT 1"
          )) ||
          (await activeDb.queryOne<{ id: number }>(
            'SELECT id FROM asset_categories ORDER BY id ASC LIMIT 1'
          ));
      }

      if (!catRow) {
        return res.status(400).json({ error: 'No asset category configured' });
      }
      if (parent_asset_id) {
        const parentRow = await activeDb.queryOne<{ id: number; company_id: number; asset_domain?: string }>(
          'SELECT id, company_id, asset_domain FROM assets WHERE id = ?',
          [Number(parent_asset_id)]
        );
        if (!parentRow || Number(parentRow.company_id) !== companyId || String(parentRow.asset_domain || 'ITAM').toUpperCase() !== 'EAM') {
          return res.status(400).json({ error: 'Parent asset must be an EAM asset in the same company.' });
        }
      }

      const subType =
        eam_class === 'BUILDING' || eam_class === 'FLOOR'
          ? 'FACILITY'
          : eam_class === 'VEHICLE'
          ? 'VEHICLE'
          : eam_class === 'MACHINERY'
          ? 'MACHINERY'
          : 'EQUIPMENT';

      const created = await activeDb.withTransaction(async (tx) => {
        const assetNumber = await nextEamCode(tx, companyId, 'ASSET', 'EAM-INBAN');
        const createdId = await tx.executeInsert(
          `
            INSERT INTO assets (
              company_id, asset_number, asset_tag, name, category_id, serial_number, manufacturer, model,
              site_id, department_id, acquisition_date, acquisition_cost, currency_code,
              capitalization_type, ownership_type, status, condition_code,
              warranty_end_date, current_location_text, asset_domain, asset_sub_type, parent_asset_id,
              created_at, created_by_user_id, updated_at, updated_by_user_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', ?, ?, 'EAM', ?, ?, ?, ?, ?, ?)
          `,
          [
            companyId,
            assetNumber,
            `TAG-${assetNumber}`,
            String(name).trim(),
            catRow.id,
            serial_number,
            manufacturer,
            model,
            Number(site_id),
            department_id || null,
            acquisition_date,
            String(Number(acquisition_cost) || 0),
            warranty_end_date,
            current_location_text,
            subType,
            parent_asset_id ? Number(parent_asset_id) : null,
            now,
            user.id,
            now,
            user.id,
          ]
        );

        const defaultNextPm =
          next_pm_due_date || addDays(now.split('T')[0], Number(pm_frequency_days) || 90);
        await tx.execute(
          `
            INSERT INTO eam_asset_profiles (
              asset_id, eam_class, criticality, meter_type, current_meter_reading, meter_unit,
              pm_frequency_days, next_pm_due_date, next_calibration_due_date, safety_inspection_due_date,
              safety_compliance_status, updated_at
            ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'CERTIFIED', ?)
          `,
          [
            createdId,
            eam_class,
            criticality,
            meter_type,
            meter_unit,
            Number(pm_frequency_days) || 90,
            defaultNextPm,
            next_calibration_due_date || null,
            safety_inspection_due_date || null,
            now,
          ]
        );

        return { id: Number(createdId), asset_number: assetNumber };
      });

      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to create EAM asset');
    }
  });

  // Update EAM Profile & Parent Hierarchy
  app.put('/api/eam/assets/:assetId', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const assetId = Number(req.params.assetId);
      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) return res.status(404).json({ error: 'EAM asset not found' });
      assertTenantAccess(user, asset.company_id, 'EAM asset', { siteId: asset.site_id });
      if (String(asset.asset_domain || 'ITAM').toUpperCase() !== 'EAM') {
        return res.status(400).json({ error: 'Target asset belongs to ITAM domain and cannot be managed as EAM equipment.' });
      }

      const {
        parent_asset_id,
        eam_class,
        criticality,
        pm_frequency_days,
        last_pm_date,
        next_pm_due_date,
        last_calibration_date,
        next_calibration_due_date,
        safety_inspection_due_date,
        safety_compliance_status,
      } = req.body;

      if (parent_asset_id !== undefined && Number(parent_asset_id) === assetId) {
        return res.status(400).json({ error: 'An asset cannot be its own parent' });
      }
      if (parent_asset_id) {
        const parentRow = await activeDb.queryOne<{ id: number; company_id: number; asset_domain?: string }>(
          'SELECT id, company_id, asset_domain FROM assets WHERE id = ?',
          [Number(parent_asset_id)]
        );
        if (!parentRow || Number(parentRow.company_id) !== Number(asset.company_id) || String(parentRow.asset_domain || 'ITAM').toUpperCase() !== 'EAM') {
          return res.status(400).json({ error: 'Parent asset must be an EAM asset in the same company.' });
        }
      }

      const now = new Date().toISOString();
      await activeDb.withTransaction(async (tx) => {
        if (parent_asset_id !== undefined) {
          await tx.execute(
            'UPDATE assets SET parent_asset_id = ?, updated_at = ?, updated_by_user_id = ? WHERE id = ?',
            [parent_asset_id ? Number(parent_asset_id) : null, now, user.id, assetId]
          );
        }

        const existingProfile = await tx.queryOne<any>(
          'SELECT * FROM eam_asset_profiles WHERE asset_id = ?',
          [assetId]
        );

        const merged = {
          asset_id: assetId,
          eam_class: eam_class || existingProfile?.eam_class || null,
          criticality: criticality || existingProfile?.criticality || null,
          pm_frequency_days: pm_frequency_days
            ? Number(pm_frequency_days)
            : existingProfile?.pm_frequency_days ?? null,
          last_pm_date: last_pm_date || existingProfile?.last_pm_date || null,
          next_pm_due_date: next_pm_due_date || existingProfile?.next_pm_due_date || null,
          last_calibration_date: last_calibration_date || existingProfile?.last_calibration_date || null,
          next_calibration_due_date:
            next_calibration_due_date || existingProfile?.next_calibration_due_date || null,
          safety_inspection_due_date:
            safety_inspection_due_date || existingProfile?.safety_inspection_due_date || null,
          safety_compliance_status:
            safety_compliance_status || existingProfile?.safety_compliance_status || null,
          updated_at: now,
        };

        const upsert = buildUpsertSql(tx.dialect, {
          table: 'eam_asset_profiles',
          columns: [
            'asset_id',
            'eam_class',
            'criticality',
            'pm_frequency_days',
            'last_pm_date',
            'next_pm_due_date',
            'last_calibration_date',
            'next_calibration_due_date',
            'safety_inspection_due_date',
            'safety_compliance_status',
            'updated_at',
          ],
          conflictColumns: ['asset_id'],
        });
        await tx.execute(upsert.sql, upsert.buildParams(merged));
      });

      res.json({ success: true });
    } catch (err) {
      handleRouteError(res, err, 'Failed to update EAM asset profile');
    }
  });

  // 2. Meter / Usage Readings
  app.get('/api/eam/meters', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const rows = await activeDb.queryAll(
        `
          SELECT m.*, a.asset_number, a.name as asset_name, u.display_name as recorded_by_name
          FROM eam_meter_readings m
          JOIN assets a ON a.id = m.asset_id AND a.asset_domain = 'EAM'
          LEFT JOIN users u ON u.id = m.recorded_by_user_id
          ${companyId ? 'WHERE m.company_id = ?' : ''}
          ORDER BY m.recorded_at DESC
          LIMIT 100
        `,
        companyId ? [companyId] : []
      );
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch meter readings');
    }
  });

  app.post('/api/eam/meters', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const { asset_id, reading_value, meter_unit, is_rollover = false, notes = '' } = req.body;
      const asset = await activeDb.queryOne<any>('SELECT id, company_id, asset_domain FROM assets WHERE id = ?', [
        Number(asset_id),
      ]);
      if (!asset) return res.status(404).json({ error: 'EAM asset not found' });
      assertTenantAccess(user, asset.company_id, 'EAM asset', { siteId: asset.site_id });
      if (String(asset.asset_domain || 'ITAM').toUpperCase() !== 'EAM') {
        return res.status(400).json({ error: 'Meter & calibration readings can only be recorded for EAM assets.' });
      }

      const result = await recordMeterReadingAndEvaluateTriggers(activeDb, {
        companyId: Number(asset.company_id),
        assetId: Number(asset.id),
        readingValue: Number(reading_value),
        meterUnit: meter_unit,
        isRollover: Boolean(is_rollover),
        notes,
        actorUserId: user.id,
      });

      res.status(201).json({ success: true, ...result });
    } catch (err) {
      handleRouteError(res, err, 'Failed to record meter reading');
    }
  });

  // 3. Spare Parts Inventory (linked to shared Stockrooms)
  app.get('/api/eam/spare-parts', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const rows = await activeDb.queryAll(
        `
          SELECT sp.*, sr.name as stockroom_name, sr.code as stockroom_code, v.name as vendor_name
          FROM eam_spare_parts sp
          LEFT JOIN stockrooms sr ON sr.id = sp.stockroom_id
          LEFT JOIN vendors v ON v.id = sp.vendor_id
          ${companyId ? 'WHERE sp.company_id = ?' : ''}
          ORDER BY CASE WHEN sp.quantity_on_hand <= sp.reorder_point THEN 1 ELSE 0 END DESC, sp.name ASC
        `,
        companyId ? [companyId] : []
      );
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch spare parts');
    }
  });

  app.post('/api/eam/spare-parts', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const {
        part_number,
        name,
        compatible_eam_class = 'MACHINERY',
        stockroom_id = null,
        vendor_id = null,
        quantity_on_hand = 0,
        reorder_point = 5,
        unit_cost = 0,
        unit_of_measure = 'PCS',
      } = req.body;
      if (!name) return res.status(400).json({ error: 'Spare part name is required' });
      const now = new Date().toISOString();

      const created = await activeDb.withTransaction(async (tx) => {
        const pn = part_number
          ? String(part_number).trim().toUpperCase()
          : await nextEamCode(tx, companyId, 'SPARE_PART', 'SP-2026');
        const initialQty = Math.max(0, Number(quantity_on_hand) || 0);
        const unitCostNum = Math.max(0, Number(unit_cost) || 0);
        const newId = await tx.executeInsert(
          `
            INSERT INTO eam_spare_parts (
              company_id, part_number, name, compatible_eam_class, stockroom_id, vendor_id,
              quantity_on_hand, reorder_point, unit_cost, unit_of_measure, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          [
            companyId,
            pn,
            String(name).trim(),
            compatible_eam_class,
            stockroom_id || null,
            vendor_id || null,
            initialQty,
            Math.max(0, Number(reorder_point) || 0),
            unitCostNum,
            unit_of_measure,
            now,
          ]
        );
        if (initialQty > 0) {
          await tx.execute(
            `INSERT INTO eam_spare_part_movements
             (company_id, spare_part_id, work_order_id, movement_type, quantity_delta, balance_after, unit_cost, reference_code, notes, actor_user_id, created_at)
             VALUES (?, ?, NULL, 'INITIAL_STOCK', ?, ?, ?, ?, 'Initial stockroom opening balance', ?, ?)`,
            [companyId, Number(newId), initialQty, initialQty, unitCostNum, pn, user.id, now]
          );
        }
        return tx.queryOne('SELECT * FROM eam_spare_parts WHERE id = ?', [newId]);
      });

      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to create spare part');
    }
  });

  app.post('/api/eam/spare-parts/:id/restock', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const id = Number(req.params.id);
      const addQty = Number(req.body.quantity);
      const part = await activeDb.queryOne<any>('SELECT * FROM eam_spare_parts WHERE id = ?', [id]);
      if (!part) return res.status(404).json({ error: 'Spare part not found' });
      assertTenantAccess(user, part.company_id, 'spare part', { siteId: part.site_id });

      const updated = await recordSparePartRestock(activeDb, {
        companyId: Number(part.company_id),
        sparePartId: id,
        quantityAdded: addQty,
        referenceCode: req.body.reference_code,
        notes: req.body.notes,
        actorUserId: user.id,
      });
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err, 'Failed to restock spare part');
    }
  });

  // 4. Preventive Maintenance Work Orders, Technician Dispatch & Atomic Spare Parts Deduction
  app.get('/api/eam/work-orders', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const scopedSql = buildScopedSqlFilter(
        user,
        'eam.work_orders.read',
        { companyCol: 'wo.company_id', siteCol: 'a.site_id' },
        { requestedCompanyId: req.query.company_id, requestedSiteId: req.query.site_id }
      );
      const workOrders = await queryListPage<any>(activeDb, res, readListPage(req.query), {
        selectSql: `
          SELECT wo.*, a.asset_number, a.name as asset_name, a.site_id as asset_site_id,
                 ep.eam_class, ep.criticality, s.name as site_name
          FROM eam_work_orders wo
          JOIN assets a ON a.id = wo.asset_id AND a.asset_domain = 'EAM'
          LEFT JOIN eam_asset_profiles ep ON ep.asset_id = a.id
          LEFT JOIN sites s ON s.id = a.site_id
          WHERE ${scopedSql.clause}
        `,
        params: scopedSql.params,
        orderBy:
          "CASE wo.status WHEN 'IN_PROGRESS' THEN 0 WHEN 'DISPATCHED' THEN 1 WHEN 'OPEN' THEN 2 WHEN 'ON_HOLD' THEN 3 ELSE 4 END, wo.scheduled_date ASC, wo.id ASC",
      });

      // Only the consumed parts of the work orders being returned (previously every company's parts were read)
      const woIds = workOrders.map((wo) => Number(wo.id));
      const partsRows: any[] = [];
      for (let i = 0; i < woIds.length; i += 500) {
        const chunk = woIds.slice(i, i + 500);
        partsRows.push(
          ...(await activeDb.queryAll<any>(
            `
              SELECT wop.*, sp.part_number, sp.name as part_name, sp.unit_of_measure
              FROM eam_work_order_parts wop
              JOIN eam_spare_parts sp ON sp.id = wop.spare_part_id
              WHERE wop.work_order_id IN (${chunk.map(() => '?').join(', ')})
              ORDER BY wop.deducted_at DESC
            `,
            chunk
          ))
        );
      }

      const partsByWo = new Map<number, any[]>();
      for (const p of partsRows) {
        const list = partsByWo.get(p.work_order_id) || [];
        list.push(p);
        partsByWo.set(p.work_order_id, list);
      }

      res.json(
        workOrders.map((wo) => ({
          ...wo,
          consumed_parts: partsByWo.get(wo.id) || [],
        }))
      );
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch EAM work orders');
    }
  });

  app.post('/api/eam/work-orders', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const {
        asset_id,
        wo_type = 'PREVENTIVE',
        priority = 'MEDIUM',
        scheduled_date,
        technician_employee_id = null,
        technician_name = null,
        estimated_hours = 2,
        summary,
      } = req.body;
      if (!asset_id || !summary || !scheduled_date) {
        return res
          .status(400)
          .json({ error: 'asset_id, scheduled_date, and summary are required' });
      }
      const asset = await activeDb.queryOne<{ id: number; asset_domain?: string }>(
        'SELECT id, asset_domain FROM assets WHERE id = ? AND company_id = ?',
        [Number(asset_id), companyId]
      );
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found in this company' });
      }
      if (String(asset.asset_domain || 'ITAM').toUpperCase() !== 'EAM') {
        return res.status(400).json({ error: 'EAM Work Orders can only be scheduled on EAM assets (use IT Incidents/Repairs for ITAM hardware).' });
      }

      const now = new Date().toISOString();
      // A-05: linked records must belong to the same legal entity
      await assertReferenceInCompany(activeDb, 'employees', technician_employee_id, Number(companyId), 'technician');
      let resolvedTechName = technician_name;
      if (!resolvedTechName && technician_employee_id) {
        const emp = await activeDb.queryOne<{ display_name: string }>(
          'SELECT display_name FROM employees WHERE id = ? AND company_id = ?',
          [Number(technician_employee_id), companyId]
        );
        resolvedTechName = emp?.display_name || null;
      }
      const initialStatus = resolvedTechName ? 'DISPATCHED' : 'OPEN';

      const created = await activeDb.withTransaction(async (tx) => {
        const woNum = await nextEamCode(tx, companyId, 'EAM_WO', 'WO-2026');
        const newId = await tx.executeInsert(
          `
            INSERT INTO eam_work_orders (
              company_id, wo_number, asset_id, wo_type, priority, status, scheduled_date, dispatched_at,
              technician_employee_id, technician_name, estimated_hours, summary, created_by_user_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          [
            companyId,
            woNum,
            Number(asset_id),
            wo_type,
            priority,
            initialStatus,
            scheduled_date,
            initialStatus === 'DISPATCHED' ? now : null,
            technician_employee_id ? Number(technician_employee_id) : null,
            resolvedTechName,
            Number(estimated_hours) || 2,
            String(summary).trim(),
            user.id,
            now,
            now,
          ]
        );
        return tx.queryOne('SELECT * FROM eam_work_orders WHERE id = ?', [newId]);
      });

      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to create work order');
    }
  });

  app.put('/api/eam/work-orders/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const id = Number(req.params.id);
      const wo = await activeDb.queryOne<any>(
        `SELECT wo.*, a.site_id as asset_site_id
         FROM eam_work_orders wo
         LEFT JOIN assets a ON a.id = wo.asset_id
         WHERE wo.id = ?`,
        [id]
      );
      if (!wo) return res.status(404).json({ error: 'Work order not found' });
      assertTenantAccess(user, wo.company_id, 'work order', { siteId: wo.site_id });

      const {
        status,
        technician_employee_id,
        technician_name,
        actual_hours,
        labor_cost,
        downtime_hours,
        failure_code,
        root_cause,
        completion_notes,
        cancelled_reason,
      } = req.body;
      const requiredPerm =
        status === 'COMPLETED' || status === 'CLOSED'
          ? 'eam.work_orders.close'
          : 'eam.work_orders.update';
      assertPermissionInScope(user, requiredPerm, {
        companyId: wo.company_id,
        siteId: wo.asset_site_id ?? null,
      });

      let techName = technician_name !== undefined ? technician_name : wo.technician_name;
      if (!techName && technician_employee_id) {
        const emp = await activeDb.queryOne<{ display_name: string }>(
          'SELECT display_name FROM employees WHERE id = ? AND company_id = ?',
          [Number(technician_employee_id), wo.company_id]
        );
        techName = emp?.display_name || null;
      }

      const updated = await transitionWorkOrderLifecycle(activeDb, {
        workOrderId: id,
        companyId: Number(wo.company_id),
        status,
        actualHours: actual_hours !== undefined ? Number(actual_hours) : undefined,
        laborCost: labor_cost !== undefined ? Number(labor_cost) : undefined,
        downtimeHours: downtime_hours !== undefined ? Number(downtime_hours) : undefined,
        failureCode: failure_code,
        rootCause: root_cause,
        completionNotes: completion_notes,
        cancelledReason: cancelled_reason,
        technicianName: techName,
        actorUserId: user.id,
      });

      res.json(updated);
    } catch (err) {
      handleRouteError(res, err, 'Failed to update work order');
    }
  });

  app.post('/api/eam/work-orders/:id/consume-part', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const woId = Number(req.params.id);
      const { spare_part_id, quantity_used = 1 } = req.body;
      const wo = await activeDb.queryOne<any>('SELECT * FROM eam_work_orders WHERE id = ?', [woId]);
      if (!wo) return res.status(404).json({ error: 'Work order not found' });
      assertTenantAccess(user, wo.company_id, 'work order', { siteId: wo.site_id });

      const result = await issueSparePartToWorkOrder(activeDb, {
        companyId: Number(wo.company_id),
        workOrderId: woId,
        sparePartId: Number(spare_part_id),
        quantity: Number(quantity_used),
        actorUserId: user.id,
      });

      res.json(result);
    } catch (err) {
      handleRouteError(res, err, 'Failed to deduct spare part');
    }
  });

  // 5. Vendor RMA & Manufacturer Recall Tracking
  app.get('/api/eam/rma-recalls', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const rows = await activeDb.queryAll(
        `
          SELECT r.*, a.asset_number, a.name as asset_name, a.serial_number as current_serial,
                 v.name as vendor_name
          FROM eam_rma_recalls r
          JOIN assets a ON a.id = r.asset_id AND a.asset_domain = 'EAM'
          LEFT JOIN vendors v ON v.id = r.vendor_id
          ${companyId ? 'WHERE r.company_id = ?' : ''}
          ORDER BY CASE r.status WHEN 'CLOSED' THEN 1 ELSE 0 END, r.opened_at DESC
        `,
        companyId ? [companyId] : []
      );
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch RMA and recall records');
    }
  });

  app.post('/api/eam/rma-recalls', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const {
        record_type = 'RMA',
        asset_id,
        vendor_id = null,
        recall_reference = '',
        issue_summary,
        notes = '',
      } = req.body;
      if (!asset_id || !issue_summary) {
        return res.status(400).json({ error: 'asset_id and issue_summary are required' });
      }
      const asset = await activeDb.queryOne<{ id: number; asset_domain?: string }>(
        'SELECT id, asset_domain FROM assets WHERE id = ? AND company_id = ?',
        [Number(asset_id), companyId]
      );
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found in this company' });
      }
      if (String(asset.asset_domain || 'ITAM').toUpperCase() !== 'EAM') {
        return res.status(400).json({ error: 'EAM RMA & Recall records can only target EAM equipment.' });
      }
      const now = new Date().toISOString();
      const prefix = record_type === 'MANUFACTURER_RECALL' ? 'RCL-2026' : 'RMA-2026';

      const created = await activeDb.withTransaction(async (tx) => {
        const rmaNum = await nextEamCode(tx, companyId, 'EAM_RMA', prefix);
        const newId = await tx.executeInsert(
          `
            INSERT INTO eam_rma_recalls (
              company_id, rma_number, record_type, asset_id, vendor_id, recall_reference,
              issue_summary, status, opened_at, notes, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'INITIATED', ?, ?, ?)
          `,
          [
            companyId,
            rmaNum,
            record_type,
            Number(asset_id),
            vendor_id || null,
            recall_reference || null,
            String(issue_summary).trim(),
            now.split('T')[0],
            notes,
            now,
          ]
        );
        return tx.queryOne('SELECT * FROM eam_rma_recalls WHERE id = ?', [newId]);
      });

      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to create RMA/recall record');
    }
  });

  app.put('/api/eam/rma-recalls/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const id = Number(req.params.id);
      const rma = await activeDb.queryOne<any>('SELECT * FROM eam_rma_recalls WHERE id = ?', [id]);
      if (!rma) return res.status(404).json({ error: 'RMA/Recall record not found' });
      assertTenantAccess(user, rma.company_id, 'RMA/Recall record', { siteId: rma.site_id });

      const { status, replacement_serial, notes } = req.body;
      const now = new Date().toISOString();
      const closedAt = status === 'CLOSED' ? now.split('T')[0] : rma.closed_at;

      const updated = await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          `
            UPDATE eam_rma_recalls
            SET status = COALESCE(?, status),
                replacement_serial = COALESCE(?, replacement_serial),
                notes = COALESCE(?, notes),
                closed_at = ?,
                updated_at = ?
            WHERE id = ?
          `,
          [status || null, replacement_serial ?? null, notes ?? null, closedAt, now, id]
        );

        if (replacement_serial && (status === 'REPLACED' || status === 'CLOSED')) {
          await tx.execute(
            'UPDATE assets SET serial_number = ?, updated_at = ?, updated_by_user_id = ? WHERE id = ?',
            [String(replacement_serial).trim(), now, user.id, rma.asset_id]
          );
        }
        if (status) {
          await syncAssetStatusForRmaTx(tx, Number(rma.asset_id), String(status), user.id);
        }
        return tx.queryOne('SELECT * FROM eam_rma_recalls WHERE id = ?', [id]);
      });

      res.json(updated);
    } catch (err) {
      handleRouteError(res, err, 'Failed to update RMA/recall record');
    }
  });

  app.get('/api/eam/pm-schedules', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const rows = await listPmSchedules(activeDb, companyId);
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch PM schedules');
    }
  });

  app.post('/api/eam/pm-schedules', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const created = await createPmSchedule(activeDb, {
        companyId,
        assetId: Number(req.body.asset_id),
        title: req.body.title,
        woType: req.body.wo_type,
        triggerType: req.body.trigger_type,
        frequencyDays: req.body.frequency_days,
        nextDueDate: req.body.next_due_date,
        meterInterval: req.body.meter_interval,
        nextDueMeter: req.body.next_due_meter,
        leadTimeDays: req.body.lead_time_days,
        estimatedHours: req.body.estimated_hours,
        priority: req.body.priority,
        checklist: req.body.checklist,
        actorUserId: user.id,
      });
      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to create PM schedule');
    }
  });

  app.post('/api/eam/pm-schedules/generate-due', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const result = await generateDuePmWorkOrders(activeDb, {
        companyId,
        asOfDate: req.body.as_of_date,
        actorUserId: user.id,
      });
      res.json(result);
    } catch (err) {
      handleRouteError(res, err, 'Failed to generate due PM work orders');
    }
  });

  app.get('/api/eam/work-orders/:id/tasks', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const wo = await activeDb.queryOne<any>('SELECT company_id FROM eam_work_orders WHERE id = ?', [
        Number(req.params.id),
      ]);
      if (!wo) return res.status(404).json({ error: 'Work order not found' });
      assertTenantAccess(user, wo.company_id, 'work order', { siteId: wo.site_id });
      const tasks = await listWorkOrderTasks(activeDb, Number(wo.company_id), Number(req.params.id));
      res.json(tasks);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch work order tasks');
    }
  });

  app.post('/api/eam/work-orders/:id/tasks', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const wo = await activeDb.queryOne<any>('SELECT company_id FROM eam_work_orders WHERE id = ?', [
        Number(req.params.id),
      ]);
      if (!wo) return res.status(404).json({ error: 'Work order not found' });
      assertTenantAccess(user, wo.company_id, 'work order', { siteId: wo.site_id });
      const task = await addWorkOrderTask(
        activeDb,
        Number(wo.company_id),
        Number(req.params.id),
        req.body.task_title,
        req.body.notes
      );
      res.status(201).json(task);
    } catch (err) {
      handleRouteError(res, err, 'Failed to add work order task');
    }
  });

  app.put('/api/eam/work-orders/:id/tasks/:taskId', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const wo = await activeDb.queryOne<any>('SELECT company_id FROM eam_work_orders WHERE id = ?', [
        Number(req.params.id),
      ]);
      if (!wo) return res.status(404).json({ error: 'Work order not found' });
      assertTenantAccess(user, wo.company_id, 'work order', { siteId: wo.site_id });
      const updated = await updateWorkOrderTask(activeDb, {
        companyId: Number(wo.company_id),
        workOrderId: Number(req.params.id),
        taskId: Number(req.params.taskId),
        isCompleted: Boolean(req.body.is_completed),
        notes: req.body.notes,
        actorUserId: user.id,
      });
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err, 'Failed to update work order task');
    }
  });

  app.post('/api/eam/work-orders/:id/return-part', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const woId = Number(req.params.id);
      const wo = await activeDb.queryOne<any>('SELECT company_id FROM eam_work_orders WHERE id = ?', [woId]);
      if (!wo) return res.status(404).json({ error: 'Work order not found' });
      assertTenantAccess(user, wo.company_id, 'work order', { siteId: wo.site_id });

      const result = await returnSparePartFromWorkOrder(activeDb, {
        companyId: Number(wo.company_id),
        workOrderId: woId,
        sparePartId: Number(req.body.spare_part_id),
        quantity: Number(req.body.quantity || 1),
        reason: req.body.reason,
        actorUserId: user.id,
      });
      res.json(result);
    } catch (err) {
      handleRouteError(res, err, 'Failed to return spare part from work order');
    }
  });

  app.get('/api/eam/spare-parts/movements', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const sparePartId = req.query.spare_part_id ? Number(req.query.spare_part_id) : undefined;
      const rows = await listSparePartMovements(activeDb, companyId, sparePartId);
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch spare part movement ledger');
    }
  });

  app.get('/api/eam/reliability-metrics', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const metrics = await computeEamReliabilityMetrics(activeDb, companyId);
      res.json(metrics);
    } catch (err) {
      handleRouteError(res, err, 'Failed to compute EAM reliability metrics');
    }
  });

  app.post('/api/eam/rma-recalls/campaign', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      // A-05: linked records must belong to the same legal entity
      await assertVendorInScope(activeDb, req.body.vendor_id, Number(companyId));
      const result = await initiateRecallCampaign(activeDb, {
        companyId,
        recallReference: req.body.recall_reference,
        manufacturer: req.body.manufacturer,
        model: req.body.model,
        issueSummary: req.body.issue_summary,
        vendorId: req.body.vendor_id ? Number(req.body.vendor_id) : null,
        notes: req.body.notes,
        actorUserId: user.id,
      });
      res.status(201).json(result);
    } catch (err) {
      handleRouteError(res, err, 'Failed to initiate manufacturer recall campaign');
    }
  });
}
