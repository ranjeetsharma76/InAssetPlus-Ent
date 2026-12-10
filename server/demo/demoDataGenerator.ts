/**
 * AssetPlus Enterprise Edition — Controlled, Deterministic, Versioned Enterprise Demo Data Generator
 *
 * Dataset: Inteva India Enterprise Demonstration Environment
 * Legal Entity: Inteva Products India Automotive Private Limited (Display: Inteva India, Code: INTEVA-IN)
 * Sites:
 *   1. BLR-ITC    — India Technical Center, Bengaluru (Engineering & Corporate Office)
 *   2. PUN-MFG-01 — Chakan Manufacturing Plant, Pune (Automotive Manufacturing Plant)
 *   3. PUN-MFG-02 — Pune Manufacturing Expansion (Planned — Announced Nov 2025; no operational assets)
 *
 * Security & Governance Guarantees:
 * - Strictly development / demonstration only (blocked in production unless explicitly enabled via
 *   INDOZUKI_ENABLE_DEMO_GENERATOR=true).
 * - Uses active IDatabaseProvider + parameterized SQL inside atomic transactions.
 * - Preserves existing Administrator account(s), migrations, secret vault, and unrelated records.
 * - Deterministic, versioned, resumable, and idempotent across repeated executions using stable
 *   business keys and a fixed seeded PRNG (no duplicate records on re-run).
 * - All employees, vendors, asset serials, pricing, contracts, transactions, and attachments are
 *   synthetic demonstration fixtures (never representing real confidential Inteva business records).
 * - Never hardcodes demo account passwords and never prints passwords to stdout/logs.
 * - Writes one-time local credential handoff exclusively to data/.demo-credentials.local.json (0o600, gitignored)
 *   and execution manifest to data/demo-manifest.json (gitignored).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IDatabaseProvider, ITransactionContext, SqlParam } from '../database/types.ts';
import { DB_DIR, DOCS_DIR } from '../database/paths.ts';
import { hashPassword } from '../middleware/authMiddleware.ts';
import { computeDepreciation, formatCurrencyAmount } from '../depreciationEngine.ts';
import type { InAssetAppId, UserRole } from '../authHelpers.ts';
import { assignRoleToUserInTx, seedEnterpriseRbacInTx } from '../rbac/rbacSeedAndMigration.ts';
import { clearAuthorizationCache } from '../rbac/authorizationEngine.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import {
  renderSyntheticDocumentTemplate,
  type SyntheticDocCategory,
} from './syntheticDocumentTemplates.ts';

export const DEMO_DATASET_ID = 'inteva-india-enterprise';
export const DEMO_DATASET_VERSION = '3.1.0-inteva-1000';
export const DEMO_PRNG_SEED = 20261202;
export const DEMO_REPORTING_DATE = '2026-12-03';

export const DEMO_MANIFEST_PATH = path.resolve(DB_DIR, 'demo-manifest.json');
export const DEMO_CREDENTIALS_LOCAL_PATH = path.resolve(DB_DIR, '.demo-credentials.local.json');

export type DemoCompanyCode = 'INTEVA-IN';
export type DemoSiteCode = 'BLR-ITC' | 'PUN-MFG-01' | 'PUN-MFG-02';

export interface DemoGenerationOptions {
  actorUserId?: number;
  allowInProductionOverride?: boolean;
  rotateExistingDemoPasswords?: boolean;
  manifestPath?: string;
  credentialsHandoffPath?: string;
  docsDir?: string;
  seed?: number;
}

export interface DemoRbacAssignmentSpec {
  roleCode: string;
  scopeType: 'COMPANY' | 'SITE';
  companyCode: DemoCompanyCode;
  siteCode?: DemoSiteCode;
  reason: string;
}

export interface DemoAccountSpec {
  username: string;
  displayName: string;
  businessRoleLabel: string;
  roleCode: UserRole;
  subRole: string;
  companyCode: DemoCompanyCode;
  appAccess: InAssetAppId[];
  rbacAssignments: DemoRbacAssignmentSpec[];
  linkToEmployeeNumber?: string;
  roleLimitationNote: string;
}

export interface DemoGenerationResult {
  success: boolean;
  datasetId: string;
  datasetVersion: string;
  prngSeed: number;
  reportingDate: string;
  generatedAt: string;
  manifestPath: string;
  credentialsHandoffPath: string;
  companies: Array<{ id: number; code: string; name: string; legalName: string; cin: string }>;
  sites: Array<{ id: number; code: string; name: string; siteType: string; assetCount: number; employeeCount: number }>;
  counts: Record<string, number>;
  siteDistribution: Record<
    string,
    { generalFixed: number; itamHardware: number; eamPlant: number; totalAssets: number; employees: number }
  >;
  demoUsersSummary: Array<{
    id: number;
    username: string;
    displayName: string;
    businessRoleLabel: string;
    roleCode: UserRole;
    subRole: string;
    companyCode: string;
    appAccess: InAssetAppId[];
    rbacRoles: Array<{ roleCode: string; scopeType: 'COMPANY' | 'SITE'; companyCode: string; siteCode?: string }>;
    employeeId: number | null;
    createdThisRun: boolean;
    roleLimitationNote: string;
  }>;
  preservedAdminUsernames: string[];
  notes: string[];
}

export function assertDemoGeneratorAuthorized(allowInProductionOverride = false): void {
  const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
  const envEnabled = String(process.env.INDOZUKI_ENABLE_DEMO_GENERATOR || '').toLowerCase() === 'true';
  if (isProd && !envEnabled && !allowInProductionOverride) {
    throw new Error(
      'Demo data generator is disabled in production environments. Set INDOZUKI_ENABLE_DEMO_GENERATOR=true only in explicitly authorized demonstration environments.'
    );
  }
}

/**
 * Deterministic Mulberry32 PRNG for reproducible synthetic demo metrics (prices, meter readings, etc.).
 */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateStrongDemoPassword(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%^&*_-+=';
  const all = upper + lower + digits + symbols;
  const bytes = crypto.randomBytes(20);
  const chars: string[] = [
    upper[bytes[0] % upper.length],
    upper[bytes[1] % upper.length],
    lower[bytes[2] % lower.length],
    lower[bytes[3] % lower.length],
    digits[bytes[4] % digits.length],
    digits[bytes[5] % digits.length],
    symbols[bytes[6] % symbols.length],
    symbols[bytes[7] % symbols.length],
  ];
  for (let i = 8; i < 16; i++) {
    chars.push(all[bytes[i] % all.length]);
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = bytes[i % bytes.length] % (i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

function writeRestrictedJsonFile(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on non-POSIX filesystems
  }
}

function pad(num: number, width: number): string {
  return String(num).padStart(width, '0');
}

function isoDateOffsetMonths(baseYear: number, baseMonth: number, day: number, offsetMonths: number): string {
  const d = new Date(Date.UTC(baseYear, baseMonth - 1 + offsetMonths, Math.min(day, 28)));
  return d.toISOString().slice(0, 10);
}

const DEMO_ACCOUNT_SPECS: DemoAccountSpec[] = [
  {
    username: 'demo.companyadmin',
    displayName: 'Vikram Deshmukh (Company Admin - Inteva India)',
    businessRoleLabel: 'Company Administrator',
    roleCode: 'AssetManager',
    subRole: 'Company Administrator',
    companyCode: 'INTEVA-IN',
    appAccess: ['itam', 'eam', 'operations', 'finance', 'admin', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'COMPANY_ADMIN',
        scopeType: 'COMPANY',
        companyCode: 'INTEVA-IN',
        reason: 'Enterprise RBAC demo Company Administrator scoped to Inteva Products India Automotive Private Limited.',
      },
    ],
    roleLimitationNote:
      'Assigned Enterprise RBAC COMPANY_ADMIN scoped to Inteva India (no global platform, vault, or backup administration access).',
  },
  {
    username: 'demo.siteadmin',
    displayName: 'Deepak Kulkarni (Site Admin - Chakan Plant Pune)',
    businessRoleLabel: 'Site Administrator (Pune Plant)',
    roleCode: 'AssetManager',
    subRole: 'Site Administrator',
    companyCode: 'INTEVA-IN',
    appAccess: ['itam', 'eam', 'operations', 'admin', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'SITE_ADMIN',
        scopeType: 'SITE',
        companyCode: 'INTEVA-IN',
        siteCode: 'PUN-MFG-01',
        reason: 'Enterprise RBAC demo Site Administrator strictly scoped to Chakan Manufacturing Plant, Pune (PUN-MFG-01).',
      },
    ],
    roleLimitationNote:
      'Assigned Enterprise RBAC SITE_ADMIN strictly scoped to Chakan Manufacturing Plant, Pune (PUN-MFG-01).',
  },
  {
    username: 'demo.blrsiteadmin',
    displayName: 'Karthik Subramanian (Site Admin - Bengaluru ITC)',
    businessRoleLabel: 'Site Administrator (Bengaluru ITC)',
    roleCode: 'AssetManager',
    subRole: 'Site Administrator',
    companyCode: 'INTEVA-IN',
    appAccess: ['itam', 'eam', 'operations', 'admin', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'SITE_ADMIN',
        scopeType: 'SITE',
        companyCode: 'INTEVA-IN',
        siteCode: 'BLR-ITC',
        reason: 'Enterprise RBAC demo Site Administrator strictly scoped to India Technical Center, Bengaluru (BLR-ITC).',
      },
    ],
    roleLimitationNote:
      'Assigned Enterprise RBAC SITE_ADMIN strictly scoped to India Technical Center, Bengaluru (BLR-ITC).',
  },
  {
    username: 'demo.assetmanager',
    displayName: 'Priya Nair (Enterprise Asset Manager - Inteva India)',
    businessRoleLabel: 'Asset Manager',
    roleCode: 'AssetManager',
    subRole: 'Enterprise Asset Manager',
    companyCode: 'INTEVA-IN',
    appAccess: ['itam', 'eam', 'operations', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'ASSET_MANAGER',
        scopeType: 'COMPANY',
        companyCode: 'INTEVA-IN',
        reason: 'Enterprise RBAC demo Asset Manager scoped across Inteva India sites.',
      },
    ],
    roleLimitationNote: 'Assigned Enterprise RBAC ASSET_MANAGER scoped to Inteva India.',
  },
  {
    username: 'demo.finance',
    displayName: 'Rajesh Kulkarni (Finance Controller - Inteva India)',
    businessRoleLabel: 'Finance Manager (Checker)',
    roleCode: 'Finance',
    subRole: 'Checker',
    companyCode: 'INTEVA-IN',
    appAccess: ['finance', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'FINANCE_MANAGER',
        scopeType: 'COMPANY',
        companyCode: 'INTEVA-IN',
        reason: 'Enterprise RBAC demo Finance Manager (Checker) scoped to Inteva India.',
      },
    ],
    roleLimitationNote: 'Assigned Enterprise RBAC FINANCE_MANAGER (Checker) scoped to Inteva India.',
  },
  {
    username: 'demo.accountant',
    displayName: 'Ananya Iyer (Fixed Asset Accountant - Inteva India)',
    businessRoleLabel: 'Accountant (Maker)',
    roleCode: 'Finance',
    subRole: 'Maker',
    companyCode: 'INTEVA-IN',
    appAccess: ['finance', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'ACCOUNTANT',
        scopeType: 'COMPANY',
        companyCode: 'INTEVA-IN',
        reason: 'Enterprise RBAC demo Accountant (Maker) for Inteva India statutory, management, and tax books.',
      },
    ],
    roleLimitationNote: 'Assigned Enterprise RBAC ACCOUNTANT (Maker) scoped to Inteva India.',
  },
  {
    username: 'demo.itmanager',
    displayName: 'Siddharth Rao (IT Asset Manager - Bengaluru ITC & Pune)',
    businessRoleLabel: 'IT Asset Manager',
    roleCode: 'AssetManager',
    subRole: 'IT Asset Manager',
    companyCode: 'INTEVA-IN',
    appAccess: ['itam', 'operations', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'IT_ASSET_MANAGER',
        scopeType: 'COMPANY',
        companyCode: 'INTEVA-IN',
        reason: 'Enterprise RBAC demo IT Asset Manager overseeing CAD/CAE workstations, servers, laptops, and SAM across Inteva India.',
      },
    ],
    roleLimitationNote: 'Assigned Enterprise RBAC IT_ASSET_MANAGER scoped to Inteva India.',
  },
  {
    username: 'demo.maintenance',
    displayName: 'Manoj Patil (Plant Maintenance Manager - Chakan Pune)',
    businessRoleLabel: 'Maintenance Manager (Site-Scoped)',
    roleCode: 'AssetManager',
    subRole: 'Maintenance Manager',
    companyCode: 'INTEVA-IN',
    appAccess: ['eam', 'operations', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'MAINTENANCE_MANAGER',
        scopeType: 'SITE',
        companyCode: 'INTEVA-IN',
        siteCode: 'PUN-MFG-01',
        reason: 'Enterprise RBAC demo Maintenance Manager isolated to Chakan Manufacturing Plant, Pune (PUN-MFG-01).',
      },
    ],
    roleLimitationNote:
      'Assigned Enterprise RBAC MAINTENANCE_MANAGER strictly scoped to Chakan Manufacturing Plant, Pune (PUN-MFG-01).',
  },
  {
    username: 'demo.verifier',
    displayName: 'Kavita Joshi (Verification Officer - Chakan Pune)',
    businessRoleLabel: 'Asset Verification Officer (Site-Scoped)',
    roleCode: 'AssetManager',
    subRole: 'Verification Officer',
    companyCode: 'INTEVA-IN',
    appAccess: ['operations', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'VERIFICATION_OFFICER',
        scopeType: 'SITE',
        companyCode: 'INTEVA-IN',
        siteCode: 'PUN-MFG-01',
        reason: 'Enterprise RBAC demo Physical Verification Officer scoped to Chakan Manufacturing Plant, Pune (PUN-MFG-01).',
      },
    ],
    roleLimitationNote:
      'Assigned Enterprise RBAC VERIFICATION_OFFICER strictly scoped to Chakan Manufacturing Plant, Pune (PUN-MFG-01).',
  },
  {
    username: 'demo.auditor',
    displayName: 'Arvind Menon (Internal IATF & Financial Auditor)',
    businessRoleLabel: 'Auditor (Read-Only)',
    roleCode: 'Viewer',
    subRole: 'Auditor',
    companyCode: 'INTEVA-IN',
    appAccess: ['itam', 'eam', 'operations', 'finance', 'admin', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'AUDITOR',
        scopeType: 'COMPANY',
        companyCode: 'INTEVA-IN',
        reason: 'Enterprise RBAC demo Internal Auditor (read-only audit logs & evidence packs) scoped to Inteva India.',
      },
    ],
    roleLimitationNote:
      'Assigned Enterprise RBAC AUDITOR (strict read-only + audit ledger & evidence pack review) scoped to Inteva India.',
  },
  {
    username: 'demo.approver',
    displayName: 'Meera Krishnan (Procurement & Workflow Approver)',
    businessRoleLabel: 'Workflow Approver (Checker)',
    roleCode: 'Finance',
    subRole: 'Checker',
    companyCode: 'INTEVA-IN',
    appAccess: ['finance', 'operations', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'WORKFLOW_APPROVER',
        scopeType: 'COMPANY',
        companyCode: 'INTEVA-IN',
        reason: 'Enterprise RBAC demo Workflow Approver (Checker) enforcing Maker-Checker segregation on closes, disposals, and procurement.',
      },
    ],
    roleLimitationNote:
      'Assigned Enterprise RBAC WORKFLOW_APPROVER (Checker) enforcing Maker-Checker governance across Inteva India.',
  },
  {
    username: 'demo.employee',
    displayName: 'Rohan Sharma (CAE Engineer - Employee Custodian)',
    businessRoleLabel: 'Employee / Custodian (Self-Scope)',
    roleCode: 'Viewer',
    subRole: 'Employee',
    companyCode: 'INTEVA-IN',
    appAccess: ['portal'],
    rbacAssignments: [
      {
        roleCode: 'EMPLOYEE_CUSTODIAN',
        scopeType: 'COMPANY',
        companyCode: 'INTEVA-IN',
        reason: 'Enterprise RBAC demo Employee Custodian linked to EMP-BLR-0001 with strict self-only asset visibility.',
      },
    ],
    linkToEmployeeNumber: 'EMP-BLR-0001',
    roleLimitationNote:
      'Assigned Enterprise RBAC EMPLOYEE_CUSTODIAN (self-only resource isolation & financial redaction) linked to EMP-BLR-0001.',
  },
  {
    username: 'demo.viewer',
    displayName: 'Sneha Gupta (Operations Executive Viewer)',
    businessRoleLabel: 'Viewer (Read-Only)',
    roleCode: 'Viewer',
    subRole: 'Viewer',
    companyCode: 'INTEVA-IN',
    appAccess: ['itam', 'eam', 'operations', 'finance', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'VIEWER',
        scopeType: 'COMPANY',
        companyCode: 'INTEVA-IN',
        reason: 'Enterprise RBAC demo Viewer (strict read-only) scoped to Inteva India.',
      },
    ],
    roleLimitationNote: 'Assigned Enterprise RBAC VIEWER (strict read-only) scoped to Inteva India.',
  },
  {
    username: 'demo.procurement',
    displayName: 'Harish Deshpande (Procurement Manager - Inteva India)',
    businessRoleLabel: 'Procurement Manager',
    roleCode: 'AssetManager',
    subRole: 'Procurement Manager',
    companyCode: 'INTEVA-IN',
    appAccess: ['operations', 'itam', 'eam', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'PROCUREMENT_MANAGER',
        scopeType: 'COMPANY',
        companyCode: 'INTEVA-IN',
        reason: 'Enterprise RBAC demo Procurement Manager overseeing PR/PO, GRN, and CapEx requisition workflows.',
      },
    ],
    roleLimitationNote: 'Assigned Enterprise RBAC PROCUREMENT_MANAGER scoped to Inteva India.',
  },
  {
    username: 'demo.verifmgr',
    displayName: 'Nandini Nair (Verification Lead - Inteva India)',
    businessRoleLabel: 'Verification Manager',
    roleCode: 'AssetManager',
    subRole: 'Verification Manager',
    companyCode: 'INTEVA-IN',
    appAccess: ['operations', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'VERIFICATION_MANAGER',
        scopeType: 'COMPANY',
        companyCode: 'INTEVA-IN',
        reason: 'Enterprise RBAC demo Verification Manager governing multi-site physical audit campaigns and sign-off.',
      },
    ],
    roleLimitationNote: 'Assigned Enterprise RBAC VERIFICATION_MANAGER scoped to Inteva India.',
  },
  {
    username: 'demo.pune.assetmgr',
    displayName: 'Suresh Jadhav (Plant Asset Manager - Chakan Pune)',
    businessRoleLabel: 'Asset Manager (Pune Plant)',
    roleCode: 'AssetManager',
    subRole: 'Site Asset Manager',
    companyCode: 'INTEVA-IN',
    appAccess: ['operations', 'eam', 'itam', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'ASSET_MANAGER',
        scopeType: 'SITE',
        companyCode: 'INTEVA-IN',
        siteCode: 'PUN-MFG-01',
        reason: 'Enterprise RBAC demo Asset Manager strictly scoped to Chakan Manufacturing Plant, Pune (PUN-MFG-01).',
      },
    ],
    roleLimitationNote: 'Assigned Enterprise RBAC ASSET_MANAGER strictly scoped to PUN-MFG-01.',
  },
  {
    username: 'demo.blr.itadmin',
    displayName: 'Pranav Joshi (Site IT Asset Manager - Bengaluru ITC)',
    businessRoleLabel: 'IT Asset Manager (Bengaluru ITC)',
    roleCode: 'AssetManager',
    subRole: 'Site IT Manager',
    companyCode: 'INTEVA-IN',
    appAccess: ['itam', 'operations', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'IT_ASSET_MANAGER',
        scopeType: 'SITE',
        companyCode: 'INTEVA-IN',
        siteCode: 'BLR-ITC',
        reason: 'Enterprise RBAC demo IT Asset Manager strictly scoped to Bengaluru ITC (BLR-ITC).',
      },
    ],
    roleLimitationNote: 'Assigned Enterprise RBAC IT_ASSET_MANAGER strictly scoped to BLR-ITC.',
  },
  {
    username: 'demo.blr.verifier',
    displayName: 'Divya Menon (Verification Officer - Bengaluru ITC)',
    businessRoleLabel: 'Verification Officer (Bengaluru ITC)',
    roleCode: 'AssetManager',
    subRole: 'Verification Officer',
    companyCode: 'INTEVA-IN',
    appAccess: ['operations', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'VERIFICATION_OFFICER',
        scopeType: 'SITE',
        companyCode: 'INTEVA-IN',
        siteCode: 'BLR-ITC',
        reason: 'Enterprise RBAC demo Verification Officer strictly scoped to Bengaluru ITC (BLR-ITC).',
      },
    ],
    roleLimitationNote: 'Assigned Enterprise RBAC VERIFICATION_OFFICER strictly scoped to BLR-ITC.',
  },
  {
    username: 'demo.pune.supervisor',
    displayName: 'Rakesh More (Shift Reliability Supervisor - Pune)',
    businessRoleLabel: 'Maintenance Supervisor (Pune)',
    roleCode: 'AssetManager',
    subRole: 'Maintenance Supervisor',
    companyCode: 'INTEVA-IN',
    appAccess: ['eam', 'operations', 'portal'],
    rbacAssignments: [
      {
        roleCode: 'MAINTENANCE_MANAGER',
        scopeType: 'SITE',
        companyCode: 'INTEVA-IN',
        siteCode: 'PUN-MFG-01',
        reason: 'Enterprise RBAC demo shift maintenance supervisor scoped to PUN-MFG-01.',
      },
    ],
    roleLimitationNote: 'Assigned Enterprise RBAC MAINTENANCE_MANAGER strictly scoped to PUN-MFG-01.',
  },
  {
    username: 'demo.pune.employee',
    displayName: 'Amit Kulkarni (Shopfloor Engineer - Employee Custodian)',
    businessRoleLabel: 'Employee / Custodian (Pune Self-Scope)',
    roleCode: 'Viewer',
    subRole: 'Employee',
    companyCode: 'INTEVA-IN',
    appAccess: ['portal'],
    rbacAssignments: [
      {
        roleCode: 'EMPLOYEE_CUSTODIAN',
        scopeType: 'COMPANY',
        companyCode: 'INTEVA-IN',
        reason: 'Enterprise RBAC demo Employee Custodian linked to EMP-PUN-0001 with strict self-only custody.',
      },
    ],
    linkToEmployeeNumber: 'EMP-PUN-0001',
    roleLimitationNote: 'Assigned Enterprise RBAC EMPLOYEE_CUSTODIAN linked to EMP-PUN-0001.',
  },
];

async function upsertByLookup(
  tx: ITransactionContext,
  lookupSql: string,
  lookupParams: SqlParam[],
  insertSql: string,
  insertParams: SqlParam[]
): Promise<{ id: number; created: boolean }> {
  const existing = await tx.queryOne<{ id: number }>(lookupSql, lookupParams);
  if (existing && existing.id) {
    return { id: Number(existing.id), created: false };
  }
  const insertedId = await tx.executeInsert(insertSql, insertParams);
  return { id: Number(insertedId), created: true };
}

