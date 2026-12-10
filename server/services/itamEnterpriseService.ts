/**
 * AssetPlus Enterprise Edition — Wave 6D ITAM & Software Asset Management Service
 *
 * Provider-independent (SQLite + Microsoft SQL Server) service implementing:
 *  - Hardware Discovery & Drift Detection (durable discovery runs, per-asset snapshots,
 *    OS/firmware/hardware/MDM drift evaluation, discovered software installation inventory).
 *  - CMDB Asset Relationship Graph (same-company enforcement, self-link rejection,
 *    BFS directional cycle prevention across HOSTED_ON / DEPENDS_ON / MANAGED_BY).
 *  - Software Asset Management (SAM) Compliance & True-Up Governance (exact-BigInt
 *    entitlement spend, true-up exposure, reclaimable savings, unauthorized software detection,
 *    license key masking).
 *  - Automated Idle-License Reclamation Policies, Candidate Scanning & Atomic Batch Reclamation.
 *  - Incident SLA due-date calculation.
 */

import crypto from 'crypto';
import { HttpError } from '../authHelpers.ts';
import { buildUpsertSql } from '../database/dialectSql.ts';
import { IDatabaseProvider } from '../database/types.ts';
import { recordMasterAudit } from './enterpriseMasterDataService.ts';

export type CmdbRelationshipType =
  | 'HOSTED_ON'
  | 'DEPENDS_ON'
  | 'CONNECTS_TO'
  | 'CLUSTER_MEMBER'
  | 'BACKUP_FOR'
  | 'MANAGED_BY';

const VALID_CMDB_REL_TYPES = new Set<CmdbRelationshipType>([
  'HOSTED_ON',
  'DEPENDS_ON',
  'CONNECTS_TO',
  'CLUSTER_MEMBER',
  'BACKUP_FOR',
  'MANAGED_BY',
]);

const DIRECTIONAL_ACYCLIC_TYPES = new Set<CmdbRelationshipType>([
  'HOSTED_ON',
  'DEPENDS_ON',
  'MANAGED_BY',
]);

