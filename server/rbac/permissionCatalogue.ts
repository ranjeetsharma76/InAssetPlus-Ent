/**
 * AssetPlus Enterprise RBAC — Granular Permission Catalogue (Wave 2A)
 *
 * Every permission code is derived directly from actual application modules,
 * API endpoints, and business operations. Distinguishes read, create, update,
 * delete, approve, reject, execute, cancel, close, import, export, and
 * administrative actions. Sensitive/approval actions are explicitly marked.
 */

import { PermissionDefinition, RbacScopeRequirement, RbacSensitivity } from './types.ts';

function p(
  code: string,
  module: string,
  resource: string,
  action: string,
  name: string,
  description: string,
  sensitivity: RbacSensitivity = 'STANDARD',
  scopeRequirement: RbacScopeRequirement = 'COMPANY',
  requiresMakerChecker = false
): PermissionDefinition {
  return {
    code,
    module,
    resource,
    action,
    name,
    description,
    sensitivity,
    scopeRequirement,
    requiresMakerChecker,
  };
}

export const PERMISSION_CATALOGUE: PermissionDefinition[] = [
  // =========================================================================
  // 1. PLATFORM ADMINISTRATION & SECURITY
  // =========================================================================
  p('platform.settings.read', 'Platform Administration', 'settings', 'read', 'View Platform Security Settings', 'Read security policy settings, password rules, and lockout configuration', 'ELEVATED', 'GLOBAL'),
  p('platform.settings.update', 'Platform Administration', 'settings', 'update', 'Modify Platform Security Settings', 'Update password policy, session timeouts, and lockout rules', 'CRITICAL', 'GLOBAL'),
  p('platform.metrics.read', 'Platform Administration', 'metrics', 'read', 'View Security Metrics', 'Read security posture KPIs and lockout statistics', 'ELEVATED', 'GLOBAL'),
  p('platform.maintenance.execute', 'Platform Administration', 'maintenance', 'execute', 'Toggle Maintenance Mode', 'Enable or disable emergency maintenance lockout mode', 'CRITICAL', 'GLOBAL'),
  p('platform.sessions.read', 'Platform Administration', 'sessions', 'read', 'View Active Sessions', 'Inspect active user sessions across the platform', 'ELEVATED', 'GLOBAL'),
  p('platform.sessions.revoke', 'Platform Administration', 'sessions', 'revoke', 'Revoke User Sessions', 'Force-terminate active user sessions', 'CRITICAL', 'GLOBAL'),
  p('platform.db_migration.read', 'Platform Administration', 'db_migration', 'read', 'View Database Migration Centre', 'Inspect active provider, migration pathways, DDL preview, job status, and history', 'ELEVATED', 'GLOBAL'),
  p('platform.db_migration.configure', 'Platform Administration', 'db_migration', 'configure', 'Configure Database Migration Targets', 'Configure source/destination databases, save encrypted Vault profiles, test connectivity, and create migration jobs', 'CRITICAL', 'GLOBAL'),
  p('platform.db_migration.assess', 'Platform Administration', 'db_migration', 'assess', 'Run Migration Assessments & Rehearsals', 'Run pre-migration compatibility assessments and non-destructive dry-run rehearsals', 'ELEVATED', 'GLOBAL'),
  p('platform.db_migration.execute', 'Platform Administration', 'db_migration', 'execute', 'Execute Database Migration Transfers', 'Create recovery checkpoints and execute or resume controlled database migration jobs', 'CRITICAL', 'GLOBAL'),
  p('platform.db_migration.reconcile', 'Platform Administration', 'db_migration', 'reconcile', 'Run & View Migration Reconciliation', 'Execute deterministic reconciliation checks, inspect financial/table integrity, and download sanitized migration reports', 'ELEVATED', 'GLOBAL'),
  p('platform.db_migration.cancel', 'Platform Administration', 'db_migration', 'cancel', 'Cancel or Pause Migration Jobs', 'Safely pause or cancel active database migration jobs at checkpoint boundaries', 'ELEVATED', 'GLOBAL'),
  p('platform.db_migration.cutover', 'Platform Administration', 'db_migration', 'approve', 'Approve Database Cutover, Rollback & Recovery', 'Approve and execute controlled provider cutover, post-failure rollback, and interrupted migration recovery', 'CRITICAL', 'GLOBAL', true),
  p('platform.secrets.read', 'Platform Administration', 'secrets', 'read', 'View Secret Vault Metadata', 'Inspect secret vault status, key versions, metadata entries, and audit trail', 'ELEVATED', 'GLOBAL'),
  p('platform.secrets.manage', 'Platform Administration', 'secrets', 'manage', 'Manage Secret Vault Entries', 'Create, update, and delete encrypted secret entries and run self-tests', 'CRITICAL', 'GLOBAL'),
  p('platform.secrets.rotate', 'Platform Administration', 'secrets', 'rotate', 'Rotate & Restore Vault Keys', 'Rotate DEK/RMK keys, export/restore Protected Key Backups, and migrate legacy keys', 'CRITICAL', 'GLOBAL'),
  p('platform.demo.manage', 'Platform Administration', 'demo', 'manage', 'Manage Demonstration Seed Utility', 'Inspect and trigger optional demonstration seeding utility', 'CRITICAL', 'GLOBAL'),

  // =========================================================================
  // 2. USER MANAGEMENT & IDENTITY
  // =========================================================================
  p('users.read', 'User Management', 'users', 'read', 'View User Directory', 'View user accounts, status, and scope assignments within permitted scope', 'STANDARD', 'SITE'),
  p('users.create', 'User Management', 'users', 'create', 'Create User Accounts', 'Provision new application user accounts within permitted scope', 'ELEVATED', 'COMPANY'),
  p('users.update', 'User Management', 'users', 'update', 'Update User Accounts', 'Modify user display details, email, employee link, and directory attributes', 'ELEVATED', 'COMPANY'),
  p('users.deactivate', 'User Management', 'users', 'deactivate', 'Activate / Deactivate Users', 'Enable or disable user accounts within permitted scope', 'ELEVATED', 'COMPANY'),
  p('users.unlock', 'User Management', 'users', 'unlock', 'Unlock Locked Accounts', 'Clear failed login lockouts on user accounts within permitted scope', 'ELEVATED', 'SITE'),
  p('users.password.reset', 'User Management', 'users', 'reset_password', 'Reset User Passwords', 'Reset local passwords for managed users within permitted scope', 'CRITICAL', 'COMPANY'),

  // =========================================================================
  // 3. ROLE & ACCESS GOVERNANCE
  // =========================================================================
  p('roles.read', 'Role & Access Governance', 'roles', 'read', 'View Roles & Permission Catalogue', 'Inspect enterprise role templates, custom roles, and permission matrix', 'STANDARD', 'SITE'),
  p('roles.create', 'Role & Access Governance', 'roles', 'create', 'Create & Clone Custom Roles', 'Create new configurable roles or clone permitted role templates', 'CRITICAL', 'COMPANY'),
  p('roles.update', 'Role & Access Governance', 'roles', 'update', 'Edit Custom Role Permissions', 'Modify configurable role metadata, status, and permission assignments', 'CRITICAL', 'COMPANY'),
  p('roles.delete', 'Role & Access Governance', 'roles', 'delete', 'Deactivate / Delete Custom Roles', 'Deactivate or remove unused custom roles', 'CRITICAL', 'GLOBAL'),
  p('roles.assign', 'Role & Access Governance', 'assignments', 'assign', 'Assign User Roles', 'Grant company-scoped, site-scoped, or global role assignments per delegation rules', 'CRITICAL', 'SITE'),
  p('roles.revoke', 'Role & Access Governance', 'assignments', 'revoke', 'Revoke User Roles', 'Revoke existing user role assignments within delegated scope', 'CRITICAL', 'SITE'),
  p('roles.review', 'Role & Access Governance', 'review', 'read', 'Perform Access Reviews', 'View user-wise, role-wise, company-wise, site-wise, and privileged access reviews', 'ELEVATED', 'SITE'),

  // =========================================================================
  // 4. AUDIT LOGS & COMPLIANCE
  // =========================================================================
  p('audit.logs.read', 'Audit Logs', 'audit_logs', 'read', 'View Audit Logs', 'Inspect system, security, and RBAC audit trails within permitted scope', 'ELEVATED', 'COMPANY'),
  p('audit.logs.export', 'Audit Logs', 'audit_logs', 'export', 'Export Audit Logs', 'Export CSV audit logs for compliance examination', 'ELEVATED', 'COMPANY'),
  p('audit.ledger.verify', 'Audit Logs', 'audit_ledger', 'execute', 'Verify Tamper-Evident Ledger', 'Run cryptographic Merkle/hash-chain verification on the audit ledger', 'ELEVATED', 'COMPANY'),

  // =========================================================================
  // 5. BACKUP & DISASTER RECOVERY
  // =========================================================================
  p('backups.read', 'Backup Administration', 'backups', 'read', 'View Backups & Recovery Status', 'List backups, schedules, attachment consistency, and recovery state', 'ELEVATED', 'GLOBAL'),
  p('backups.create', 'Backup Administration', 'backups', 'create', 'Generate Backups', 'Create consistent database or full archive backups', 'CRITICAL', 'GLOBAL'),
  p('backups.verify', 'Backup Administration', 'backups', 'execute', 'Verify Backup Archives', 'Run deep SHA-256, manifest, integrity, and FK verification on backup archives', 'ELEVATED', 'GLOBAL'),
  p('backups.export', 'Backup Administration', 'backups', 'export', 'Download External Backup Exports', 'Export verified backup archives for off-host custody', 'CRITICAL', 'GLOBAL'),
  p('backups.delete', 'Backup Administration', 'backups', 'delete', 'Delete Backup Archives', 'Delete historical backup records and archives', 'CRITICAL', 'GLOBAL'),
  p('backups.schedules.manage', 'Backup Administration', 'backup_schedules', 'update', 'Manage Backup Schedules', 'Configure and manually trigger backup schedules', 'CRITICAL', 'GLOBAL'),
  p('backups.restore.execute', 'Backup Administration', 'restore', 'execute', 'Execute Point-in-Time Restore', 'Execute staged database/full archive restoration', 'CRITICAL', 'GLOBAL'),
  p('backups.recovery.reconcile', 'Backup Administration', 'recovery', 'execute', 'Reconcile Interrupted Restore', 'Execute ROLLBACK or COMPLETE_FORWARD recovery after interrupted restore', 'CRITICAL', 'GLOBAL'),

  // =========================================================================
  // 6. MASTER DATA
  // =========================================================================
  p('master.companies.read', 'Master Data', 'companies', 'read', 'View Legal Entities', 'View authorized legal entities / companies', 'STANDARD', 'ANY'),
  p('master.companies.create', 'Master Data', 'companies', 'create', 'Create Legal Entities', 'Register new legal entities and default financial books', 'CRITICAL', 'GLOBAL'),
  p('master.companies.update', 'Master Data', 'companies', 'update', 'Update Legal Entities', 'Modify company metadata, fiscal config, and branding', 'ELEVATED', 'COMPANY'),
  p('master.companies.delete', 'Master Data', 'companies', 'delete', 'Deactivate / Restore Legal Entities', 'Archive or restore legal entities', 'CRITICAL', 'GLOBAL'),
  p('master.companies.import', 'Master Data', 'companies', 'import', 'Import Legal Entities', 'Bulk import companies via CSV', 'CRITICAL', 'GLOBAL'),
  p('master.companies.export', 'Master Data', 'companies', 'export', 'Export Legal Entities', 'Export companies register to CSV/XLSX', 'STANDARD', 'COMPANY'),
  p('master.sites.read', 'Master Data', 'sites', 'read', 'View Sites & Locations', 'View physical sites/branches within authorized scope', 'STANDARD', 'SITE'),
  p('master.sites.create', 'Master Data', 'sites', 'create', 'Create Sites', 'Create new sites within an authorized company', 'ELEVATED', 'COMPANY'),
  p('master.sites.update', 'Master Data', 'sites', 'update', 'Update Sites', 'Edit site details within authorized scope', 'ELEVATED', 'SITE'),
  p('master.sites.delete', 'Master Data', 'sites', 'delete', 'Deactivate / Restore Sites', 'Deactivate or restore site records', 'ELEVATED', 'COMPANY'),
  p('master.sites.import', 'Master Data', 'sites', 'import', 'Import Sites', 'Bulk import sites via CSV', 'ELEVATED', 'COMPANY'),
  p('master.sites.export', 'Master Data', 'sites', 'export', 'Export Sites', 'Export sites to CSV/XLSX', 'STANDARD', 'SITE'),
  p('master.employees.read', 'Master Data', 'employees', 'read', 'View Employees Directory', 'View employee master records within authorized scope', 'STANDARD', 'SITE'),
  p('master.employees.create', 'Master Data', 'employees', 'create', 'Create Employees', 'Add employee master records', 'STANDARD', 'COMPANY'),
  p('master.employees.update', 'Master Data', 'employees', 'update', 'Update Employees', 'Edit employee details and site/department assignments', 'STANDARD', 'COMPANY'),
  p('master.employees.delete', 'Master Data', 'employees', 'delete', 'Deactivate / Restore Employees', 'Archive or restore employee records', 'ELEVATED', 'COMPANY'),
  p('master.employees.import', 'Master Data', 'employees', 'import', 'Import Employees', 'Bulk import employees via CSV', 'ELEVATED', 'COMPANY'),
  p('master.employees.export', 'Master Data', 'employees', 'export', 'Export Employees', 'Export employee directory to CSV/XLSX', 'STANDARD', 'COMPANY'),
  p('master.categories.read', 'Master Data', 'categories', 'read', 'View Asset Categories', 'View asset categories and tax classifications', 'STANDARD', 'ANY'),
  p('master.categories.manage', 'Master Data', 'categories', 'manage', 'Manage Asset Categories', 'Create, edit, import, export, archive, or restore asset categories', 'ELEVATED', 'COMPANY'),
  p('master.vendors.read', 'Master Data', 'vendors', 'read', 'View Vendors', 'View approved vendors and suppliers', 'STANDARD', 'ANY'),
  p('master.vendors.manage', 'Master Data', 'vendors', 'manage', 'Manage Vendors', 'Create, edit, import, export, archive, or restore vendor records', 'ELEVATED', 'COMPANY'),
  p('master.reference.read', 'Master Data', 'reference', 'read', 'View Reference Master Data', 'View departments, asset classes, currencies, mappings, and custom fields', 'STANDARD', 'ANY'),

  // =========================================================================
  // 7. FIXED ASSET MANAGEMENT & CATALOG
  // =========================================================================
  p('assets.read', 'Fixed Asset Management', 'assets', 'read', 'View Fixed Assets', 'View asset register, asset detail, custody history, AMC renewals, and QR cards', 'STANDARD', 'SITE'),
  p('assets.create', 'Fixed Asset Management', 'assets', 'create', 'Register Assets', 'Create individual fixed assets in the register', 'STANDARD', 'SITE'),
  p('assets.update', 'Fixed Asset Management', 'assets', 'update', 'Update Assets', 'Modify asset specifications, location, status, and metadata', 'STANDARD', 'SITE'),
  p('assets.import', 'Fixed Asset Management', 'assets', 'import', 'Bulk Import Assets', 'Preview and execute bulk CSV/XLSX asset imports', 'ELEVATED', 'COMPANY'),
  p('assets.export', 'Fixed Asset Management', 'assets', 'export', 'Export Asset Register', 'Export asset register to CSV/XLSX and download import templates', 'STANDARD', 'SITE'),
  p('assets.custody.manage', 'Fixed Asset Management', 'custody', 'execute', 'Manage Asset Custody', 'Issue, reassign, or return asset custody for employees', 'STANDARD', 'SITE'),
  p('assets.transfer.create', 'Fixed Asset Management', 'transfer', 'create', 'Initiate Asset Movement / Transfer', 'Record or initiate asset transfers between sites/departments', 'STANDARD', 'SITE'),
  p('assets.transfer.approve', 'Fixed Asset Management', 'transfer', 'approve', 'Approve Inter-Site Asset Transfers', 'Approve controlled asset transfer movements', 'ELEVATED', 'COMPANY', true),
  p('assets.maintenance.create', 'Fixed Asset Management', 'maintenance', 'create', 'Log Asset Servicing / Maintenance', 'Record workshop servicing and repair logs on assets', 'STANDARD', 'SITE'),
  p('assets.amc.manage', 'Fixed Asset Management', 'amc', 'manage', 'Manage Asset AMC Renewals', 'Create and update AMC/warranty renewal entries on assets', 'STANDARD', 'SITE'),
  p('assets.self.read', 'Fixed Asset Management', 'self_assets', 'read', 'View Own Assigned Assets', 'View only assets currently assigned to the user’s linked employee record', 'STANDARD', 'SELF'),
  p('catalog.read', 'Asset Catalog', 'catalog', 'read', 'View Asset Catalog', 'Browse approved hardware and equipment catalog models', 'STANDARD', 'ANY'),
  p('catalog.create', 'Asset Catalog', 'catalog', 'create', 'Create Catalog Models', 'Add new standardized catalog models', 'STANDARD', 'COMPANY'),
  p('catalog.update', 'Asset Catalog', 'catalog', 'update', 'Update Catalog Models', 'Edit existing catalog models and benchmark costs', 'STANDARD', 'COMPANY'),
  p('catalog.delete', 'Asset Catalog', 'catalog', 'delete', 'Delete Catalog Models', 'Deactivate or remove catalog items', 'ELEVATED', 'COMPANY'),
  p('catalog.export', 'Asset Catalog', 'catalog', 'export', 'Export Asset Catalog', 'Export catalog models to CSV/XLSX', 'STANDARD', 'COMPANY'),

  // =========================================================================
  // 8. FINANCIAL MANAGEMENT (MULTI-BOOK, DEPRECIATION, CLOSE, ADJUSTMENTS)
  // =========================================================================
  p('financial.books.read', 'Financial Management', 'books', 'read', 'View Financial Books', 'View company financial books, primary designation, and ledgers', 'STANDARD', 'COMPANY'),
  p('financial.books.create', 'Financial Management', 'books', 'create', 'Create Financial Books', 'Create new statutory, tax, IFRS, or management financial books', 'ELEVATED', 'COMPANY'),
  p('financial.books.update', 'Financial Management', 'books', 'update', 'Update Financial Books', 'Modify financial book configuration (subject to history immutability)', 'ELEVATED', 'COMPANY'),
  p('financial.books.set_primary', 'Financial Management', 'books', 'execute', 'Set Primary Financial Book', 'Designate a company’s primary statutory financial book', 'CRITICAL', 'COMPANY'),
  p('financial.books.delete', 'Financial Management', 'books', 'delete', 'Delete Unused Financial Books', 'Remove unused non-primary financial books', 'CRITICAL', 'COMPANY'),
  p('financial.profiles.read', 'Financial Management', 'profiles', 'read', 'View Asset Financial Profiles', 'Read per-book depreciation profiles, revisions, and calculations', 'STANDARD', 'COMPANY'),
  p('financial.profiles.create', 'Financial Management', 'profiles', 'create', 'Create Initial Financial Profiles', 'Create Revision 1 depreciation profile for an asset in a financial book', 'STANDARD', 'COMPANY'),
  p('financial.profiles.revise', 'Financial Management', 'profiles', 'update', 'Revise Financial Profiles', 'Create prospective depreciation policy revisions (Maker action)', 'ELEVATED', 'COMPANY', true),
  p('financial.profiles.approve', 'Financial Management', 'profiles', 'approve', 'Approve Financial Profile Revisions', 'Approve controlled depreciation policy revisions (Checker action)', 'ELEVATED', 'COMPANY', true),
  p('financial.depreciation.read', 'Financial Management', 'depreciation', 'read', 'View Depreciation Schedules & Summary', 'View book depreciation summaries and asset depreciation schedules', 'STANDARD', 'COMPANY'),
  p('financial.tax.read', 'Financial Management', 'tax', 'read', 'View Income Tax Blocks & Depreciation', 'View Indian Income Tax Sec 32/43(6)(c)/50 block schedules', 'STANDARD', 'COMPANY'),
  p('financial.reconciliation.read', 'Financial Management', 'reconciliation', 'read', 'View Financial Reconciliation', 'Run four-way financial vs physical reconciliation test', 'STANDARD', 'COMPANY'),
  p('financial.posting_batches.read', 'Financial Management', 'posting_batches', 'read', 'View GL Posting Batches', 'Inspect depreciation and close GL posting batches', 'STANDARD', 'COMPANY'),
  p('financial.posting_batches.approve', 'Financial Management', 'posting_batches', 'approve', 'Approve GL Posting Batches', 'Approve and finalize GL posting batches (Maker-Checker)', 'CRITICAL', 'COMPANY', true),
  p('financial.reports.export', 'Financial Management', 'reports', 'export', 'Export Financial Registers & Schedules', 'Export valuation registers and depreciation schedules to CSV/XLSX', 'STANDARD', 'COMPANY'),
  p('financial.close.read', 'Financial Management', 'close', 'read', 'View Financial Year Closes', 'View financial period/year close runs, snapshots, and adjustments', 'STANDARD', 'COMPANY'),
  p('financial.close.create', 'Financial Management', 'close', 'create', 'Initiate Financial Year Close', 'Create draft financial year close run (Maker action)', 'ELEVATED', 'COMPANY', true),
  p('financial.close.submit', 'Financial Management', 'close', 'submit', 'Submit Financial Close for Approval', 'Submit prepared financial close for Checker review', 'ELEVATED', 'COMPANY', true),
  p('financial.close.approve', 'Financial Management', 'close', 'approve', 'Approve & Lock Financial Close', 'Approve submitted close and lock fiscal period (Checker action; no self-approval)', 'CRITICAL', 'COMPANY', true),
  p('financial.close.reopen', 'Financial Management', 'close', 'reopen', 'Reopen Approved Financial Close', 'Reopen a locked financial close with mandatory audit reason', 'CRITICAL', 'COMPANY', true),
  p('financial.adjustments.create', 'Financial Management', 'adjustments', 'create', 'Create Financial Adjustments', 'Post financial audit adjustments to an open/draft close', 'ELEVATED', 'COMPANY', true),
  p('financial.adjustments.approve', 'Financial Management', 'adjustments', 'approve', 'Approve Financial Adjustments', 'Approve material financial adjustments (Checker action)', 'CRITICAL', 'COMPANY', true),

  // =========================================================================
  // 9. DISPOSAL & BUYBACK
  // =========================================================================
  p('disposal.read', 'Disposal & Buyback', 'disposals', 'read', 'View Disposals & Book Entries', 'View recorded disposals, multi-book entries, and balanced GL lines', 'STANDARD', 'COMPANY'),
  p('disposal.preview', 'Disposal & Buyback', 'disposals', 'preview', 'Preview Multi-Book Disposal Impact', 'Preview per-book NBV, gain/loss, FX requirements, and lock status', 'STANDARD', 'COMPANY'),
  p('disposal.create', 'Disposal & Buyback', 'disposals', 'create', 'Initiate Asset Disposal', 'Create/submit an asset disposal request', 'ELEVATED', 'COMPANY', true),
  p('disposal.approve', 'Disposal & Buyback', 'disposals', 'approve', 'Approve Asset Disposal', 'Approve asset derecognition and disposal P&L posting (Checker)', 'CRITICAL', 'COMPANY', true),
  p('disposal.execute', 'Disposal & Buyback', 'disposals', 'execute', 'Execute & Post Asset Disposal', 'Finalize asset disposal and post balanced multi-book GL entries', 'CRITICAL', 'COMPANY', true),
  p('disposal.export', 'Disposal & Buyback', 'disposals', 'export', 'Export Disposal Registers', 'Export disposal registers to CSV/XLSX', 'STANDARD', 'COMPANY'),
  p('buyback.read', 'Disposal & Buyback', 'buyback', 'read', 'View Employee Buyback Eligibility & History', 'Evaluate eligible buyback assets and view settlement history', 'STANDARD', 'COMPANY'),
  p('buyback.execute', 'Disposal & Buyback', 'buyback', 'execute', 'Execute Employee Buyback Retirement', 'Complete employee IT buyback disposal and GL posting', 'ELEVATED', 'COMPANY', true),
  p('buyback.policies.read', 'Disposal & Buyback', 'buyback_policies', 'read', 'View Buyback Policies', 'Read configured employee buyback valuation policies', 'STANDARD', 'COMPANY'),
  p('buyback.policies.manage', 'Disposal & Buyback', 'buyback_policies', 'manage', 'Manage Buyback Policies', 'Create or update employee buyback policies', 'ELEVATED', 'COMPANY'),

  // =========================================================================
  // 10. ITAM (HARDWARE & SOFTWARE ASSET MANAGEMENT)
  // =========================================================================
  p('itam.hardware.read', 'ITAM', 'hardware', 'read', 'View IT Hardware Inventory', 'View ITAM hardware telemetry, OS, IP/MAC, and endpoint details', 'STANDARD', 'SITE'),
  p('itam.hardware.update', 'ITAM', 'hardware', 'update', 'Update IT Hardware Attributes', 'Modify ITAM hardware telemetry and endpoint metadata', 'STANDARD', 'SITE'),
  p('itam.software.read', 'ITAM', 'software', 'read', 'View Software Licenses (SAM)', 'View software license pools, entitlements, and seat allocations', 'STANDARD', 'COMPANY'),
  p('itam.software.manage', 'ITAM', 'software', 'manage', 'Manage Software Licenses', 'Create and update software license entitlements', 'STANDARD', 'COMPANY'),
  p('itam.software.allocate', 'ITAM', 'software', 'execute', 'Allocate & Reclaim Software Seats', 'Assign or reclaim software license seats for users/devices', 'STANDARD', 'COMPANY'),
  p('itam.workflows.read', 'ITAM', 'workflows', 'read', 'View IT Onboarding/Offboarding Workflows', 'View ITAM lifecycle workflows', 'STANDARD', 'COMPANY'),
  p('itam.workflows.create', 'ITAM', 'workflows', 'create', 'Create IT Lifecycle Workflows', 'Initiate IT onboarding/offboarding/reclamation workflows', 'STANDARD', 'COMPANY'),
  p('itam.workflows.execute', 'ITAM', 'workflows', 'execute', 'Execute IT Lifecycle Workflows', 'Execute and close ITAM lifecycle workflows', 'ELEVATED', 'COMPANY'),
  p('itam.incidents.read', 'ITAM', 'incidents', 'read', 'View IT Asset Incidents', 'View IT asset incident tickets', 'STANDARD', 'SITE'),
  p('itam.incidents.create', 'ITAM', 'incidents', 'create', 'Create IT Asset Incidents', 'Log new IT asset incidents', 'STANDARD', 'SITE'),
  p('itam.incidents.update', 'ITAM', 'incidents', 'update', 'Update & Resolve IT Incidents', 'Update status and resolve IT asset incidents', 'STANDARD', 'SITE'),

  // =========================================================================
  // 11. EAM (ENTERPRISE ASSET MANAGEMENT & MAINTENANCE)
  // =========================================================================
  p('eam.assets.read', 'EAM', 'eam_assets', 'read', 'View EAM Assets & Hierarchy', 'View physical plant/facility assets and parent-child hierarchies', 'STANDARD', 'SITE'),
  p('eam.assets.create', 'EAM', 'eam_assets', 'create', 'Create EAM Assets', 'Register new EAM assets with hierarchy placement', 'STANDARD', 'SITE'),
  p('eam.assets.update', 'EAM', 'eam_assets', 'update', 'Update EAM Assets', 'Modify EAM asset attributes, criticality, and hierarchy', 'STANDARD', 'SITE'),
  p('eam.meters.read', 'EAM', 'meters', 'read', 'View Meter Readings', 'Read equipment usage and calibration meter logs', 'STANDARD', 'SITE'),
  p('eam.meters.create', 'EAM', 'meters', 'create', 'Record Meter Readings', 'Log new meter readings on EAM equipment', 'STANDARD', 'SITE'),
  p('eam.spare_parts.read', 'EAM', 'spare_parts', 'read', 'View MRO Spare Parts', 'View spare parts inventory and reorder thresholds', 'STANDARD', 'SITE'),
  p('eam.spare_parts.manage', 'EAM', 'spare_parts', 'manage', 'Manage & Restock Spare Parts', 'Create spare parts items and record storeroom restocks', 'STANDARD', 'SITE'),
  p('eam.work_orders.read', 'EAM', 'work_orders', 'read', 'View Maintenance Work Orders', 'Inspect preventive and corrective maintenance work orders', 'STANDARD', 'SITE'),
  p('eam.work_orders.create', 'EAM', 'work_orders', 'create', 'Create Maintenance Work Orders', 'Create maintenance work orders and dispatch tasks', 'STANDARD', 'SITE'),
  p('eam.work_orders.update', 'EAM', 'work_orders', 'update', 'Update Maintenance Work Orders', 'Update work order progress and consume spare parts', 'STANDARD', 'SITE'),
  p('eam.work_orders.approve', 'EAM', 'work_orders', 'approve', 'Approve Maintenance Work Orders', 'Approve high-cost or controlled maintenance work orders', 'ELEVATED', 'SITE', true),
  p('eam.work_orders.close', 'EAM', 'work_orders', 'close', 'Close Maintenance Work Orders', 'Complete and close maintenance work orders', 'STANDARD', 'SITE'),
  p('eam.rma.read', 'EAM', 'rma', 'read', 'View RMA & Safety Recalls', 'Inspect vendor RMA and safety recall notices', 'STANDARD', 'SITE'),
  p('eam.rma.manage', 'EAM', 'rma', 'manage', 'Manage RMA & Safety Recalls', 'Create and update RMA / safety recall records', 'STANDARD', 'SITE'),

  // =========================================================================
  // 12. PROCUREMENT, CONTRACTS & STOCKROOMS
  // =========================================================================
  p('procurement.read', 'Procurement', 'procurement', 'read', 'View Procurement Requests', 'View asset procurement requisitions and status history', 'STANDARD', 'COMPANY'),
  p('procurement.create', 'Procurement', 'procurement', 'create', 'Create Procurement Requests', 'Submit new asset procurement requisitions (Maker)', 'STANDARD', 'COMPANY', true),
  p('procurement.review', 'Procurement', 'procurement', 'review', 'Review Procurement Requests', 'Perform pre-approval review on procurement requisitions', 'STANDARD', 'COMPANY'),
  p('procurement.approve', 'Procurement', 'procurement', 'approve', 'Approve Procurement Requests', 'Approve submitted procurement requests (Checker; no self-approval)', 'ELEVATED', 'COMPANY', true),
  p('procurement.reject', 'Procurement', 'procurement', 'reject', 'Reject Procurement Requests', 'Reject submitted procurement requests with audit reason', 'ELEVATED', 'COMPANY', true),
  p('procurement.execute', 'Procurement', 'procurement', 'execute', 'Execute & Fulfill Procurement Orders', 'Order, receive, and capitalize approved procurement requests', 'ELEVATED', 'COMPANY'),
  p('procurement.cancel', 'Procurement', 'procurement', 'cancel', 'Cancel Procurement Requests', 'Cancel open procurement requests', 'STANDARD', 'COMPANY'),
  p('contracts.read', 'Contracts & AMCs', 'contracts', 'read', 'View Contracts & AMCs', 'View vendor contracts, AMCs, leases, and renewal alerts', 'STANDARD', 'COMPANY'),
  p('contracts.create', 'Contracts & AMCs', 'contracts', 'create', 'Create Contracts & AMCs', 'Register new vendor contracts, leases, and AMCs', 'STANDARD', 'COMPANY'),
  p('contracts.update', 'Contracts & AMCs', 'contracts', 'update', 'Update Contracts & Asset Links', 'Modify contracts and map covered assets', 'STANDARD', 'COMPANY'),
  p('contracts.renew', 'Contracts & AMCs', 'contracts', 'execute', 'Renew Contracts & AMCs', 'Execute contract renewals', 'ELEVATED', 'COMPANY'),
  p('stockrooms.read', 'Contracts & AMCs', 'stockrooms', 'read', 'View Stockrooms', 'View physical stockrooms and storerooms', 'STANDARD', 'SITE'),
  p('stockrooms.manage', 'Contracts & AMCs', 'stockrooms', 'manage', 'Manage Stockrooms', 'Create and update stockrooms', 'STANDARD', 'SITE'),

  // =========================================================================
  // 13. BUDGETING
  // =========================================================================
  p('budget.read', 'Budgeting', 'budget', 'read', 'View CapEx/OpEx Budgets & Forecast', 'View budget forecasts, targets, and planned line items', 'STANDARD', 'COMPANY'),
  p('budget.targets.manage', 'Budgeting', 'budget_targets', 'manage', 'Manage Budget Targets', 'Create and update fiscal budget targets', 'ELEVATED', 'COMPANY'),
  p('budget.items.create', 'Budgeting', 'budget_items', 'create', 'Create Budget Forecast Items', 'Add CapEx/OpEx forecast items', 'STANDARD', 'COMPANY'),
  p('budget.items.update', 'Budgeting', 'budget_items', 'update', 'Update Budget Forecast Items', 'Modify budget forecast line items', 'STANDARD', 'COMPANY'),
  p('budget.items.delete', 'Budgeting', 'budget_items', 'delete', 'Delete Budget Forecast Items', 'Delete budget forecast line items', 'ELEVATED', 'COMPANY'),

  // =========================================================================
  // 14. PHYSICAL VERIFICATION
  // =========================================================================
  p('verification.policies.read', 'Physical Verification', 'policies', 'read', 'View Verification Policies', 'View physical verification cycle policies', 'STANDARD', 'COMPANY'),
  p('verification.policies.manage', 'Physical Verification', 'policies', 'manage', 'Manage Verification Policies', 'Create and update verification cycle policies', 'ELEVATED', 'COMPANY'),
  p('verification.campaigns.read', 'Physical Verification', 'campaigns', 'read', 'View Verification Campaigns', 'View active and completed verification campaigns and asset lists', 'STANDARD', 'SITE'),
  p('verification.campaigns.create', 'Physical Verification', 'campaigns', 'create', 'Create Verification Campaigns', 'Create new physical verification campaigns', 'STANDARD', 'COMPANY'),
  p('verification.campaigns.manage', 'Physical Verification', 'campaigns', 'update', 'Manage Campaign Status', 'Launch, pause, or update verification campaign lifecycle', 'ELEVATED', 'COMPANY'),
  p('verification.campaigns.close', 'Physical Verification', 'campaigns', 'close', 'Close Verification Campaigns', 'Finalize and close verification campaigns', 'ELEVATED', 'COMPANY', true),
  p('verification.execute', 'Physical Verification', 'executions', 'execute', 'Execute Physical Verifications', 'Record physical asset verification scan/inspection outcomes', 'STANDARD', 'SITE'),
  p('verification.discrepancies.read', 'Physical Verification', 'discrepancies', 'read', 'View Verification Discrepancies', 'Inspect missing, damaged, or mismatched verification findings', 'STANDARD', 'SITE'),
  p('verification.discrepancies.resolve', 'Physical Verification', 'discrepancies', 'approve', 'Resolve Verification Discrepancies', 'Approve and close verification discrepancy resolutions', 'ELEVATED', 'COMPANY', true),
  p('verification.self.confirm', 'Physical Verification', 'self_confirm', 'execute', 'Self-Confirm Custody Verification', 'Confirm custody of own assigned assets during verification campaigns', 'STANDARD', 'SELF'),
  p('verification.reports.read', 'Physical Verification', 'reports', 'read', 'View Verification Reports', 'View verification compliance and exception reports', 'STANDARD', 'SITE'),
  p('verification.reports.export', 'Physical Verification', 'reports', 'export', 'Export Verification Reports', 'Export verification reports to CSV/XLSX', 'STANDARD', 'SITE'),

  // =========================================================================
  // 15. REPORTS, EXPORTS & SCHEDULED REPORTS
  // =========================================================================
  p('reports.operational.read', 'Reports & Exports', 'operational', 'read', 'View Operational Reports', 'View PO, asset age, location, and custody reports', 'STANDARD', 'SITE'),
  p('reports.operational.export', 'Reports & Exports', 'operational', 'export', 'Export Operational Reports', 'Export operational reports and clearance sheets to CSV/XLSX', 'STANDARD', 'SITE'),
  p('reports.executive.read', 'Reports & Exports', 'executive', 'read', 'View Executive Rollup', 'View cross-domain executive dashboard rollups', 'STANDARD', 'COMPANY'),
  p('reports.multicompany.read', 'Reports & Exports', 'multicompany', 'read', 'Run Multi-Company Consolidated Reports', 'Explicit authorization to aggregate reports across multiple assigned companies', 'ELEVATED', 'GLOBAL'),
  p('reports.signoff.read', 'Reports & Exports', 'signoff', 'read', 'View Sign-Off & Clearance Certificates', 'Generate employee clearance and verification certificates', 'STANDARD', 'COMPANY'),
  p('reports.audit_pack.read', 'Reports & Exports', 'audit_pack', 'read', 'Preview Statutory Audit Pack', 'Preview audit pack summary and manifest', 'ELEVATED', 'COMPANY'),
  p('reports.audit_pack.export', 'Reports & Exports', 'audit_pack', 'export', 'Export Statutory Audit Pack', 'Export complete Excel audit pack and JSON manifest', 'ELEVATED', 'COMPANY'),
  p('reports.schedules.read', 'Reports & Exports', 'schedules', 'read', 'View Scheduled Reports', 'List scheduled report definitions, runs, and generated artifacts', 'STANDARD', 'COMPANY'),
  p('reports.schedules.manage', 'Reports & Exports', 'schedules', 'manage', 'Manage Scheduled Reports', 'Create, update, and delete scheduled report jobs', 'ELEVATED', 'COMPANY'),
  p('reports.schedules.run', 'Reports & Exports', 'schedules', 'execute', 'Execute Scheduled Reports Now', 'Manually trigger scheduled report generation', 'STANDARD', 'COMPANY'),

  // =========================================================================
  // 16. DOCUMENTS & ATTACHMENTS
  // =========================================================================
  p('documents.read', 'Documents & Attachments', 'documents', 'read', 'Download Asset & Record Documents', 'View and download authorized asset and transaction attachments', 'STANDARD', 'SITE'),
  p('documents.upload', 'Documents & Attachments', 'documents', 'create', 'Upload Documents & Attachments', 'Upload invoices, certificates, and verification evidence', 'STANDARD', 'SITE'),
  p('documents.delete', 'Documents & Attachments', 'documents', 'delete', 'Delete Documents & Attachments', 'Delete uploaded attachments', 'ELEVATED', 'COMPANY'),

  // =========================================================================
  // 17. ALERTS & REMINDERS
  // =========================================================================
  p('alerts.read', 'Alerts & Reminders', 'alerts', 'read', 'View Alerts & Maintenance Reminders', 'View unified operational alerts, badges, and audit trails', 'STANDARD', 'SITE'),
  p('alerts.triage', 'Alerts & Reminders', 'alerts', 'update', 'Triage, Note & Bulk-Update Alerts', 'Acknowledge, assign, resolve, add notes, or bulk-triage alerts', 'STANDARD', 'SITE'),
  p('alerts.snooze', 'Alerts & Reminders', 'alerts', 'snooze', 'Snooze / Unsnooze Alerts', 'Temporarily snooze or unsnooze alerts', 'STANDARD', 'SITE'),
  p('alerts.evaluate', 'Alerts & Reminders', 'alerts', 'execute', 'Trigger Alert Evaluation', 'Run on-demand alert evaluation engine', 'ELEVATED', 'COMPANY'),
  p('alerts.export', 'Alerts & Reminders', 'alerts', 'export', 'Export Alerts', 'Export alerts register to CSV/XLSX', 'STANDARD', 'SITE'),

  // =========================================================================
  // 18. EMPLOYEE SELF-SERVICE PORTAL
  // =========================================================================
  p('portal.my_assets.read', 'Employee Portal', 'my_assets', 'read', 'View Own Custody Portal', 'Access personal assigned assets and verification queue', 'STANDARD', 'SELF'),
  p('portal.my_assets.acknowledge', 'Employee Portal', 'my_assets', 'update', 'Acknowledge Personal Asset Custody', 'Acknowledge receipt of personally assigned corporate assets', 'STANDARD', 'SELF'),
  p('portal.my_assets.clearance_export', 'Employee Portal', 'my_assets', 'export', 'Download Own Clearance Sheet', 'Export personal asset clearance summary', 'STANDARD', 'SELF'),
  p('portal.preferences.manage', 'Employee Portal', 'preferences', 'update', 'Manage Own UI Preferences', 'Read, save, and delete personal workspace preferences', 'STANDARD', 'SELF'),

  // =========================================================================
  // 19. WORKFLOW DELEGATION & GOVERNANCE
  // =========================================================================
  p('workflow.delegations.manage', 'Workflow Governance', 'delegations', 'manage', 'Manage Scoped Approval Delegations', 'Create and revoke time-bound, scope-limited approval delegations within own authority', 'ELEVATED', 'COMPANY'),
  p('workflow.override.execute', 'Workflow Governance', 'overrides', 'execute', 'Authorized Exceptional Workflow Override', 'Explicitly audited emergency workflow override (never implicit)', 'CRITICAL', 'GLOBAL'),
];

export const PERMISSION_MAP: Map<string, PermissionDefinition> = new Map(
  PERMISSION_CATALOGUE.map((perm) => [perm.code, perm])
);

export const ALL_PERMISSION_CODES: string[] = PERMISSION_CATALOGUE.map((perm) => perm.code);

export function isValidPermissionCode(code: string): boolean {
  return PERMISSION_MAP.has(code);
}

export function getPermissionDefinition(code: string): PermissionDefinition | undefined {
  return PERMISSION_MAP.get(code);
}

export const SENSITIVITY_RANK: Record<RbacSensitivity, number> = {
  STANDARD: 1,
  ELEVATED: 2,
  CRITICAL: 3,
};
