// Schema migration 2026.11.008 (sqlite): add_enterprise_rbac_foundation
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_008_add_enterprise_rbac_foundation: SchemaMigrationDefinition = {
    version: '2026.11.008',
    name: 'add_enterprise_rbac_foundation',
    description:
      'Creates normalized Enterprise RBAC tables (rbac_roles, rbac_permissions, rbac_role_permissions, rbac_user_role_assignments, rbac_delegation_rules, rbac_workflow_delegations, rbac_audit_events, rbac_authz_version) with strict scope CHECK constraints, foreign keys, and indexes.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE TABLE IF NOT EXISTS rbac_roles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT,
        scope_level TEXT NOT NULL CHECK (scope_level IN ('GLOBAL','COMPANY','SITE','SELF')),
        is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0,1)),
        is_protected INTEGER NOT NULL DEFAULT 0 CHECK (is_protected IN (0,1)),
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        hierarchy_rank INTEGER NOT NULL DEFAULT 10,
        max_delegation_rank INTEGER NOT NULL DEFAULT 0,
        created_by_user_id INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS rbac_permissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        module TEXT NOT NULL,
        resource TEXT NOT NULL,
        action TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        sensitivity TEXT NOT NULL DEFAULT 'STANDARD' CHECK (sensitivity IN ('STANDARD','ELEVATED','CRITICAL')),
        scope_requirement TEXT NOT NULL DEFAULT 'COMPANY' CHECK (scope_requirement IN ('GLOBAL','COMPANY','SITE','SELF','ANY')),
        requires_maker_checker INTEGER NOT NULL DEFAULT 0 CHECK (requires_maker_checker IN (0,1)),
        is_system INTEGER NOT NULL DEFAULT 1 CHECK (is_system IN (0,1)),
        created_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS rbac_role_permissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role_id INTEGER NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
        permission_id INTEGER NOT NULL REFERENCES rbac_permissions(id) ON DELETE CASCADE,
        granted_by_user_id INTEGER REFERENCES users(id),
        granted_at TEXT NOT NULL,
        UNIQUE(role_id, permission_id)
      );`,
      `CREATE TABLE IF NOT EXISTS rbac_user_role_assignments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role_id INTEGER NOT NULL REFERENCES rbac_roles(id),
        scope_type TEXT NOT NULL CHECK (scope_type IN ('GLOBAL','COMPANY','SITE')),
        company_id INTEGER REFERENCES companies(id),
        site_id INTEGER REFERENCES sites(id),
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        effective_from TEXT,
        effective_until TEXT,
        assigned_by_user_id INTEGER REFERENCES users(id),
        assignment_reason TEXT,
        revoked_by_user_id INTEGER REFERENCES users(id),
        revoked_at TEXT,
        revocation_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (
          (scope_type = 'GLOBAL' AND company_id IS NULL AND site_id IS NULL) OR
          (scope_type = 'COMPANY' AND company_id IS NOT NULL AND site_id IS NULL) OR
          (scope_type = 'SITE' AND company_id IS NOT NULL AND site_id IS NOT NULL)
        )
      );`,
      `CREATE TABLE IF NOT EXISTS rbac_delegation_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        delegator_role_id INTEGER NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
        target_role_id INTEGER NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
        allowed_scope_types TEXT NOT NULL DEFAULT '["COMPANY"]',
        can_grant_custom_roles INTEGER NOT NULL DEFAULT 0 CHECK (can_grant_custom_roles IN (0,1)),
        can_manage_role_permissions INTEGER NOT NULL DEFAULT 0 CHECK (can_manage_role_permissions IN (0,1)),
        max_sensitivity TEXT NOT NULL DEFAULT 'STANDARD' CHECK (max_sensitivity IN ('STANDARD','ELEVATED','CRITICAL')),
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(delegator_role_id, target_role_id)
      );`,
      `CREATE TABLE IF NOT EXISTS rbac_workflow_delegations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        delegator_user_id INTEGER NOT NULL REFERENCES users(id),
        delegate_user_id INTEGER NOT NULL REFERENCES users(id),
        permission_code TEXT NOT NULL,
        scope_type TEXT NOT NULL CHECK (scope_type IN ('COMPANY','SITE')),
        company_id INTEGER NOT NULL REFERENCES companies(id),
        site_id INTEGER REFERENCES sites(id),
        valid_from TEXT NOT NULL,
        valid_until TEXT NOT NULL,
        reason TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        revoked_by_user_id INTEGER REFERENCES users(id),
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        CHECK (delegator_user_id <> delegate_user_id),
        CHECK (
          (scope_type = 'COMPANY' AND site_id IS NULL) OR
          (scope_type = 'SITE' AND site_id IS NOT NULL)
        )
      );`,
      `CREATE TABLE IF NOT EXISTS rbac_audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        actor_user_id INTEGER REFERENCES users(id),
        target_user_id INTEGER REFERENCES users(id),
        target_role_id INTEGER REFERENCES rbac_roles(id),
        company_id INTEGER REFERENCES companies(id),
        site_id INTEGER REFERENCES sites(id),
        permission_code TEXT,
        decision TEXT NOT NULL CHECK (decision IN ('ALLOW','DENY','CHANGE','OVERRIDE')),
        reason TEXT,
        metadata_json TEXT,
        ip_address TEXT,
        occurred_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS rbac_authz_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );`,
      `INSERT OR IGNORE INTO rbac_authz_version (id, version, updated_at) VALUES (1, 1, '2026-11-28T00:00:00.000Z');`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_roles_active ON rbac_roles(is_active, scope_level);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_perms_module ON rbac_permissions(module, sensitivity);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_rp_role ON rbac_role_permissions(role_id);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_rp_perm ON rbac_role_permissions(permission_id);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_ura_user_active ON rbac_user_role_assignments(user_id, is_active);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_ura_role_active ON rbac_user_role_assignments(role_id, is_active);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_ura_company_site ON rbac_user_role_assignments(company_id, site_id, is_active);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_wf_del_delegate ON rbac_workflow_delegations(delegate_user_id, is_active, valid_from, valid_until);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_audit_occurred ON rbac_audit_events(occurred_at);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_audit_target_user ON rbac_audit_events(target_user_id, occurred_at);`,
    ],
  };