const VALID_CRITICALITIES = new Set(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']);

export function toPaise(amount: number | string | null | undefined): bigint {
  if (amount === null || amount === undefined || amount === '') return 0n;
  const num = Number(String(amount).trim());
  if (!Number.isFinite(num)) return 0n;
  return BigInt(Math.round(num * 100));
}

export function paiseToNumber(paise: bigint): number {
  return Number(paise) / 100;
}

export function paiseToFixed(paise: bigint): string {
  const neg = paise < 0n;
  const abs = neg ? -paise : paise;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

export function maskLicenseKey(rawKey: string | null | undefined): string | null {
  if (!rawKey) return null;
  const trimmed = String(rawKey).trim();
  if (!trimmed) return null;
  if (trimmed.length <= 4) return '****';
  if (trimmed.length <= 8) return `****-${trimmed.slice(-2)}`;
  return `****-****-${trimmed.slice(-4)}`;
}

export function computeIncidentSlaDueAt(priority: string, openedAtIso: string): string {
  const hoursByPriority: Record<string, number> = {
    P1: 4,
    P2: 8,
    P3: 24,
    P4: 72,
  };
  const hours = hoursByPriority[String(priority || 'P3').toUpperCase()] ?? 24;
  const baseMs = Date.parse(openedAtIso);
  const effectiveBase = Number.isFinite(baseMs) ? baseMs : Date.now();
  return new Date(effectiveBase + hours * 3600 * 1000).toISOString();
}

export interface DiscoveryEndpointRecord {
  asset_id?: number;
  asset_number?: string;
  serial_number?: string;
  hostname?: string;
  os_name?: string;
  os_version?: string;
  firmware_version?: string;
  ip_address?: string;
  mac_address?: string;
  cpu_spec?: string;
  ram_gb?: number;
  storage_gb?: number;
  mdm_enrolled?: boolean | number;
  installed_software?: Array<{
    software_name: string;
    publisher?: string;
    version?: string;
  }>;
}

export interface DiscoveryBatchResult {
  run_id: number;
  run_number: string;
  source_system: string;
  total_records: number;
  matched_count: number;
  drifted_count: number;
  unmatched_count: number;
  software_detected_count: number;
  matched_assets: Array<{
    asset_id: number;
    asset_number: string;
    compliance_status: string;
    drift_detected: boolean;
    drift_fields: Array<{ field: string; previous: unknown; observed: unknown }>;
  }>;
  unmatched_records: Array<{ index: number; identifier: string; reason: string }>;
}

export async function ingestHardwareDiscoveryBatch(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    sourceSystem?: string;
    records: DiscoveryEndpointRecord[];
    actorUserId: number;
  }
): Promise<DiscoveryBatchResult> {
  const { companyId, records, actorUserId } = params;
  const sourceSystem =
    String(params.sourceSystem || 'AGENT_SYNC').trim().slice(0, 64) || 'AGENT_SYNC';
  if (!Array.isArray(records) || records.length === 0) {
    throw new HttpError(400, 'At least one endpoint discovery record is required.');
  }
  if (records.length > 500) {
    throw new HttpError(400, 'Maximum 500 endpoint records allowed per discovery ingestion batch.');
  }

  const startedAt = new Date().toISOString();
  const runNumber = `DISC-${companyId}-${startedAt.slice(0, 10).replace(/-/g, '')}-${crypto
    .randomBytes(3)
    .toString('hex')
    .toUpperCase()}`;

  return db.withTransaction(async (tx) => {
    const runId = Number(
      await tx.executeInsert(
        `INSERT INTO itam_discovery_runs
         (company_id, run_number, source_system, total_records, matched_count, drifted_count, unmatched_count, software_detected_count, actor_user_id, started_at, completed_at)
         VALUES (?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?)`,
        [companyId, runNumber, sourceSystem, records.length, actorUserId, startedAt, startedAt]
      )
    );

    const licenses = await tx.queryAll<{ id: number; software_name: string }>(
      `SELECT id, software_name FROM itam_software_licenses WHERE company_id = ?`,
      [companyId]
    );
    const licenseMap = new Map<string, number>();
    for (const lic of licenses) {
      const key = String(lic.software_name || '').trim().toLowerCase();
      if (key && !licenseMap.has(key)) {
        licenseMap.set(key, Number(lic.id));
      }
    }

    let matchedCount = 0;
    let driftedCount = 0;
    let unmatchedCount = 0;
    let softwareDetectedCount = 0;
    const matchedAssets: DiscoveryBatchResult['matched_assets'] = [];
    const unmatchedRecords: DiscoveryBatchResult['unmatched_records'] = [];

    const profileUpsert = buildUpsertSql(tx.dialect, {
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

    for (let idx = 0; idx < records.length; idx++) {
      const rec = records[idx] || {};
      let asset: { id: number; asset_number: string; name: string } | undefined;

      if (rec.asset_id && Number.isInteger(Number(rec.asset_id))) {
        asset = await tx.queryOne(
          `SELECT id, asset_number, name FROM assets WHERE id = ? AND company_id = ?`,
          [Number(rec.asset_id), companyId]
        );
      }
      if (!asset && rec.serial_number && String(rec.serial_number).trim()) {
        asset = await tx.queryOne(
          `SELECT id, asset_number, name FROM assets WHERE company_id = ? AND LOWER(serial_number) = LOWER(?)`,
          [companyId, String(rec.serial_number).trim()]
        );
      }
      if (!asset && rec.asset_number && String(rec.asset_number).trim()) {
        asset = await tx.queryOne(
          `SELECT id, asset_number, name FROM assets WHERE company_id = ? AND LOWER(asset_number) = LOWER(?)`,
          [companyId, String(rec.asset_number).trim()]
        );
      }
      if (!asset && rec.mac_address && String(rec.mac_address).trim()) {
        asset = await tx.queryOne(
          `SELECT a.id, a.asset_number, a.name
           FROM assets a
           JOIN itam_hardware_profiles hp ON hp.asset_id = a.id
           WHERE a.company_id = ? AND LOWER(hp.mac_address) = LOWER(?)`,
          [companyId, String(rec.mac_address).trim()]
        );
      }
      if (!asset && rec.hostname && String(rec.hostname).trim()) {
        const hn = String(rec.hostname).trim();
        asset = await tx.queryOne(
          `SELECT id, asset_number, name FROM assets WHERE company_id = ? AND (LOWER(hostname) = LOWER(?) OR LOWER(name) = LOWER(?))`,
          [companyId, hn, hn]
        );
      }

      if (!asset) {
        unmatchedCount++;
        unmatchedRecords.push({
          index: idx,
          identifier: String(
            rec.asset_number || rec.serial_number || rec.hostname || rec.mac_address || `row-${idx + 1}`
          ),
          reason: 'No matching asset found in company register',
        });
        continue;
      }

      matchedCount++;
      const existingProfile = await tx.queryOne<any>(
        `SELECT * FROM itam_hardware_profiles WHERE asset_id = ?`,
        [asset.id]
      );

      const observedMdm =
        rec.mdm_enrolled === undefined
          ? existingProfile?.mdm_enrolled ?? 1
          : rec.mdm_enrolled === true || Number(rec.mdm_enrolled) === 1
            ? 1
            : 0;

      const nextValues = {
        os_name:
          rec.os_name !== undefined ? String(rec.os_name).trim() || null : existingProfile?.os_name ?? null,
        os_version:
          rec.os_version !== undefined
            ? String(rec.os_version).trim() || null
            : existingProfile?.os_version ?? null,
        firmware_version:
          rec.firmware_version !== undefined
            ? String(rec.firmware_version).trim() || null
            : existingProfile?.firmware_version ?? null,
        ip_address:
          rec.ip_address !== undefined
            ? String(rec.ip_address).trim() || null
            : existingProfile?.ip_address ?? null,
        mac_address:
          rec.mac_address !== undefined
            ? String(rec.mac_address).trim() || null
            : existingProfile?.mac_address ?? null,
        cpu_spec:
          rec.cpu_spec !== undefined ? String(rec.cpu_spec).trim() || null : existingProfile?.cpu_spec ?? null,
        ram_gb:
          rec.ram_gb !== undefined && rec.ram_gb !== null
            ? Number(rec.ram_gb)
            : existingProfile?.ram_gb ?? null,
        storage_gb:
          rec.storage_gb !== undefined && rec.storage_gb !== null
            ? Number(rec.storage_gb)
            : existingProfile?.storage_gb ?? null,
        mdm_enrolled: observedMdm,
      };

      const driftFields: Array<{ field: string; previous: unknown; observed: unknown }> = [];
      if (existingProfile) {
        const trackedFields: Array<keyof typeof nextValues> = [
          'os_name',
          'os_version',
          'firmware_version',
          'cpu_spec',
          'ram_gb',
          'storage_gb',
          'mdm_enrolled',
          'mac_address',
        ];
        for (const f of trackedFields) {
          const prev = existingProfile[f];
          const obs = nextValues[f];
          if (
            prev !== null &&
            prev !== undefined &&
            obs !== null &&
            obs !== undefined &&
            String(prev) !== String(obs)
          ) {
            driftFields.push({ field: f, previous: prev, observed: obs });
          }
        }
      }

      const driftDetected = driftFields.length > 0;
      if (driftDetected) driftedCount++;

      const complianceStatus =
        observedMdm === 0 ? 'NON_COMPLIANT' : driftDetected ? 'DRIFT' : 'COMPLIANT';
      const observedAt = new Date().toISOString();

      if (rec.hostname && String(rec.hostname).trim()) {
        await tx.execute(
          `UPDATE assets SET hostname = ?, updated_at = ?, updated_by_user_id = ? WHERE id = ?`,
          [String(rec.hostname).trim(), observedAt, actorUserId, asset.id]
        );
      }

      await tx.execute(
        profileUpsert.sql,
        profileUpsert.buildParams({
          asset_id: asset.id,
          os_name: nextValues.os_name,
          os_version: nextValues.os_version,
          firmware_version: nextValues.firmware_version,
          ip_address: nextValues.ip_address,
          mac_address: nextValues.mac_address,
          cpu_spec: nextValues.cpu_spec,
          ram_gb: nextValues.ram_gb,
          storage_gb: nextValues.storage_gb,
          mdm_enrolled: nextValues.mdm_enrolled,
          compliance_status: complianceStatus,
          last_discovery_at: observedAt,
          updated_at: observedAt,
        })
      );

      await tx.execute(
        `INSERT INTO itam_discovery_snapshots
         (run_id, company_id, asset_id, hostname, os_name, os_version, firmware_version, ip_address, mac_address, cpu_spec, ram_gb, storage_gb, mdm_enrolled, drift_detected, drift_summary_json, observed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          runId,
          companyId,
          asset.id,
          rec.hostname ? String(rec.hostname).trim() : asset.name,
          nextValues.os_name,
          nextValues.os_version,
          nextValues.firmware_version,
          nextValues.ip_address,
          nextValues.mac_address,
          nextValues.cpu_spec,
          nextValues.ram_gb,
          nextValues.storage_gb,
          nextValues.mdm_enrolled,
          driftDetected ? 1 : 0,
          driftDetected ? JSON.stringify(driftFields) : null,
          observedAt,
        ]
      );

      if (Array.isArray(rec.installed_software)) {
        for (const sw of rec.installed_software) {
          const swName = String(sw?.software_name || '').trim();
          if (!swName) continue;
          softwareDetectedCount++;
          const normName = swName.toLowerCase();
          const matchedLicId = licenseMap.get(normName) ?? null;
          const isAuthorized = matchedLicId ? 1 : 0;

          const existingInstall = await tx.queryOne<{ id: number }>(
            `SELECT id FROM itam_software_installations
             WHERE company_id = ? AND asset_id = ? AND LOWER(software_name) = ?`,
            [companyId, asset.id, normName]
          );

          if (existingInstall) {
            await tx.execute(
              `UPDATE itam_software_installations
               SET license_id = ?, publisher = ?, version = ?, is_authorized = ?, last_seen_at = ?
               WHERE id = ?`,
              [
                matchedLicId,
                String(sw.publisher || 'Unknown').trim() || 'Unknown',
                sw.version ? String(sw.version).trim() : null,
                isAuthorized,
                observedAt,
                existingInstall.id,
              ]
            );
          } else {
            await tx.execute(
              `INSERT INTO itam_software_installations
               (company_id, asset_id, license_id, software_name, publisher, version, is_authorized, last_seen_at, first_seen_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                companyId,
                asset.id,
                matchedLicId,
                swName,
                String(sw.publisher || 'Unknown').trim() || 'Unknown',
                sw.version ? String(sw.version).trim() : null,
                isAuthorized,
                observedAt,
                observedAt,
              ]
            );
          }
        }
      }

      matchedAssets.push({
        asset_id: asset.id,
        asset_number: asset.asset_number,
        compliance_status: complianceStatus,
        drift_detected: driftDetected,
        drift_fields: driftFields,
      });
    }

    const completedAt = new Date().toISOString();
    await tx.execute(
      `UPDATE itam_discovery_runs
       SET matched_count = ?, drifted_count = ?, unmatched_count = ?, software_detected_count = ?, completed_at = ?
       WHERE id = ?`,
      [matchedCount, driftedCount, unmatchedCount, softwareDetectedCount, completedAt, runId]
    );

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'ITAM_DISCOVERY_RUN',
      targetId: runId,
      eventType: 'ITAM_DISCOVERY_INGESTED',
      actorUserId,
      reason: `${runNumber} (${sourceSystem}): ${matchedCount} matched, ${driftedCount} drift, ${unmatchedCount} unmatched`,
      after: {
        run_number: runNumber,
        matched_count: matchedCount,
        drifted_count: driftedCount,
        unmatched_count: unmatchedCount,
        software_detected_count: softwareDetectedCount,
      },
    });

    return {
      run_id: runId,
      run_number: runNumber,
      source_system: sourceSystem,
      total_records: records.length,
      matched_count: matchedCount,
      drifted_count: driftedCount,
      unmatched_count: unmatchedCount,
      software_detected_count: softwareDetectedCount,
      matched_assets: matchedAssets,
      unmatched_records: unmatchedRecords,
    };
  });
}

