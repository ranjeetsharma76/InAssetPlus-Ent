/**
 * Module A: IT Asset Management (ITAM — HAM & SAM) Express Routes
 * Hardware Asset Profiles, Software License Pools & Reclamation,
 * Employee Onboarding/Offboarding Workflows, and IT Incident Linking
 */
import { assertReferenceInCompany, assertVendorInScope } from './security/referenceIntegrity.ts';
import { Express, Request, Response } from 'express';
import { getActiveDb } from './database/providerRegistry.ts';
import { ITransactionContext } from './database/types.ts';
import { buildUpsertSql, greatestExpr } from './database/dialectSql.ts';
import {
  AuthenticatedUser,
  resolveTenantCompanyId,
  assertTenantAccess,
  handleRouteError,
} from './authHelpers.ts';
import {
  computeIncidentSlaDueAt,
  computeSamComplianceSummary,
  createCmdbRelationship,
  deactivateCmdbRelationship,
  executeBatchLicenseReclamation,
  ingestHardwareDiscoveryBatch,
  listCmdbRelationships,
  listDiscoveryRuns,
  listSamReclamationPolicies,
  maskLicenseKey,
  runIdleLicenseReclamationScan,
  upsertSamReclamationPolicy,
} from './services/itamEnterpriseService.ts';
import { appendAuditLog } from './services/auditLedgerService.ts';
import { queryListPage, readListPage } from './utils/listPaging.ts';