export async function generateEnterpriseDemoData(
  db: IDatabaseProvider,
  options: DemoGenerationOptions = {}
): Promise<DemoGenerationResult> {
  assertDemoGeneratorAuthorized(Boolean(options.allowInProductionOverride));

  const prngSeed = Number.isFinite(options.seed) ? Number(options.seed) : DEMO_PRNG_SEED;
  const rng = createSeededRng(prngSeed);
  const now = new Date().toISOString();

  let existingAdmins = await db.queryAll<{ id: number; username: string }>(
    `SELECT DISTINCT u.id, u.username
     FROM users u
     JOIN rbac_user_role_assignments a ON a.user_id = u.id AND a.is_active = 1 AND a.scope_type = 'GLOBAL'
     JOIN rbac_roles r ON r.id = a.role_id AND r.code = 'GLOBAL_ADMIN' AND r.is_active = 1
     WHERE u.is_active = 1
     ORDER BY u.id ASC`
  );
  if (existingAdmins.length === 0) {
    existingAdmins = await db.queryAll<{ id: number; username: string }>(
      "SELECT id, username FROM users WHERE role_code = 'Administrator' AND is_active = 1 ORDER BY id ASC"
    );
  }
  if (existingAdmins.length === 0) {
    throw new Error('Cannot generate demo data before an active Administrator account is provisioned.');
  }

  const actorUserId = options.actorUserId || Number(existingAdmins[0].id);
  const preservedAdminUsernames = existingAdmins.map((a) => a.username);

  const generatedCredentialsForHandoff: Array<{
    username: string;
    displayName: string;
    businessRoleLabel: string;
    roleCode: UserRole;
    subRole: string;
    companyCode: string;
    rbacRoles: Array<{ roleCode: string; scopeType: 'COMPANY' | 'SITE'; companyCode: string; siteCode?: string }>;
    password: string;
    rotatedOrCreatedAt: string;
  }> = [];

  const demoUsersSummary: DemoGenerationResult['demoUsersSummary'] = [];

  const targetManifestPath = options.manifestPath || DEMO_MANIFEST_PATH;
  const targetCredentialsPath = options.credentialsHandoffPath || DEMO_CREDENTIALS_LOCAL_PATH;
  const targetDocsDir = options.docsDir || DOCS_DIR;

  if (!fs.existsSync(targetDocsDir)) {
    fs.mkdirSync(targetDocsDir, { recursive: true });
  }

  const pendingDocumentsToWrite: Array<{ fullPath: string; content: Buffer }> = [];

  let companyId = 0;
  const companySpec = {
    code: 'INTEVA-IN' as const,
    name: 'Inteva India',
    legalName: 'Inteva Products India Automotive Private Limited',
    cin: 'U34300KA1985PTC007212',
    gstin: '29AABCI7212K1Z5',
    pan: 'AABCI7212K',
    tan: 'BLRI07212D',
    addr1: 'Manyata Embassy Business Park, N1 Block, 4th Floor, Outer Ring Road',
    addr2: 'Rachenahalli Village, Nagawara',
    city: 'Bengaluru',
    state: 'Karnataka',
    postal: '560045',
    contactPerson: 'Vikram Deshmukh (Synthetic Demo Contact)',
    contactEmail: 'assets-demo@inteva-demo.example.com',
    contactPhone: '+91-80-4000-7212',
    website: 'https://www.intevaproducts.com/',
    industry: 'Automotive Components and Systems Manufacturing',
  };

  const siteDefs: Array<{
    code: DemoSiteCode;
    name: string;
    siteType: string;
    addr1: string;
    addr2: string;
    city: string;
    state: string;
    postal: string | null;
  }> = [
    {
      code: 'BLR-ITC',
      name: 'India Technical Center, Bengaluru',
      siteType: 'Engineering and Corporate Office',
      addr1: 'Manyata Embassy Business Park, N1 Block, 4th Floor, Outer Ring Road',
      addr2: 'Rachenahalli Village, Nagawara',
      city: 'Bengaluru',
      state: 'Karnataka',
      postal: '560045',
    },
    {
      code: 'PUN-MFG-01',
      name: 'Chakan Manufacturing Plant, Pune',
      siteType: 'Automotive Manufacturing Plant',
      addr1: 'Plot No. PAP/A-33, Chakan MIDC, Phase IV',
      addr2: 'Village Nighoje, Taluka Khed',
      city: 'Pune',
      state: 'Maharashtra',
      postal: '410501',
    },
    {
      code: 'PUN-MFG-02',
      name: 'Pune Manufacturing Expansion',
      siteType: 'Planned Manufacturing Expansion',
      addr1: 'Planned Second Pune Manufacturing Facility (Announced Nov 2025)',
      addr2: 'Expansion Project — Exact Address & Commissioning Pending Verification',
      city: 'Pune',
      state: 'Maharashtra',
      postal: null,
    },
  ];

  const siteIdsByCode = new Map<DemoSiteCode, number>();
  const siteDistribution: DemoGenerationResult['siteDistribution'] = {
    'PUN-MFG-01': { generalFixed: 0, itamHardware: 0, eamPlant: 0, totalAssets: 0, employees: 0 },
    'BLR-ITC': { generalFixed: 0, itamHardware: 0, eamPlant: 0, totalAssets: 0, employees: 0 },
    'PUN-MFG-02': { generalFixed: 0, itamHardware: 0, eamPlant: 0, totalAssets: 0, employees: 0 },
  };

  await db.withTransaction(async (tx) => {
    // 0. Ensure Enterprise RBAC catalogue, roles, and delegation rules are seeded
    await seedEnterpriseRbacInTx(tx, now);

    // 1. Ensure baseline currencies
    const currencies = [
      { code: 'INR', name: 'Indian Rupee', minor: 2 },
      { code: 'USD', name: 'US Dollar', minor: 2 },
      { code: 'EUR', name: 'Euro', minor: 2 },
      { code: 'GBP', name: 'British Pound', minor: 2 },
    ];
    for (const c of currencies) {
      const exists = await tx.queryOne<{ code: string }>('SELECT code FROM currency_codes WHERE code = ?', [c.code]);
      if (!exists) {
        await tx.execute(
          'INSERT INTO currency_codes (code, name, minor_unit, is_active) VALUES (?, ?, ?, 1)',
          [c.code, c.name, c.minor]
        );
      }
    }

    // 2. Single Inteva India Legal Entity (preserve existing ID and update in place if same generated entity)
    const existingCompany = await tx.queryOne<{ id: number }>(
      `SELECT id FROM companies
       WHERE UPPER(code) = 'INTEVA-IN'
          OR LOWER(name) LIKE '%inteva%'
          OR LOWER(COALESCE(legal_name, '')) LIKE '%inteva%'
       ORDER BY id ASC LIMIT 1`
    );

    if (existingCompany?.id) {
      companyId = Number(existingCompany.id);
      await tx.execute(
        `UPDATE companies SET
          code = ?, name = ?, legal_name = ?, base_currency_code = 'INR', is_active = 1,
          gstin = ?, pan = ?, tan = ?, cin = ?, address_line1 = ?, address_line2 = ?,
          city = ?, state_region = ?, postal_code = ?, country_code = 'IND',
          contact_person = ?, contact_email = ?, contact_phone = ?, website = ?,
          fiscal_year_start_month = 4, industry = ?, updated_at = ?
         WHERE id = ?`,
        [
          companySpec.code, companySpec.name, companySpec.legalName,
          companySpec.gstin, companySpec.pan, companySpec.tan, companySpec.cin,
          companySpec.addr1, companySpec.addr2, companySpec.city, companySpec.state, companySpec.postal,
          companySpec.contactPerson, companySpec.contactEmail, companySpec.contactPhone, companySpec.website,
          companySpec.industry, now, companyId,
        ]
      );
    } else {
      companyId = Number(
        await tx.executeInsert(
          `INSERT INTO companies (
            code, name, legal_name, base_currency_code, is_active, created_at, updated_at,
            gstin, pan, tan, cin, address_line1, address_line2, city, state_region, postal_code,
            country_code, contact_person, contact_email, contact_phone, website, fiscal_year_start_month, industry
          ) VALUES (?, ?, ?, 'INR', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'IND', ?, ?, ?, ?, 4, ?)`,
          [
            companySpec.code, companySpec.name, companySpec.legalName, now, now,
            companySpec.gstin, companySpec.pan, companySpec.tan, companySpec.cin,
            companySpec.addr1, companySpec.addr2, companySpec.city, companySpec.state, companySpec.postal,
            companySpec.contactPerson, companySpec.contactEmail, companySpec.contactPhone, companySpec.website,
            companySpec.industry,
          ]
        )
      );
    }

    // 3. Three Meaningful INR Financial Books (Statutory [primary], Management, Income Tax)
    const bookIds = new Map<string, number>();
    const bookDefs = [
      {
        code: 'INT-STAT',
        name: 'Inteva India Statutory Book (Companies Act / Ind AS)',
        type: 'STATUTORY',
        isPrimary: 1,
        desc: 'Primary Indian Companies Act 2013 & Ind AS fixed asset register and depreciation book (April-March FY).',
      },
      {
        code: 'INT-MGMT',
        name: 'Inteva India Management Book (IFRS / Global Reporting)',
        type: 'MANAGEMENT',
        isPrimary: 0,
        desc: 'Management and global group reporting depreciation book for operational cost analysis.',
      },
      {
        code: 'INT-TAX',
        name: 'Inteva India Income Tax Book (IT Act 1961)',
        type: 'INCOME_TAX',
        isPrimary: 0,
        desc: 'Indian Income Tax Act Section 32 block-of-assets WDV tax computation book.',
      },
    ];
    for (const b of bookDefs) {
      const r = await upsertByLookup(
        tx,
        'SELECT id FROM financial_books WHERE company_id = ? AND book_code = ?',
        [companyId, b.code],
        `INSERT INTO financial_books (
          company_id, book_code, book_name, book_type, currency_code, financial_year_start_month,
          is_primary, is_active, description, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'INR', 4, ?, 1, ?, ?, ?)`,
        [companyId, b.code, b.name, b.type, b.isPrimary, b.desc, now, now]
      );
      bookIds.set(b.code, r.id);
    }

    // 4. Genuine Sites (BLR-ITC, PUN-MFG-01, PUN-MFG-02 [Planned]) — preserve IDs and update in place
    for (const s of siteDefs) {
      const existingSite = await tx.queryOne<{ id: number }>(
        'SELECT id FROM sites WHERE company_id = ? AND code = ?',
        [companyId, s.code]
      );
      if (existingSite?.id) {
        const sid = Number(existingSite.id);
        await tx.execute(
          `UPDATE sites SET
            name = ?, address_line1 = ?, address_line2 = ?, city = ?, state_region = ?,
            country_code = 'IND', postal_code = ?, is_active = 1, updated_at = ?
           WHERE id = ?`,
          [s.name, s.addr1, s.addr2, s.city, s.state, s.postal, now, sid]
        );
        siteIdsByCode.set(s.code, sid);
      } else {
        const sid = Number(
          await tx.executeInsert(
            `INSERT INTO sites (
              company_id, code, name, address_line1, address_line2, city, state_region,
              country_code, postal_code, is_active, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'IND', ?, 1, ?, ?)`,
            [companyId, s.code, s.name, s.addr1, s.addr2, s.city, s.state, s.postal, now, now]
          )
        );
        siteIdsByCode.set(s.code, sid);
      }
    }

    const blrSiteId = siteIdsByCode.get('BLR-ITC')!;
    const punSiteId = siteIdsByCode.get('PUN-MFG-01')!;
    const punExpSiteId = siteIdsByCode.get('PUN-MFG-02')!;

    // Realistic internal physical locations strictly appropriate to each operational site
    const punLocations = [
      'Chakan Plant - Bay 1 Window Regulator Assembly Line A',
      'Chakan Plant - Bay 1 Window Regulator Assembly Line B',
      'Chakan Plant - Bay 2 Door Latch Automated Assembly Cell',
      'Chakan Plant - Bay 2 Latch Striker & Endurance Test Zone',
      'Chakan Plant - Bay 3 Window-Lift Motor Assembly & EOL Bench',
      'Chakan Plant - Bay 4 Stamping & Injection Molding Press Line',
      'Chakan Plant - Bay 5 Industrial Automation & Robotics Cell',
      'Chakan Plant - Tool Room & Progressive Die Maintenance Bay',
      'Chakan Plant - Quality Assurance & CMM Metrology Lab',
      'Chakan Plant - Central MRO & Spare Parts Crib',
      'Chakan Plant - Receiving, Packaging & Finished Goods Warehouse',
      'Chakan Plant - Utility Yard (Air Compressors, Chillers & DG)',
      'Chakan Plant - Rooftop Solar PV Inverter & HT Substation',
      'Chakan Plant - Plant Engineering & Manufacturing IT Office',
      'Chakan Plant - EHS Command Room & Training Center',
    ];
    const blrLocations = [
      'Bengaluru ITC - N1 4th Floor Product Engineering Wing A',
      'Bengaluru ITC - N1 4th Floor CAD Design Studio (Closures)',
      'Bengaluru ITC - N1 4th Floor CAE & FEA Simulation Cluster',
      'Bengaluru ITC - N1 4th Floor Electronics & Motor Controls Lab',
      'Bengaluru ITC - N1 4th Floor Prototype Build & Tear-Down Room',
      'Bengaluru ITC - N1 4th Floor Validation & Acoustic Test Lab',
      'Bengaluru ITC - N1 4th Floor Enterprise IT & Imaging Room',
      'Bengaluru ITC - N1 4th Floor Server & Network Core MDF Room',
      'Bengaluru ITC - N1 4th Floor Finance & Program Management Wing',
      'Bengaluru ITC - N1 4th Floor Executive Boardroom & AV Suite',
      'Bengaluru ITC - N1 4th Floor Collaboration & Innovation Hub',
      'Bengaluru ITC - N1 Basement UPS & Precision Cooling Plant',
    ];

    // 5. Departments (25 total: 13 Pune Manufacturing, 12 Bengaluru Technical Center)
    const deptDefs: Array<{ code: string; name: string; group: 'PUN' | 'BLR' }> = [
      { code: 'PUN-WREG', name: 'Window Regulator Assembly Operations', group: 'PUN' },
      { code: 'PUN-LTCH', name: 'Door Latch Systems Manufacturing', group: 'PUN' },
      { code: 'PUN-MOTR', name: 'Motors & Actuator Assembly', group: 'PUN' },
      { code: 'PUN-MENG', name: 'Manufacturing Engineering & Automation', group: 'PUN' },
      { code: 'PUN-MAINT', name: 'Plant Maintenance & Reliability', group: 'PUN' },
      { code: 'PUN-QA', name: 'Quality Assurance, IATF 16949 & Metrology', group: 'PUN' },
      { code: 'PUN-SCM', name: 'Logistics, Warehouse & Material Control', group: 'PUN' },
      { code: 'PUN-EHS', name: 'Environment, Health, Safety & Utilities', group: 'PUN' },
      { code: 'PUN-DIE', name: 'Tool Room & Progressive Die Design', group: 'PUN' },
      { code: 'PUN-STAMP', name: 'Stamping & Molding Press Operations', group: 'PUN' },
      { code: 'PUN-ROBOT', name: 'Robotic Cells & Controls Automation', group: 'PUN' },
      { code: 'PUN-LOGI', name: 'Finished Goods Dispatch & Packaging', group: 'PUN' },
      { code: 'PUN-CAL', name: 'Metrology Calibration & Gauge Control', group: 'PUN' },
      { code: 'BLR-PENG', name: 'Product Engineering & CAD Design', group: 'BLR' },
      { code: 'BLR-CAE', name: 'CAE, Validation & Simulation', group: 'BLR' },
      { code: 'BLR-ELEC', name: 'Electronics Engineering & Motor Controls', group: 'BLR' },
      { code: 'BLR-PROT', name: 'Prototype Development & Lab Testing', group: 'BLR' },
      { code: 'BLR-IT', name: 'Enterprise IT & Infrastructure', group: 'BLR' },
      { code: 'BLR-FIN', name: 'Finance, Costing & Controlling', group: 'BLR' },
      { code: 'BLR-BSUP', name: 'Business Support, HR & Program Management', group: 'BLR' },
      { code: 'BLR-CAD2', name: 'Closures Systems CAD Architecture', group: 'BLR' },
      { code: 'BLR-THERM', name: 'Environmental & Thermal Durability Lab', group: 'BLR' },
      { code: 'BLR-NVH', name: 'NVH & Acoustic Testing Engineering', group: 'BLR' },
      { code: 'BLR-SEC', name: 'Enterprise Cybersecurity & IAM', group: 'BLR' },
      { code: 'BLR-PMO', name: 'OEM Customer Program Delivery', group: 'BLR' },
    ];
    const punDeptIds: number[] = [];
    const blrDeptIds: number[] = [];
    const deptByCode = new Map<string, number>();
    for (const d of deptDefs) {
      const r = await upsertByLookup(
        tx,
        'SELECT id FROM departments WHERE company_id = ? AND code = ?',
        [companyId, d.code],
        `INSERT INTO departments (company_id, code, name, is_active, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
        [companyId, d.code, d.name, now, now]
      );
      deptByCode.set(d.code, r.id);
      if (d.group === 'PUN') punDeptIds.push(r.id);
      else blrDeptIds.push(r.id);
    }

    // 6. Synthetic Employees (200 total: 110 Pune Manufacturing, 90 Bengaluru Technical Center)
    // Strictly synthetic names & .example.com emails — never real Inteva employee records.
    const firstNames = [
      'Aarav', 'Vivaan', 'Aditya', 'Vihaan', 'Arjun', 'Reyansh', 'Sai', 'Krishna', 'Ishaan', 'Rohan',
      'Diya', 'Ananya', 'Aadhya', 'Saanvi', 'Kavya', 'Meera', 'Priya', 'Neha', 'Sneha', 'Pooja',
      'Vikram', 'Rajesh', 'Suresh', 'Manoj', 'Deepak', 'Siddharth', 'Karthik', 'Nikhil', 'Pranav', 'Harsh',
      'Divya', 'Shreya', 'Ritika', 'Tanvi', 'Nandini', 'Swati', 'Komal', 'Bhavna', 'Roshni', 'Pallavi',
      'Gaurav', 'Abhishek', 'Tarun', 'Varun', 'Rakesh', 'Ashok', 'Dinesh', 'Naveen', 'Kiran', 'Sunil',
    ];
    const lastNames = [
      'Sharma', 'Patel', 'Deshmukh', 'Kulkarni', 'Nair', 'Iyer', 'Rao', 'Menon', 'Joshi', 'Gupta',
      'Verma', 'Reddy', 'Chatterjee', 'Banerjee', 'Bhat', 'Shetty', 'Malhotra', 'Kapoor', 'Saxena', 'Mishra',
      'Chopra', 'Mehta', 'Shah', 'Bansal', 'Agarwal', 'Tiwari', 'Dubey', 'Pandey', 'Bose', 'Pillai',
    ];
    const punTitles = [
      'Window Regulator Line Supervisor',
      'Door Latch Assembly Specialist',
      'Motor Assembly & EOL Test Technician',
      'Manufacturing Automation Engineer',
      'Plant Reliability & Maintenance Engineer',
      'IATF 16949 Quality & CMM Inspector',
      'Tooling & Die Maintenance Technician',
      'Warehouse & Material Control Coordinator',
      'EHS & Utilities Safety Engineer',
      'Shopfloor PLC & Controls Technician',
    ];
    const blrTitles = [
      'Senior Product Design Engineer (Closures)',
      'Lead CAE & FEA Simulation Analyst',
      'Embedded Motor Electronics Engineer',
      'Prototype & Validation Test Engineer',
      'CAD/PLM Systems Specialist',
      'Enterprise IT Infrastructure Engineer',
      'Plant & Corporate Cost Accountant',
      'Automotive Program Manager',
      'Cybersecurity & Endpoint Analyst',
      'NVH & Durability Validation Specialist',
    ];

    interface DemoEmployeeRec {
      id: number;
      empNo: string;
      status: string;
      siteId: number;
      deptId: number;
      email: string;
      displayName: string;
    }

    const punEmployees: DemoEmployeeRec[] = [];
    const blrEmployees: DemoEmployeeRec[] = [];
    const empByNumber = new Map<string, DemoEmployeeRec>();

    for (let i = 0; i < 200; i++) {
      const isPun = i < 110;
      const localIdx = isPun ? i : i - 110;
      const empNo = isPun ? `EMP-PUN-${pad(localIdx + 1, 4)}` : `EMP-BLR-${pad(localIdx + 1, 4)}`;
      const fn =
        isPun && localIdx === 0
          ? 'Amit'
          : !isPun && localIdx === 0
          ? 'Rohan'
          : firstNames[i % firstNames.length];
      const ln =
        isPun && localIdx === 0
          ? 'Kulkarni'
          : !isPun && localIdx === 0
          ? 'Sharma'
          : lastNames[(i * 7 + 3) % lastNames.length];
      const displayName = `${fn} ${ln}`;
      const email = `${fn.toLowerCase()}.${ln.toLowerCase()}.${pad(i + 1, 3)}@inteva-demo.example.com`;
      const siteId = isPun ? punSiteId : blrSiteId;
      const deptId = isPun ? punDeptIds[localIdx % punDeptIds.length] : blrDeptIds[localIdx % blrDeptIds.length];
      const title = isPun ? punTitles[localIdx % punTitles.length] : blrTitles[localIdx % blrTitles.length];

      // 102 active / 4 inactive / 4 left in Pune; 84 active / 3 inactive / 3 left in Bengaluru
      let empStatus: 'ACTIVE' | 'INACTIVE' | 'LEFT' = 'ACTIVE';
      if ((isPun && localIdx >= 106) || (!isPun && localIdx >= 87)) empStatus = 'LEFT';
      else if ((isPun && localIdx >= 102) || (!isPun && localIdx >= 84)) empStatus = 'INACTIVE';

      const joinedOn = isoDateOffsetMonths(2019, 4, 10, (i * 2) % 60);
      const leftOn = empStatus === 'LEFT' ? '2026-09-30' : null;
      const phone = `+91-98${pad(10000000 + i * 7919, 8).slice(0, 8)}`;

      const r = await upsertByLookup(
        tx,
        'SELECT id FROM employees WHERE company_id = ? AND employee_number = ?',
        [companyId, empNo],
        `INSERT INTO employees (
          company_id, employee_number, first_name, last_name, display_name, email, phone,
          department_id, site_id, employment_status, joined_on, left_on, created_at, updated_at, job_title
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [companyId, empNo, fn, ln, displayName, email, phone, deptId, siteId, empStatus, joinedOn, leftOn, now, now, title]
      );
      const rec: DemoEmployeeRec = { id: r.id, empNo, status: empStatus, siteId, deptId, email, displayName };
      empByNumber.set(empNo, rec);
      if (isPun) {
        punEmployees.push(rec);
        siteDistribution['PUN-MFG-01'].employees++;
      } else {
        blrEmployees.push(rec);
        siteDistribution['BLR-ITC'].employees++;
      }
    }

    const activePunEmployees = punEmployees.filter((e) => e.status === 'ACTIVE');
    const activeBlrEmployees = blrEmployees.filter((e) => e.status === 'ACTIVE');

    // 7. Stockrooms (12 total: 7 Chakan Manufacturing Plant, 5 Bengaluru Technical Center)
    const stockroomDefs: Array<{
      siteCode: DemoSiteCode;
      code: string;
      name: string;
      type: 'EAM_PARTS_STORE' | 'CENTRAL_DEPOT' | 'IT_STOCKROOM';
      mgr: number;
      cap: number;
    }> = [
      { siteCode: 'PUN-MFG-01', code: 'STK-PUN-EAM', name: 'Chakan Plant MRO & Automation Spares Store', type: 'EAM_PARTS_STORE', mgr: activePunEmployees[0].id, cap: 600 },
      { siteCode: 'PUN-MFG-01', code: 'STK-PUN-TOOL', name: 'Chakan Plant Tooling, Dies & Fixture Crib', type: 'CENTRAL_DEPOT', mgr: activePunEmployees[1].id, cap: 450 },
      { siteCode: 'PUN-MFG-01', code: 'STK-PUN-WH', name: 'Chakan Logistics & Finished Goods Depot', type: 'CENTRAL_DEPOT', mgr: activePunEmployees[2].id, cap: 500 },
      { siteCode: 'PUN-MFG-01', code: 'STK-PUN-IT', name: 'Chakan Shopfloor IT & HMI Hardware Store', type: 'IT_STOCKROOM', mgr: activePunEmployees[3].id, cap: 180 },
      { siteCode: 'PUN-MFG-01', code: 'STK-PUN-UTIL', name: 'Chakan Utilities & Solar Infrastructure Store', type: 'EAM_PARTS_STORE', mgr: activePunEmployees[4].id, cap: 250 },
      { siteCode: 'PUN-MFG-01', code: 'STK-PUN-CAL', name: 'Chakan Metrology & Torque Gauge Store', type: 'CENTRAL_DEPOT', mgr: activePunEmployees[5].id, cap: 160 },
      { siteCode: 'PUN-MFG-01', code: 'STK-PUN-EHS', name: 'Chakan EHS & Fire Safety Equipment Crib', type: 'EAM_PARTS_STORE', mgr: activePunEmployees[6].id, cap: 120 },
      { siteCode: 'BLR-ITC', code: 'STK-BLR-IT', name: 'Bengaluru ITC Enterprise IT Hardware Vault', type: 'IT_STOCKROOM', mgr: activeBlrEmployees[0].id, cap: 550 },
      { siteCode: 'BLR-ITC', code: 'STK-BLR-LAB', name: 'Bengaluru ITC Validation & Prototype Lab Store', type: 'CENTRAL_DEPOT', mgr: activeBlrEmployees[1].id, cap: 300 },
      { siteCode: 'BLR-ITC', code: 'STK-BLR-FAC', name: 'Bengaluru ITC Data Center & Facility Spares', type: 'EAM_PARTS_STORE', mgr: activeBlrEmployees[2].id, cap: 150 },
      { siteCode: 'BLR-ITC', code: 'STK-BLR-NVH', name: 'Bengaluru ITC NVH & Acoustics Sensors Locker', type: 'CENTRAL_DEPOT', mgr: activeBlrEmployees[3].id, cap: 120 },
      { siteCode: 'BLR-ITC', code: 'STK-BLR-NET', name: 'Bengaluru ITC Core Networking Staging Rack', type: 'IT_STOCKROOM', mgr: activeBlrEmployees[4].id, cap: 140 },
    ];
    const punStockroomIds: number[] = [];
    const blrStockroomIds: number[] = [];
    for (const st of stockroomDefs) {
      const sid = siteIdsByCode.get(st.siteCode)!;
      const r = await upsertByLookup(
        tx,
        'SELECT id FROM stockrooms WHERE company_id = ? AND code = ?',
        [companyId, st.code],
        `INSERT INTO stockrooms (
          company_id, site_id, code, name, stockroom_type, manager_employee_id, capacity,
          is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [companyId, sid, st.code, st.name, st.type, st.mgr, st.cap, now, now]
      );
      if (st.siteCode === 'PUN-MFG-01') punStockroomIds.push(r.id);
      else blrStockroomIds.push(r.id);
    }

    // 8. Synthetic Vendors (20 total: automotive manufacturing/automation, utilities/solar, CAD/CAE/IT, facility)
    const vendorDefs = [
      { code: 'VND-INT-01', name: 'Sahyadri Automotive Assembly Automation', contact: 'Ramesh Desai', email: 'sales@sahyadri-auto.example.com', group: 'PUN' },
      { code: 'VND-INT-02', name: 'Deccan Precision Presses & Tooling', contact: 'Sunita Patil', email: 'tooling@deccanpress.example.com', group: 'PUN' },
      { code: 'VND-INT-03', name: 'Apex-Robotics Industrial Welding Cells', contact: 'Nikhil Rao', email: 'robotics@apexrobotics.example.com', group: 'PUN' },
      { code: 'VND-INT-04', name: 'Khed Pneumatics & Air Compressors', contact: 'Arjun Kamat', email: 'service@khedpneumatics.example.com', group: 'PUN' },
      { code: 'VND-INT-05', name: 'Western Ghats Industrial Solar & Power', contact: 'Meenal Joshi', email: 'solar@wgpower.example.com', group: 'PUN' },
      { code: 'VND-INT-06', name: 'Pune Metrology & NABL Calibration Labs', contact: 'Dr. Ashok Kulkarni', email: 'nabl@punemetrology.example.com', group: 'PUN' },
      { code: 'VND-INT-07', name: 'Chakan Material Handling & Forklifts', contact: 'Kiran Naik', email: 'fleet@chakanmhe.example.com', group: 'PUN' },
      { code: 'VND-INT-08', name: 'Indus Industrial HVAC & Chiller Systems', contact: 'Devendra Singh', email: 'hvac@induschillers.example.com', group: 'PUN' },
      { code: 'VND-INT-09', name: 'SafePlant EHS & Fire Suppression India', contact: 'Prakash Shinde', email: 'ehs@safeplant.example.com', group: 'PUN' },
      { code: 'VND-INT-10', name: 'TorqueTest Automotive EOL Test Benches', contact: 'Hemant Gadgil', email: 'eol@torquetest.example.com', group: 'PUN' },
      { code: 'VND-INT-11', name: 'Enterprise Workstations India (Synthetic OEM)', contact: 'Sanjay Kapoor', email: 'cad@workstations-demo.example.com', group: 'BLR' },
      { code: 'VND-INT-12', name: 'Commercial Laptops & Endpoints India', contact: 'Shalini Verma', email: 'b2b@endpoints-demo.example.com', group: 'BLR' },
      { code: 'VND-INT-13', name: 'HPC Compute & Data Center Servers India', contact: 'Vivek Agarwal', email: 'hpc@servers-demo.example.com', group: 'BLR' },
      { code: 'VND-INT-14', name: 'Core Enterprise Networking & Security', contact: 'Pradeep Menon', email: 'net@networking-demo.example.com', group: 'BLR' },
      { code: 'VND-INT-15', name: 'CAD, CAE & PLM Software Licensing Partner', contact: 'Anjali Bose', email: 'plm@cadlicensing.example.com', group: 'BLR' },
      { code: 'VND-INT-16', name: 'Managed Telecom & Industrial MPLS WAN', contact: 'Vinay Sharma', email: 'noc@managedwan.example.com', group: 'BLR' },
      { code: 'VND-INT-17', name: 'Precision Lab Chambers & NVH Test Rigs', contact: 'Ritu Malhotra', email: 'labs@nvhrigs.example.com', group: 'BLR' },
      { code: 'VND-INT-18', name: 'Data Center Modular UPS & Power Systems', contact: 'Harish Shetty', email: 'ups@dcpower.example.com', group: 'BLR' },
      { code: 'VND-INT-19', name: 'Ergonomic Office & ESD Lab Furniture', contact: 'Nisha Reddy', email: 'projects@esdfurniture.example.com', group: 'SHR' },
      { code: 'VND-INT-20', name: 'Certified Automotive E-Waste & Scrap Recyclers', contact: 'Pooja Banerjee', email: 'disposal@certifiedewaste.example.com', group: 'SHR' },
      ...Array.from({ length: 20 }, (_, k) => ({
        code: `VND-INT-${pad(21 + k, 2)}`,
        name:
          k % 2 === 0
            ? `Chakan Precision Component & MRO Partner #${k + 1}`
            : `Bengaluru Engineering IT & Lab Systems Partner #${k + 1}`,
        contact: `Partner Lead ${21 + k}`,
        email: `vendor${21 + k}@inteva-demo.example.com`,
        group: k % 2 === 0 ? 'PUN' : 'BLR',
      })),
    ];
    const punVendorIds: number[] = [];
    const blrVendorIds: number[] = [];
    for (const v of vendorDefs) {
      const r = await upsertByLookup(
        tx,
        'SELECT id FROM vendors WHERE vendor_code = ?',
        [v.code],
        `INSERT INTO vendors (
          scope_company_id, vendor_code, name, legal_name, contact_name, email, phone, address_text,
          is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, '+91-20-6600-4100', 'Synthetic Demonstration Vendor — India', 1, ?, ?)`,
        [v.group === 'SHR' ? null : companyId, v.code, v.name, `${v.name} Pvt. Ltd.`, v.contact, v.email, now, now]
      );
      if (v.group === 'PUN' || v.group === 'SHR') punVendorIds.push(r.id);
      if (v.group === 'BLR' || v.group === 'SHR') blrVendorIds.push(r.id);
    }

    // 9. Income Tax Blocks (6 statutory Indian IT Act blocks)
    const taxBlockDefs = [
      { code: 'ITB-40', name: 'Computers, CAD Workstations & IT Hardware (40%)', rate: 0.40, desc: 'Laptops, CAD/CAE workstations, HPC servers, network appliances' },
      { code: 'ITB-15', name: 'Plant, Automotive Assembly & Machinery (15%)', rate: 0.15, desc: 'Assembly lines, presses, test benches, robotics, compressors, HVAC' },
      { code: 'ITB-10', name: 'Furniture, ESD Benches & Fixtures (10%)', rate: 0.10, desc: 'Office furniture, ESD assembly benches, warehouse pallet racks' },
      { code: 'ITB-10B', name: 'Factory Infrastructure & Solar Civil Works (10%)', rate: 0.10, desc: 'Factory bays, mezzanines, solar mounting structures' },
      { code: 'ITB-25', name: 'Intangible Assets & Engineering Software (25%)', rate: 0.25, desc: 'Perpetual CAD/CAE/ERP/MES software licenses' },
      { code: 'ITB-30', name: 'Commercial Vehicles & Material Handling (30%)', rate: 0.30, desc: 'Plant logistics trucks, forklifts, commercial fleet' },
    ];
    const taxBlockIds = new Map<string, number>();
    for (const tb of taxBlockDefs) {
      const r = await upsertByLookup(
        tx,
        'SELECT id FROM income_tax_blocks WHERE block_code = ?',
        [tb.code],
        `INSERT INTO income_tax_blocks (block_code, block_name, statutory_rate, description, is_active, created_at)
         VALUES (?, ?, ?, ?, 1, ?)`,
        [tb.code, tb.name, tb.rate, tb.desc, now]
      );
      taxBlockIds.set(tb.code, r.id);
    }

    // 10. Asset Categories (15 total) + Tax Block Mappings for Inteva India
    const categoryDefs = [
      { code: 'CAT-LAPTOP', name: 'Enterprise & Engineering Laptops', buyback: 1, tax: 'ITB-40' },
      { code: 'CAT-DESKTOP', name: 'CAD/CAE Workstations & HMI Terminals', buyback: 1, tax: 'ITB-40' },
      { code: 'CAT-SERVER', name: 'HPC Simulation & Edge Servers', buyback: 0, tax: 'ITB-40' },
      { code: 'CAT-NET', name: 'Network, OT & Security Appliances', buyback: 0, tax: 'ITB-40' },
      { code: 'CAT-MOBILE', name: 'Corporate Tablets & Rugged Scanners', buyback: 1, tax: 'ITB-40' },
      { code: 'CAT-SW', name: 'Perpetual CAD/CAE & ERP Software', buyback: 0, tax: 'ITB-25' },
      { code: 'CAT-CNC', name: 'Assembly Lines, Presses & Automation', buyback: 0, tax: 'ITB-15' },
      { code: 'CAT-HVAC', name: 'Industrial Chillers & Precision Cooling', buyback: 0, tax: 'ITB-15' },
      { code: 'CAT-FORKLIFT', name: 'Material Handling & Forklifts', buyback: 0, tax: 'ITB-30' },
      { code: 'CAT-POWER', name: 'Solar PV, Compressors, UPS & DG Sets', buyback: 0, tax: 'ITB-15' },
      { code: 'CAT-SAFETY', name: 'Fire Suppression & EHS Safety Systems', buyback: 0, tax: 'ITB-15' },
      { code: 'CAT-FURN', name: 'Office, ESD & Warehouse Racking', buyback: 0, tax: 'ITB-10' },
      { code: 'CAT-OFFICE', name: 'Metrology, Lab Instruments & AV Suites', buyback: 0, tax: 'ITB-15' },
      { code: 'CAT-VEHICLE', name: 'Plant Logistics & Corporate Vehicles', buyback: 0, tax: 'ITB-30' },
      { code: 'CAT-BLDG', name: 'Tooling Fixtures & Plant Infrastructure', buyback: 0, tax: 'ITB-10B' },
      { code: 'CAT-PERIPH', name: 'IT Peripherals, Plotters & Conferencing AV', buyback: 0, tax: 'ITB-15' },
    ];
    const catIds = new Map<string, number>();
    for (const cat of categoryDefs) {
      const tbId = taxBlockIds.get(cat.tax)!;
      const r = await upsertByLookup(
        tx,
        'SELECT id FROM asset_categories WHERE code = ?',
        [cat.code],
        `INSERT INTO asset_categories (code, name, description, is_active, created_at, updated_at, eligible_for_buyback, tax_block_id)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
        [cat.code, cat.name, `${cat.name} category`, now, now, cat.buyback, tbId]
      );
      catIds.set(cat.code, r.id);

      const mapExists = await tx.queryOne<{ id: number }>(
        'SELECT id FROM tax_block_mappings WHERE company_id = ? AND category_id = ?',
        [companyId, r.id]
      );
      if (!mapExists) {
        await tx.execute(
          'INSERT INTO tax_block_mappings (company_id, category_id, tax_block_id, created_at) VALUES (?, ?, ?, ?)',
          [companyId, r.id, tbId, now]
        );
      }
    }

    // 11. Asset Classes (25 total) + Category Accounting Class Mappings
    const classDefs = [
      { code: 'CLS-IT-LAP-3Y', name: 'Corporate & Engineering Laptops (3Y SLM)', life: 36, res: '5.00', method: 'SLM', cat: 'CAT-LAPTOP' },
      { code: 'CLS-PUN-LAP-3Y', name: 'Rugged Shopfloor Laptops (3Y WDV)', life: 36, res: '5.00', method: 'WDV', cat: 'CAT-LAPTOP' },
      { code: 'CLS-IT-CAD-4Y', name: 'CAD/CAE High-Memory Workstations (4Y SLM)', life: 48, res: '5.00', method: 'SLM', cat: 'CAT-DESKTOP' },
      { code: 'CLS-PUN-HMI-4Y', name: 'Shopfloor MES HMI Terminals (4Y SLM)', life: 48, res: '5.00', method: 'SLM', cat: 'CAT-DESKTOP' },
      { code: 'CLS-IT-HPC-6Y', name: 'HPC Simulation & Compute Servers (6Y SLM)', life: 72, res: '5.00', method: 'SLM', cat: 'CAT-SERVER' },
      { code: 'CLS-IT-STR-6Y', name: 'Engineering PDM Storage Arrays (6Y WDV)', life: 72, res: '5.00', method: 'WDV', cat: 'CAT-SERVER' },
      { code: 'CLS-IT-NET-6Y', name: 'Core Switches, OT Switches & Firewalls (6Y SLM)', life: 72, res: '5.00', method: 'SLM', cat: 'CAT-NET' },
      { code: 'CLS-IT-WIFI-5Y', name: 'Enterprise Wireless & Warehouse APs (5Y SLM)', life: 60, res: '5.00', method: 'SLM', cat: 'CAT-NET' },
      { code: 'CLS-IT-MOB-3Y', name: 'Corporate Tablets & Rugged Scanners (3Y SLM)', life: 36, res: '5.00', method: 'SLM', cat: 'CAT-MOBILE' },
      { code: 'CLS-SW-PLM-5Y', name: 'Perpetual CAD/CAE/ERP Licenses (5Y SLM)', life: 60, res: '0.00', method: 'SLM', cat: 'CAT-SW' },
      { code: 'CLS-EAM-LINE-15Y', name: 'Window Regulator & Latch Assembly Lines (15Y SLM)', life: 180, res: '5.00', method: 'SLM', cat: 'CAT-CNC' },
      { code: 'CLS-EAM-PRS-15Y', name: 'Hydraulic Stamping & Molding Presses (15Y WDV)', life: 180, res: '5.00', method: 'WDV', cat: 'CAT-CNC' },
      { code: 'CLS-EAM-ROB-10Y', name: 'Robotic Automation & EOL Test Benches (10Y SLM)', life: 120, res: '5.00', method: 'SLM', cat: 'CAT-CNC' },
      { code: 'CLS-EAM-HVAC-10Y', name: 'Plant Centrifugal Chillers & AHUs (10Y SLM)', life: 120, res: '5.00', method: 'SLM', cat: 'CAT-HVAC' },
      { code: 'CLS-BLR-PAC-10Y', name: 'ITC Server Room Precision Cooling (10Y SLM)', life: 120, res: '5.00', method: 'SLM', cat: 'CAT-HVAC' },
      { code: 'CLS-EAM-FLT-8Y', name: 'Electric Forklifts & Reach Trucks (8Y WDV)', life: 96, res: '5.00', method: 'WDV', cat: 'CAT-FORKLIFT' },
      { code: 'CLS-EAM-SOLAR-15Y', name: 'Rooftop Solar PV & Compressor Utilities (15Y SLM)', life: 180, res: '5.00', method: 'SLM', cat: 'CAT-POWER' },
      { code: 'CLS-BLR-UPS-10Y', name: 'Modular Online UPS Systems (10Y SLM)', life: 120, res: '5.00', method: 'SLM', cat: 'CAT-POWER' },
      { code: 'CLS-EAM-EHS-10Y', name: 'Fire Suppression & Plant Safety Systems (10Y SLM)', life: 120, res: '5.00', method: 'SLM', cat: 'CAT-SAFETY' },
      { code: 'CLS-GEN-ESD-10Y', name: 'Shopfloor ESD Benches & Pallet Racking (10Y SLM)', life: 120, res: '5.00', method: 'SLM', cat: 'CAT-FURN' },
      { code: 'CLS-BLR-FURN-10Y', name: 'ITC Ergonomic Workstations & Pods (10Y SLM)', life: 120, res: '5.00', method: 'SLM', cat: 'CAT-FURN' },
      { code: 'CLS-GEN-AV-5Y', name: 'Conference AV, Plotters & Office Equipment (5Y SLM)', life: 60, res: '5.00', method: 'SLM', cat: 'CAT-PERIPH' },
      { code: 'CLS-GEN-MET-10Y', name: 'CMM Metrology, Lab & Validation Benches (10Y WDV)', life: 120, res: '5.00', method: 'WDV', cat: 'CAT-OFFICE' },
      { code: 'CLS-GEN-VEH-8Y', name: 'Plant Logistics & Corporate EV Fleet (8Y WDV)', life: 96, res: '5.00', method: 'WDV', cat: 'CAT-VEHICLE' },
      { code: 'CLS-GEN-TOOL-15Y', name: 'Progressive Tooling, Fixtures & Plant Bays (15Y SLM)', life: 180, res: '5.00', method: 'SLM', cat: 'CAT-BLDG' },
    ];
    const classIds = new Map<string, number>();
    for (const cl of classDefs) {
      const r = await upsertByLookup(
        tx,
        'SELECT id FROM asset_classes WHERE code = ?',
        [cl.code],
        `INSERT INTO asset_classes (
          scope_company_id, code, name, description, default_useful_life_months, default_residual_percent,
          default_book_method, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [companyId, cl.code, cl.name, `${cl.name} accounting class`, cl.life, cl.res, cl.method, now, now]
      );
      classIds.set(cl.code, r.id);

      const catId = catIds.get(cl.cat)!;
      const mapRow = await tx.queryOne<{ id: number }>(
        'SELECT id FROM category_accounting_class_mappings WHERE category_id = ? AND asset_class_id = ?',
        [catId, r.id]
      );
      if (!mapRow) {
        await tx.execute(
          'INSERT INTO category_accounting_class_mappings (category_id, asset_class_id, is_default) VALUES (?, ?, 1)',
          [catId, r.id]
        );
      }
    }

    // 12. Buyback Policy (1 active policy for Inteva India)
    const buybackPolicyRes = await upsertByLookup(
      tx,
      'SELECT id FROM buyback_policies WHERE company_id = ? AND policy_name = ?',
      [companyId, 'Inteva India Employee IT Asset Buyback Policy'],
      `INSERT INTO buyback_policies (
        company_id, policy_name, min_age_years, mid_tier_max_years, tier_5_to_6_pct, tier_over_6_pct,
        effective_from, is_active, change_reason, created_by_user_id, created_at
      ) VALUES (?, ?, 5.0, 6.0, 7.5, 5.0, '2024-04-01', 1, 'Standard Inteva India employee laptop buyback policy', ?, ?)`,
      [companyId, 'Inteva India Employee IT Asset Buyback Policy', actorUserId, now]
    );
    const buybackPolicyId = buybackPolicyRes.id;

    // 13. Synthetic Enterprise RBAC Demo User Accounts (13 accounts — existing admin strictly preserved)
    const demoUserIdsByUsername = new Map<string, number>();
    for (const spec of DEMO_ACCOUNT_SPECS) {
      const linkedEmployeeId = spec.linkToEmployeeNumber
        ? empByNumber.get(spec.linkToEmployeeNumber)?.id ?? null
        : null;
      const existing = await tx.queryOne<{ id: number }>('SELECT id FROM users WHERE username = ?', [spec.username]);
      const email = `${spec.username}@inteva-demo.example.com`;
      const rbacRoleSummary = spec.rbacAssignments.map((a) => ({
        roleCode: a.roleCode,
        scopeType: a.scopeType,
        companyCode: a.companyCode,
        ...(a.siteCode ? { siteCode: a.siteCode } : {}),
      }));

      let userId: number;
      if (existing) {
        userId = Number(existing.id);
        demoUserIdsByUsername.set(spec.username, userId);
        await tx.execute(
          `UPDATE users SET company_id = ?, employee_id = ?, display_name = ?, role_code = ?,
             email = ?, sub_role = ?, app_access_json = ?, updated_at = ?
           WHERE id = ?`,
          [
            companyId, linkedEmployeeId, spec.displayName, spec.roleCode,
            email, spec.subRole, JSON.stringify(spec.appAccess), now, userId,
          ]
        );
        if (options.rotateExistingDemoPasswords) {
          const freshPassword = generateStrongDemoPassword();
          await tx.execute(
            'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?',
            [hashPassword(freshPassword), now, userId]
          );
          generatedCredentialsForHandoff.push({
            username: spec.username,
            displayName: spec.displayName,
            businessRoleLabel: spec.businessRoleLabel,
            roleCode: spec.roleCode,
            subRole: spec.subRole,
            companyCode: spec.companyCode,
            rbacRoles: rbacRoleSummary,
            password: freshPassword,
            rotatedOrCreatedAt: now,
          });
        }
        demoUsersSummary.push({
          id: userId,
          username: spec.username,
          displayName: spec.displayName,
          businessRoleLabel: spec.businessRoleLabel,
          roleCode: spec.roleCode,
          subRole: spec.subRole,
          companyCode: spec.companyCode,
          appAccess: spec.appAccess,
          rbacRoles: rbacRoleSummary,
          employeeId: linkedEmployeeId,
          createdThisRun: false,
          roleLimitationNote: spec.roleLimitationNote,
        });
      } else {
        const freshPassword = generateStrongDemoPassword();
        const passHash = hashPassword(freshPassword);
        const insertedId = await tx.executeInsert(
          `INSERT INTO users (
            company_id, employee_id, username, display_name, password_hash, role_code,
            is_active, failed_login_count, created_at, updated_at, auth_provider, email, sub_role, app_access_json
          ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, 'LOCAL', ?, ?, ?)`,
          [
            companyId,
            linkedEmployeeId,
            spec.username,
            spec.displayName,
            passHash,
            spec.roleCode,
            now,
            now,
            email,
            spec.subRole,
            JSON.stringify(spec.appAccess),
          ]
        );
        userId = Number(insertedId);
        demoUserIdsByUsername.set(spec.username, userId);
        generatedCredentialsForHandoff.push({
          username: spec.username,
          displayName: spec.displayName,
          businessRoleLabel: spec.businessRoleLabel,
          roleCode: spec.roleCode,
          subRole: spec.subRole,
          companyCode: spec.companyCode,
          rbacRoles: rbacRoleSummary,
          password: freshPassword,
          rotatedOrCreatedAt: now,
        });
        demoUsersSummary.push({
          id: userId,
          username: spec.username,
          displayName: spec.displayName,
          businessRoleLabel: spec.businessRoleLabel,
          roleCode: spec.roleCode,
          subRole: spec.subRole,
          companyCode: spec.companyCode,
          appAccess: spec.appAccess,
          rbacRoles: rbacRoleSummary,
          employeeId: linkedEmployeeId,
          createdThisRun: true,
          roleLimitationNote: spec.roleLimitationNote,
        });
      }

      for (const assignment of spec.rbacAssignments) {
        const targetSiteId =
          assignment.scopeType === 'SITE' && assignment.siteCode
            ? siteIdsByCode.get(assignment.siteCode) ?? null
            : null;
        await assignRoleToUserInTx(tx, {
          userId,
          roleCode: assignment.roleCode,
          scopeType: assignment.scopeType,
          companyId,
          siteId: targetSiteId,
          assignedByUserId: actorUserId,
          reason: assignment.reason,
          nowIso: now,
        });
      }
    }

    const assetMgrId = demoUserIdsByUsername.get('demo.assetmanager') || actorUserId;
    const financeCheckerId = demoUserIdsByUsername.get('demo.finance') || actorUserId;
    const accountantMakerId = demoUserIdsByUsername.get('demo.accountant') || actorUserId;
    const itMgrId = demoUserIdsByUsername.get('demo.itmanager') || actorUserId;
    const verifierId = demoUserIdsByUsername.get('demo.verifier') || actorUserId;
    const approverId = demoUserIdsByUsername.get('demo.approver') || actorUserId;
    const employeeUserId = demoUserIdsByUsername.get('demo.employee') || actorUserId;

    // 14. Asset Catalog Items (15 standardized automotive manufacturing & engineering items)
    const catalogDefs = [
      { code: 'CATL-INT-WREG', name: 'Automated Window Regulator Assembly Line Cell', mfr: 'Sahyadri Automation', model: 'WR-AL-400', cat: 'CAT-CNC', cls: 'CLS-EAM-LINE-15Y', cost: 7200000, life: 180, vIdx: 0, grp: 'PUN' },
      { code: 'CATL-INT-LTCH', name: 'Door Latch Semi-Automated Assembly Station', mfr: 'Sahyadri Automation', model: 'DL-AS-220', cat: 'CAT-CNC', cls: 'CLS-EAM-LINE-15Y', cost: 4850000, life: 180, vIdx: 0, grp: 'PUN' },
      { code: 'CATL-INT-MOTR', name: 'Window-Lift Motor EOL Dynamometer Test Bench', mfr: 'TorqueTest Systems', model: 'MT-EOL-900', cat: 'CAT-CNC', cls: 'CLS-EAM-ROB-10Y', cost: 2950000, life: 120, vIdx: 9, grp: 'PUN' },
      { code: 'CATL-INT-PRS', name: 'Hydraulic Stamping & Molding Press 250T', mfr: 'Deccan Presses', model: 'HSP-250-Auto', cat: 'CAT-CNC', cls: 'CLS-EAM-PRS-15Y', cost: 6400000, life: 180, vIdx: 1, grp: 'PUN' },
      { code: 'CATL-INT-ROB', name: '6-Axis Industrial Automation Robotic Cell', mfr: 'Apex-Robotics', model: 'AR-6X-160', cat: 'CAT-CNC', cls: 'CLS-EAM-ROB-10Y', cost: 4100000, life: 120, vIdx: 2, grp: 'PUN' },
      { code: 'CATL-INT-COMP', name: 'Variable-Speed Screw Air Compressor 150HP', mfr: 'Khed Pneumatics', model: 'KP-VSD-150', cat: 'CAT-POWER', cls: 'CLS-EAM-SOLAR-15Y', cost: 2250000, life: 180, vIdx: 3, grp: 'PUN' },
      { code: 'CATL-INT-SOLR', name: 'Rooftop Solar PV 250kW Inverter & Array Skid', mfr: 'Western Ghats Power', model: 'WGP-SOL-250K', cat: 'CAT-POWER', cls: 'CLS-EAM-SOLAR-15Y', cost: 8800000, life: 180, vIdx: 4, grp: 'PUN' },
      { code: 'CATL-INT-FLT', name: 'Electric Counterbalance Reach Forklift 3T', mfr: 'Chakan MHE', model: 'CM-300E', cat: 'CAT-FORKLIFT', cls: 'CLS-EAM-FLT-8Y', cost: 1890000, life: 96, vIdx: 6, grp: 'PUN' },
      { code: 'CATL-INT-CMM', name: 'Precision Bridge Coordinate Measuring Machine', mfr: 'Pune Metrology', model: 'CMM-7107', cat: 'CAT-OFFICE', cls: 'CLS-GEN-MET-10Y', cost: 3450000, life: 120, vIdx: 5, grp: 'PUN' },
      { code: 'CATL-INT-CADW', name: 'CAD/CAE Dual-GPU Engineering Tower Workstation', mfr: 'Dell Precision (Demo)', model: 'Precision 5860 CAE', cat: 'CAT-DESKTOP', cls: 'CLS-IT-CAD-4Y', cost: 265000, life: 48, vIdx: 0, grp: 'BLR' },
      { code: 'CATL-INT-LAP', name: 'Enterprise Engineering Laptop 14" (32GB RAM)', mfr: 'Dell Latitude (Demo)', model: 'Latitude 5450 Eng', cat: 'CAT-LAPTOP', cls: 'CLS-IT-LAP-3Y', cost: 128000, life: 36, vIdx: 1, grp: 'BLR' },
      { code: 'CATL-INT-HPC', name: 'HPC FEA/CAE Compute Rack Server (256GB)', mfr: 'HPE ProLiant (Demo)', model: 'DL380 Gen11 CAE', cat: 'CAT-SERVER', cls: 'CLS-IT-HPC-6Y', cost: 840000, life: 72, vIdx: 2, grp: 'BLR' },
      { code: 'CATL-INT-NET', name: 'Enterprise 48-Port Core/OT Managed Switch', mfr: 'Cisco Catalyst (Demo)', model: 'C9300-48P', cat: 'CAT-NET', cls: 'CLS-IT-NET-6Y', cost: 415000, life: 72, vIdx: 3, grp: 'BLR' },
      { code: 'CATL-INT-UPS', name: 'Modular Online UPS Bank 80kVA (ITC Server Room)', mfr: 'DC Power India', model: 'MOD-UPS-80K', cat: 'CAT-POWER', cls: 'CLS-BLR-UPS-10Y', cost: 1650000, life: 120, vIdx: 7, grp: 'BLR' },
      { code: 'CATL-INT-ESD', name: 'Heavy-Duty ESD Assembly & Lab Bench', mfr: 'ESD Furniture India', model: 'ESD-PRO-180', cat: 'CAT-FURN', cls: 'CLS-GEN-ESD-10Y', cost: 52000, life: 120, vIdx: 8, grp: 'BLR' },
    ];
    for (const ci of catalogDefs) {
      const vList = ci.grp === 'PUN' ? punVendorIds : blrVendorIds;
      await upsertByLookup(
        tx,
        'SELECT id FROM asset_catalog_items WHERE catalog_code = ?',
        [ci.code],
        `INSERT INTO asset_catalog_items (
          company_id, catalog_code, name, manufacturer, model, category_id, asset_class_id,
          benchmark_cost, currency_code, standard_useful_life_months, preferred_vendor_id,
          is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, 1, ?, ?)`,
        [
          companyId, ci.code, ci.name, ci.mfr, ci.model, catIds.get(ci.cat)!, classIds.get(ci.cls)!,
          ci.cost, ci.life, vList[ci.vIdx % vList.length], now, now,
        ]
      );
    }

    // 15. Contracts (16 total — dates anchored relative to 2026-12-03 for ACTIVE, EXPIRING_SOON, EXPIRED) + 6 Renewals
    const contractDefs = [
      { num: 'CTR-INT-2026-001', title: 'Chakan Window Regulator & Latch Assembly Line AMC', type: 'AMC', scope: 'EAM', start: '2026-04-01', end: '2027-03-31', val: 1650000, status: 'ACTIVE', vIdx: 0, site: 'PUN-MFG-01' as DemoSiteCode, dIdx: 0 },
      { num: 'CTR-INT-2026-002', title: 'Chakan 250T Press & Robotics Preventive SLA', type: 'SLA', scope: 'EAM', start: '2026-01-01', end: '2026-12-28', val: 920000, status: 'EXPIRING_SOON', vIdx: 1, site: 'PUN-MFG-01' as DemoSiteCode, dIdx: 4 },
      { num: 'CTR-INT-2026-003', title: 'Chakan Compressed Air & Chiller Utility AMC', type: 'AMC', scope: 'EAM', start: '2026-04-01', end: '2027-03-31', val: 580000, status: 'ACTIVE', vIdx: 3, site: 'PUN-MFG-01' as DemoSiteCode, dIdx: 7 },
      { num: 'CTR-INT-2026-004', title: 'Chakan Rooftop Solar PV O&M Contract', type: 'AMC', scope: 'EAM', start: '2025-10-01', end: '2027-09-30', val: 460000, status: 'ACTIVE', vIdx: 4, site: 'PUN-MFG-01' as DemoSiteCode, dIdx: 7 },
      { num: 'CTR-INT-2026-005', title: 'Chakan NABL CMM & Torque Calibration SLA', type: 'SLA', scope: 'EAM', start: '2026-01-01', end: '2026-12-20', val: 380000, status: 'EXPIRING_SOON', vIdx: 5, site: 'PUN-MFG-01' as DemoSiteCode, dIdx: 5 },
      { num: 'CTR-INT-2026-006', title: 'Chakan Forklift Fleet Lease & Maintenance', type: 'LEASE', scope: 'EAM', start: '2025-04-01', end: '2028-03-31', val: 840000, status: 'ACTIVE', vIdx: 6, site: 'PUN-MFG-01' as DemoSiteCode, dIdx: 6 },
      { num: 'CTR-INT-2026-007', title: 'Chakan Plant Industrial MPLS Primary WAN', type: 'WAN_LINK', scope: 'SHARED', start: '2026-04-01', end: '2027-03-31', val: 540000, status: 'ACTIVE', vIdx: 5, site: 'PUN-MFG-01' as DemoSiteCode, dIdx: 3 },
      { num: 'CTR-INT-2026-008', title: 'Chakan Fire Safety & EHS Annual Inspection', type: 'AMC', scope: 'EAM', start: '2025-04-01', end: '2026-10-31', val: 275000, status: 'EXPIRED', vIdx: 8, site: 'PUN-MFG-01' as DemoSiteCode, dIdx: 7 },
      { num: 'CTR-INT-2026-009', title: 'Bengaluru ITC CAD/CAE & PLM Enterprise Agreement', type: 'SOFTWARE_EA', scope: 'ITAM', start: '2026-04-01', end: '2028-03-31', val: 5400000, status: 'ACTIVE', vIdx: 4, site: 'BLR-ITC' as DemoSiteCode, dIdx: 8 },
      { num: 'CTR-INT-2026-010', title: 'Inteva India Microsoft 365 & Cloud IaaS EA', type: 'CLOUD_IAAS', scope: 'ITAM', start: '2026-07-01', end: '2027-06-30', val: 3650000, status: 'ACTIVE', vIdx: 4, site: 'BLR-ITC' as DemoSiteCode, dIdx: 12 },
      { num: 'CTR-INT-2026-011', title: 'Bengaluru ITC Core Network & Firewall Support', type: 'AMC', scope: 'ITAM', start: '2026-01-01', end: '2026-12-22', val: 890000, status: 'EXPIRING_SOON', vIdx: 3, site: 'BLR-ITC' as DemoSiteCode, dIdx: 12 },
      { num: 'CTR-INT-2026-012', title: 'Engineering Workstation & Laptop ProSupport Warranty', type: 'WARRANTY', scope: 'ITAM', start: '2025-04-01', end: '2028-03-31', val: 720000, status: 'ACTIVE', vIdx: 0, site: 'BLR-ITC' as DemoSiteCode, dIdx: 12 },
      { num: 'CTR-INT-2026-013', title: 'Bengaluru Manyata ITC 10G ILL Primary WAN Link', type: 'WAN_LINK', scope: 'ITAM', start: '2026-04-01', end: '2027-03-31', val: 1180000, status: 'ACTIVE', vIdx: 5, site: 'BLR-ITC' as DemoSiteCode, dIdx: 12 },
      { num: 'CTR-INT-2026-014', title: 'Bengaluru ITC UPS, Precision Cooling & Lab Chamber AMC', type: 'AMC', scope: 'EAM', start: '2026-04-01', end: '2027-03-31', val: 680000, status: 'ACTIVE', vIdx: 6, site: 'BLR-ITC' as DemoSiteCode, dIdx: 11 },
      { num: 'CTR-INT-2026-015', title: 'CAE Simulation & Embedded Toolchain Support Pack', type: 'SOFTWARE_EA', scope: 'ITAM', start: '2026-01-01', end: '2026-12-31', val: 1480000, status: 'EXPIRING_SOON', vIdx: 4, site: 'BLR-ITC' as DemoSiteCode, dIdx: 9 },
      { num: 'CTR-INT-2026-016', title: 'Legacy Prototype Lab Equipment Calibration Contract', type: 'SLA', scope: 'SHARED', start: '2024-04-01', end: '2026-09-30', val: 340000, status: 'EXPIRED', vIdx: 6, site: 'BLR-ITC' as DemoSiteCode, dIdx: 11 },
      ...Array.from({ length: 34 }, (_, k) => {
        const isPun = k % 2 === 0;
        const cTypes = ['AMC', 'SLA', 'WARRANTY', 'SOFTWARE_EA', 'LEASE'] as const;
        const cType = cTypes[k % cTypes.length];
        return {
          num: `CTR-INT-2026-${pad(17 + k, 3)}`,
          title: isPun
            ? `Chakan Line ${k + 1} Maintenance & Calibration Agreement`
            : `Bengaluru ITC Lab & Endpoint Support Agreement #${k + 1}`,
          type: cType,
          scope: isPun ? ('EAM' as const) : ('ITAM' as const),
          start: '2026-04-01',
          end: k % 7 === 0 ? '2026-12-26' : '2027-03-31',
          val: 185000 + k * 24000,
          status: k % 7 === 0 ? 'EXPIRING_SOON' : 'ACTIVE',
          vIdx: k,
          site: (isPun ? 'PUN-MFG-01' : 'BLR-ITC') as DemoSiteCode,
          dIdx: k,
        };
      }),
    ];
    const punContractIds: number[] = [];
    const blrContractIds: number[] = [];
    const allDeptIds = [...punDeptIds, ...blrDeptIds];
    for (let idx = 0; idx < contractDefs.length; idx++) {
      const c = contractDefs[idx];
      const isPun = c.site === 'PUN-MFG-01';
      const vList = isPun ? punVendorIds : blrVendorIds;
      const r = await upsertByLookup(
        tx,
        'SELECT id FROM contracts WHERE company_id = ? AND contract_number = ?',
        [companyId, c.num],
        `INSERT INTO contracts (
          company_id, contract_number, title, contract_type, domain_scope, vendor_id, start_date, end_date,
          billing_cycle, recurring_cost, annual_value, notice_period_days, currency_code, auto_renew, status,
          site_id, department_id, link_role, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ANNUAL', ?, ?, 30, 'INR', 1, ?, ?, ?, ?, ?, ?)`,
        [
          companyId, c.num, c.title, c.type, c.scope, vList[c.vIdx % vList.length], c.start, c.end,
          c.val, c.val, c.status, siteIdsByCode.get(c.site)!, allDeptIds[c.dIdx % allDeptIds.length],
          c.type === 'WAN_LINK' ? 'PRIMARY' : null, now, now,
        ]
      );
      if (isPun) punContractIds.push(r.id);
      else blrContractIds.push(r.id);

      if (r.created && idx < 6) {
        await tx.execute(
          `INSERT INTO contract_renewals (
            company_id, contract_id, previous_start_date, previous_end_date, new_start_date, new_end_date,
            previous_recurring_cost, new_recurring_cost, previous_annual_value, new_annual_value,
            escalation_pct, po_number, notes, renewed_by_user_id, renewed_at
          ) VALUES (?, ?, '2025-04-01', '2026-03-31', ?, ?, ?, ?, ?, ?, 5.0, ?, 'Synthetic annual renewal verified', ?, ?)`,
          [
            companyId, r.id, c.start, c.end, Math.round(c.val / 1.05), c.val,
            Math.round(c.val / 1.05), c.val, `PO-INT-RNW-${pad(idx + 1, 4)}`, actorUserId, now,
          ]
        );
      }
    }

    // 16. Assets (1,000 EXACT STAGE 3 DISTRIBUTION):
    //   550 General (350 Pune Manufacturing + 200 Bengaluru ITC)
    //   250 ITAM    (75 Pune Shopfloor IT + 175 Bengaluru Engineering IT)
    //   200 EAM     (175 Pune Plant Equipment + 25 Bengaluru Lab/Facility)
    //   Total:      Pune Manufacturing (600) + Bengaluru ITC (400) + Expansion PUN-MFG-02 (0 operational) = 1,000 assets
    interface CreatedAssetMeta {
      id: number;
      siteCode: DemoSiteCode;
      siteId: number;
      deptId: number;
      assetNumber: string;
      serialNumber: string;
      name: string;
      domain: 'ITAM' | 'EAM';
      subType: string;
      categoryCode: string;
      assignedEmployeeId: number | null;
      status: string;
      cost: number;
      capDate: string;
      usefulLifeMonths: number;
      method: 'SLM' | 'WDV';
      profileId: number;
      isBuybackCandidate: boolean;
      isEamPrimary: boolean;
      isItamPrimary: boolean;
    }

    const createdAssets: CreatedAssetMeta[] = [];
    const punParentEamIds: number[] = [];

    // Pune General Fixed Assets (190) — Automotive plant tooling, quality metrology, ESD benches, racking, fixtures, logistics
    const generalPunSpecs = [
      { name: 'ESD Window Regulator Sub-Assembly Bench', cat: 'CAT-FURN', cls: 'CLS-GEN-ESD-10Y', mfr: 'ESD Furniture India', model: 'ESD-WR-180', cost: 54000, sub: 'FURNITURE' },
      { name: 'Heavy-Duty 5T Warehouse Pallet Racking Bay', cat: 'CAT-FURN', cls: 'CLS-GEN-ESD-10Y', mfr: 'Chakan Storage', model: 'RackMax-5T', cost: 175000, sub: 'FURNITURE' },
      { name: 'Bridge Coordinate Measuring Machine (CMM)', cat: 'CAT-OFFICE', cls: 'CLS-GEN-MET-10Y', mfr: 'Pune Metrology', model: 'CMM-Crysta-710', cost: 685000, sub: 'EQUIPMENT' },
      { name: 'Optical Profile & Latch Tolerance Inspection Bench', cat: 'CAT-OFFICE', cls: 'CLS-GEN-MET-10Y', mfr: 'Pune Metrology', model: 'OptiScan-Q4', cost: 420000, sub: 'EQUIPMENT' },
      { name: 'Progressive Stamping Die & Checking Fixture Set', cat: 'CAT-BLDG', cls: 'CLS-GEN-TOOL-15Y', mfr: 'Deccan Presses', model: 'DIE-WR-Rev4', cost: 540000, sub: 'TOOLING' },
      { name: 'Digital Torque Wrench Calibration & Audit Rig', cat: 'CAT-OFFICE', cls: 'CLS-GEN-MET-10Y', mfr: 'TorqueTest Systems', model: 'TQ-CAL-250', cost: 295000, sub: 'EQUIPMENT' },
      { name: 'Door Latch Assembly Jig & Poka-Yoke Fixture', cat: 'CAT-BLDG', cls: 'CLS-GEN-TOOL-15Y', mfr: 'Sahyadri Automation', model: 'JIG-DL-90', cost: 310000, sub: 'TOOLING' },
      { name: 'Plant Logistics Utility Truck (Chakan Milk-Run)', cat: 'CAT-VEHICLE', cls: 'CLS-GEN-VEH-8Y', mfr: 'Commercial Fleet (Demo)', model: 'Ultra T.7', cost: 1850000, sub: 'VEHICLE' },
      { name: 'Chakan Shopfloor Mezzanine & Clean Bay Enclosure', cat: 'CAT-BLDG', cls: 'CLS-GEN-TOOL-15Y', mfr: 'Industrial Civil (Demo)', model: 'PEB-Bay-M4', cost: 2450000, sub: 'FACILITY' },
      { name: 'Plant Safety Training & Quality War-Room AV Suite', cat: 'CAT-OFFICE', cls: 'CLS-GEN-AV-5Y', mfr: 'AV Systems (Demo)', model: 'ConfPro-4K', cost: 215000, sub: 'EQUIPMENT' },
    ];

    // Bengaluru ITC General Fixed Assets (110) — ServiceNow-aligned ITAM peripherals vs. EAM facilities/lab/fleet
    const generalBlrSpecs = [
      { name: 'Ergonomic Height-Adjustable Engineering Workstation Desk', cat: 'CAT-FURN', cls: 'CLS-BLR-FURN-10Y', mfr: 'ESD Furniture India', model: 'Optima-Ergo-160', cost: 52000, sub: 'FURNITURE', dom: 'EAM' as const },
      { name: 'Electronics & Motor Control Oscilloscope Test Bench', cat: 'CAT-OFFICE', cls: 'CLS-GEN-MET-10Y', mfr: 'Precision Lab Rigs', model: 'ScopeBench-4Ch', cost: 385000, sub: 'EQUIPMENT', dom: 'EAM' as const },
      { name: 'Prototype Latch Tear-Down & Force Measurement Bench', cat: 'CAT-OFFICE', cls: 'CLS-GEN-MET-10Y', mfr: 'Precision Lab Rigs', model: 'ForceLab-500N', cost: 445000, sub: 'EQUIPMENT', dom: 'EAM' as const },
      { name: 'Acoustic Engineering Collaboration Pod', cat: 'CAT-FURN', cls: 'CLS-BLR-FURN-10Y', mfr: 'ESD Furniture India', model: 'AcousticPod-Q2', cost: 410000, sub: 'FURNITURE', dom: 'EAM' as const },
      { name: 'Boardroom Video Conferencing & Interactive Display', cat: 'CAT-PERIPH', cls: 'CLS-GEN-AV-5Y', mfr: 'Poly Studio (Demo)', model: 'Studio X70', cost: 295000, sub: 'EQUIPMENT', dom: 'ITAM' as const },
      { name: 'ITC Biometric Access Control & Visitor Turnstile', cat: 'CAT-OFFICE', cls: 'CLS-GEN-AV-5Y', mfr: 'AccessSec (Demo)', model: 'AeroGate-N1', cost: 225000, sub: 'FACILITY', dom: 'EAM' as const },
      { name: 'Large-Format Engineering CAD Plotter & MFP Printer', cat: 'CAT-PERIPH', cls: 'CLS-GEN-AV-5Y', mfr: 'PlotterPro (Demo)', model: 'DesignJet-A0', cost: 360000, sub: 'EQUIPMENT', dom: 'ITAM' as const },
      { name: 'Executive & Engineering Pool EV Sedan', cat: 'CAT-VEHICLE', cls: 'CLS-GEN-VEH-8Y', mfr: 'EV Mobility (Demo)', model: 'EV-Pool-LR', cost: 1790000, sub: 'VEHICLE', dom: 'EAM' as const },
    ];

    // Pune Shopfloor & Plant IT Assets (45)
    const itamPunSpecs = [
      { name: 'Rugged Shopfloor Engineering Laptop', cat: 'CAT-LAPTOP', cls: 'CLS-PUN-LAP-3Y', mfr: 'Dell Latitude (Demo)', model: 'Latitude 5430 Rugged', cost: 142000, os: 'Windows 11 Enterprise', ver: '24H2', cpu: 'Intel Core i7-1365U', ram: 16, storage: 512 },
      { name: 'MES Line-Side Industrial HMI Terminal', cat: 'CAT-DESKTOP', cls: 'CLS-PUN-HMI-4Y', mfr: 'Industrial HMI (Demo)', model: 'IPC-477E Touch', cost: 185000, os: 'Windows 10 IoT Enterprise', ver: 'LTSC 2021', cpu: 'Intel Xeon W-11555MRE', ram: 16, storage: 512 },
      { name: 'Warehouse Wireless Barcode & QR Scanner Tablet', cat: 'CAT-MOBILE', cls: 'CLS-IT-MOB-3Y', mfr: 'RuggedTab (Demo)', model: 'ET45 Enterprise', cost: 78000, os: 'Android Enterprise', ver: '14', cpu: 'Qualcomm QCM6490', ram: 8, storage: 128 },
      { name: 'Shopfloor OT Managed Industrial Switch 24P', cat: 'CAT-NET', cls: 'CLS-IT-NET-6Y', mfr: 'Cisco IE (Demo)', model: 'IE-3300-8T2S', cost: 345000, os: 'Cisco IOS XE', ver: '17.12', cpu: 'Industrial ASIC', ram: 8, storage: 16 },
      { name: 'Plant Edge MES & Historian Rack Server', cat: 'CAT-SERVER', cls: 'CLS-IT-HPC-6Y', mfr: 'HPE ProLiant (Demo)', model: 'DL360 Gen11 Edge', cost: 695000, os: 'VMware ESXi', ver: '8.0 U2', cpu: 'Dual Xeon Silver 4416+', ram: 128, storage: 4096 },
    ];

    // Bengaluru ITC Engineering & Corporate IT Assets (105)
    const itamBlrSpecs = [
      { name: 'Enterprise Engineering Laptop 14"', cat: 'CAT-LAPTOP', cls: 'CLS-IT-LAP-3Y', mfr: 'Dell Latitude (Demo)', model: 'Latitude 5450', cost: 124000, os: 'Windows 11 Enterprise', ver: '24H2', cpu: 'Intel Core Ultra 7', ram: 32, storage: 1024 },
      { name: 'Commercial Business Laptop ThinkPad T14', cat: 'CAT-LAPTOP', cls: 'CLS-IT-LAP-3Y', mfr: 'Lenovo (Demo)', model: 'ThinkPad T14 Gen 5', cost: 128000, os: 'Windows 11 Enterprise', ver: '24H2', cpu: 'Intel Core Ultra 7', ram: 32, storage: 1024 },
      { name: 'CAD/CAE Dual-GPU Tower Workstation', cat: 'CAT-DESKTOP', cls: 'CLS-IT-CAD-4Y', mfr: 'Dell Precision (Demo)', model: 'Precision 5860 CAE', cost: 268000, os: 'Windows 11 Pro for Workstations', ver: '24H2', cpu: 'Intel Xeon W5-2455X', ram: 64, storage: 2048 },
      { name: 'Mobile CAD Workstation 16" (RTX Ada)', cat: 'CAT-LAPTOP', cls: 'CLS-IT-LAP-3Y', mfr: 'Dell Precision (Demo)', model: 'Precision 7680', cost: 235000, os: 'Windows 11 Enterprise', ver: '24H2', cpu: 'Intel Core i9-13950HX', ram: 64, storage: 2048 },
      { name: 'HPC CAE/FEA Simulation Compute Server', cat: 'CAT-SERVER', cls: 'CLS-IT-HPC-6Y', mfr: 'HPE ProLiant (Demo)', model: 'DL380 Gen11 CAE', cost: 840000, os: 'Red Hat Enterprise Linux', ver: '9.4', cpu: 'Dual Xeon Gold 6430', ram: 256, storage: 8192 },
      { name: 'ITC Core Managed Network Switch 48P', cat: 'CAT-NET', cls: 'CLS-IT-NET-6Y', mfr: 'Cisco Catalyst (Demo)', model: 'C9300-48P', cost: 415000, os: 'Cisco IOS XE', ver: '17.12', cpu: 'UADP 2.0 ASIC', ram: 8, storage: 16 },
      { name: 'Corporate Validation Field Tablet', cat: 'CAT-MOBILE', cls: 'CLS-IT-MOB-3Y', mfr: 'EnterpriseTab (Demo)', model: 'ProTab 11', cost: 92000, os: 'iPadOS', ver: '18.1', cpu: 'M4', ram: 8, storage: 256 },
    ];

    // Pune Manufacturing Plant EAM Assets (95) — Automotive closures, latches, motors, automation, solar, utilities
    const eamPunSpecs = [
      { name: 'Automated Window Regulator Assembly Line', cat: 'CAT-CNC', cls: 'CLS-EAM-LINE-15Y', mfr: 'Sahyadri Automation', model: 'WR-AL-400', cost: 7400000, eamClass: 'MACHINERY', crit: 'CRITICAL', meter: 'CYCLES', unit: 'cycles', pmDays: 45 },
      { name: 'Window Regulator Endurance & Pinch-Force Test Station', cat: 'CAT-CNC', cls: 'CLS-EAM-ROB-10Y', mfr: 'TorqueTest Systems', model: 'WR-END-320', cost: 2850000, eamClass: 'MACHINERY', crit: 'HIGH', meter: 'CYCLES', unit: 'cycles', pmDays: 60 },
      { name: 'Door Latch Automated Riveting & Assembly Cell', cat: 'CAT-CNC', cls: 'CLS-EAM-LINE-15Y', mfr: 'Sahyadri Automation', model: 'DL-AC-260', cost: 5150000, eamClass: 'MACHINERY', crit: 'CRITICAL', meter: 'CYCLES', unit: 'cycles', pmDays: 45 },
      { name: 'Window-Lift Motor EOL Dynamometer & Noise Test Bench', cat: 'CAT-CNC', cls: 'CLS-EAM-ROB-10Y', mfr: 'TorqueTest Systems', model: 'MT-EOL-900', cost: 3100000, eamClass: 'MACHINERY', crit: 'CRITICAL', meter: 'HOURS', unit: 'hrs', pmDays: 60 },
      { name: '6-Axis Industrial Automation Robotic Cell', cat: 'CAT-CNC', cls: 'CLS-EAM-ROB-10Y', mfr: 'Apex-Robotics', model: 'AR-6X-160', cost: 4150000, eamClass: 'MACHINERY', crit: 'HIGH', meter: 'HOURS', unit: 'hrs', pmDays: 60 },
      { name: 'Hydraulic Stamping & Molding Press 250T', cat: 'CAT-CNC', cls: 'CLS-EAM-PRS-15Y', mfr: 'Deccan Presses', model: 'HSP-250-Auto', cost: 6450000, eamClass: 'MACHINERY', crit: 'CRITICAL', meter: 'CYCLES', unit: 'cycles', pmDays: 45 },
      { name: '5-Axis Tool-Room CNC Machining Center', cat: 'CAT-CNC', cls: 'CLS-EAM-LINE-15Y', mfr: 'Deccan Presses', model: 'VMX-5X-850', cost: 7850000, eamClass: 'MACHINERY', crit: 'HIGH', meter: 'HOURS', unit: 'hrs', pmDays: 60 },
      { name: 'Variable-Speed Screw Air Compressor 150HP', cat: 'CAT-POWER', cls: 'CLS-EAM-SOLAR-15Y', mfr: 'Khed Pneumatics', model: 'KP-VSD-150', cost: 2250000, eamClass: 'UTILITY', crit: 'HIGH', meter: 'HOURS', unit: 'hrs', pmDays: 90 },
      { name: 'Rooftop Solar PV 250kW Inverter & Generation Array', cat: 'CAT-POWER', cls: 'CLS-EAM-SOLAR-15Y', mfr: 'Western Ghats Power', model: 'WGP-SOL-250K', cost: 8650000, eamClass: 'UTILITY', crit: 'HIGH', meter: 'KWH', unit: 'kWh', pmDays: 90 },
      { name: 'Industrial Centrifugal Process Chiller 300TR', cat: 'CAT-HVAC', cls: 'CLS-EAM-HVAC-10Y', mfr: 'Indus HVAC', model: 'IC-300TR', cost: 4550000, eamClass: 'HVAC', crit: 'HIGH', meter: 'KWH', unit: 'kWh', pmDays: 90 },
      { name: 'Electric Counterbalance Forklift 3T', cat: 'CAT-FORKLIFT', cls: 'CLS-EAM-FLT-8Y', mfr: 'Chakan MHE', model: 'CM-300E', cost: 1890000, eamClass: 'VEHICLE', crit: 'MEDIUM', meter: 'HOURS', unit: 'hrs', pmDays: 60 },
      { name: '500kVA Synchronized Plant Diesel Generator', cat: 'CAT-POWER', cls: 'CLS-EAM-SOLAR-15Y', mfr: 'Western Ghats Power', model: 'DG-500-Sync', cost: 3350000, eamClass: 'UTILITY', crit: 'CRITICAL', meter: 'HOURS', unit: 'hrs', pmDays: 90 },
      { name: 'Automated CO2 & Clean-Agent Fire Suppression Skid', cat: 'CAT-SAFETY', cls: 'CLS-EAM-EHS-10Y', mfr: 'SafePlant EHS', model: 'FS-CO2-900', cost: 760000, eamClass: 'SAFETY_EQUIPMENT', crit: 'CRITICAL', meter: 'NONE', unit: 'inspections', pmDays: 180 },
    ];

    // Bengaluru ITC Lab & Facility EAM Assets (EXACTLY 5 — ZERO heavy manufacturing machinery!)
    const eamBlrSpecs = [
      { name: 'ITC Server Room Modular Online UPS Bank 80kVA', cat: 'CAT-POWER', cls: 'CLS-BLR-UPS-10Y', mfr: 'DC Power India', model: 'MOD-UPS-80K', cost: 1680000, eamClass: 'UTILITY', crit: 'CRITICAL', meter: 'KWH', unit: 'kWh', pmDays: 90 },
      { name: 'ITC Data Center Precision Air Conditioning Unit 25TR', cat: 'CAT-HVAC', cls: 'CLS-BLR-PAC-10Y', mfr: 'Indus HVAC', model: 'PAC-25TR-ITC', cost: 1950000, eamClass: 'HVAC', crit: 'CRITICAL', meter: 'KWH', unit: 'kWh', pmDays: 90 },
      { name: 'Environmental Thermal Shock & Humidity Validation Chamber', cat: 'CAT-OFFICE', cls: 'CLS-GEN-MET-10Y', mfr: 'Precision Lab Rigs', model: 'ENV-TS-800L', cost: 2850000, eamClass: 'MACHINERY', crit: 'HIGH', meter: 'HOURS', unit: 'hrs', pmDays: 90 },
      { name: 'NVH Acoustic & Vibration Endurance Validation Rig', cat: 'CAT-OFFICE', cls: 'CLS-GEN-MET-10Y', mfr: 'Precision Lab Rigs', model: 'NVH-SHK-450', cost: 2450000, eamClass: 'MACHINERY', crit: 'HIGH', meter: 'HOURS', unit: 'hrs', pmDays: 90 },
      { name: 'ITC Server Room FM-200 Clean-Agent Fire Suppression System', cat: 'CAT-SAFETY', cls: 'CLS-EAM-EHS-10Y', mfr: 'SafePlant EHS', model: 'FS-FM200-ITC', cost: 780000, eamClass: 'SAFETY_EQUIPMENT', crit: 'CRITICAL', meter: 'NONE', unit: 'inspections', pmDays: 180 },
    ];

    const classLookup = new Map(classDefs.map((c) => [c.code, c]));
    const statBookId = bookIds.get('INT-STAT')!;

    for (let i = 0; i < 1000; i++) {
      const isGeneral = i < 550;
      const isItam = i >= 550 && i < 800;
      const isEam = i >= 800;

      let siteCode: DemoSiteCode;
      let localSeq: number;
      let prefix: string;
      let domain: 'ITAM' | 'EAM';
      let subType: string;
      let name: string;
      let catCode: string;
      let clsCode: string;
      let mfr: string;
      let model: string;
      let cost: number;
      let isAgedBuyback = false;

      // Deterministic PRNG jitter [0.92..1.08]
      const jitter = 0.92 + Math.floor(rng() * 17) * 0.01;

      if (isGeneral) {
        const isPun = i < 350;
        siteCode = isPun ? 'PUN-MFG-01' : 'BLR-ITC';
        localSeq = isPun ? i + 1 : i - 350 + 1;
        prefix = isPun ? 'INT-PUN-GEN' : 'INT-BLR-GEN';
        const spec = isPun
          ? generalPunSpecs[i % generalPunSpecs.length]
          : generalBlrSpecs[(i - 350) % generalBlrSpecs.length];
        domain = isPun ? 'EAM' : (spec as { dom?: 'ITAM' | 'EAM' }).dom || 'EAM';
        subType = spec.sub;
        name = `${spec.name} #${pad(localSeq, 3)}`;
        catCode = spec.cat;
        clsCode = spec.cls;
        mfr = spec.mfr;
        model = spec.model;
        cost = Math.round(spec.cost * jitter);
        siteDistribution[siteCode].generalFixed++;
      } else if (isItam) {
        const itIdx = i - 550;
        const isPun = itIdx < 75;
        siteCode = isPun ? 'PUN-MFG-01' : 'BLR-ITC';
        localSeq = isPun ? itIdx + 1 : itIdx - 75 + 1;
        prefix = isPun ? 'INT-PUN-IT' : 'INT-BLR-IT';
        domain = 'ITAM';
        subType = 'HARDWARE';
        // 25 aged (> 5 years) Bengaluru ITC laptops for Employee Buyback workflow (itIdx 80..104)
        isAgedBuyback = !isPun && itIdx >= 80 && itIdx < 105;
        const spec = isPun
          ? itamPunSpecs[itIdx % itamPunSpecs.length]
          : isAgedBuyback
          ? itamBlrSpecs[itIdx % 2]
          : itamBlrSpecs[(itIdx - 75) % itamBlrSpecs.length];
        name = `${spec.name} #${pad(localSeq, 3)}`;
        catCode = spec.cat;
        clsCode = spec.cls;
        mfr = spec.mfr;
        model = spec.model;
        cost = Math.round(spec.cost * jitter);
        siteDistribution[siteCode].itamHardware++;
      } else {
        const eamIdx = i - 800;
        const isPun = eamIdx < 175;
        siteCode = isPun ? 'PUN-MFG-01' : 'BLR-ITC';
        localSeq = isPun ? eamIdx + 1 : eamIdx - 175 + 1;
        prefix = isPun ? 'INT-PUN-EAM' : 'INT-BLR-EAM';
        domain = 'EAM';
        const spec = isPun
          ? eamPunSpecs[eamIdx % eamPunSpecs.length]
          : eamBlrSpecs[(eamIdx - 175) % eamBlrSpecs.length];
        subType = spec.eamClass;
        name = isPun ? `${spec.name} #${pad(localSeq, 3)}` : `${spec.name} #${pad(localSeq, 2)}`;
        catCode = spec.cat;
        clsCode = spec.cls;
        mfr = spec.mfr;
        model = spec.model;
        cost = Math.round(spec.cost * jitter);
        siteDistribution[siteCode].eamPlant++;
      }

      siteDistribution[siteCode].totalAssets++;
      const isPunSite = siteCode === 'PUN-MFG-01';
      const siteId = isPunSite ? punSiteId : blrSiteId;
      const assetNumber = `${prefix}-${pad(localSeq, 4)}`;
      const assetTag = `INT-${isPunSite ? 'PUN' : 'BLR'}-${pad(i + 1, 5)}`;
      const serialNumber = `SN-INT${isPunSite ? 'P' : 'B'}-${2020 + (i % 7)}-${pad(i * 19 + 107, 6)}`;

      const dList = isPunSite ? punDeptIds : blrDeptIds;
      const empList = isPunSite ? activePunEmployees : activeBlrEmployees;
      const stkList = isPunSite ? punStockroomIds : blrStockroomIds;
      const vndList = isPunSite ? punVendorIds : blrVendorIds;
      const ctrList = isPunSite ? punContractIds : blrContractIds;
      const locList = isPunSite ? punLocations : blrLocations;

      const deptId = dList[i % dList.length];
      const locationText = locList[i % locList.length];
      const vendorId = vndList[i % vndList.length];
      const amcVendorId = vndList[(i + 2) % vndList.length];
      const contractId = i % 3 === 0 ? ctrList[i % ctrList.length] : null;

      // Lifecycle distribution:
      // - 24 DISPOSED assets (8 Pune Gen, 8 BLR Gen, 3 BLR aged ITAM buyback, 5 Pune EAM)
      // - ~45 IN_REPAIR
      // - ~135 IN_STOCK
      // - ~796 IN_USE (first 2 aged BLR laptops assigned directly to demo.employee EMP-BLR-0001)
      let status: 'IN_USE' | 'IN_STOCK' | 'IN_REPAIR' | 'DISPOSED' = 'IN_USE';
      let conditionCode = 'GOOD';
      let assignedEmployeeId: number | null = empList[i % empList.length].id;
      let stockroomId: number | null = null;

      const isDisposedIndex =
        (i >= 20 && i < 28) || // 8 Pune General disposals
        (i >= 360 && i < 368) || // 8 Bengaluru General disposals
        (i >= 635 && i < 638) || // 3 Bengaluru aged ITAM buyback disposals (itIdx 85..87)
        (i >= 815 && i < 820); // 5 Pune EAM disposals

      if (isDisposedIndex) {
        status = 'DISPOSED';
        conditionCode = i >= 635 && i < 638 ? 'GOOD' : 'POOR';
        assignedEmployeeId = null;
        stockroomId = null;
      } else if (isAgedBuyback && i >= 630 && i < 632) {
        status = 'IN_USE';
        conditionCode = 'GOOD';
        assignedEmployeeId = activeBlrEmployees[0].id; // EMP-BLR-0001 (Rohan Sharma / demo.employee)
        stockroomId = null;
      } else if (i % 22 === 5) {
        status = 'IN_REPAIR';
        conditionCode = 'FAIR';
        assignedEmployeeId = isItam ? empList[i % empList.length].id : null;
        stockroomId = null;
      } else if (i % 7 === 4 && !isAgedBuyback) {
        status = 'IN_STOCK';
        conditionCode = 'NEW';
        assignedEmployeeId = null;
        stockroomId = stkList[i % stkList.length];
      }

      // Capitalization dates relative to DEMO_REPORTING_DATE (2026-12-03)
      let capDate: string;
      if (isAgedBuyback) {
        const ageShift = (i - 630) % 25;
        capDate = isoDateOffsetMonths(2019, 10, 15, Math.floor(ageShift * 1.1));
      } else if (isDisposedIndex) {
        capDate = isoDateOffsetMonths(2020, 4, 10, (i % 18) * 2);
      } else {
        capDate = isoDateOffsetMonths(2021, 4, 1 + (i % 25), (i * 3) % 64);
      }

      const warrantyEnd = isoDateOffsetMonths(Number(capDate.slice(0, 4)) + 3, Number(capDate.slice(5, 7)), 15, 0);
      const amcStart = '2026-04-01';
      // Mix of expiring soon (Dec 2026), overdue (Oct 2026), and active (Mar 2027)
      const amcEnd = i % 9 === 0 ? '2026-12-22' : i % 11 === 0 ? '2026-10-31' : '2027-03-31';
      const amcCost = formatCurrencyAmount(cost * 0.06, 2);

      // EAM parent-child hierarchy at Pune plant
      let parentAssetId: number | null = null;
      if (isEam && isPunSite && punParentEamIds.length >= 5 && i % 3 === 1) {
        parentAssetId = punParentEamIds[i % punParentEamIds.length];
      }

      const clsSpec = classLookup.get(clsCode)!;
      const catId = catIds.get(catCode)!;
      const clsId = classIds.get(clsCode)!;
      const hostname = isItam
        ? `${isPunSite ? 'pun' : 'blr'}-${catCode.slice(4).toLowerCase()}-${pad(localSeq, 3)}.inteva-demo.local`
        : null;

      const assetRes = await upsertByLookup(
        tx,
        'SELECT id FROM assets WHERE company_id = ? AND asset_number = ?',
        [companyId, assetNumber],
        `INSERT INTO assets (
          company_id, asset_number, asset_tag, name, description, category_id, asset_class_id,
          serial_number, manufacturer, model, hostname, site_id, department_id, assigned_employee_id,
          acquisition_vendor_id, amc_vendor_id, purchase_order_number, acquisition_date, acquisition_cost,
          currency_code, capitalization_type, ownership_type, status, condition_code,
          warranty_start_date, warranty_end_date, amc_start_date, amc_end_date, amc_cost, amc_currency_code,
          operational_useful_life_months, current_location_text, notes, created_at, created_by_user_id,
          updated_at, updated_by_user_id, asset_domain, asset_sub_type, parent_asset_id, stockroom_id, contract_id
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          'INR', 'CAPITALIZED', 'OWNED', ?, ?,
          ?, ?, ?, ?, ?, 'INR',
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?
        )`,
        [
          companyId, assetNumber, assetTag, name,
          `Synthetic Inteva India ${domain} demonstration record (${siteCode})`,
          catId, clsId, serialNumber, mfr, model, hostname, siteId, deptId, assignedEmployeeId,
          vendorId, amcVendorId, `PO-INT-${isPunSite ? 'PUN' : 'BLR'}-${pad(1000 + i, 5)}`, capDate,
          formatCurrencyAmount(cost, 2), status, conditionCode,
          capDate, warrantyEnd, amcStart, amcEnd, amcCost,
          clsSpec.life, locationText,
          `Dataset ${DEMO_DATASET_ID}@${DEMO_DATASET_VERSION} (${siteCode})`,
          now, actorUserId, now, actorUserId, domain, subType, parentAssetId, stockroomId, contractId,
        ]
      );

      const assetId = assetRes.id;
      if (isEam && isPunSite && parentAssetId === null && punParentEamIds.length < 12) {
        punParentEamIds.push(assetId);
      }

      // Financial Profile (revision 1 on INT-STAT primary statutory book)
      const residualValue = formatCurrencyAmount(cost * (Number(clsSpec.res) / 100), 2);
      const bookMethod = (clsSpec.method === 'WDV' ? 'WDV' : 'SLM') as 'SLM' | 'WDV';
      const wdvRate = bookMethod === 'WDV' ? (clsSpec.life <= 48 ? '0.4500' : clsSpec.life <= 108 ? '0.2589' : '0.1810') : null;

      const profRes = await upsertByLookup(
        tx,
        'SELECT id FROM asset_financial_profiles WHERE asset_id = ? AND financial_book_id = ? AND profile_revision = 1',
        [assetId, statBookId],
        `INSERT INTO asset_financial_profiles (
          company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
          capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
          book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
          effective_from, change_reason, created_by_user_id, created_at, approved_by_user_id, approved_at
        ) VALUES (?, ?, ?, 1, ?, ?, 'CAPITALIZED', ?, 'INR', ?, ?, ?, ?, ?, 'NEXT_MONTH', 'PER_PERIOD', ?, 'Initial capitalization profile', ?, ?, ?, ?)`,
        [
          companyId, assetId, statBookId, capDate, capDate,
          formatCurrencyAmount(cost, 2), residualValue, clsSpec.life,
          bookMethod, wdvRate, bookMethod === 'WDV' ? 'ANNUAL_EFFECTIVE' : null,
          `${capDate.slice(0, 7)}-01`, actorUserId, now, actorUserId, now,
        ]
      );

      // ITAM Hardware Profile for all 250 IT assets (75 Pune + 175 Bengaluru)
      if (isItam) {
        const itIdx = i - 550;
        const spec = isPunSite
          ? itamPunSpecs[itIdx % itamPunSpecs.length]
          : isAgedBuyback
          ? itamBlrSpecs[itIdx % 2]
          : itamBlrSpecs[(itIdx - 75) % itamBlrSpecs.length];
        const existsHp = await tx.queryOne<{ asset_id: number }>(
          'SELECT asset_id FROM itam_hardware_profiles WHERE asset_id = ?',
          [assetId]
        );
        if (!existsHp) {
          const compliance = itIdx % 14 === 0 ? 'NON_COMPLIANT' : itIdx % 9 === 0 ? 'DRIFT' : 'COMPLIANT';
          const ip = `10.${isPunSite ? 41 : 61}.${Math.floor(itIdx / 50) + 1}.${(itIdx % 200) + 11}`;
          const mac = `00:50:56:${pad(isPunSite ? 14 : 24, 2)}:${pad((itIdx >> 4) % 99, 2)}:${pad((itIdx * 7) % 99, 2)}`;
          await tx.execute(
            `INSERT INTO itam_hardware_profiles (
              asset_id, os_name, os_version, firmware_version, ip_address, mac_address,
              cpu_spec, ram_gb, storage_gb, mdm_enrolled, compliance_status, last_discovery_at, updated_at
            ) VALUES (?, ?, ?, 'FW-3.1.2', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              assetId, spec.os, spec.ver, ip, mac, spec.cpu, spec.ram, spec.storage,
              compliance === 'NON_COMPLIANT' ? 0 : 1, compliance, now, now,
            ]
          );
        }
      }

      // EAM Asset Profile for all 200 EAM assets (175 Pune Manufacturing + 25 Bengaluru ITC Facility/Lab)
      if (isEam) {
        const eamIdx = i - 800;
        const spec = isPunSite ? eamPunSpecs[eamIdx % eamPunSpecs.length] : eamBlrSpecs[(eamIdx - 175) % eamBlrSpecs.length];
        const existsEam = await tx.queryOne<{ asset_id: number }>(
          'SELECT asset_id FROM eam_asset_profiles WHERE asset_id = ?',
          [assetId]
        );
        if (!existsEam) {
          // Dates anchored to 2026-12-03: mix of OVERDUE (Nov 2026), DUE_SOON (Dec 2026), CERTIFIED (2027)
          const safetyStatus = eamIdx % 12 === 0 ? 'OVERDUE' : eamIdx % 5 === 0 ? 'DUE_SOON' : 'CERTIFIED';
          const nextPm = eamIdx % 11 === 0 ? '2026-11-20' : eamIdx % 6 === 0 ? '2026-12-18' : '2027-02-15';
          const nextCal = eamIdx % 13 === 0 ? '2026-11-25' : eamIdx % 7 === 0 ? '2026-12-22' : '2027-03-20';
          const safetyDue = safetyStatus === 'OVERDUE' ? '2026-11-15' : safetyStatus === 'DUE_SOON' ? '2026-12-20' : '2027-06-30';
          await tx.execute(
            `INSERT INTO eam_asset_profiles (
              asset_id, eam_class, criticality, meter_type, current_meter_reading, meter_unit,
              pm_frequency_days, pm_frequency_meter, last_pm_date, next_pm_due_date,
              last_calibration_date, next_calibration_due_date, safety_inspection_due_date,
              safety_compliance_status, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 500, '2026-09-20', ?, '2026-06-20', ?, ?, ?, ?)`,
            [
              assetId, spec.eamClass, spec.crit, spec.meter, 1250 + eamIdx * 85, spec.unit,
              spec.pmDays, nextPm, nextCal, safetyDue, safetyStatus, now,
            ]
          );
        }
      }

      createdAssets.push({
        id: assetId,
        siteCode,
        siteId,
        deptId,
        assetNumber,
        serialNumber,
        name,
        domain,
        subType,
        categoryCode: catCode,
        assignedEmployeeId,
        status,
        cost,
        capDate,
        usefulLifeMonths: clsSpec.life,
        method: bookMethod,
        profileId: profRes.id,
        isBuybackCandidate: isAgedBuyback,
        isEamPrimary: isEam,
        isItamPrimary: isItam,
      });
    }

    // Advance asset_number_sequences past seeded asset numbers
    const seqExists = await tx.queryOne<{ company_id: number }>(
      "SELECT company_id FROM asset_number_sequences WHERE company_id = ? AND sequence_name = 'ASSET_NUMBER'",
      [companyId]
    );
    if (!seqExists) {
      await tx.execute(
        "INSERT INTO asset_number_sequences (company_id, sequence_name, last_value, updated_at) VALUES (?, 'ASSET_NUMBER', 1000, ?)",
        [companyId, now]
      );
    } else {
      await tx.execute(
        "UPDATE asset_number_sequences SET last_value = CASE WHEN last_value < 1000 THEN 1000 ELSE last_value END, updated_at = ? WHERE company_id = ? AND sequence_name = 'ASSET_NUMBER'",
        [now, companyId]
      );
    }

    const punAssets = createdAssets.filter((a) => a.siteCode === 'PUN-MFG-01');
    const blrAssets = createdAssets.filter((a) => a.siteCode === 'BLR-ITC');
    const punEamAssets = punAssets.filter((a) => a.isEamPrimary);
    const blrEamAssets = blrAssets.filter((a) => a.isEamPrimary);
    const punItamAssets = punAssets.filter((a) => a.isItamPrimary);
    const blrItamAssets = blrAssets.filter((a) => a.isItamPrimary);

    // 17. Software Licenses (30 total: automotive CAD/CAE/PLM, MES, ERP, IT security & productivity) + 60 Allocations
    const swCatalog = [
      { name: 'CATIA V5 / 3DEXPERIENCE Mechanical Design', pub: 'Dassault Systemes', ver: 'R2025x', type: 'CONCURRENT', seats: 32, cost: 185000, status: 'COMPLIANT', ren: '2027-03-31', grp: 'BLR' },
      { name: 'Siemens NX CAD/CAM Automotive Closures', pub: 'Siemens', ver: '2406', type: 'CONCURRENT', seats: 24, cost: 168000, status: 'COMPLIANT', ren: '2027-06-30', grp: 'BLR' },
      { name: 'Altair HyperWorks Structural FEA Suite', pub: 'Altair', ver: '2025.1', type: 'CONCURRENT', seats: 18, cost: 142000, status: 'EXPIRING_SOON', ren: '2026-12-28', grp: 'BLR' },
      { name: 'ANSYS Mechanical & Thermal Simulation', pub: 'ANSYS', ver: '2025 R2', type: 'CONCURRENT', seats: 14, cost: 195000, status: 'COMPLIANT', ren: '2027-04-30', grp: 'BLR' },
      { name: 'Teamcenter Automotive PLM Named User', pub: 'Siemens', ver: '2406', type: 'PER_SEAT', seats: 65, cost: 48000, status: 'COMPLIANT', ren: '2027-03-31', grp: 'BLR' },
      { name: 'MATLAB & Simulink Motor Control Toolbox', pub: 'MathWorks', ver: 'R2025b', type: 'PER_SEAT', seats: 16, cost: 112000, status: 'COMPLIANT', ren: '2027-05-31', grp: 'BLR' },
      { name: 'Vector CANoe Automotive Bus Validation', pub: 'Vector', ver: '18.0', type: 'PER_SEAT', seats: 10, cost: 134000, status: 'EXPIRING_SOON', ren: '2026-12-22', grp: 'BLR' },
      { name: 'Altium Designer Automotive PCB Suite', pub: 'Altium', ver: '25.2', type: 'PER_SEAT', seats: 12, cost: 92000, status: 'COMPLIANT', ren: '2027-02-28', grp: 'BLR' },
      { name: 'SAP S/4HANA Automotive ERP Named User', pub: 'SAP', ver: '2023', type: 'PER_SEAT', seats: 55, cost: 32000, status: 'COMPLIANT', ren: '2027-03-31', grp: 'PUN' },
      { name: 'Plant MES Shopfloor Execution & Traceability', pub: 'Plex / QAD (Demo)', ver: '2026', type: 'SITE', seats: 6, cost: 295000, status: 'COMPLIANT', ren: '2027-09-30', grp: 'PUN' },
      { name: 'Minitab Statistical Quality & SPC Suite', pub: 'Minitab', ver: '22', type: 'PER_SEAT', seats: 12, cost: 44000, status: 'OVER_ALLOCATED', ren: '2027-02-28', grp: 'PUN' },
      { name: 'Autodesk AutoCAD Plant & Fixture Layout', pub: 'Autodesk', ver: '2026', type: 'CONCURRENT', seats: 14, cost: 64000, status: 'COMPLIANT', ren: '2027-01-31', grp: 'PUN' },
      { name: 'SolidWorks Tooling & Die Design Premium', pub: 'Dassault Systemes', ver: '2025 SP3', type: 'CONCURRENT', seats: 10, cost: 118000, status: 'EXPIRING_SOON', ren: '2026-12-24', grp: 'PUN' },
      { name: 'TIA Portal & SCADA Runtime (Chakan Plant)', pub: 'Siemens', ver: 'V19', type: 'SITE', seats: 8, cost: 185000, status: 'COMPLIANT', ren: '2027-08-31', grp: 'PUN' },
      { name: 'PC-DMIS CMM Metrology Inspection Suite', pub: 'Hexagon', ver: '2025.2', type: 'PER_SEAT', seats: 6, cost: 145000, status: 'COMPLIANT', ren: '2027-07-31', grp: 'PUN' },
      { name: 'Microsoft 365 E5 Enterprise (India)', pub: 'Microsoft', ver: 'Cloud', type: 'SUBSCRIPTION', seats: 120, cost: 34500, status: 'COMPLIANT', ren: '2028-03-31', grp: 'BLR' },
      { name: 'CrowdStrike Falcon Complete EDR/OT', pub: 'CrowdStrike', ver: '7.20', type: 'SUBSCRIPTION', seats: 165, cost: 8500, status: 'COMPLIANT', ren: '2027-08-31', grp: 'BLR' },
      { name: 'Okta Workforce Identity & MFA Cloud', pub: 'Okta', ver: 'Cloud', type: 'SUBSCRIPTION', seats: 120, cost: 7200, status: 'COMPLIANT', ren: '2027-03-31', grp: 'BLR' },
      { name: 'GitHub Enterprise Embedded Firmware Cloud', pub: 'GitHub', ver: 'Cloud', type: 'SUBSCRIPTION', seats: 40, cost: 19200, status: 'COMPLIANT', ren: '2027-04-30', grp: 'BLR' },
      { name: 'Atlassian Jira & Confluence Engineering', pub: 'Atlassian', ver: 'Cloud', type: 'SUBSCRIPTION', seats: 70, cost: 16500, status: 'EXPIRING_SOON', ren: '2026-12-31', grp: 'BLR' },
      { name: 'Power BI Pro Manufacturing & Finance BI', pub: 'Microsoft', ver: 'Cloud', type: 'SUBSCRIPTION', seats: 35, cost: 9800, status: 'COMPLIANT', ren: '2027-03-31', grp: 'BLR' },
      { name: 'VMware vSphere Enterprise Plus (HPC/Edge)', pub: 'Broadcom', ver: '8.0', type: 'SITE', seats: 12, cost: 185000, status: 'COMPLIANT', ren: '2027-11-30', grp: 'BLR' },
      { name: 'Adobe Acrobat Pro Controlled Quality Docs', pub: 'Adobe', ver: '2025', type: 'SUBSCRIPTION', seats: 25, cost: 14500, status: 'EXPIRED', ren: '2026-10-31', grp: 'PUN' },
      { name: 'LabVIEW Motor & Actuator Test Bench Runtime', pub: 'NI / Emerson', ver: '2025 Q3', type: 'PER_SEAT', seats: 14, cost: 88000, status: 'COMPLIANT', ren: '2027-05-31', grp: 'PUN' },
      { name: 'Moldflow Plastic Injection Simulation', pub: 'Autodesk', ver: '2025', type: 'CONCURRENT', seats: 8, cost: 155000, status: 'OVER_ALLOCATED', ren: '2027-03-15', grp: 'BLR' },
      { name: 'JetBrains CLion & Rider Embedded IDE', pub: 'JetBrains', ver: '2026.2', type: 'SUBSCRIPTION', seats: 25, cost: 24500, status: 'EXPIRING_SOON', ren: '2026-12-31', grp: 'BLR' },
      { name: 'Zoom Workplace & Global OEM Collaboration', pub: 'Zoom', ver: 'Cloud', type: 'SUBSCRIPTION', seats: 95, cost: 14000, status: 'COMPLIANT', ren: '2027-07-31', grp: 'BLR' },
      { name: '1Password Enterprise Vault', pub: '1Password', ver: 'Cloud', type: 'SUBSCRIPTION', seats: 110, cost: 6800, status: 'COMPLIANT', ren: '2027-03-31', grp: 'BLR' },
      { name: 'SonarQube Automotive MISRA Code Quality', pub: 'SonarSource', ver: '10.6', type: 'SITE', seats: 4, cost: 210000, status: 'COMPLIANT', ren: '2027-08-15', grp: 'BLR' },
      { name: 'BarTender Automotive AIAG Label Printing', pub: 'Seagull Scientific', ver: '2024 R4', type: 'SITE', seats: 6, cost: 42000, status: 'EXPIRED', ren: '2026-11-10', grp: 'PUN' },
      ...Array.from({ length: 20 }, (_, k) => ({
        name: `Inteva Specialized Engineering Toolchain Pack #${k + 31}`,
        pub: k % 2 === 0 ? 'Siemens' : 'Altair',
        ver: '2026.1',
        type: 'CONCURRENT',
        seats: 12 + (k % 8),
        cost: 52000 + k * 4500,
        status: k % 6 === 0 ? 'EXPIRING_SOON' : 'COMPLIANT',
        ren: k % 6 === 0 ? '2026-12-26' : '2027-06-30',
        grp: k % 3 === 0 ? 'PUN' : 'BLR',
      })),
    ];
    const licenseIds: number[] = [];
    for (let idx = 0; idx < swCatalog.length; idx++) {
      const sw = swCatalog[idx];
      const isPun = sw.grp === 'PUN';
      const vList = isPun ? punVendorIds : blrVendorIds;
      const cList = isPun ? punContractIds : blrContractIds;
      const allocCount = sw.status === 'OVER_ALLOCATED' ? sw.seats + 2 : Math.max(4, Math.floor(sw.seats * 0.74));
      const r = await upsertByLookup(
        tx,
        'SELECT id FROM itam_software_licenses WHERE company_id = ? AND software_name = ?',
        [companyId, sw.name],
        `INSERT INTO itam_software_licenses (
          company_id, software_name, publisher, version, license_type, license_key,
          total_seats, allocated_seats, unit_cost, renewal_date, vendor_id, contract_id,
          compliance_status, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Synthetic Inteva India license fixture', ?, ?)`,
        [
          companyId, sw.name, sw.pub, sw.ver, sw.type, `LIC-INT-${pad(idx + 1, 4)}-SYNTH`,
          sw.seats, allocCount, sw.cost, sw.ren, vList[idx % vList.length], cList[idx % cList.length],
          sw.status, now, now,
        ]
      );
      licenseIds.push(r.id);

      if (r.created) {
        const emps = isPun ? activePunEmployees : activeBlrEmployees;
        const hwPool = isPun ? punItamAssets : blrItamAssets;
        for (let a = 0; a < 4; a++) {
          const emp = emps[(idx * 2 + a) % emps.length];
          const hw = hwPool[(idx * 2 + a) % hwPool.length];
          const allocStatus = (idx + a) % 9 === 0 ? 'RECLAIM_CANDIDATE' : (idx + a) % 13 === 0 ? 'RECLAIMED' : 'ACTIVE';
          await tx.execute(
            `INSERT INTO itam_software_allocations (
              company_id, license_id, employee_id, hardware_asset_id, assigned_at, last_used_at, status, reclaimed_at, reclaim_reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              companyId, r.id, emp.id, hw?.id ?? null, '2025-07-01T09:00:00Z',
              allocStatus === 'RECLAIM_CANDIDATE' ? '2026-06-15T09:00:00Z' : '2026-11-28T10:00:00Z',
              allocStatus,
              allocStatus === 'RECLAIMED' ? '2026-10-20T12:00:00Z' : null,
              allocStatus === 'RECLAIMED' ? 'Unused for 90+ days — reclaimed to pool' : null,
            ]
          );
        }
      }
    }

    // 18. ITAM Incidents (18) + ITAM Lifecycle Workflows (10)
    const incCategories = ['HARDWARE_FAULT', 'SOFTWARE_ISSUE', 'NETWORK', 'SECURITY', 'ACCESS'] as const;
    const incPriorities = ['P1', 'P2', 'P3', 'P4'] as const;
    const incStatuses = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'] as const;
    for (let i = 0; i < 18; i++) {
      const isPun = i < 6;
      const pool = isPun ? punItamAssets : blrItamAssets;
      const emps = isPun ? activePunEmployees : activeBlrEmployees;
      const tkt = `INC-INT-${isPun ? 'PUN' : 'BLR'}-2026-${pad(i + 1, 4)}`;
      const st = incStatuses[i % incStatuses.length];
      await upsertByLookup(
        tx,
        'SELECT id FROM itam_incidents WHERE company_id = ? AND ticket_number = ?',
        [companyId, tkt],
        `INSERT INTO itam_incidents (
          company_id, ticket_number, asset_id, reported_by_employee_id, assigned_to_user_id,
          category, priority, status, title, description, resolution_notes, opened_at, resolved_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          companyId, tkt, pool[i % pool.length].id, emps[i % emps.length].id, itMgrId,
          incCategories[i % incCategories.length], incPriorities[i % incPriorities.length], st,
          `${incCategories[i % incCategories.length].replace('_', ' ')} on ${pool[i % pool.length].assetNumber}`,
          `Synthetic ITAM incident at ${isPun ? 'Chakan Manufacturing Plant' : 'Bengaluru ITC'}.`,
          st === 'RESOLVED' || st === 'CLOSED' ? 'Hardware/software baseline verified and restored.' : null,
          '2026-11-18T09:30:00Z',
          st === 'RESOLVED' || st === 'CLOSED' ? '2026-11-26T16:15:00Z' : null,
          now,
        ]
      );
    }

    const wfStatuses = ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'] as const;
    for (let i = 0; i < 10; i++) {
      const isPun = i < 4;
      const emps = isPun ? punEmployees : blrEmployees;
      const pool = isPun ? punItamAssets : blrItamAssets;
      const wfNum = `WF-INT-${isPun ? 'PUN' : 'BLR'}-2026-${pad(i + 1, 3)}`;
      const wfType = i % 2 === 0 ? 'ONBOARDING' : 'OFFBOARDING';
      const st = wfStatuses[i % wfStatuses.length];
      await upsertByLookup(
        tx,
        'SELECT id FROM itam_lifecycle_workflows WHERE company_id = ? AND workflow_number = ?',
        [companyId, wfNum],
        `INSERT INTO itam_lifecycle_workflows (
          company_id, workflow_number, workflow_type, employee_id, department_id, target_date,
          status, hardware_asset_ids_json, license_ids_json, checklist_json, assigned_to_user_id,
          completed_at, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, '2026-12-12', ?, ?, ?, ?, ?, ?, 'Synthetic ITAM onboarding/offboarding workflow', ?, ?)`,
        [
          companyId, wfNum, wfType, emps[i % emps.length].id, emps[i % emps.length].deptId, st,
          JSON.stringify([pool[i % pool.length].id]),
          JSON.stringify([licenseIds[i % licenseIds.length]]),
          JSON.stringify([{ step: 'Hardware handover', done: st === 'COMPLETED' }, { step: 'CAD/ERP license sync', done: st !== 'PENDING' }]),
          itMgrId,
          st === 'COMPLETED' ? now : null, now, now,
        ]
      );
    }

    // 19. EAM Spare Parts (20) + 50 Work Orders + 30 Work Order Parts + 40 Meter Readings + 6 RMA/Recalls
    const punPartsIds: number[] = [];
    const blrPartsIds: number[] = [];
    const punPartNames = [
      'Window Regulator Rivet Head & Die Pin Kit',
      'Hydraulic Press Servo Proportional Valve Seal Kit',
      '6-Axis Robot Wrist Harmonic Drive Bearing',
      'EOL Motor Test Bench Optical Torque Sensor',
      'Screw Compressor Oil Separator & Intake Filter',
      'Solar PV String Combiner Surge Arrestor Module',
      'Chiller Condenser Pressure Transducer Kit',
      'Electric Forklift Traction Brush & Contactor Set',
    ];
    for (let i = 0; i < 100; i++) {
      const isPun = i < 85;
      const stkList = isPun ? punStockroomIds : blrStockroomIds;
      const vList = isPun ? punVendorIds : blrVendorIds;
      const partNo = `PRT-INT-${isPun ? 'PUN' : 'BLR'}-${pad(i + 1, 4)}`;
      const qoh = i % 5 === 0 ? 3 : 16 + (i % 14); // triggers low-stock alerts on multiples of 5
      const r = await upsertByLookup(
        tx,
        'SELECT id FROM eam_spare_parts WHERE company_id = ? AND part_number = ?',
        [companyId, partNo],
        `INSERT INTO eam_spare_parts (
          company_id, part_number, name, compatible_eam_class, stockroom_id, vendor_id,
          quantity_on_hand, reorder_point, unit_cost, unit_of_measure, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 6, ?, 'PCS', ?)`,
        [
          companyId, partNo,
          isPun
            ? `${punPartNames[i % punPartNames.length]} #${i + 1}`
            : `ITC Modular UPS Battery & Precision Cooling Filter #${i - 84}`,
          isPun ? (i % 4 === 0 ? 'UTILITY' : i % 3 === 0 ? 'HVAC' : 'MACHINERY') : 'UTILITY',
          stkList[i % stkList.length], vList[i % vList.length], qoh, 4800 + i * 1350, now,
        ]
      );
      if (isPun) punPartsIds.push(r.id);
      else blrPartsIds.push(r.id);
    }

    const woTypes = ['PREVENTIVE', 'CORRECTIVE', 'CALIBRATION', 'SAFETY_INSPECTION'] as const;
    const woPrios = ['EMERGENCY', 'HIGH', 'MEDIUM', 'LOW'] as const;
    const woStatuses = ['OPEN', 'DISPATCHED', 'IN_PROGRESS', 'ON_HOLD', 'COMPLETED', 'CLOSED'] as const;

    for (let i = 0; i < 250; i++) {
      const isPun = i < 220;
      const eamPool = isPun ? punEamAssets : blrEamAssets;
      const emps = isPun ? activePunEmployees : activeBlrEmployees;
      const partsPool = isPun ? punPartsIds : blrPartsIds;
      const woNum = `WO-INT-${isPun ? 'PUN' : 'BLR'}-2026-${pad(i + 1, 4)}`;
      const woType = woTypes[i % woTypes.length];
      const prio = woPrios[i % woPrios.length];
      const st = woStatuses[i % woStatuses.length];
      // Mix of historical, overdue (Nov 2026), and upcoming (Dec 2026) relative to 2026-12-03
      const schedDate = isoDateOffsetMonths(2026, 7, 1 + (i % 25), i % 6);
      const isDone = st === 'COMPLETED' || st === 'CLOSED';
      const labor = isDone ? 4800 + (i % 6) * 1600 : 0;
      const partsCost = isDone && i < 30 ? 9200 + (i % 5) * 2400 : 0;

      const r = await upsertByLookup(
        tx,
        'SELECT id FROM eam_work_orders WHERE company_id = ? AND wo_number = ?',
        [companyId, woNum],
        `INSERT INTO eam_work_orders (
          company_id, wo_number, asset_id, wo_type, priority, status, scheduled_date,
          dispatched_at, completed_at, technician_employee_id, technician_name,
          estimated_hours, actual_hours, labor_cost, parts_cost, summary, completion_notes,
          created_by_user_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          companyId, woNum, eamPool[i % eamPool.length].id, woType, prio, st, schedDate,
          st !== 'OPEN' ? `${schedDate}T08:30:00Z` : null,
          isDone ? `${schedDate}T16:45:00Z` : null,
          emps[i % emps.length].id, emps[i % emps.length].displayName,
          4 + (i % 6), isDone ? 3.5 + (i % 5) : 0, labor, partsCost,
          `${woType.replace('_', ' ')} service for ${eamPool[i % eamPool.length].assetNumber}`,
          isDone ? 'Maintenance checklist completed, calibrated, and signed off.' : null,
          actorUserId, now, now,
        ]
      );

      if (r.created && i < 30) {
        await tx.execute(
          `INSERT INTO eam_work_order_parts (
            work_order_id, spare_part_id, quantity_used, unit_cost_at_use, deducted_at, deducted_by_user_id
          ) VALUES (?, ?, ?, ?, ?, ?)`,
          [r.id, partsPool[i % partsPool.length], 1 + (i % 3), 4800 + (i % 5) * 1350, now, actorUserId]
        );
      }
    }

    // 500 Meter Readings (idempotent guard)
    const existingMeters = Number(
      (await tx.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM eam_meter_readings WHERE company_id = ?', [companyId]))?.c || 0
    );
    if (existingMeters === 0) {
      for (let i = 0; i < 500; i++) {
        const isPun = i < 440;
        const pool = isPun ? punEamAssets : blrEamAssets;
        const recDate = isoDateOffsetMonths(2026, 7, 1 + (i % 25), i % 6);
        await tx.execute(
          `INSERT INTO eam_meter_readings (
            company_id, asset_id, reading_value, meter_unit, recorded_at, recorded_by_user_id, notes
          ) VALUES (?, ?, ?, ?, ?, ?, 'Routine shift meter log')`,
          [
            companyId, pool[i % pool.length].id, 1200 + i * 85,
            isPun ? (i % 3 === 0 ? 'cycles' : 'hrs') : 'kWh',
            `${recDate}T18:00:00Z`, actorUserId,
          ]
        );
      }
    }

    // 6 EAM RMA / Recalls
    const rmaStatuses = ['INITIATED', 'SHIPPED_TO_VENDOR', 'IN_REPAIR', 'REPLACED', 'CLOSED'] as const;
    for (let i = 0; i < 6; i++) {
      const isPun = i < 5;
      const pool = isPun ? punEamAssets : blrEamAssets;
      const vList = isPun ? punVendorIds : blrVendorIds;
      const rmaNum = `RMA-INT-${isPun ? 'PUN' : 'BLR'}-2026-${pad(i + 1, 3)}`;
      await upsertByLookup(
        tx,
        'SELECT id FROM eam_rma_recalls WHERE company_id = ? AND rma_number = ?',
        [companyId, rmaNum],
        `INSERT INTO eam_rma_recalls (
          company_id, rma_number, record_type, asset_id, vendor_id, recall_reference,
          issue_summary, status, opened_at, notes, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-10-18T10:00:00Z', 'Tracked OEM warranty case', ?)`,
        [
          companyId, rmaNum, i % 2 === 0 ? 'RMA' : 'MANUFACTURER_RECALL', pool[i % pool.length].id,
          vList[i % vList.length], `OEM-SB-INT-2026-${pad(i + 10, 3)}`,
          `Servo drive / sensor calibration bulletin on ${pool[i % pool.length].assetNumber}`,
          rmaStatuses[i % rmaStatuses.length], now,
        ]
      );
    }

    // 20. Asset Disposals (18 records paired 1:1 with DISPOSED assets) + 10 Employee Buyback Applications
    const disposedAssets = createdAssets.filter((a) => a.status === 'DISPOSED');
    const dispTypes = ['SALE', 'SCRAP', 'WRITE_OFF', 'DONATION', 'LOST_THEFT'] as const;
    const buybackDisposalMap = new Map<number, number>();

    for (let i = 0; i < disposedAssets.length; i++) {
      const a = disposedAssets[i];
      const isBuybackDisposal = a.isBuybackCandidate;
      const dispNum = `DSP-INT-${a.siteCode === 'PUN-MFG-01' ? 'PUN' : 'BLR'}-2026-${pad(i + 1, 4)}`;
      const dispType = isBuybackDisposal ? 'BUYBACK' : dispTypes[i % dispTypes.length];
      const dispDate = '2026-10-15';
      const depRes = computeDepreciation(
        {
          assetId: a.id,
          capitalizationDate: a.capDate,
          capitalizationBasis: 'CAPITALIZED',
          depreciableCost: a.cost,
          residualValue: Number(formatCurrencyAmount(a.cost * 0.05, 2)),
          usefulLifeMonths: a.usefulLifeMonths,
          bookMethod: a.method,
          bookWdvRate: a.method === 'WDV' ? 0.2589 : null,
          depreciationStartConvention: 'NEXT_MONTH',
          depreciationRounding: 'PER_PERIOD',
          currencyCode: 'INR',
          minorUnit: 2,
        },
        dispDate
      );
      const gross = depRes.depreciableCost;
      const accum = depRes.accumulatedDepreciation;
      const nbv = depRes.netBookValue;
      const proceeds =
        dispType === 'BUYBACK'
          ? Number(formatCurrencyAmount(gross * 0.075, 2))
          : dispType === 'SALE'
          ? Number(formatCurrencyAmount(nbv * 1.12, 2))
          : dispType === 'SCRAP'
          ? Number(formatCurrencyAmount(gross * 0.03, 2))
          : 0;
      const expenses = dispType === 'SCRAP' ? 1500 : 0;
      const pl = Number(formatCurrencyAmount(proceeds - expenses - nbv, 2));

      const r = await upsertByLookup(
        tx,
        'SELECT id FROM asset_disposals WHERE company_id = ? AND disposal_number = ?',
        [companyId, dispNum],
        `INSERT INTO asset_disposals (
          company_id, asset_id, disposal_number, disposal_type, disposal_date,
          gross_book_value, accumulated_depreciation, net_book_value, sale_proceeds, disposal_expenses,
          profit_loss_amount, currency_code, buyer_or_vendor_name, invoice_reference, certificate_number,
          reason, notes, status, recorded_by_user_id, created_at, updated_at,
          buyback_policy_id, buyback_rate_pct, asset_age_years, asset_age_months, capitalized_cost_snapshot
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, 'APPROVED', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          companyId, a.id, dispNum, dispType, dispDate,
          formatCurrencyAmount(gross, 2), formatCurrencyAmount(accum, 2), formatCurrencyAmount(nbv, 2),
          formatCurrencyAmount(proceeds, 2), formatCurrencyAmount(expenses, 2), formatCurrencyAmount(pl, 2),
          dispType === 'BUYBACK' ? 'Inteva India Employee Buyback Program' : 'Certified Automotive E-Waste & Scrap Recyclers',
          `INV-DSP-INT-${pad(i + 1, 4)}`, `CERT-DSP-INT-${pad(i + 1, 4)}`,
          `${dispType} retirement executed per fixed asset lifecycle policy`,
          'Synthetic approved disposal record with reconciled statutory book values',
          financeCheckerId, now, now,
          isBuybackDisposal ? buybackPolicyId : null,
          isBuybackDisposal ? 7.5 : null,
          isBuybackDisposal ? 5.6 : null,
          isBuybackDisposal ? 67 : null,
          isBuybackDisposal ? formatCurrencyAmount(gross, 2) : null,
        ]
      );
      if (isBuybackDisposal) buybackDisposalMap.set(a.id, r.id);
    }

    // 10 Employee Buyback Applications across workflow stages (Bengaluru ITC aged laptops)
    const buybackAssets = createdAssets.filter((a) => a.isBuybackCandidate);
    const bbStatuses = [
      'SUBMITTED', 'APPROVED_BY_HR', 'PAYMENT_RECEIVED', 'IT_CLEARED',
      'DISPOSED', 'DISPOSED', 'DISPOSED', 'SUBMITTED', 'APPROVED_BY_HR', 'REJECTED',
    ] as const;
    for (let i = 0; i < Math.min(10, buybackAssets.length); i++) {
      const a = buybackAssets[i];
      const targetAsset =
        bbStatuses[i] === 'DISPOSED'
          ? disposedAssets.filter((d) => d.isBuybackCandidate)[i - 4] || a
          : a;
      const appNum = `BB-INT-2026-${pad(i + 1, 4)}`;
      const st = bbStatuses[i];
      const empId = targetAsset.assignedEmployeeId || activeBlrEmployees[i % activeBlrEmployees.length].id;
      const ageMonths = 62 + i * 3;
      const ageYears = Number((ageMonths / 12).toFixed(2));
      const valPct = ageYears >= 6.0 ? 0.05 : 0.075;
      const offerPrice = Number(formatCurrencyAmount(targetAsset.cost * valPct, 2));

      await upsertByLookup(
        tx,
        'SELECT id FROM employee_buyback_applications WHERE application_number = ?',
        [appNum],
        `INSERT INTO employee_buyback_applications (
          company_id, application_number, asset_id, employee_id, applied_by_user_id,
          capitalized_cost, capitalization_date, age_months, age_years, valuation_percentage,
          offer_price, status, rejection_reason, payment_reference, payment_date,
          it_clearance_by_user_id, it_clearance_at, data_sanitization_certificate, disposal_record_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          companyId, appNum, targetAsset.id, empId,
          i === 0 ? employeeUserId : itMgrId,
          targetAsset.cost, targetAsset.capDate, ageMonths, ageYears, valPct,
          offerPrice, st,
          st === 'REJECTED' ? 'Retained as spare engineering validation workstation' : null,
          st === 'PAYMENT_RECEIVED' || st === 'IT_CLEARED' || st === 'DISPOSED' ? `UTR-INT-BB-${pad(i + 100, 6)}` : null,
          st === 'PAYMENT_RECEIVED' || st === 'IT_CLEARED' || st === 'DISPOSED' ? '2026-10-08' : null,
          st === 'IT_CLEARED' || st === 'DISPOSED' ? itMgrId : null,
          st === 'IT_CLEARED' || st === 'DISPOSED' ? '2026-10-12T11:00:00Z' : null,
          st === 'IT_CLEARED' || st === 'DISPOSED' ? `WIPE-INT-${pad(i + 1, 4)}` : null,
          st === 'DISPOSED' ? buybackDisposalMap.get(targetAsset.id) ?? null : null,
          now, now,
        ]
      );
    }

    // 21. Custody Events (45), Movement History (20), Transfer Notifications (15), AMC Renewals (12)
    const existingCustody = Number(
      (await tx.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM asset_custody_events WHERE company_id = ?', [companyId]))?.c || 0
    );
    if (existingCustody === 0) {
      const custodyTypes = ['ISSUE', 'TRANSFER', 'ACKNOWLEDGE', 'RETURN'] as const;
      const activePool = createdAssets.filter((a) => a.status === 'IN_USE');
      for (let i = 0; i < 45; i++) {
        const a = activePool[i % activePool.length];
        const emps = a.siteCode === 'PUN-MFG-01' ? activePunEmployees : activeBlrEmployees;
        const evType = custodyTypes[i % custodyTypes.length];
        const fromEmp = evType === 'TRANSFER' || evType === 'RETURN' ? emps[(i + 1) % emps.length].id : null;
        const toEmp = evType === 'RETURN' ? null : (a.assignedEmployeeId || emps[i % emps.length].id);
        const effAt = `${isoDateOffsetMonths(2026, 3, 1 + (i % 25), i % 9)}T10:30:00Z`;
        const evId = await tx.executeInsert(
          `INSERT INTO asset_custody_events (
            company_id, asset_id, event_type, from_employee_id, to_employee_id, effective_at,
            return_condition, notes, actor_user_id, acknowledged_by_employee_id, acknowledged_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Synthetic custody workflow event', ?, ?, ?, ?)`,
          [
            companyId, a.id, evType, fromEmp, toEmp, effAt,
            evType === 'RETURN' ? 'GOOD' : null,
            a.domain === 'ITAM' ? itMgrId : assetMgrId,
            evType === 'ACKNOWLEDGE' ? toEmp : null,
            evType === 'ACKNOWLEDGE' ? effAt : null, now,
          ]
        );
        if (i < 15) {
          const recEmp = emps[i % emps.length];
          await tx.execute(
            `INSERT INTO transfer_notification_logs (
              company_id, asset_id, custody_event_id, recipient_email, recipient_type,
              subject, body_preview, sent_status, created_at
            ) VALUES (?, ?, ?, ?, 'NEW_CUSTODIAN', ?, ?, 'DELIVERED', ?)`,
            [
              companyId, a.id, Number(evId), recEmp.email,
              `Asset ${evType}: ${a.assetNumber}`,
              `Custody update recorded for ${a.name} (${a.assetNumber}).`, now,
            ]
          );
        }
      }

      // 20 Movement / Transfer records (intra-site bay transfers & authorized BLR<->PUN engineering loan transfers)
      for (let i = 0; i < 20; i++) {
        const a = activePool[(i * 3) % activePool.length];
        const isPun = a.siteCode === 'PUN-MFG-01';
        const locList = isPun ? punLocations : blrLocations;
        // Keep heavy EAM inside Pune; allow IT/test lab equipment cross-site transfers
        const crossSite = !a.isEamPrimary && i % 5 === 0;
        const fromSite = crossSite ? (isPun ? blrSiteId : punSiteId) : a.siteId;
        await tx.execute(
          `INSERT INTO asset_movement_history (
            company_id, asset_id, from_site_id, to_site_id, from_location_text, to_location_text,
            effective_at, reason, notes, performed_by_user_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, '2026-09-12T11:00:00Z', ?, 'Verified gate pass & custody sign-off', ?, ?)`,
          [
            companyId, a.id, fromSite, a.siteId,
            crossSite ? (isPun ? blrLocations[0] : punLocations[13]) : locList[(i + 2) % locList.length],
            locList[i % locList.length],
            crossSite ? 'Inter-site engineering validation transfer' : 'Shopfloor / lab bay reallocation',
            actorUserId, now,
          ]
        );
      }

      for (let i = 0; i < 12; i++) {
        const a = createdAssets[(i * 37) % createdAssets.length];
        const vList = a.siteCode === 'PUN-MFG-01' ? punVendorIds : blrVendorIds;
        await tx.execute(
          `INSERT INTO asset_amc_renewals (
            company_id, asset_id, contract_number, amc_vendor_id, previous_amc_start_date, previous_amc_end_date,
            previous_amc_cost, new_amc_start_date, new_amc_end_date, amc_cost, currency_code,
            renewal_duration_months, sla_terms, po_number, invoice_number, notes, renewed_by_user_id, renewed_at, created_at
          ) VALUES (?, ?, ?, ?, '2025-04-01', '2026-03-31', '26000.00', '2026-04-01', '2027-03-31', '27500.00', 'INR', 12, '8x5 NBD Onsite SLA', ?, ?, 'Annual AMC renewed', ?, ?, ?)`,
          [
            companyId, a.id, `AMC-INT-2026-${pad(i + 1, 3)}`, vList[i % vList.length],
            `PO-AMC-INT-${pad(i + 1, 4)}`, `INV-AMC-INT-${pad(i + 1, 4)}`, actorUserId, now, now,
          ]
        );
      }
    }

    // 22. Verification Policies (4), Campaigns (5), Campaign Assets (120), Physical Verifications (78+), Discrepancies (14)
    const verPolicyIds: number[] = [];
    const polDefs = [
      { name: 'Annual Statutory Chakan Plant & Machinery Audit', freq: 'ANNUALLY', months: 12, siteId: punSiteId },
      { name: 'Half-Yearly Tooling, Dies & Test Bench Verification', freq: 'HALF_YEARLY', months: 6, siteId: punSiteId },
      { name: 'Annual Bengaluru ITC IT Hardware Self-Attestation', freq: 'ANNUALLY', months: 12, siteId: blrSiteId },
      { name: 'Quarterly Validation Lab & Server Room Physical Audit', freq: 'QUARTERLY', months: 3, siteId: blrSiteId },
    ];
    for (const p of polDefs) {
      const r = await upsertByLookup(
        tx,
        'SELECT id FROM verification_policies WHERE company_id = ? AND policy_name = ?',
        [companyId, p.name],
        `INSERT INTO verification_policies (
          policy_name, frequency_code, frequency_months, grace_period_days, company_id, site_id,
          is_mandatory, requires_photo, requires_gps, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, 15, ?, ?, 1, 1, 0, 1, ?, ?)`,
        [p.name, p.freq, p.months, companyId, p.siteId, now, now]
      );
      verPolicyIds.push(r.id);
    }

    const campDefs = [
      { num: 'VER-INT-PUN-2026-01', title: 'FY26 Chakan Assembly Lines & Press Audit', siteCode: 'PUN-MFG-01' as DemoSiteCode, polIdx: 0, status: 'COMPLETED', officer: verifierId, start: '2026-04-01', due: '2026-06-30', offset: 0 },
      { num: 'VER-INT-PUN-2026-02', title: 'Q3 Chakan Tooling, CMM & Solar Utilities Count', siteCode: 'PUN-MFG-01' as DemoSiteCode, polIdx: 1, status: 'ACTIVE', officer: verifierId, start: '2026-10-15', due: '2026-12-31', offset: 24 },
      { num: 'VER-INT-PUN-2026-03', title: 'Chakan Shopfloor IT & Warehouse Pre-Close Check', siteCode: 'PUN-MFG-01' as DemoSiteCode, polIdx: 0, status: 'RECONCILING', officer: verifierId, start: '2026-09-01', due: '2026-11-30', offset: 48 },
      { num: 'VER-INT-BLR-2026-01', title: 'FY26 Bengaluru ITC CAD Workstations & Laptops Audit', siteCode: 'BLR-ITC' as DemoSiteCode, polIdx: 2, status: 'ACTIVE', officer: itMgrId, start: '2026-10-20', due: '2026-12-31', offset: 0 },
      { num: 'VER-INT-BLR-2026-02', title: 'Q4 Bengaluru ITC Validation Lab & Server Room Check', siteCode: 'BLR-ITC' as DemoSiteCode, polIdx: 3, status: 'DRAFT', officer: itMgrId, start: '2026-12-05', due: '2027-01-20', offset: 24 },
      { num: 'VER-INT-PUN-2026-04', title: 'Q4 Chakan Stamping Press & Robotics Reconciliation', siteCode: 'PUN-MFG-01' as DemoSiteCode, polIdx: 0, status: 'ACTIVE', officer: verifierId, start: '2026-11-10', due: '2027-01-15', offset: 72 },
      { num: 'VER-INT-PUN-2026-05', title: 'Chakan Die & Fixture Tool Room Surprise Audit', siteCode: 'PUN-MFG-01' as DemoSiteCode, polIdx: 1, status: 'COMPLETED', officer: verifierId, start: '2026-05-01', due: '2026-06-15', offset: 96 },
      { num: 'VER-INT-PUN-2026-06', title: 'Chakan Warehouse MHE & EHS Fire System Audit', siteCode: 'PUN-MFG-01' as DemoSiteCode, polIdx: 0, status: 'ACTIVE', officer: verifierId, start: '2026-11-15', due: '2027-01-31', offset: 120 },
      { num: 'VER-INT-BLR-2026-03', title: 'Bengaluru ITC Network MDF & Firewall Physical Audit', siteCode: 'BLR-ITC' as DemoSiteCode, polIdx: 3, status: 'RECONCILING', officer: itMgrId, start: '2026-10-01', due: '2026-12-20', offset: 48 },
      { num: 'VER-INT-BLR-2026-04', title: 'Bengaluru ITC EV Fleet & Prototype Rig Inspection', siteCode: 'BLR-ITC' as DemoSiteCode, polIdx: 2, status: 'COMPLETED', officer: itMgrId, start: '2026-07-01', due: '2026-08-31', offset: 72 },
    ];
    let discCounter = 1;
    const discTypes = ['LOCATION_MISMATCH', 'CUSTODIAN_MISMATCH', 'CONDITION_MISMATCH', 'ASSET_NOT_FOUND', 'DAMAGED'] as const;
    for (const c of campDefs) {
      const pool = (c.siteCode === 'PUN-MFG-01' ? punAssets : blrAssets).filter((a) => a.status !== 'DISPOSED');
      const slice = pool.slice(c.offset, c.offset + 24);
      let verifiedCnt = 0;
      let discCnt = 0;

      const campRes = await upsertByLookup(
        tx,
        'SELECT id FROM verification_campaigns WHERE campaign_number = ?',
        [c.num],
        `INSERT INTO verification_campaigns (
          campaign_number, title, description, company_id, site_id, policy_id, status,
          start_date, due_date, assigned_officer_id, total_assets, verified_count, discrepancies_count,
          closed_at, closed_by_user_id, created_at, created_by_user_id, updated_at
        ) VALUES (?, ?, 'Synthetic Inteva India physical verification campaign', ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)`,
        [
          c.num, c.title, companyId, siteIdsByCode.get(c.siteCode)!, verPolicyIds[c.polIdx], c.status,
          c.start, c.due, c.officer, slice.length,
          c.status === 'COMPLETED' ? '2026-06-28T17:00:00Z' : null,
          c.status === 'COMPLETED' ? c.officer : null,
          now, actorUserId, now,
        ]
      );

      if (campRes.created) {
        for (let j = 0; j < slice.length; j++) {
          const a = slice[j];
          let vStatus: 'PENDING' | 'VERIFIED' | 'DISCREPANCY' | 'NOT_FOUND' = 'PENDING';
          if (c.status === 'COMPLETED') {
            vStatus = j < 21 ? 'VERIFIED' : j < 23 ? 'DISCREPANCY' : 'NOT_FOUND';
          } else if (c.status === 'ACTIVE' || c.status === 'RECONCILING') {
            vStatus = j < 14 ? 'VERIFIED' : j < 17 ? 'DISCREPANCY' : j === 17 ? 'NOT_FOUND' : 'PENDING';
          }
          if (vStatus === 'VERIFIED') verifiedCnt++;
          if (vStatus === 'DISCREPANCY' || vStatus === 'NOT_FOUND') discCnt++;

          await tx.execute(
            `INSERT INTO verification_campaign_assets (
              campaign_id, asset_id, status, verified_at, verified_by_user_id,
              self_verification_status, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              campRes.id, a.id, vStatus,
              vStatus !== 'PENDING' ? '2026-11-22T14:00:00Z' : null,
              vStatus !== 'PENDING' ? c.officer : null,
              vStatus === 'VERIFIED' ? 'CONFIRMED' : vStatus === 'DISCREPANCY' ? 'DISCREPANCY_REPORTED' : 'PENDING',
              `Campaign scan status: ${vStatus}`,
            ]
          );

          if (vStatus !== 'PENDING') {
            await tx.execute(
              `INSERT INTO physical_verifications (
                asset_id, campaign_id, verification_type, verifier_user_id, verified_at,
                location_id, location_verified, custodian_verified, condition_verified, is_damaged,
                outcome, remarks, created_at
              ) VALUES (?, ?, ?, ?, '2026-11-22T14:00:00Z', ?, ?, ?, 'GOOD', 0, ?, 'Field verification recorded', ?)`,
              [
                a.id, campRes.id, j % 2 === 0 ? 'QR_SCAN' : 'PHYSICAL_INSPECTION', c.officer,
                a.siteId, vStatus === 'VERIFIED' ? 1 : 0, vStatus === 'VERIFIED' ? 1 : 0,
                vStatus === 'VERIFIED' ? 'MATCHED' : 'DISCREPANCY', now,
              ]
            );
          }

          if ((vStatus === 'DISCREPANCY' || vStatus === 'NOT_FOUND') && discCounter <= 14) {
            const dType = vStatus === 'NOT_FOUND' ? 'ASSET_NOT_FOUND' : discTypes[discCounter % 4];
            const dStatus = c.status === 'COMPLETED' ? 'RESOLVED' : discCounter % 3 === 0 ? 'INVESTIGATING' : 'OPEN';
            await tx.execute(
              `INSERT INTO verification_discrepancies (
                asset_id, campaign_id, discrepancy_number, discrepancy_type, severity, description,
                expected_value, found_value, status, assigned_to_user_id,
                resolution_type, resolution_notes, resolved_at, resolved_by_user_id, created_at, created_by_user_id
              ) VALUES (?, ?, ?, ?, ?, ?, 'Registered Bay / Custodian', 'Alternate Bay / Pending Confirmation', ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                a.id, campRes.id, `DISC-INT-2026-${pad(discCounter, 4)}`, dType,
                vStatus === 'NOT_FOUND' ? 'CRITICAL' : 'MAJOR',
                `${dType.replace(/_/g, ' ')} flagged during ${c.num}`,
                dStatus, c.officer,
                dStatus === 'RESOLVED' ? 'RECONCILED_RECORD_UPDATED' : null,
                dStatus === 'RESOLVED' ? 'Verified on shopfloor/ITC and register updated' : null,
                dStatus === 'RESOLVED' ? '2026-06-25T15:00:00Z' : null,
                dStatus === 'RESOLVED' ? c.officer : null,
                now, c.officer,
              ]
            );
            discCounter++;
          }
        }
        await tx.execute(
          'UPDATE verification_campaigns SET total_assets = ?, verified_count = ?, discrepancies_count = ? WHERE id = ?',
          [slice.length, verifiedCnt, discCnt, campRes.id]
        );
      }
    }

    // 23. Procurement Requests (12) + Budget Targets (8) + Budget Forecast Items (24)
    const prDefs = [
      { num: 'PR-INT-2026-0001', dom: 'EAM', itype: 'EAM_ASSET', title: 'Chakan Window Regulator Line C Robotic Riveter', cat: 'CAT-CNC', vIdx: 0, stk: punStockroomIds[0], qty: 2, uCost: 3450000, status: 'APPROVED', po: 'PO-PR-INT-0001' },
      { num: 'PR-INT-2026-0002', dom: 'EAM', itype: 'SPARE_PART', title: 'Hydraulic Press Servo Valve & Die Spare Batch', cat: 'CAT-CNC', vIdx: 1, stk: punStockroomIds[0], qty: 8, uCost: 145000, status: 'ORDERED', po: 'PO-PR-INT-0002' },
      { num: 'PR-INT-2026-0003', dom: 'EAM', itype: 'EAM_ASSET', title: 'Motor EOL Acoustic & Torque Verification Bench', cat: 'CAT-CNC', vIdx: 9, stk: punStockroomIds[1], qty: 1, uCost: 2950000, status: 'RECEIVED', po: 'PO-PR-INT-0003' },
      { num: 'PR-INT-2026-0004', dom: 'EAM', itype: 'EAM_ASSET', title: 'Chakan Rooftop Solar Phase-2 Inverter Expansion', cat: 'CAT-POWER', vIdx: 4, stk: punStockroomIds[4], qty: 2, uCost: 1250000, status: 'SUBMITTED', po: null },
      { num: 'PR-INT-2026-0005', dom: 'EAM', itype: 'EAM_ASSET', title: 'Pune Expansion (PUN-MFG-02) Pre-Engineering Site Survey Kit', cat: 'CAT-OFFICE', vIdx: 5, stk: punStockroomIds[1], qty: 2, uCost: 480000, status: 'DRAFT', po: null },
      { num: 'PR-INT-2026-0006', dom: 'EAM', itype: 'SPARE_PART', title: 'Forklift Traction Battery Replacement Pack', cat: 'CAT-FORKLIFT', vIdx: 6, stk: punStockroomIds[2], qty: 3, uCost: 320000, status: 'REJECTED', po: null },
      { num: 'PR-INT-2026-0007', dom: 'ITAM', itype: 'HARDWARE', title: 'Bengaluru ITC CAD/CAE Dual-GPU Workstation Refresh', cat: 'CAT-DESKTOP', vIdx: 0, stk: blrStockroomIds[0], qty: 10, uCost: 268000, status: 'APPROVED', po: 'PO-PR-INT-0007' },
      { num: 'PR-INT-2026-0008', dom: 'ITAM', itype: 'SOFTWARE', title: 'Altair HyperWorks Additional CAE Solver Packs', cat: 'CAT-SW', vIdx: 4, stk: blrStockroomIds[0], qty: 6, uCost: 142000, status: 'ORDERED', po: 'PO-PR-INT-0008' },
      { num: 'PR-INT-2026-0009', dom: 'ITAM', itype: 'HARDWARE', title: 'Engineering Laptop Refresh Batch Q4 (ITC & Chakan)', cat: 'CAT-LAPTOP', vIdx: 1, stk: blrStockroomIds[0], qty: 15, uCost: 126000, status: 'RECEIVED', po: 'PO-PR-INT-0009' },
      { num: 'PR-INT-2026-0010', dom: 'ITAM', itype: 'HARDWARE', title: 'HPC FEA Cluster Compute Node Expansion', cat: 'CAT-SERVER', vIdx: 2, stk: blrStockroomIds[0], qty: 2, uCost: 840000, status: 'SUBMITTED', po: null },
      { num: 'PR-INT-2026-0011', dom: 'ITAM', itype: 'SOFTWARE', title: 'Vector CANoe Embedded Motor Bus Test Licenses', cat: 'CAT-SW', vIdx: 4, stk: blrStockroomIds[1], qty: 4, uCost: 134000, status: 'DRAFT', po: null },
      { num: 'PR-INT-2026-0012', dom: 'ITAM', itype: 'HARDWARE', title: 'Chakan Shopfloor Rugged Barcode Terminals', cat: 'CAT-MOBILE', vIdx: 1, stk: punStockroomIds[3], qty: 8, uCost: 78000, status: 'APPROVED', po: 'PO-PR-INT-0012' },
      ...Array.from({ length: 38 }, (_, k) => {
        const isEamPr = k % 2 === 0;
        const statuses = ['SUBMITTED', 'APPROVED', 'ORDERED', 'RECEIVED', 'DRAFT'] as const;
        const st = statuses[k % statuses.length];
        const num = `PR-INT-2026-${pad(13 + k, 4)}`;
        return {
          num,
          dom: isEamPr ? ('EAM' as const) : ('ITAM' as const),
          itype: isEamPr ? 'SPARE_PART' : 'HARDWARE',
          title: isEamPr
            ? `Chakan Line ${k + 1} Precision Sensor & Servo Replacement Batch`
            : `Bengaluru ITC Engineering Workstation & Peripheral Refresh #${k + 1}`,
          cat: isEamPr ? 'CAT-CNC' : 'CAT-LAPTOP',
          vIdx: k,
          stk: isEamPr ? punStockroomIds[0] : blrStockroomIds[0],
          qty: 2 + (k % 5),
          uCost: isEamPr ? 95000 + k * 4200 : 122000 + k * 3500,
          status: st,
          po: st === 'APPROVED' || st === 'ORDERED' || st === 'RECEIVED' ? `PO-PR-INT-${pad(13 + k, 4)}` : null,
        };
      }),
    ];
    for (const pr of prDefs) {
      const vList = pr.dom === 'EAM' ? punVendorIds : blrVendorIds;
      const isApproved = pr.status === 'APPROVED' || pr.status === 'ORDERED' || pr.status === 'RECEIVED';
      await upsertByLookup(
        tx,
        'SELECT id FROM procurement_requests WHERE company_id = ? AND request_number = ?',
        [companyId, pr.num],
        `INSERT INTO procurement_requests (
          company_id, request_number, asset_domain, item_type, title, category_id, vendor_id,
          target_stockroom_id, requested_by_user_id, approved_by_user_id, quantity, estimated_unit_cost,
          total_cost, justification, status, po_number, needed_by_date, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Inteva India capacity & lifecycle roadmap', ?, ?, '2027-01-31', ?, ?)`,
        [
          companyId, pr.num, pr.dom, pr.itype, pr.title, catIds.get(pr.cat)!, vList[pr.vIdx % vList.length],
          pr.stk, pr.dom === 'EAM' ? assetMgrId : itMgrId, isApproved ? approverId : null,
          pr.qty, pr.uCost, pr.qty * pr.uCost, pr.status, pr.po, now, now,
        ]
      );
    }

    const existingTargets = Number(
      (await tx.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM budget_targets WHERE company_id = ?', [companyId]))?.c || 0
    );
    if (existingTargets === 0) {
      const targetDefs = [
        { fy: '2025-26', dom: 'EAM', siteId: punSiteId, capex: 32000000, opex: 7200000, note: 'Chakan Manufacturing Plant EAM FY25-26 envelope' },
        { fy: '2025-26', dom: 'ITAM', siteId: punSiteId, capex: 4800000, opex: 2400000, note: 'Chakan Manufacturing Plant OT/IT FY25-26 envelope' },
        { fy: '2025-26', dom: 'ITAM', siteId: blrSiteId, capex: 18500000, opex: 12800000, note: 'Bengaluru ITC Engineering IT & CAD/CAE FY25-26 envelope' },
        { fy: '2025-26', dom: 'EAM', siteId: blrSiteId, capex: 3800000, opex: 1600000, note: 'Bengaluru ITC Lab & Facility Utilities FY25-26 envelope' },
        { fy: '2026-27', dom: 'EAM', siteId: punSiteId, capex: 36000000, opex: 7900000, note: 'Chakan Manufacturing Plant EAM FY26-27 envelope' },
        { fy: '2026-27', dom: 'ITAM', siteId: punSiteId, capex: 5400000, opex: 2700000, note: 'Chakan Manufacturing Plant OT/IT FY26-27 envelope' },
        { fy: '2026-27', dom: 'ITAM', siteId: blrSiteId, capex: 22000000, opex: 14500000, note: 'Bengaluru ITC Engineering IT & CAE FY26-27 envelope' },
        { fy: '2026-27', dom: 'EAM', siteId: punExpSiteId, capex: 15000000, opex: 1200000, note: 'Planned Pune Manufacturing Expansion (PUN-MFG-02) preliminary CapEx reserve' },
      ];
      for (const bt of targetDefs) {
        await tx.execute(
          `INSERT INTO budget_targets (
            company_id, fiscal_year, asset_domain, site_id, capex_budget, opex_budget, notes, updated_by_user_id, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [companyId, bt.fy, bt.dom, bt.siteId, bt.capex, bt.opex, bt.note, actorUserId, now]
        );
      }

      const forecastStatuses = ['APPROVED', 'PROPOSED', 'DRAFT', 'DEFERRED'] as const;
      for (let i = 0; i < 24; i++) {
        const isExpansionReserve = i >= 22; // 2 planned FY26-27 PUN-MFG-02 expansion planning forecast items
        const isPun = i < 12;
        const fy = isExpansionReserve ? '2026-27' : i % 2 === 0 ? '2026-27' : '2025-26';
        const dom = isExpansionReserve ? 'EAM' : isPun ? (i % 4 === 0 ? 'ITAM' : 'EAM') : (i % 5 === 0 ? 'EAM' : 'ITAM');
        const expType = isExpansionReserve ? 'CAPEX' : i % 3 === 0 ? 'OPEX' : 'CAPEX';
        const qty = isExpansionReserve ? 1 : 1 + (i % 6);
        const unit = isExpansionReserve ? 4500000 : isPun ? 480000 + (i % 5) * 210000 : 195000 + (i % 5) * 125000;
        const plannedMonth = fy === '2026-27' ? `2026-${pad(4 + (i % 9), 2)}` : `2025-${pad(4 + (i % 9), 2)}`;
        const targetSite = isExpansionReserve ? punExpSiteId : isPun ? punSiteId : blrSiteId;
        const title = isExpansionReserve
          ? `PUN-MFG-02 Planned Expansion CapEx Reserve #${i - 21}`
          : `${isPun ? 'Chakan Plant' : 'Bengaluru ITC'} ${dom} ${expType} Plan #${pad(i + 1, 2)}`;

        await tx.execute(
          `INSERT INTO budget_forecast_items (
            company_id, fiscal_year, asset_domain, expense_type, category, title, description,
            department_id, site_id, vendor_id, billing_cycle, planned_month, unit_cost, quantity,
            amount, priority, approval_status, created_by_user_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'Synthetic Inteva India budget forecast line', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            companyId, fy, dom, expType, expType === 'CAPEX' ? 'HARDWARE_REFRESH' : 'AMC_SUBSCRIPTION',
            title,
            (isPun || isExpansionReserve ? punDeptIds : blrDeptIds)[i % 7],
            targetSite,
            (isPun || isExpansionReserve ? punVendorIds : blrVendorIds)[i % 8],
            expType === 'OPEX' ? 'ANNUAL' : 'ONE_TIME', plannedMonth, unit, qty, unit * qty,
            i % 4 === 0 ? 'CRITICAL' : i % 3 === 0 ? 'HIGH' : 'MEDIUM',
            isExpansionReserve ? 'PROPOSED' : forecastStatuses[i % forecastStatuses.length],
            actorUserId, now, now,
          ]
        );
      }
    }

    // 24. Synthetic Asset Documents (150 real deterministic files rendered from source-controlled templates with verified SHA-256)
    const docCategories: SyntheticDocCategory[] = [
      'INVOICE', 'WARRANTY_CERT', 'AMC_CONTRACT', 'CALIBRATION_CERT', 'DISPOSAL_CERT', 'INSPECTION_REPORT',
    ];
    for (let i = 0; i < 150; i++) {
      const a = createdAssets[(i * 11) % createdAssets.length];
      const storageKey = `inteva_demo_doc_${pad(i + 1, 4)}.txt`;
      const docCat = docCategories[i % docCategories.length];
      const origName = `${docCat}_${a.assetNumber}.txt`;
      const siteMeta = siteDefs.find((s) => s.code === a.siteCode)!;
      const buf = renderSyntheticDocumentTemplate({
        datasetId: DEMO_DATASET_ID,
        datasetVersion: DEMO_DATASET_VERSION,
        companyDisplayName: companySpec.name,
        companyLegalName: companySpec.legalName,
        siteName: siteMeta.name,
        siteCode: a.siteCode,
        assetNumber: a.assetNumber,
        assetName: a.name,
        assetDomain: a.domain,
        serialNumber: a.serialNumber,
        category: docCat,
        documentNumber: `DOC-INT-2026-${pad(i + 1, 4)}`,
        documentDate: '2026-04-01',
        expiryDate: '2027-03-31',
        generatedAt: now,
      });
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      const fullPath = path.resolve(targetDocsDir, storageKey);

      const existingDoc = await tx.queryOne<{ id: number }>(
        'SELECT id FROM asset_documents WHERE storage_key = ?',
        [storageKey]
      );
      if (!existingDoc) {
        pendingDocumentsToWrite.push({ fullPath, content: buf });
        await tx.execute(
          `INSERT INTO asset_documents (
            company_id, asset_id, document_category, original_filename, storage_key,
            content_type, file_size_bytes, sha256_hash, document_date, expiry_date,
            notes, uploaded_by_user_id, uploaded_at
          ) VALUES (?, ?, ?, ?, ?, 'text/plain', ?, ?, '2026-04-01', '2027-03-31', 'Synthetic Inteva India demonstration document', ?, ?)`,
          [companyId, a.id, docCat, origName, storageKey, buf.length, sha, actorUserId, now]
        );
      } else if (!fs.existsSync(fullPath)) {
        // Resumability safeguard: restore missing template file on disk if DB row exists
        pendingDocumentsToWrite.push({ fullPath, content: buf });
        await tx.execute(
          'UPDATE asset_documents SET file_size_bytes = ?, sha256_hash = ? WHERE id = ?',
          [buf.length, sha, existingDoc.id]
        );
      }
    }

    // 25. Financial Year Closes (1 APPROVED FY 2024-25 + 1 DRAFT FY 2025-26 on INT-STAT)
    const fy2425Close = await upsertByLookup(
      tx,
      "SELECT id FROM financial_year_closes WHERE company_id = ? AND financial_book_id = ? AND fiscal_year = '2024-25'",
      [companyId, statBookId],
      `INSERT INTO financial_year_closes (
        company_id, financial_book_id, period_start, period_end, fiscal_year, revision_number,
        status, prepared_by_user_id, submitted_at, approved_by_user_id, approved_at,
        notes, created_at, updated_at
      ) VALUES (?, ?, '2024-04-01', '2025-03-31', '2024-25', 1, 'APPROVED', ?, '2025-04-12T10:00:00Z', ?, '2025-04-15T14:30:00Z', 'Inteva India FY 2024-25 statutory close (Maker-Checker approved)', ?, ?)`,
      [companyId, statBookId, accountantMakerId, financeCheckerId, now, now]
    );

    if (fy2425Close.created) {
      await tx.execute(
        `INSERT INTO financial_close_events (close_id, event_number, event_type, from_status, to_status, actor_user_id, reason, occurred_at)
         VALUES (?, 1, 'CREATED', NULL, 'DRAFT', ?, 'Initial FY 2024-25 statutory close draft', '2025-04-10T09:00:00Z')`,
        [fy2425Close.id, accountantMakerId]
      );
      await tx.execute(
        `INSERT INTO financial_close_events (close_id, event_number, event_type, from_status, to_status, actor_user_id, reason, occurred_at)
         VALUES (?, 2, 'SUBMITTED', 'DRAFT', 'SUBMITTED', ?, 'Submitted for Finance Controller review', '2025-04-12T10:00:00Z')`,
        [fy2425Close.id, accountantMakerId]
      );
      await tx.execute(
        `INSERT INTO financial_close_events (close_id, event_number, event_type, from_status, to_status, actor_user_id, reason, occurred_at)
         VALUES (?, 3, 'APPROVED', 'SUBMITTED', 'APPROVED', ?, 'Maker-Checker reconciled and approved', '2025-04-15T14:30:00Z')`,
        [fy2425Close.id, financeCheckerId]
      );

      const batchId = await tx.executeInsert(
        `INSERT INTO posting_batches (
          company_id, financial_book_id, close_id, batch_number, revision_number, status,
          created_by_user_id, approved_by_user_id, created_at, approved_at
        ) VALUES (?, ?, ?, 'PB-INT-2024-25-R1', 1, 'RECORDED', ?, ?, '2025-04-15T14:30:00Z', '2025-04-15T14:30:00Z')`,
        [companyId, statBookId, fy2425Close.id, accountantMakerId, financeCheckerId]
      );

      const eligibleCloseAssets = createdAssets.filter((a) => a.capDate <= '2025-03-31');
      let lineNum = 1;
      for (const a of eligibleCloseAssets) {
        const resEnd = computeDepreciation(
          {
            assetId: a.id,
            capitalizationDate: a.capDate,
            capitalizationBasis: 'CAPITALIZED',
            depreciableCost: a.cost,
            residualValue: Number(formatCurrencyAmount(a.cost * 0.05, 2)),
            usefulLifeMonths: a.usefulLifeMonths,
            bookMethod: a.method,
            bookWdvRate: a.method === 'WDV' ? 0.2589 : null,
            depreciationStartConvention: 'NEXT_MONTH',
            depreciationRounding: 'PER_PERIOD',
            currencyCode: 'INR',
            minorUnit: 2,
          },
          '2025-03-31'
        );
        const fyRow = resEnd.fySchedule.find((f) => f.fiscalYear === '2024-25');
        const openingNbv = fyRow ? fyRow.openingNbv : a.cost;
        const periodDep = fyRow ? fyRow.charge : 0;
        const accumDep = resEnd.accumulatedDepreciation;
        const closingNbv = resEnd.netBookValue;
        const snapHash = crypto
          .createHash('sha256')
          .update(`${fy2425Close.id}|${a.id}|${a.profileId}|${periodDep}|${closingNbv}`)
          .digest('hex');

        await tx.execute(
          `INSERT INTO financial_close_snapshots (
            company_id, financial_book_id, close_id, period_start, period_end, asset_id, profile_id,
            method, engine_version, opening_cost, opening_nbv, period_depreciation, adjustment_amount,
            accumulated_depreciation, closing_nbv, currency_code, snapshot_hash, created_at
          ) VALUES (?, ?, ?, '2024-04-01', '2025-03-31', ?, ?, ?, ?, ?, ?, ?, '0.00', ?, ?, 'INR', ?, ?)`,
          [
            companyId, statBookId, fy2425Close.id, a.id, a.profileId, a.method, resEnd.engineVersion,
            formatCurrencyAmount(a.cost, 2), formatCurrencyAmount(openingNbv, 2), formatCurrencyAmount(periodDep, 2),
            formatCurrencyAmount(accumDep, 2), formatCurrencyAmount(closingNbv, 2), snapHash, now,
          ]
        );

        if (periodDep > 0 && lineNum <= 40) {
          await tx.execute(
            `INSERT INTO posting_batch_lines (
              company_id, financial_book_id, close_id, posting_batch_id, line_number, asset_id,
              account_code, account_name, description, debit_amount, credit_amount, currency_code
            ) VALUES (?, ?, ?, ?, ?, ?, '5100-DEP-EXP', 'Depreciation Expense', ?, ?, '0.00', 'INR')`,
            [companyId, statBookId, fy2425Close.id, Number(batchId), lineNum++, a.id, `FY24-25 Dep ${a.assetNumber}`, formatCurrencyAmount(periodDep, 2)]
          );
          await tx.execute(
            `INSERT INTO posting_batch_lines (
              company_id, financial_book_id, close_id, posting_batch_id, line_number, asset_id,
              account_code, account_name, description, debit_amount, credit_amount, currency_code
            ) VALUES (?, ?, ?, ?, ?, ?, '1590-ACC-DEP', 'Accumulated Depreciation', ?, '0.00', ?, 'INR')`,
            [companyId, statBookId, fy2425Close.id, Number(batchId), lineNum++, a.id, `FY24-25 Accum Dep ${a.assetNumber}`, formatCurrencyAmount(periodDep, 2)]
          );
        }
      }
    }

    const fy2526Close = await upsertByLookup(
      tx,
      "SELECT id FROM financial_year_closes WHERE company_id = ? AND financial_book_id = ? AND fiscal_year = '2025-26'",
      [companyId, statBookId],
      `INSERT INTO financial_year_closes (
        company_id, financial_book_id, period_start, period_end, fiscal_year, revision_number,
        status, prepared_by_user_id, notes, created_at, updated_at
      ) VALUES (?, ?, '2025-04-01', '2026-03-31', '2025-26', 1, 'DRAFT', ?, 'Inteva India FY 2025-26 draft close prepared by Accountant for Finance Checker sign-off', ?, ?)`,
      [companyId, statBookId, accountantMakerId, now, now]
    );

    if (fy2526Close.created) {
      await tx.execute(
        `INSERT INTO financial_close_events (close_id, event_number, event_type, from_status, to_status, actor_user_id, reason, occurred_at)
         VALUES (?, 1, 'CREATED', NULL, 'DRAFT', ?, 'Initiated FY 2025-26 statutory close workspace', ?)`,
        [fy2526Close.id, accountantMakerId, now]
      );
      for (let i = 0; i < 4; i++) {
        const a = createdAssets[i * 40];
        await tx.execute(
          `INSERT INTO financial_adjustments (
            company_id, financial_book_id, close_id, asset_id, profile_id, adjustment_type,
            signed_amount, currency_code, status, reason, created_by_user_id, created_at, reviewed_by_user_id, reviewed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'INR', ?, 'Synthetic audit true-up/impairment adjustment for close review', ?, ?, ?, ?)`,
          [
            companyId, statBookId, fy2526Close.id, a.id, a.profileId,
            i % 2 === 0 ? 'IMPAIRMENT' : 'TRUE_UP',
            i % 2 === 0 ? '14500.00' : '-4200.00',
            i < 2 ? 'APPROVED' : 'DRAFT',
            accountantMakerId, now, i < 2 ? financeCheckerId : null, i < 2 ? now : null,
          ]
        );
      }
    }

    // 26. Scheduled Reports (4) + Runs (4)
    const schedDefs = [
      { name: 'Inteva India Weekly Fixed Asset Register', cat: 'RAW_EXTRACT', key: 'asset_register', dom: 'ALL', freq: 'WEEKLY' },
      { name: 'Chakan Plant Monthly EAM Reliability Executive Pack', cat: 'EXECUTIVE_REPORT', key: 'eam_reliability', dom: 'EAM', freq: 'MONTHLY' },
      { name: 'Bengaluru ITC Weekly ITAM & CAD/CAE License Compliance', cat: 'AUDIT_EVIDENCE_PACK', key: 'itam_license_compliance', dom: 'ITAM', freq: 'WEEKLY' },
      { name: 'Inteva India Monthly Statutory Depreciation Sign-Off', cat: 'SIGN_OFF_PACK', key: 'depreciation_schedule', dom: 'ALL', freq: 'MONTHLY' },
    ];
    for (const sr of schedDefs) {
      const r = await upsertByLookup(
        tx,
        'SELECT id FROM scheduled_reports WHERE company_id = ? AND name = ?',
        [companyId, sr.name],
        `INSERT INTO scheduled_reports (
          company_id, name, report_category, report_key, output_format, asset_domain, frequency,
          time_of_day, recipients_json, filters_json, is_enabled, last_run_at, last_run_status,
          next_run_at, created_by_user_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'XLSX', ?, ?, '08:00', ?, '{}', 1, ?, 'COMPLETED', '2026-12-07T08:00:00Z', ?, ?, ?)`,
        [
          companyId, sr.name, sr.cat, sr.key, sr.dom, sr.freq,
          JSON.stringify(['finance-demo@inteva-demo.example.com']),
          now, actorUserId, now, now,
        ]
      );
      if (r.created) {
        await tx.execute(
          `INSERT INTO scheduled_report_runs (
            schedule_id, company_id, trigger_type, triggered_by_user_id, status, row_count,
            artifact_filename, sha256_hash, summary_text, recipients_count, duration_ms, created_at
          ) VALUES (?, ?, 'MANUAL', ?, 'COMPLETED', 120, ?, ?, 'Synthetic scheduled report execution verified', 1, 210, ?)`,
          [
            r.id, companyId, actorUserId, `${sr.key}_2026-12-01.xlsx`,
            crypto.createHash('sha256').update(`${sr.key}|${DEMO_DATASET_VERSION}`).digest('hex'), now,
          ]
        );
      }
    }

    // 27. Record demo generation audit trail entry with explicit dataset identifier and version
    await appendAuditLog(tx, {
      companyId,
      targetType: 'DEMO_ENVIRONMENT',
      targetId: 0,
      eventType: 'DEMO_DATA_SEEDED',
      actorUserId,
      occurredAt: now,
      reason: `Controlled synthetic demonstration dataset generated: ${DEMO_DATASET_ID}@${DEMO_DATASET_VERSION} (seed=${prngSeed}, Inteva Products India Automotive Private Limited — 1,000 assets, 200 employees, 20 demo accounts).`,
    });
  });

  // Clear in-memory RBAC authorization cache so demo role assignments apply immediately
  clearAuthorizationCache();

  // Write synthetic document files to disk after transaction commits cleanly
  for (const doc of pendingDocumentsToWrite) {
    fs.writeFileSync(doc.fullPath, doc.content);
  }

  // Trigger governance alert evaluation so Governance Alerts dashboard is immediately populated
  try {
    const { ensureAlertsEvaluatedForDate } = await import('../services/alertEngine.ts');
    await ensureAlertsEvaluatedForDate(companyId, DEMO_REPORTING_DATE);
  } catch {
    // Non-fatal in isolated tests where active provider registry differs from passed db
  }

  // Mark organizationProvisioned=true in installation-state.json if running against active workspace state
  try {
    const { getActiveInstallationStatePath } = await import('../database/startupBootstrap.ts');
    const { readInstallationState, writeInstallationStateAtomic } = await import('../provisioning/installationLifecycle.ts');
    const statePath = getActiveInstallationStatePath();
    if (statePath && fs.existsSync(statePath)) {
      const rec = readInstallationState(statePath);
      if (rec && !rec.organizationProvisioned) {
        writeInstallationStateAtomic(
          {
            ...rec,
            organizationProvisioned: true,
            lastStateTransitionAt: now,
          },
          statePath
        );
      }
    }
  } catch {
    // Best-effort only
  }

  // Collect exact table counts after generation
  const countTables = [
    'companies', 'sites', 'departments', 'stockrooms', 'asset_categories', 'asset_classes',
    'employees', 'vendors', 'users', 'rbac_roles', 'rbac_user_role_assignments',
    'financial_books', 'income_tax_blocks', 'tax_block_mappings',
    'asset_catalog_items', 'assets', 'asset_financial_profiles', 'itam_hardware_profiles',
    'eam_asset_profiles', 'itam_software_licenses', 'itam_software_allocations', 'itam_incidents',
    'itam_lifecycle_workflows', 'eam_work_orders', 'eam_spare_parts', 'eam_work_order_parts',
    'eam_meter_readings', 'eam_rma_recalls', 'contracts', 'contract_renewals', 'asset_amc_renewals',
    'verification_policies', 'verification_campaigns', 'verification_campaign_assets',
    'physical_verifications', 'verification_discrepancies', 'asset_disposals',
    'employee_buyback_applications', 'buyback_policies', 'asset_custody_events',
    'asset_movement_history', 'transfer_notification_logs', 'asset_documents',
    'procurement_requests', 'budget_targets', 'budget_forecast_items',
    'financial_year_closes', 'financial_close_snapshots', 'financial_close_events',
    'financial_adjustments', 'posting_batches', 'posting_batch_lines',
    'scheduled_reports', 'scheduled_report_runs', 'alert_records', 'audit_logs',
  ];
  const counts: Record<string, number> = {};
  for (const tbl of countTables) {
    try {
      const row = await db.queryOne<{ c: number }>(`SELECT COUNT(*) as c FROM ${tbl}`);
      counts[tbl] = Number(row?.c || 0);
    } catch {
      counts[tbl] = 0;
    }
  }

  // Write local-only credential handoff (0o600, gitignored) if any demo credentials were generated/rotated
  if (generatedCredentialsForHandoff.length > 0) {
    let existingCreds: any = { accounts: [] };
    if (fs.existsSync(targetCredentialsPath)) {
      try {
        existingCreds = JSON.parse(fs.readFileSync(targetCredentialsPath, 'utf8'));
      } catch {
        existingCreds = { accounts: [] };
      }
    }
    const mergedByUser = new Map<string, any>();
    for (const acc of Array.isArray(existingCreds.accounts) ? existingCreds.accounts : []) {
      mergedByUser.set(acc.username, acc);
    }
    for (const acc of generatedCredentialsForHandoff) {
      mergedByUser.set(acc.username, acc);
    }
    writeRestrictedJsonFile(targetCredentialsPath, {
      notice:
        'HOST-LOCAL SYNTHETIC DEMO CREDENTIALS ONLY. Excluded from git, audit reports, and backup archives. Never use in production.',
      datasetId: DEMO_DATASET_ID,
      datasetVersion: DEMO_DATASET_VERSION,
      updatedAt: now,
      preservedAdminNote:
        'Existing Administrator credentials were NOT modified and are NOT stored in this file.',
      accounts: Array.from(mergedByUser.values()),
    });
  }

  const sitesSummary = siteDefs.map((s) => ({
    id: siteIdsByCode.get(s.code)!,
    code: s.code,
    name: s.name,
    siteType: s.siteType,
    assetCount: siteDistribution[s.code].totalAssets,
    employeeCount: siteDistribution[s.code].employees,
  }));

  const companiesSummary = [
    {
      id: companyId,
      code: companySpec.code,
      name: companySpec.name,
      legalName: companySpec.legalName,
      cin: companySpec.cin,
    },
  ];

  const schemaNotes = [
    `Dataset ${DEMO_DATASET_ID}@${DEMO_DATASET_VERSION} (PRNG seed ${prngSeed}, reporting date ${DEMO_REPORTING_DATE}).`,
    'Single legal entity: Inteva Products India Automotive Private Limited (Inteva India, INTEVA-IN, CIN U34300KA1985PTC007212) with 3 sites: BLR-ITC, PUN-MFG-01, and PUN-MFG-02 (Planned Expansion — zero operational assets).',
    'Exact 1,000-asset site distribution: Pune Manufacturing (350 General + 75 IT + 175 EAM = 600; 110 employees) and Bengaluru ITC (200 General + 175 IT + 25 Facility/Lab EAM = 400; 90 employees).',
    'Twenty (20) RBAC-scoped demonstration accounts covering Company, Site, Finance, ITAM, EAM, Procurement, Verification, Auditor, Approver, Custodian, and Viewer workflows.',
    'Three INR financial books: INT-STAT (Statutory primary), INT-MGMT (Management/IFRS), and INT-TAX (Income Tax Act).',
    'All employee names, vendors, pricing, serial numbers, contracts, transactions, and attachments are synthetic demonstration fixtures.',
  ];

  const manifestPayload = {
    application: 'AssetPlus Enterprise Edition',
    datasetId: DEMO_DATASET_ID,
    datasetVersion: DEMO_DATASET_VERSION,
    generatorVersion: DEMO_DATASET_VERSION,
    prngSeed,
    reportingDate: DEMO_REPORTING_DATE,
    generatedAt: now,
    dialect: db.dialect,
    companies: companiesSummary,
    sites: sitesSummary,
    siteDistribution,
    preservedAdminUsernames,
    counts,
    demoUsers: demoUsersSummary.map(({ ...u }) => u),
    schemaNotes,
  };
  writeRestrictedJsonFile(targetManifestPath, manifestPayload);

  return {
    success: true,
    datasetId: DEMO_DATASET_ID,
    datasetVersion: DEMO_DATASET_VERSION,
    prngSeed,
    reportingDate: DEMO_REPORTING_DATE,
    generatedAt: now,
    manifestPath: targetManifestPath,
    credentialsHandoffPath: targetCredentialsPath,
    companies: companiesSummary,
    sites: sitesSummary,
    counts,
    siteDistribution,
    demoUsersSummary,
    preservedAdminUsernames,
    notes: schemaNotes,
  };
}