export async function listDiscoveryRuns(db: IDatabaseProvider, companyId: number, limit = 25) {
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const runs = await db.queryAll(
    `SELECT r.*, u.display_name as actor_name
     FROM itam_discovery_runs r
     LEFT JOIN users u ON u.id = r.actor_user_id
     WHERE r.company_id = ?
     ORDER BY r.completed_at DESC, r.id DESC`,
    [companyId]
  );

  const recentDrifts = await db.queryAll(
    `SELECT s.*, a.asset_number, a.name as asset_name, a.serial_number
     FROM itam_discovery_snapshots s
     JOIN assets a ON a.id = s.asset_id
     WHERE s.company_id = ? AND s.drift_detected = 1
     ORDER BY s.observed_at DESC, s.id DESC`,
    [companyId]
  );

  return {
    runs: runs.slice(0, safeLimit),
    recent_drifts: recentDrifts.slice(0, 30),
  };
}

export async function createCmdbRelationship(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    sourceAssetId: number;
    targetAssetId: number;
    relationshipType: string;
    criticality?: string;
    notes?: string;
    actorUserId: number;
  }
) {
  const { companyId, sourceAssetId, targetAssetId, actorUserId } = params;
  const relType = String(params.relationshipType || '').toUpperCase() as CmdbRelationshipType;
  const criticality = String(params.criticality || 'MEDIUM').toUpperCase();

  if (!VALID_CMDB_REL_TYPES.has(relType)) {
    throw new HttpError(400, `Invalid CMDB relationship type "${relType}".`);
  }
  if (!VALID_CRITICALITIES.has(criticality)) {
    throw new HttpError(400, `Invalid criticality "${criticality}".`);
  }
  if (Number(sourceAssetId) === Number(targetAssetId)) {
    throw new HttpError(400, 'Source asset and target asset cannot be identical.');
  }

  return db.withTransaction(async (tx) => {
    const source = await tx.queryOne<{ id: number; asset_number: string; name: string; asset_domain?: string }>(
      `SELECT id, asset_number, name, asset_domain FROM assets WHERE id = ? AND company_id = ?`,
      [sourceAssetId, companyId]
    );
    const target = await tx.queryOne<{ id: number; asset_number: string; name: string; asset_domain?: string }>(
      `SELECT id, asset_number, name, asset_domain FROM assets WHERE id = ? AND company_id = ?`,
      [targetAssetId, companyId]
    );

    if (!source || !target) {
      throw new HttpError(404, 'Both source and target assets must exist within the selected company.');
    }
    if (
      String(source.asset_domain || 'ITAM').toUpperCase() !== 'ITAM' ||
      String(target.asset_domain || 'ITAM').toUpperCase() !== 'ITAM'
    ) {
      throw new HttpError(400, 'ITAM CMDB dependency relationships can only link ITAM assets.');
    }

    const existing = await tx.queryOne<{ id: number }>(
      `SELECT id FROM itam_cmdb_relationships
       WHERE company_id = ? AND source_asset_id = ? AND target_asset_id = ? AND relationship_type = ? AND is_active = 1`,
      [companyId, sourceAssetId, targetAssetId, relType]
    );
    if (existing) {
      throw new HttpError(409, 'An active CMDB relationship of this type already exists between these assets.');
    }

    if (DIRECTIONAL_ACYCLIC_TYPES.has(relType)) {
      const edges = await tx.queryAll<{ source_asset_id: number; target_asset_id: number }>(
        `SELECT source_asset_id, target_asset_id FROM itam_cmdb_relationships
         WHERE company_id = ? AND is_active = 1 AND relationship_type IN ('HOSTED_ON','DEPENDS_ON','MANAGED_BY')`,
        [companyId]
      );
      const adj = new Map<number, number[]>();
      for (const e of edges) {
        const list = adj.get(Number(e.source_asset_id)) || [];
        list.push(Number(e.target_asset_id));
        adj.set(Number(e.source_asset_id), list);
      }

      const visited = new Set<number>();
      const queue: number[] = [Number(targetAssetId)];
      while (queue.length > 0) {
        const curr = queue.shift()!;
        if (curr === Number(sourceAssetId)) {
          throw new HttpError(
            409,
            `Circular CMDB dependency detected: ${target.asset_number} already depends on ${source.asset_number}.`
          );
        }
        if (visited.has(curr)) continue;
        visited.add(curr);
        for (const next of adj.get(curr) || []) {
          if (!visited.has(next)) queue.push(next);
        }
      }
    }

    const now = new Date().toISOString();
    const id = Number(
      await tx.executeInsert(
        `INSERT INTO itam_cmdb_relationships
         (company_id, source_asset_id, target_asset_id, relationship_type, criticality, notes, is_active, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [
          companyId,
          sourceAssetId,
          targetAssetId,
          relType,
          criticality,
          params.notes ? String(params.notes).trim().slice(0, 500) : null,
          actorUserId,
          now,
          now,
        ]
      )
    );

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'ITAM_CMDB_RELATIONSHIP',
      targetId: id,
      eventType: 'CMDB_RELATIONSHIP_CREATED',
      actorUserId,
      reason: `${source.asset_number} ${relType} ${target.asset_number}`,
      after: { source_asset_id: sourceAssetId, target_asset_id: targetAssetId, relationship_type: relType, criticality },
    });

    return {
      id,
      company_id: companyId,
      source_asset_id: sourceAssetId,
      source_asset_number: source.asset_number,
      source_asset_name: source.name,
      target_asset_id: targetAssetId,
      target_asset_number: target.asset_number,
      target_asset_name: target.name,
      relationship_type: relType,
      criticality,
      notes: params.notes || null,
      created_at: now,
    };
  });
}

export async function listCmdbRelationships(
  db: IDatabaseProvider,
  companyId: number,
  assetId?: number
) {
  const params: Array<number> = [companyId];
  let where = 'r.company_id = ? AND r.is_active = 1';
  if (assetId && Number.isInteger(assetId)) {
    where += ' AND (r.source_asset_id = ? OR r.target_asset_id = ?)';
    params.push(assetId, assetId);
  }
  return db.queryAll(
    `SELECT r.*,
            sa.asset_number as source_asset_number, sa.name as source_asset_name, sa.status as source_status,
            ta.asset_number as target_asset_number, ta.name as target_asset_name, ta.status as target_status
     FROM itam_cmdb_relationships r
     JOIN assets sa ON sa.id = r.source_asset_id
     JOIN assets ta ON ta.id = r.target_asset_id
     WHERE ${where}
     ORDER BY r.created_at DESC, r.id DESC`,
    params
  );
}

export async function deactivateCmdbRelationship(
  db: IDatabaseProvider,
  companyId: number,
  relationshipId: number,
  actorUserId: number
) {
  return db.withTransaction(async (tx) => {
    const existing = await tx.queryOne<any>(
      `SELECT * FROM itam_cmdb_relationships WHERE id = ? AND company_id = ? AND is_active = 1`,
      [relationshipId, companyId]
    );
    if (!existing) {
      throw new HttpError(404, 'CMDB relationship not found in this company.');
    }
    const now = new Date().toISOString();
    await tx.execute(
      `UPDATE itam_cmdb_relationships SET is_active = 0, updated_at = ? WHERE id = ?`,
      [now, relationshipId]
    );
    await recordMasterAudit(tx, {
      companyId,
      targetType: 'ITAM_CMDB_RELATIONSHIP',
      targetId: relationshipId,
      eventType: 'CMDB_RELATIONSHIP_DEACTIVATED',
      actorUserId,
      before: existing,
    });
    return { deleted: true, id: relationshipId };
  });
}

export async function upsertSamReclamationPolicy(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    licenseId?: number | null;
    policyName: string;
    inactivityDaysThreshold: number;
    autoFlagCandidates?: boolean;
    actorUserId: number;
  }
) {
  const { companyId, actorUserId } = params;
  const days = Math.floor(Number(params.inactivityDaysThreshold));
  if (!Number.isFinite(days) || days < 1 || days > 3650) {
    throw new HttpError(400, 'inactivity_days_threshold must be an integer between 1 and 3650.');
  }
  const policyName = String(params.policyName || '').trim();
  if (!policyName) {
    throw new HttpError(400, 'policy_name is required.');
  }

  return db.withTransaction(async (tx) => {
    let licenseId: number | null = null;
    if (params.licenseId) {
      const lic = await tx.queryOne<{ id: number }>(
        `SELECT id FROM itam_software_licenses WHERE id = ? AND company_id = ?`,
        [Number(params.licenseId), companyId]
      );
      if (!lic) throw new HttpError(404, 'Target software license not found in this company.');
      licenseId = Number(params.licenseId);
    }

    const now = new Date().toISOString();
    const autoFlag = params.autoFlagCandidates === false ? 0 : 1;

    const existing = licenseId
      ? await tx.queryOne<{ id: number }>(
          `SELECT id FROM itam_sam_reclamation_policies WHERE company_id = ? AND license_id = ? AND is_active = 1`,
          [companyId, licenseId]
        )
      : await tx.queryOne<{ id: number }>(
          `SELECT id FROM itam_sam_reclamation_policies WHERE company_id = ? AND license_id IS NULL AND is_active = 1`,
          [companyId]
        );

    if (existing) {
      await tx.execute(
        `UPDATE itam_sam_reclamation_policies
         SET policy_name = ?, inactivity_days_threshold = ?, auto_flag_candidates = ?, updated_by_user_id = ?, updated_at = ?
         WHERE id = ?`,
        [policyName, days, autoFlag, actorUserId, now, existing.id]
      );
      return {
        id: existing.id,
        company_id: companyId,
        license_id: licenseId,
        policy_name: policyName,
        inactivity_days_threshold: days,
        auto_flag_candidates: autoFlag,
      };
    }

    const id = Number(
      await tx.executeInsert(
        `INSERT INTO itam_sam_reclamation_policies
         (company_id, license_id, policy_name, inactivity_days_threshold, auto_flag_candidates, is_active, updated_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [companyId, licenseId, policyName, days, autoFlag, actorUserId, now, now]
      )
    );

    return {
      id,
      company_id: companyId,
      license_id: licenseId,
      policy_name: policyName,
      inactivity_days_threshold: days,
      auto_flag_candidates: autoFlag,
    };
  });
}

export async function listSamReclamationPolicies(db: IDatabaseProvider, companyId: number) {
  return db.queryAll(
    `SELECT p.*, l.software_name, l.publisher
     FROM itam_sam_reclamation_policies p
     LEFT JOIN itam_software_licenses l ON l.id = p.license_id
     WHERE p.company_id = ? AND p.is_active = 1
     ORDER BY CASE WHEN p.license_id IS NULL THEN 0 ELSE 1 END, p.updated_at DESC`,
    [companyId]
  );
}

export async function computeSamComplianceSummary(db: IDatabaseProvider, companyId: number) {
  const todayIso = new Date().toISOString().slice(0, 10);
  const soonDate = new Date(Date.now() + 45 * 86400000).toISOString().slice(0, 10);

  const licenses = await db.queryAll<any>(
    `SELECT l.*,
            (SELECT COUNT(*) FROM itam_software_allocations a WHERE a.license_id = l.id AND a.status IN ('ACTIVE','RECLAIM_CANDIDATE')) as active_allocations,
            (SELECT COUNT(*) FROM itam_software_allocations a WHERE a.license_id = l.id AND a.status = 'RECLAIM_CANDIDATE') as reclaim_candidates,
            (SELECT COUNT(DISTINCT i.asset_id) FROM itam_software_installations i WHERE i.company_id = l.company_id AND (i.license_id = l.id OR LOWER(i.software_name) = LOWER(l.software_name))) as discovered_installs
     FROM itam_software_licenses l
     WHERE l.company_id = ?
     ORDER BY l.software_name ASC`,
    [companyId]
  );

  let totalEntitlementSpendPaise = 0n;
  let totalTrueUpExposurePaise = 0n;
  let totalReclaimableSavingsPaise = 0n;
  let underLicensedCount = 0;
  let overLicensedCount = 0;
  let expiringSoonCount = 0;
  let expiredCount = 0;

  const items = licenses.map((lic) => {
    const totalSeats = Number(lic.total_seats || 0);
    const activeAlloc = Number(lic.active_allocations || 0);
    const discoveredInstalls = Number(lic.discovered_installs || 0);
    const reclaimCandidates = Number(lic.reclaim_candidates || 0);
    const unitCostPaise = toPaise(lic.unit_cost);
    const effectiveUsage = Math.max(activeAlloc, discoveredInstalls);

    const entitlementSpendPaise = unitCostPaise * BigInt(totalSeats);
    totalEntitlementSpendPaise += entitlementSpendPaise;

    let shortfallSeats = 0;
    let surplusSeats = 0;
    let position: 'COMPLIANT' | 'UNDER_LICENSED' | 'OVER_LICENSED' | 'EXPIRING_SOON' | 'EXPIRED' =
      'COMPLIANT';

    const isExpired = Boolean(lic.renewal_date && String(lic.renewal_date) < todayIso);
    const isExpiringSoon = Boolean(
      !isExpired && lic.renewal_date && String(lic.renewal_date) <= soonDate
    );

    if (lic.license_type !== 'SITE') {
      if (effectiveUsage > totalSeats) {
        shortfallSeats = effectiveUsage - totalSeats;
      } else if (totalSeats > effectiveUsage) {
        surplusSeats = totalSeats - effectiveUsage;
      }
    }

    if (isExpired) {
      position = 'EXPIRED';
      expiredCount++;
    } else if (shortfallSeats > 0) {
      position = 'UNDER_LICENSED';
      underLicensedCount++;
    } else if (isExpiringSoon) {
      position = 'EXPIRING_SOON';
      expiringSoonCount++;
    } else if (lic.license_type !== 'SITE' && totalSeats >= 5 && surplusSeats / totalSeats >= 0.3) {
      position = 'OVER_LICENSED';
      overLicensedCount++;
    }

    const trueUpPaise = unitCostPaise * BigInt(shortfallSeats);
    const reclaimablePaise = unitCostPaise * BigInt(reclaimCandidates);
    totalTrueUpExposurePaise += trueUpPaise;
    totalReclaimableSavingsPaise += reclaimablePaise;

    return {
      license_id: Number(lic.id),
      software_name: lic.software_name,
      publisher: lic.publisher,
      version: lic.version,
      license_type: lic.license_type,
      masked_license_key: maskLicenseKey(lic.license_key),
      renewal_date: lic.renewal_date,
      total_seats: totalSeats,
      active_allocations: activeAlloc,
      discovered_installs: discoveredInstalls,
      effective_usage: effectiveUsage,
      shortfall_seats: shortfallSeats,
      surplus_seats: surplusSeats,
      reclaim_candidates: reclaimCandidates,
      unit_cost: paiseToNumber(unitCostPaise),
      entitlement_spend: paiseToNumber(entitlementSpendPaise),
      true_up_exposure: paiseToNumber(trueUpPaise),
      true_up_exposure_exact: paiseToFixed(trueUpPaise),
      reclaimable_savings: paiseToNumber(reclaimablePaise),
      reclaimable_savings_exact: paiseToFixed(reclaimablePaise),
      compliance_position: position,
    };
  });

  const unauthorizedInstalls = await db.queryAll(
    `SELECT i.software_name, i.publisher, i.version, COUNT(DISTINCT i.asset_id) as endpoint_count, MAX(i.last_seen_at) as last_seen_at
     FROM itam_software_installations i
     WHERE i.company_id = ? AND i.is_authorized = 0
     GROUP BY i.software_name, i.publisher, i.version
     ORDER BY endpoint_count DESC`,
    [companyId]
  );

  return {
    as_of_date: todayIso,
    summary: {
      total_licenses: licenses.length,
      under_licensed_count: underLicensedCount,
      over_licensed_count: overLicensedCount,
      expiring_soon_count: expiringSoonCount,
      expired_count: expiredCount,
      unauthorized_software_titles: unauthorizedInstalls.length,
      total_entitlement_spend: paiseToNumber(totalEntitlementSpendPaise),
      total_entitlement_spend_exact: paiseToFixed(totalEntitlementSpendPaise),
      total_true_up_exposure: paiseToNumber(totalTrueUpExposurePaise),
      total_true_up_exposure_exact: paiseToFixed(totalTrueUpExposurePaise),
      total_reclaimable_savings: paiseToNumber(totalReclaimableSavingsPaise),
      total_reclaimable_savings_exact: paiseToFixed(totalReclaimableSavingsPaise),
    },
    licenses: items,
    unauthorized_installations: unauthorizedInstalls,
  };
}

export async function runIdleLicenseReclamationScan(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    defaultInactivityDays?: number;
    autoFlag?: boolean;
    actorUserId: number;
  }
) {
  const { companyId, actorUserId } = params;
  const fallbackDays = Math.max(1, Math.floor(Number(params.defaultInactivityDays || 30)));
  const autoFlag = params.autoFlag !== false;

  return db.withTransaction(async (tx) => {
    const policies = await tx.queryAll<{
      license_id: number | null;
      inactivity_days_threshold: number;
    }>(
      `SELECT license_id, inactivity_days_threshold FROM itam_sam_reclamation_policies WHERE company_id = ? AND is_active = 1`,
      [companyId]
    );

    let companyDefaultDays = fallbackDays;
    const perLicenseDays = new Map<number, number>();
    for (const p of policies) {
      if (p.license_id === null || p.license_id === undefined) {
        companyDefaultDays = Number(p.inactivity_days_threshold);
      } else {
        perLicenseDays.set(Number(p.license_id), Number(p.inactivity_days_threshold));
      }
    }

    const activeRows = await tx.queryAll<any>(
      `SELECT a.id, a.license_id, a.employee_id, a.assigned_at, a.last_used_at, a.status,
              l.software_name, l.publisher, l.unit_cost,
              e.display_name as employee_name, e.employee_number
       FROM itam_software_allocations a
       JOIN itam_software_licenses l ON l.id = a.license_id
       JOIN employees e ON e.id = a.employee_id
       WHERE a.company_id = ? AND a.status IN ('ACTIVE','RECLAIM_CANDIDATE')`,
      [companyId]
    );

    const nowMs = Date.now();
    const flaggedIds: number[] = [];
    const candidates: any[] = [];
    let projectedSavingsPaise = 0n;

    for (const row of activeRows) {
      const thresholdDays = perLicenseDays.get(Number(row.license_id)) ?? companyDefaultDays;
      const lastActivityRaw = row.last_used_at || row.assigned_at;
      const lastActivityMs = Date.parse(lastActivityRaw);
      const idleDays = Number.isFinite(lastActivityMs)
        ? Math.floor((nowMs - lastActivityMs) / 86400000)
        : 0;

      if (idleDays >= thresholdDays) {
        if (autoFlag && row.status === 'ACTIVE') {
          await tx.execute(
            `UPDATE itam_software_allocations SET status = 'RECLAIM_CANDIDATE' WHERE id = ? AND company_id = ?`,
            [row.id, companyId]
          );
          flaggedIds.push(Number(row.id));
        }
        const unitPaise = toPaise(row.unit_cost);
        projectedSavingsPaise += unitPaise;
        candidates.push({
          allocation_id: Number(row.id),
          license_id: Number(row.license_id),
          software_name: row.software_name,
          publisher: row.publisher,
          employee_id: Number(row.employee_id),
          employee_name: row.employee_name,
          employee_number: row.employee_number,
          last_used_at: row.last_used_at,
          assigned_at: row.assigned_at,
          idle_days: idleDays,
          threshold_days: thresholdDays,
          status: autoFlag ? 'RECLAIM_CANDIDATE' : row.status,
          unit_cost: paiseToNumber(unitPaise),
        });
      }
    }

    if (flaggedIds.length > 0) {
      await recordMasterAudit(tx, {
        companyId,
        targetType: 'SOFTWARE_LICENSE',
        targetId: flaggedIds[0],
        eventType: 'SAM_IDLE_RECLAMATION_SCAN',
        actorUserId,
        reason: `Flagged ${flaggedIds.length} idle software seat(s) (${candidates.length} total candidates)`,
        after: {
          newly_flagged_count: flaggedIds.length,
          total_candidates: candidates.length,
          projected_savings_exact: paiseToFixed(projectedSavingsPaise),
        },
      });
    }

    return {
      scanned_active_allocations: activeRows.length,
      newly_flagged_count: flaggedIds.length,
      candidate_count: candidates.length,
      projected_savings: paiseToNumber(projectedSavingsPaise),
      projected_savings_exact: paiseToFixed(projectedSavingsPaise),
      candidates,
    };
  });
}