async function nextItamCode(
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

async function recalcLicenseCompliance(dbCtx: ITransactionContext, licenseId: number): Promise<void> {
  const lic = await dbCtx.queryOne<any>('SELECT * FROM itam_software_licenses WHERE id = ?', [
    licenseId,
  ]);
  if (!lic) return;
  let status = 'COMPLIANT';
  if (Number(lic.allocated_seats) > Number(lic.total_seats)) {
    status = 'OVER_ALLOCATED';
  } else if (lic.renewal_date) {
    const daysLeft = Math.ceil(
      (new Date(lic.renewal_date).getTime() - Date.now()) / (1000 * 60 * 60 * 24)
    );
    if (daysLeft < 0) status = 'EXPIRED';
    else if (daysLeft <= 60) status = 'EXPIRING_SOON';
  }
  await dbCtx.execute(
    'UPDATE itam_software_licenses SET compliance_status = ?, updated_at = ? WHERE id = ?',
    [status, new Date().toISOString(), licenseId]
  );
}

export function registerItamRoutes(app: Express) {
  // 1. Hardware Asset Management (HAM) List
  app.get('/api/itam/hardware', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const rows = await queryListPage(activeDb, res, readListPage(req.query), {
        selectSql: `
          SELECT
            a.id, a.company_id, a.asset_number, a.asset_tag, a.name, a.serial_number,
            a.manufacturer, a.model, a.hostname, a.status, a.ownership_type, a.purchase_order_number as po_number, a.acquisition_date,
            CAST(a.acquisition_cost AS DECIMAL(18, 4)) as acquisition_cost, a.warranty_end_date,
            a.site_id, a.department_id, a.assigned_employee_id, a.stockroom_id, a.contract_id,
            ct.contract_number, ct.title as contract_title, ct.contract_type,
            c.name as category_name, s.name as site_name, d.name as department_name,
            e.display_name as assigned_employee_name, v.name as vendor_name, sr.name as stockroom_name,
            hp.os_name, hp.os_version, hp.firmware_version, hp.ip_address, hp.mac_address,
            hp.cpu_spec, hp.ram_gb, hp.storage_gb, hp.mdm_enrolled,
            COALESCE(hp.compliance_status, 'UNKNOWN') as compliance_status, hp.last_discovery_at
          FROM assets a
          LEFT JOIN itam_hardware_profiles hp ON hp.asset_id = a.id
          LEFT JOIN contracts ct ON ct.id = a.contract_id
          LEFT JOIN asset_categories c ON c.id = a.category_id
          LEFT JOIN sites s ON s.id = a.site_id
          LEFT JOIN departments d ON d.id = a.department_id
          LEFT JOIN employees e ON e.id = a.assigned_employee_id
          LEFT JOIN vendors v ON v.id = a.acquisition_vendor_id
          LEFT JOIN stockrooms sr ON sr.id = a.stockroom_id
          WHERE a.asset_domain = 'ITAM' ${companyId ? 'AND a.company_id = ?' : ''}
        `,
        params: companyId ? [companyId] : [],
        orderBy: 'a.id DESC',
      });
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch ITAM hardware register');
    }
  });

  // Update HAM Technical Profile + Hostname
  app.put('/api/itam/hardware/:assetId', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const assetId = Number(req.params.assetId);
      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) return res.status(404).json({ error: 'Asset not found' });
      assertTenantAccess(user, asset.company_id, 'IT asset', { siteId: asset.site_id });
      if (String(asset.asset_domain || 'ITAM').toUpperCase() !== 'ITAM') {
        return res.status(400).json({ error: 'Target asset belongs to EAM domain and cannot be managed as ITAM hardware.' });
      }

      const {
        hostname,
        os_name,
        os_version,
        firmware_version,
        ip_address,
        mac_address,
        cpu_spec,
        ram_gb,
        storage_gb,
        mdm_enrolled,
        compliance_status,
        stockroom_id,
        contract_id,
        ownership_type,
      } = req.body;

      const validOwnership =
        ownership_type === 'OWNED' || ownership_type === 'LEASED' || ownership_type === 'RENTED'
          ? ownership_type
          : undefined;

      // A-05: linked stockroom and contract must belong to the asset's own legal entity
      if (stockroom_id !== undefined) {
        await assertReferenceInCompany(activeDb, 'stockrooms', stockroom_id, Number(asset.company_id), 'stockroom');
      }
      if (contract_id !== undefined) {
        await assertReferenceInCompany(activeDb, 'contracts', contract_id, Number(asset.company_id), 'contract');
      }

      const now = new Date().toISOString();
      await activeDb.withTransaction(async (tx) => {
        if (
          hostname !== undefined ||
          stockroom_id !== undefined ||
          contract_id !== undefined ||
          validOwnership !== undefined
        ) {
          await tx.execute(
            `
              UPDATE assets
              SET hostname = COALESCE(?, hostname),
                  stockroom_id = ?,
                  contract_id = ?,
                  ownership_type = ?,
                  updated_at = ?,
                  updated_by_user_id = ?
              WHERE id = ?
            `,
            [
              hostname ?? null,
              stockroom_id !== undefined ? stockroom_id || null : asset.stockroom_id,
              contract_id !== undefined ? contract_id || null : asset.contract_id,
              validOwnership ?? asset.ownership_type ?? 'OWNED',
              now,
              user.id,
              assetId,
            ]
          );
        }

        const upsert = buildUpsertSql(tx.dialect, {
          table: 'itam_hardware_profiles',
          columns: [
            'asset_id',
            'os_name',
            'os_version',
            'firmware_version',
            'ip_address',
            'mac_address',
            'cpu_spec',
            'ram_gb',
            'storage_gb',
            'mdm_enrolled',
            'compliance_status',
            'last_discovery_at',
            'updated_at',
          ],
          conflictColumns: ['asset_id'],
        });
        await tx.execute(
          upsert.sql,
          upsert.buildParams({
            asset_id: assetId,
            os_name: os_name || null,
            os_version: os_version || null,
            firmware_version: firmware_version || null,
            ip_address: ip_address || null,
            mac_address: mac_address || null,
            cpu_spec: cpu_spec || null,
            ram_gb: ram_gb ? Number(ram_gb) : null,
            storage_gb: storage_gb ? Number(storage_gb) : null,
            mdm_enrolled: mdm_enrolled ? 1 : 0,
            compliance_status: compliance_status || 'COMPLIANT',
            last_discovery_at: now,
            updated_at: now,
          })
        );
      });

      res.json({ success: true });
    } catch (err) {
      handleRouteError(res, err, 'Failed to update ITAM hardware profile');
    }
  });

  // 2. Software Asset Management (SAM) Licenses & Allocations
  app.get('/api/itam/software', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const params = companyId ? [companyId] : [];

      const licenses = await activeDb.queryAll(
        `
          SELECT l.*, v.name as vendor_name, c.contract_number
          FROM itam_software_licenses l
          LEFT JOIN vendors v ON v.id = l.vendor_id
          LEFT JOIN contracts c ON c.id = l.contract_id
          ${companyId ? 'WHERE l.company_id = ?' : ''}
          ORDER BY l.software_name ASC
        `,
        params
      );

      const allocations = await activeDb.queryAll(
        `
          SELECT sa.*, l.software_name, l.unit_cost, e.display_name as employee_name, e.employee_number,
                 a.asset_number as hardware_asset_number, a.name as hardware_asset_name
          FROM itam_software_allocations sa
          JOIN itam_software_licenses l ON l.id = sa.license_id
          JOIN employees e ON e.id = sa.employee_id
          LEFT JOIN assets a ON a.id = sa.hardware_asset_id
          ${companyId ? 'WHERE sa.company_id = ?' : ''}
          ORDER BY CASE sa.status WHEN 'RECLAIM_CANDIDATE' THEN 0 WHEN 'ACTIVE' THEN 1 ELSE 2 END, sa.assigned_at DESC
        `,
        params
      );

      const maskedLicenses = (licenses as any[]).map((lic) => ({
        ...lic,
        has_license_key: Boolean(lic.license_key),
        license_key: maskLicenseKey(lic.license_key),
      }));

      res.json({ licenses: maskedLicenses, allocations });
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch SAM software licenses');
    }
  });

  app.post('/api/itam/software', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const {
        software_name,
        publisher,
        version = '',
        license_type = 'PER_SEAT',
        license_key = '',
        total_seats = 10,
        unit_cost = 0,
        renewal_date = null,
        vendor_id = null,
        contract_id = null,
        notes = null,
      } = req.body;
      if (!software_name || !publisher) {
        return res.status(400).json({ error: 'software_name and publisher are required' });
      }
      // A-05: linked records must belong to the same legal entity
      await assertVendorInScope(activeDb, vendor_id, Number(companyId));
      await assertReferenceInCompany(activeDb, 'contracts', contract_id, Number(companyId), 'contract');
      const now = new Date().toISOString();

      const created = await activeDb.withTransaction(async (tx) => {
        const id = await tx.executeInsert(
          `
            INSERT INTO itam_software_licenses (
              company_id, software_name, publisher, version, license_type, license_key,
              total_seats, allocated_seats, unit_cost, renewal_date, vendor_id, contract_id,
              compliance_status, notes, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'COMPLIANT', ?, ?, ?)
          `,
          [
            companyId,
            String(software_name).trim(),
            String(publisher).trim(),
            version,
            license_type,
            license_key || null,
            Math.max(1, Number(total_seats) || 1),
            Number(unit_cost) || 0,
            renewal_date || null,
            vendor_id || null,
            contract_id || null,
            notes,
            now,
            now,
          ]
        );
        await recalcLicenseCompliance(tx, Number(id));
        return tx.queryOne('SELECT * FROM itam_software_licenses WHERE id = ?', [id]);
      });

      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to create software license');
    }
  });

  app.post('/api/itam/software/:id/allocate', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const licenseId = Number(req.params.id);
      const { employee_id, hardware_asset_id = null } = req.body;
      const lic = await activeDb.queryOne<any>('SELECT * FROM itam_software_licenses WHERE id = ?', [
        licenseId,
      ]);
      if (!lic) return res.status(404).json({ error: 'Software license not found' });
      assertTenantAccess(user, lic.company_id, 'software license', { siteId: lic.site_id });
      if (!employee_id) return res.status(400).json({ error: 'employee_id is required' });

      const emp = await activeDb.queryOne<{ id: number; company_id: number }>(
        'SELECT id, company_id FROM employees WHERE id = ? AND company_id = ?',
        [Number(employee_id), lic.company_id]
      );
      if (!emp) {
        return res.status(404).json({ error: 'Employee not found in this company' });
      }

      if (hardware_asset_id) {
        const hw = await activeDb.queryOne<{ id: number; asset_domain?: string }>(
          'SELECT id, asset_domain FROM assets WHERE id = ? AND company_id = ?',
          [Number(hardware_asset_id), lic.company_id]
        );
        if (!hw) {
          return res.status(404).json({ error: 'Hardware asset not found in this company' });
        }
        if (String(hw.asset_domain || 'ITAM').toUpperCase() !== 'ITAM') {
          return res.status(400).json({ error: 'Software licenses can only be linked to ITAM hardware assets.' });
        }
      }

      const duplicateSeat = await activeDb.queryOne<{ id: number }>(
        `SELECT id FROM itam_software_allocations
         WHERE company_id = ? AND license_id = ? AND employee_id = ? AND status IN ('ACTIVE','RECLAIM_CANDIDATE')`,
        [lic.company_id, licenseId, Number(employee_id)]
      );
      if (duplicateSeat) {
        return res
          .status(409)
          .json({ error: 'Employee already holds an active seat for this software license' });
      }

      const now = new Date().toISOString();
      const today = now.split('T')[0];

      await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          `
            INSERT INTO itam_software_allocations (company_id, license_id, employee_id, hardware_asset_id, assigned_at, last_used_at, status)
            VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE')
          `,
          [
            lic.company_id,
            licenseId,
            Number(employee_id),
            hardware_asset_id ? Number(hardware_asset_id) : null,
            today,
            today,
          ]
        );

        await tx.execute(
          'UPDATE itam_software_licenses SET allocated_seats = allocated_seats + 1, updated_at = ? WHERE id = ?',
          [now, licenseId]
        );
        await recalcLicenseCompliance(tx, licenseId);
      });

      res.status(201).json({ success: true });
    } catch (err) {
      handleRouteError(res, err, 'Failed to allocate software license');
    }
  });

  // 1-Click License Reclamation
  app.post('/api/itam/allocations/:id/reclaim', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const allocId = Number(req.params.id);
      const alloc = await activeDb.queryOne<any>(
        'SELECT * FROM itam_software_allocations WHERE id = ?',
        [allocId]
      );
      if (!alloc) return res.status(404).json({ error: 'Allocation record not found' });
      assertTenantAccess(user, alloc.company_id, 'software allocation');
      if (alloc.status === 'RECLAIMED') {
        return res.status(400).json({ error: 'License seat has already been reclaimed' });
      }
      const now = new Date().toISOString();
      const reason = req.body.reason || 'Reclaimed via SAM Idle License Reclamation workflow';

      await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          `
            UPDATE itam_software_allocations
            SET status = 'RECLAIMED', reclaimed_at = ?, reclaim_reason = ?
            WHERE id = ?
          `,
          [now, reason, allocId]
        );

        const decSeatExpr = greatestExpr(tx.dialect, '0', 'allocated_seats - 1');
        await tx.execute(
          `UPDATE itam_software_licenses SET allocated_seats = ${decSeatExpr}, updated_at = ? WHERE id = ?`,
          [now, alloc.license_id]
        );
        await recalcLicenseCompliance(tx, alloc.license_id);

        await appendAuditLog(tx, {
          companyId: Number(alloc.company_id),
          targetType: 'SOFTWARE_LICENSE',
          targetId: Number(alloc.license_id),
          eventType: 'LICENSE_RECLAIMED',
          actorUserId: user.id,
          occurredAt: now,
          reason,
        });
      });

      res.json({ success: true });
    } catch (err) {
      handleRouteError(res, err, 'Failed to reclaim software license');
    }
  });

  // 3. Employee Onboarding / Offboarding Provisioning Workflows
  app.get('/api/itam/workflows', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const rows = await activeDb.queryAll(
        `
          SELECT wf.*, e.display_name as employee_name, e.employee_number, d.name as department_name,
                 u.display_name as assigned_to_name
          FROM itam_lifecycle_workflows wf
          JOIN employees e ON e.id = wf.employee_id
          LEFT JOIN departments d ON d.id = wf.department_id
          LEFT JOIN users u ON u.id = wf.assigned_to_user_id
          ${companyId ? 'WHERE wf.company_id = ?' : ''}
          ORDER BY CASE wf.status WHEN 'PENDING' THEN 0 WHEN 'IN_PROGRESS' THEN 1 ELSE 2 END, wf.target_date ASC
        `,
        companyId ? [companyId] : []
      );
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch ITAM lifecycle workflows');
    }
  });

  app.post('/api/itam/workflows', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const {
        workflow_type = 'ONBOARDING',
        employee_id,
        department_id = null,
        target_date,
        hardware_asset_ids = [],
        license_ids = [],
        notes = '',
      } = req.body;
      if (!employee_id || !target_date) {
        return res.status(400).json({ error: 'employee_id and target_date are required' });
      }
      const now = new Date().toISOString();
      const checklist =
        workflow_type === 'ONBOARDING'
          ? [
              { step: 'Issue Hardware Asset(s) from IT Stockroom', done: false },
              { step: 'Allocate Software License Entitlements', done: false },
              { step: 'Confirm MDM Enrollment & Security Baseline', done: false },
            ]
          : [
              { step: 'Recover Assigned Corporate Hardware to Stockroom', done: false },
              { step: 'Reclaim Active Software Licenses', done: false },
              { step: 'Revoke Network & Endpoint Certificates', done: false },
            ];

      const created = await activeDb.withTransaction(async (tx) => {
        const wfNum = await nextItamCode(tx, companyId, 'ITAM_WORKFLOW', 'ITWF-2026');
        const newId = await tx.executeInsert(
          `
            INSERT INTO itam_lifecycle_workflows (
              company_id, workflow_number, workflow_type, employee_id, department_id, target_date, status,
              hardware_asset_ids_json, license_ids_json, checklist_json, assigned_to_user_id, notes, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?)
          `,
          [
            companyId,
            wfNum,
            workflow_type,
            Number(employee_id),
            department_id || null,
            target_date,
            JSON.stringify(hardware_asset_ids),
            JSON.stringify(license_ids),
            JSON.stringify(checklist),
            user.id,
            notes,
            now,
            now,
          ]
        );
        return tx.queryOne('SELECT * FROM itam_lifecycle_workflows WHERE id = ?', [newId]);
      });

      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to create lifecycle workflow');
    }
  });

  // Execute Onboarding (issue hardware + grant licenses) or Offboarding (return hardware + reclaim licenses)
  app.post('/api/itam/workflows/:id/execute', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const id = Number(req.params.id);
      const wf = await activeDb.queryOne<any>(
        'SELECT * FROM itam_lifecycle_workflows WHERE id = ?',
        [id]
      );
      if (!wf) return res.status(404).json({ error: 'Workflow not found' });
      assertTenantAccess(user, wf.company_id, 'lifecycle workflow');
      if (wf.status === 'COMPLETED') {
        return res.status(400).json({ error: 'Workflow already completed' });
      }

      const now = new Date().toISOString();
      const today = now.split('T')[0];

      const outcome = await activeDb.withTransaction(async (tx) => {
        let assetsAffected = 0;
        let licensesAffected = 0;

        if (wf.workflow_type === 'ONBOARDING') {
          const hwIds: number[] = JSON.parse(wf.hardware_asset_ids_json || '[]');
          const licIds: number[] = JSON.parse(wf.license_ids_json || '[]');

          for (const assetId of hwIds) {
            const a = await tx.queryOne<any>(
              "SELECT id, status FROM assets WHERE id = ? AND company_id = ? AND COALESCE(asset_domain, 'ITAM') = 'ITAM'",
              [assetId, wf.company_id]
            );
            if (a && a.status !== 'DISPOSED') {
              await tx.execute(
                "UPDATE assets SET status = 'IN_USE', assigned_employee_id = ?, stockroom_id = NULL, updated_at = ?, updated_by_user_id = ? WHERE id = ?",
                [wf.employee_id, now, user.id, assetId]
              );
              await tx.execute(
                `
                  INSERT INTO asset_custody_events (company_id, asset_id, event_type, to_employee_id, effective_at, notes, actor_user_id, created_at)
                  VALUES (?, ?, 'ISSUE', ?, ?, ?, ?, ?)
                `,
                [
                  wf.company_id,
                  assetId,
                  wf.employee_id,
                  now,
                  `Provisioned via ${wf.workflow_number}`,
                  user.id,
                  now,
                ]
              );
              assetsAffected++;
            }
          }

          for (const licId of licIds) {
            const lic = await tx.queryOne<{ id: number }>(
              'SELECT id FROM itam_software_licenses WHERE id = ? AND company_id = ?',
              [licId, wf.company_id]
            );
            if (lic) {
              await tx.execute(
                `
                  INSERT INTO itam_software_allocations (company_id, license_id, employee_id, hardware_asset_id, assigned_at, last_used_at, status)
                  VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE')
                `,
                [wf.company_id, licId, wf.employee_id, hwIds[0] || null, today, today]
              );
              await tx.execute(
                'UPDATE itam_software_licenses SET allocated_seats = allocated_seats + 1, updated_at = ? WHERE id = ?',
                [now, licId]
              );
              await recalcLicenseCompliance(tx, licId);
              licensesAffected++;
            }
          }
        } else {
          // OFFBOARDING: return all ITAM hardware assigned to employee back to IT Stockroom + reclaim all active software licenses
          const itStockroom = await tx.queryOne<{ id: number }>(
            "SELECT id FROM stockrooms WHERE company_id = ? AND stockroom_type = 'IT_STOCKROOM' ORDER BY id ASC LIMIT 1",
            [wf.company_id]
          );

          const empAssets = await tx.queryAll<{ id: number }>(
            "SELECT id FROM assets WHERE company_id = ? AND asset_domain = 'ITAM' AND assigned_employee_id = ? AND status = 'IN_USE'",
            [wf.company_id, wf.employee_id]
          );

          for (const a of empAssets) {
            await tx.execute(
              "UPDATE assets SET status = 'IN_STOCK', assigned_employee_id = NULL, stockroom_id = ?, updated_at = ?, updated_by_user_id = ? WHERE id = ?",
              [itStockroom?.id || null, now, user.id, a.id]
            );
            await tx.execute(
              `
                INSERT INTO asset_custody_events (company_id, asset_id, event_type, from_employee_id, effective_at, return_condition, notes, actor_user_id, created_at)
                VALUES (?, ?, 'RETURN', ?, ?, 'GOOD', ?, ?, ?)
              `,
              [
                wf.company_id,
                a.id,
                wf.employee_id,
                now,
                `Recovered via ${wf.workflow_number}`,
                user.id,
                now,
              ]
            );
            assetsAffected++;
          }

          const empAllocs = await tx.queryAll<{ id: number; license_id: number }>(
            "SELECT id, license_id FROM itam_software_allocations WHERE company_id = ? AND employee_id = ? AND status != 'RECLAIMED'",
            [wf.company_id, wf.employee_id]
          );

          const decSeatExpr = greatestExpr(tx.dialect, '0', 'allocated_seats - 1');
          for (const alloc of empAllocs) {
            await tx.execute(
              "UPDATE itam_software_allocations SET status = 'RECLAIMED', reclaimed_at = ?, reclaim_reason = ? WHERE id = ?",
              [now, `Offboarding workflow ${wf.workflow_number}`, alloc.id]
            );
            await tx.execute(
              `UPDATE itam_software_licenses SET allocated_seats = ${decSeatExpr}, updated_at = ? WHERE id = ?`,
              [now, alloc.license_id]
            );
            await recalcLicenseCompliance(tx, alloc.license_id);
            licensesAffected++;
          }
        }

        const completedChecklist = (
          JSON.parse(wf.checklist_json || '[]') as Array<{ step: string; done: boolean }>
        ).map((item) => ({
          ...item,
          done: true,
        }));

        await tx.execute(
          `
            UPDATE itam_lifecycle_workflows
            SET status = 'COMPLETED', checklist_json = ?, completed_at = ?, updated_at = ?
            WHERE id = ?
          `,
          [JSON.stringify(completedChecklist), now, now, id]
        );

        await appendAuditLog(tx, {
          companyId: Number(wf.company_id),
          targetType: 'ITAM_WORKFLOW',
          targetId: id,
          eventType: `ITAM_${wf.workflow_type}_COMPLETED`,
          actorUserId: user.id,
          occurredAt: now,
          reason: `${wf.workflow_number} executed: ${assetsAffected} hardware asset(s), ${licensesAffected} license seat(s)`,
        });

        return { assets_affected: assetsAffected, licenses_affected: licensesAffected };
      });

      res.json({ success: true, ...outcome });
    } catch (err) {
      handleRouteError(res, err, 'Failed to execute ITAM workflow');
    }
  });

  // 4. IT Tickets & Incidents Linked to Base Assets
  app.get('/api/itam/incidents', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const rows = await activeDb.queryAll(
        `
          SELECT inc.*, a.asset_number, a.name as asset_name, a.hostname,
                 e.display_name as reporter_name, u.display_name as assignee_name
          FROM itam_incidents inc
          JOIN assets a ON a.id = inc.asset_id AND COALESCE(a.asset_domain, 'ITAM') = 'ITAM'
          LEFT JOIN employees e ON e.id = inc.reported_by_employee_id
          LEFT JOIN users u ON u.id = inc.assigned_to_user_id
          ${companyId ? 'WHERE inc.company_id = ?' : ''}
          ORDER BY CASE inc.status WHEN 'OPEN' THEN 0 WHEN 'IN_PROGRESS' THEN 1 WHEN 'RESOLVED' THEN 2 ELSE 3 END, inc.opened_at DESC
        `,
        companyId ? [companyId] : []
      );
      const nowMs = Date.now();
      const enriched = (rows as any[]).map((inc) => {
        const slaDueAt = inc.sla_due_at || computeIncidentSlaDueAt(inc.priority, inc.opened_at);
        const isClosed = inc.status === 'RESOLVED' || inc.status === 'CLOSED';
        const refMs = isClosed && inc.resolved_at ? Date.parse(inc.resolved_at) : nowMs;
        const breached = Number.isFinite(Date.parse(slaDueAt)) && refMs > Date.parse(slaDueAt) ? 1 : 0;
        return { ...inc, sla_due_at: slaDueAt, sla_breached: breached };
      });
      res.json(enriched);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch IT incidents');
    }
  });

  app.post('/api/itam/incidents', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const {
        asset_id,
        reported_by_employee_id = null,
        category = 'HARDWARE_FAULT',
        priority = 'P3',
        title,
        description = '',
      } = req.body;
      if (!asset_id || !title) {
        return res.status(400).json({ error: 'asset_id and title are required' });
      }
      const asset = await activeDb.queryOne<{ id: number; asset_domain?: string }>(
        'SELECT id, asset_domain FROM assets WHERE id = ? AND company_id = ?',
        [Number(asset_id), companyId]
      );
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found in this company' });
      }
      if (String(asset.asset_domain || 'ITAM').toUpperCase() !== 'ITAM') {
        return res.status(400).json({ error: 'IT Incidents can only be logged against ITAM assets (use EAM Work Orders for industrial assets).' });
      }
      if (reported_by_employee_id) {
        const emp = await activeDb.queryOne<{ id: number }>(
          'SELECT id FROM employees WHERE id = ? AND company_id = ?',
          [Number(reported_by_employee_id), companyId]
        );
        if (!emp) {
          return res.status(404).json({ error: 'Reporting employee not found in this company' });
        }
      }

      const now = new Date().toISOString();
      const slaDueAt = computeIncidentSlaDueAt(String(priority), now);

      const created = await activeDb.withTransaction(async (tx) => {
        const ticketNum = await nextItamCode(tx, companyId, 'ITAM_INCIDENT', 'INC-2026');
        const newId = await tx.executeInsert(
          `
            INSERT INTO itam_incidents (
              company_id, ticket_number, asset_id, reported_by_employee_id, assigned_to_user_id,
              category, priority, status, title, description, opened_at, sla_due_at, sla_breached, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, 0, ?)
          `,
          [
            companyId,
            ticketNum,
            Number(asset_id),
            reported_by_employee_id ? Number(reported_by_employee_id) : null,
            user.id,
            category,
            priority,
            String(title).trim(),
            description,
            now,
            slaDueAt,
            now,
          ]
        );
        return tx.queryOne('SELECT * FROM itam_incidents WHERE id = ?', [newId]);
      });

      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to create IT incident');
    }
  });

  app.put('/api/itam/incidents/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const id = Number(req.params.id);
      const inc = await activeDb.queryOne<any>('SELECT * FROM itam_incidents WHERE id = ?', [id]);
      if (!inc) return res.status(404).json({ error: 'Incident not found' });
      assertTenantAccess(user, inc.company_id, 'IT incident', { siteId: inc.site_id });

      const { status, priority, resolution_notes } = req.body;
      const now = new Date().toISOString();
      const resolvedAt = status === 'RESOLVED' || status === 'CLOSED' ? inc.resolved_at || now : null;
      const effPriority = priority || inc.priority;
      const slaDueAt = inc.sla_due_at || computeIncidentSlaDueAt(effPriority, inc.opened_at);
      const refMs = resolvedAt ? Date.parse(resolvedAt) : Date.now();
      const slaBreached = Number.isFinite(Date.parse(slaDueAt)) && refMs > Date.parse(slaDueAt) ? 1 : 0;

      await activeDb.execute(
        `
          UPDATE itam_incidents
          SET status = COALESCE(?, status),
              priority = COALESCE(?, priority),
              resolution_notes = COALESCE(?, resolution_notes),
              resolved_at = ?,
              sla_due_at = ?,
              sla_breached = ?,
              updated_at = ?
          WHERE id = ?
        `,
        [status || null, priority || null, resolution_notes ?? null, resolvedAt, slaDueAt, slaBreached, now, id]
      );
      const updated = await activeDb.queryOne('SELECT * FROM itam_incidents WHERE id = ?', [id]);
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err, 'Failed to update IT incident');
    }
  });

  app.get('/api/itam/discovery/runs', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const data = await listDiscoveryRuns(activeDb, companyId, Number(req.query.limit || 25));
      res.json(data);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch ITAM discovery runs');
    }
  });

  app.post('/api/itam/discovery/ingest', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const result = await ingestHardwareDiscoveryBatch(activeDb, {
        companyId,
        sourceSystem: req.body.source_system,
        records: req.body.records,
        actorUserId: user.id,
      });
      res.status(201).json(result);
    } catch (err) {
      handleRouteError(res, err, 'Failed to ingest hardware discovery batch');
    }
  });

  app.get('/api/itam/cmdb/relationships', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const assetId = req.query.asset_id ? Number(req.query.asset_id) : undefined;
      const rows = await listCmdbRelationships(activeDb, companyId, assetId);
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch CMDB relationships');
    }
  });

  app.post('/api/itam/cmdb/relationships', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const created = await createCmdbRelationship(activeDb, {
        companyId,
        sourceAssetId: Number(req.body.source_asset_id),
        targetAssetId: Number(req.body.target_asset_id),
        relationshipType: req.body.relationship_type,
        criticality: req.body.criticality,
        notes: req.body.notes,
        actorUserId: user.id,
      });
      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err, 'Failed to create CMDB relationship');
    }
  });

  app.delete('/api/itam/cmdb/relationships/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id ?? req.body?.company_id, true)!;
      const out = await deactivateCmdbRelationship(activeDb, companyId, Number(req.params.id), user.id);
      res.json(out);
    } catch (err) {
      handleRouteError(res, err, 'Failed to remove CMDB relationship');
    }
  });

  app.get('/api/itam/sam/compliance', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const summary = await computeSamComplianceSummary(activeDb, companyId);
      res.json(summary);
    } catch (err) {
      handleRouteError(res, err, 'Failed to compute SAM compliance summary');
    }
  });

  app.get('/api/itam/sam/policies', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, true)!;
      const rows = await listSamReclamationPolicies(activeDb, companyId);
      res.json(rows);
    } catch (err) {
      handleRouteError(res, err, 'Failed to fetch SAM reclamation policies');
    }
  });

  app.post('/api/itam/sam/policies', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const saved = await upsertSamReclamationPolicy(activeDb, {
        companyId,
        licenseId: req.body.license_id ? Number(req.body.license_id) : null,
        policyName: req.body.policy_name,
        inactivityDaysThreshold: Number(req.body.inactivity_days_threshold),
        autoFlagCandidates: req.body.auto_flag_candidates,
        actorUserId: user.id,
      });
      res.status(201).json(saved);
    } catch (err) {
      handleRouteError(res, err, 'Failed to save SAM reclamation policy');
    }
  });

  app.post('/api/itam/sam/reclamation-scan', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const scan = await runIdleLicenseReclamationScan(activeDb, {
        companyId,
        defaultInactivityDays: req.body.default_inactivity_days,
        autoFlag: req.body.auto_flag,
        actorUserId: user.id,
      });
      res.json(scan);
    } catch (err) {
      handleRouteError(res, err, 'Failed to execute idle license reclamation scan');
    }
  });

  app.post('/api/itam/sam/reclaim-batch', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body.company_id, true)!;
      const out = await executeBatchLicenseReclamation(activeDb, {
        companyId,
        allocationIds: req.body.allocation_ids,
        reason: req.body.reason,
        actorUserId: user.id,
      });
      res.json(out);
    } catch (err) {
      handleRouteError(res, err, 'Failed to execute batch license reclamation');
    }
  });

  // 11. Year-on-Year (YoY) ITAM Procurement & Capital Spend Trend (Indian Financial Year Apr-Mar)
  app.get('/api/itam/yoy-procurement', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const user = req.user!;
      const companyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const yearsBack = Math.min(10, Math.max(2, Number(req.query.years) || 6));

      const toIndianFy = (dateStr?: string | null): { fy: string; startYear: number } | null => {
        if (!dateStr) return null;
        const m = /^(\d{4})-(\d{2})/.exec(String(dateStr).trim());
        if (!m) return null;
        const year = Number(m[1]);
        const month = Number(m[2]);
        if (!Number.isFinite(year) || month < 1 || month > 12) return null;
        const startYear = month >= 4 ? year : year - 1;
        return {
          fy: `${startYear}-${String(startYear + 1).slice(-2)}`,
          startYear,
        };
      };

      const nowIso = new Date().toISOString().slice(0, 10);
      const currentFyObj = toIndianFy(nowIso)!;

      const assetRows = await activeDb.queryAll<any>(
        `
          SELECT
            a.id, a.acquisition_date, a.status, a.ownership_type,
            CAST(a.acquisition_cost AS DECIMAL(18, 4)) AS acquisition_cost,
            COALESCE(cat.code, '') AS category_code,
            COALESCE(cat.name, '') AS category_name
          FROM assets a
          LEFT JOIN asset_categories cat ON cat.id = a.category_id
          WHERE COALESCE(a.asset_domain, 'ITAM') = 'ITAM'
            AND a.acquisition_date IS NOT NULL
            ${companyId !== null ? 'AND a.company_id = ?' : ''}
        `,
        companyId !== null ? [companyId] : []
      );

      const prRows = await activeDb.queryAll<any>(
        `
          SELECT
            pr.fiscal_year, pr.needed_by_date, pr.po_date, pr.created_at,
            pr.status, pr.quantity, pr.capitalized_quantity,
            CAST(pr.total_cost AS DECIMAL(18, 4)) AS total_cost
          FROM procurement_requests pr
          WHERE COALESCE(pr.asset_domain, 'ITAM') = 'ITAM'
            AND pr.status IN ('SUBMITTED', 'APPROVED', 'ORDERED', 'RECEIVED')
            ${companyId !== null ? 'AND pr.company_id = ?' : ''}
        `,
        companyId !== null ? [companyId] : []
      );

      const bucketMap = new Map<string, any>();
      const ensureBucket = (fy: string, startYear: number) => {
        let b = bucketMap.get(fy);
        if (!b) {
          b = {
            fiscal_year: fy,
            label: `FY ${fy}`,
            start_year: startYear,
            realized_spend: 0,
            owned_spend: 0,
            leased_spend: 0,
            unit_count: 0,
            active_unit_count: 0,
            disposed_unit_count: 0,
            pipeline_spend: 0,
            pipeline_units: 0,
            total_committed_spend: 0,
            yoy_spend_delta_pct: null,
            yoy_units_delta_pct: null,
            laptops_spend: 0,
            desktops_spend: 0,
            servers_spend: 0,
            network_spend: 0,
            mobile_spend: 0,
            other_itam_spend: 0,
          };
          bucketMap.set(fy, b);
        }
        return b;
      };

      for (const a of assetRows) {
        const fyInfo = toIndianFy(a.acquisition_date);
        if (!fyInfo) continue;
        const b = ensureBucket(fyInfo.fy, fyInfo.startYear);
        const cost = Math.max(0, Number(a.acquisition_cost) || 0);
        const ownership = String(a.ownership_type || 'OWNED').toUpperCase();
        const catCode = String(a.category_code || '').toUpperCase();
        const catName = String(a.category_name || '').toLowerCase();

        b.realized_spend += cost;
        if (ownership === 'LEASED' || ownership === 'RENTED') {
          b.leased_spend += cost;
        } else {
          b.owned_spend += cost;
        }
        b.unit_count += 1;
        if (String(a.status || '').toUpperCase() === 'DISPOSED') {
          b.disposed_unit_count += 1;
        } else {
          b.active_unit_count += 1;
        }

        if (catCode === 'CAT-LAPTOP' || catName.includes('laptop')) {
          b.laptops_spend += cost;
        } else if (catCode === 'CAT-DESKTOP' || catName.includes('workstation') || catName.includes('desktop')) {
          b.desktops_spend += cost;
        } else if (catCode === 'CAT-SERVER' || catName.includes('server')) {
          b.servers_spend += cost;
        } else if (catCode === 'CAT-NET' || catName.includes('network') || catName.includes('security')) {
          b.network_spend += cost;
        } else if (catCode === 'CAT-MOBILE' || catName.includes('tablet') || catName.includes('mobile') || catName.includes('scanner')) {
          b.mobile_spend += cost;
        } else {
          b.other_itam_spend += cost;
        }
      }

      for (const pr of prRows) {
        const qty = Math.max(1, Number(pr.quantity) || 1);
        const capQty = Math.max(0, Number(pr.capitalized_quantity) || 0);
        const remainingQty = Math.max(0, qty - capQty);
        if (remainingQty <= 0) continue;

        const rawFy = String(pr.fiscal_year || '').trim().replace(/^FY\s*/i, '');
        let fyInfo: { fy: string; startYear: number } | null = null;
        const fyMatch = /^(\d{4})-(\d{2})$/.exec(rawFy);
        if (fyMatch) {
          fyInfo = { fy: rawFy, startYear: Number(fyMatch[1]) };
        } else {
          fyInfo = toIndianFy(pr.po_date || pr.needed_by_date || pr.created_at) || currentFyObj;
        }
        const b = ensureBucket(fyInfo.fy, fyInfo.startYear);
        const totalPrCost = Math.max(0, Number(pr.total_cost) || 0);
        const remSpend = Math.round((totalPrCost * remainingQty) / qty);
        b.pipeline_spend += remSpend;
        b.pipeline_units += remainingQty;
      }

      // Ensure current FY bucket exists
      ensureBucket(currentFyObj.fy, currentFyObj.startYear);

      const allSorted = Array.from(bucketMap.values())
        .sort((a, b) => a.start_year - b.start_year)
        .slice(-yearsBack);

      for (let i = 0; i < allSorted.length; i++) {
        const cur = allSorted[i];
        cur.realized_spend = Math.round(cur.realized_spend);
        cur.owned_spend = Math.round(cur.owned_spend);
        cur.leased_spend = Math.round(cur.leased_spend);
        cur.pipeline_spend = Math.round(cur.pipeline_spend);
        cur.total_committed_spend = cur.realized_spend + cur.pipeline_spend;
        cur.laptops_spend = Math.round(cur.laptops_spend);
        cur.desktops_spend = Math.round(cur.desktops_spend);
        cur.servers_spend = Math.round(cur.servers_spend);
        cur.network_spend = Math.round(cur.network_spend);
        cur.mobile_spend = Math.round(cur.mobile_spend);
        cur.other_itam_spend = Math.round(cur.other_itam_spend);

        if (i > 0) {
          const prev = allSorted[i - 1];
          if (prev.realized_spend > 0) {
            cur.yoy_spend_delta_pct = Number(
              (((cur.realized_spend - prev.realized_spend) / prev.realized_spend) * 100).toFixed(1)
            );
          }
          if (prev.unit_count > 0) {
            cur.yoy_units_delta_pct = Number(
              (((cur.unit_count - prev.unit_count) / prev.unit_count) * 100).toFixed(1)
            );
          }
        }
      }

      const latestWithYoY = [...allSorted]
        .reverse()
        .find((y) => y.yoy_spend_delta_pct !== null && y.realized_spend > 0);

      res.json({
        current_fiscal_year: currentFyObj.fy,
        total_realized_spend: allSorted.reduce((s, y) => s + y.realized_spend, 0),
        total_units_acquired: allSorted.reduce((s, y) => s + y.unit_count, 0),
        total_pipeline_spend: allSorted.reduce((s, y) => s + y.pipeline_spend, 0),
        latest_yoy_spend_delta_pct: latestWithYoY?.yoy_spend_delta_pct ?? null,
        fiscal_years: allSorted,
      });
    } catch (err) {
      handleRouteError(res, err, 'Failed to compute YoY ITAM procurement trend');
    }
  });
}