export async function executeBatchLicenseReclamation(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    allocationIds: number[];
    reason?: string;
    actorUserId: number;
  }
) {
  const { companyId, allocationIds, actorUserId } = params;
  const uniqueIds = Array.from(
    new Set((allocationIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))
  );
  if (uniqueIds.length === 0) {
    throw new HttpError(400, 'At least one valid allocation_id is required for batch reclamation.');
  }
  const reason = String(params.reason || 'Automated idle license reclamation')
    .trim()
    .slice(0, 300);

  return db.withTransaction(async (tx) => {
    const now = new Date().toISOString();
    let reclaimedCount = 0;
    let recoveredPaise = 0n;
    const touchedLicenseIds = new Set<number>();

    for (const allocId of uniqueIds) {
      const alloc = await tx.queryOne<any>(
        `SELECT a.*, l.unit_cost
         FROM itam_software_allocations a
         JOIN itam_software_licenses l ON l.id = a.license_id
         WHERE a.id = ? AND a.company_id = ?`,
        [allocId, companyId]
      );
      if (!alloc) {
        throw new HttpError(404, `Software allocation #${allocId} not found in this company.`);
      }
      if (alloc.status === 'RECLAIMED') {
        continue;
      }

      await tx.execute(
        `UPDATE itam_software_allocations
         SET status = 'RECLAIMED', reclaimed_at = ?, reclaim_reason = ?
         WHERE id = ? AND company_id = ?`,
        [now, reason, allocId, companyId]
      );

      reclaimedCount++;
      recoveredPaise += toPaise(alloc.unit_cost);
      touchedLicenseIds.add(Number(alloc.license_id));
    }

    for (const licId of touchedLicenseIds) {
      const countRow = await tx.queryOne<{ c: number }>(
        `SELECT COUNT(*) as c FROM itam_software_allocations
         WHERE license_id = ? AND status IN ('ACTIVE','RECLAIM_CANDIDATE')`,
        [licId]
      );
      const activeCount = Number(countRow?.c || 0);
      const lic = await tx.queryOne<{ total_seats: number; renewal_date: string | null }>(
        `SELECT total_seats, renewal_date FROM itam_software_licenses WHERE id = ?`,
        [licId]
      );
      const todayIso = now.slice(0, 10);
      const nextStatus =
        lic?.renewal_date && lic.renewal_date < todayIso
          ? 'EXPIRED'
          : activeCount > Number(lic?.total_seats || 0)
            ? 'OVER_ALLOCATED'
            : 'COMPLIANT';

      await tx.execute(
        `UPDATE itam_software_licenses SET allocated_seats = ?, compliance_status = ?, updated_at = ? WHERE id = ?`,
        [activeCount, nextStatus, now, licId]
      );
    }

    await recordMasterAudit(tx, {
      companyId,
      targetType: 'SOFTWARE_LICENSE',
      targetId: Array.from(touchedLicenseIds)[0] ?? companyId,
      eventType: 'SAM_BATCH_RECLAIMED',
      actorUserId,
      reason: `Batch reclaimed ${reclaimedCount} license seat(s): ${reason}`,
      after: {
        reclaimed_count: reclaimedCount,
        allocation_ids: uniqueIds,
        recovered_savings_exact: paiseToFixed(recoveredPaise),
      },
    });

    return {
      reclaimed_count: reclaimedCount,
      recovered_savings: paiseToNumber(recoveredPaise),
      recovered_savings_exact: paiseToFixed(recoveredPaise),
      touched_license_ids: Array.from(touchedLicenseIds),
    };
  });
}
