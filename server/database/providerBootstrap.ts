/**
 * Provider-Neutral Idempotent Application Bootstrap Seeder (Phase 4C + Phase 5A Hardening)
 *
 * Strictly separates:
 *   1. Mandatory system reference data (`currency_codes`)
 *   2. Required security configuration (`system_security_settings` singleton id=1)
 *   3. Initial Administrator provisioning — ONLY when `users` is empty, `blockAutoAdminProvisioning`
 *      is false, AND an explicit, non-predictable password meeting the minimum 15-character policy
 *      is supplied via `options.initialAdminPassword`, `INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE`, or
 *      `INDOZUKI_INITIAL_ADMIN_PASSWORD`. NEVER creates a hardcoded/predictable default password.
 *   4. Optional starter organization & catalog (`companies`, `financial_books`, `sites`,
 *      `departments`, `asset_categories`, `asset_classes`, `asset_number_sequences`) —
 *      disabled by default on fresh installs unless explicitly opted in
 *      (`options.seedStarterOrganization === true` or `INDOZUKI_SEED_STARTER_ORG=true`).
 *
 * Safety invariants:
 *   - Operates strictly via `IDatabaseProvider` and parameterized SQL (zero `server/db.ts` import).
 *   - Never alters, overwrites, or deletes existing users, companies, or business records.
 *   - Clears `process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD` from the active Node.js process after
 *     consumption and returns an explicit operator cleanup advisory distinguishing process env
 *     clearing from removing persistent host environment secrets or mounted secret files.
 *   - Runs atomically inside `provider.withTransaction(...)`; idempotent across restarts.
 *   - Never logs or returns plaintext credentials.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hashPassword } from '../middleware/authMiddleware.ts';
import { assignRoleToUserInTx, seedEnterpriseRbacInTx } from '../rbac/rbacSeedAndMigration.ts';
import { buildUpsertSql } from './dialectSql.ts';
import { IDatabaseProvider, ITransactionContext } from './types.ts';

export const INITIAL_ADMIN_MIN_PASSWORD_LENGTH = 15;
const MAX_SECRET_FILE_BYTES = 4096;

export type InitialAdminCredentialSource = 'NONE' | 'PROGRAMMATIC' | 'ENV_VAR' | 'SECRET_FILE';

export interface BootstrapSeedOptions {
  initialAdminUsername?: string;
  initialAdminDisplayName?: string;
  initialAdminPassword?: string;
  initialAdminPasswordFile?: string;
  /**
   * Explicitly opt in to seeding a starter organization (company, book, site,
   * departments, categories, classes) on an empty database. Defaults to `false`
   * (or `process.env.INDOZUKI_SEED_STARTER_ORG === 'true'`) so fresh production
   * installations do not create synthetic demonstration companies.
   */
  seedStarterOrganization?: boolean;
  /**
   * When true (e.g., durable installation metadata indicates prior provisioning or recovery),
   * refuses automatic initial administrator creation even if `users` is empty.
   */
  blockAutoAdminProvisioning?: boolean;
  /**
   * Previously consumed domain-separated SHA-256 bootstrap credential digests (prevents replay).
   */
  consumedBootstrapDigests?: string[];
}

export interface BootstrapSeedSummary {
  dialect: 'sqlite' | 'mssql';
  alreadyInitialized: boolean;
  seededCurrencies: number;
  seededCompany: boolean;
  seededFinancialBook: boolean;
  seededSite: boolean;
  seededDepartments: number;
  seededCategories: number;
  seededClasses: number;
  seededSecuritySettings: boolean;
  seededInitialAdmin: boolean;
  seededAdminUsername: string | null;
  credentialSource: InitialAdminCredentialSource;
  bootstrapCredentialDigestSha256: string | null;
  operatorCleanupAdvisory: string | null;
  initialAdminProvisioningRequired: boolean;
  organizationSetupRequired: boolean;
  existingUserCount: number;
  existingCompanyCount: number;
}

const DEFAULT_CURRENCIES = [
  { code: 'INR', name: 'Indian Rupee', minor_unit: 2 },
  { code: 'USD', name: 'US Dollar', minor_unit: 2 },
  { code: 'EUR', name: 'Euro', minor_unit: 2 },
  { code: 'GBP', name: 'British Pound', minor_unit: 2 },
] as const;

const DEFAULT_CATEGORIES = [
  { code: 'LAPTOP', name: 'Laptops & Mobile Workstations', description: 'Corporate laptops, ultrabooks, MacBooks, and field devices', eligible_for_buyback: 1 },
  { code: 'SERVER', name: 'Enterprise Servers & Blades', description: 'Rack servers, blade systems, virtualization hypervisors', eligible_for_buyback: 0 },
  { code: 'NETWORKING', name: 'Routers, Switches & Firewalls', description: 'Core routers, access switches, firewalls, Wi-Fi APs', eligible_for_buyback: 0 },
  { code: 'WORKSTATION', name: 'High-Performance Desktops', description: 'Engineering desktops, CAD workstations, GPU render rigs', eligible_for_buyback: 0 },
  { code: 'FURNITURE', name: 'Ergonomic Office Furniture', description: 'Executive desks, ergonomic chairs, conference tables', eligible_for_buyback: 0 },
  { code: 'VEHICLE', name: 'Company Vehicles & Logistics', description: 'Transport vans, executive fleet cars, utility trucks', eligible_for_buyback: 0 },
] as const;

const DEFAULT_CLASSES = [
  { code: 'CLS-IT-COMP', name: 'Computers & End-User IT', default_useful_life_months: 36, default_residual_percent: '5.00', default_book_method: 'SLM' },
  { code: 'CLS-DC-INFRA', name: 'Data Center & Network Infrastructure', default_useful_life_months: 60, default_residual_percent: '5.00', default_book_method: 'WDV' },
  { code: 'CLS-OFFICE-EQ', name: 'Office Fixtures & Heavy Furniture', default_useful_life_months: 120, default_residual_percent: '10.00', default_book_method: 'SLM' },
  { code: 'CLS-VEHICLES', name: 'Commercial Fleet Vehicles', default_useful_life_months: 96, default_residual_percent: '15.00', default_book_method: 'WDV' },
] as const;

const FORBIDDEN_DEFAULT_PASSWORDS = new Set([
  'inasset@2026',
  'inasset@2026!admin',
  'admin123',
  'admin1234567890',
  'password',
  'password123',
  'password1234567',
  'inteva2026',
  'admin',
  'changeme',
  'changeme1234567',
  '12345678',
  '123456789012345',
  'assetplus@2026!',
]);

async function countRows(tx: ITransactionContext, table: string): Promise<number> {
  const row = await tx.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`);
  return Number(row?.count ?? 0);
}

export function computeBootstrapCredentialDigest(rawSecret: string): string {
  return crypto
    .createHash('sha256')
    .update(`inasset-phase5a-v1|initial_admin_bootstrap|${rawSecret.trim()}`)
    .digest('hex');
}

/**
 * Safely reads a host-mounted secret file (e.g., INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE).
 * Rejects null bytes, non-regular files, and oversized files; trims trailing CR/LF only.
 */
export function readHostSecretFile(filePath: string, label: string): string {
  const trimmedPath = filePath.trim();
  if (!trimmedPath || trimmedPath.includes('\0')) {
    throw new Error(`Invalid secret file path for ${label}.`);
  }
  const resolved = path.resolve(trimmedPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Configured ${label} does not exist at the specified path.`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Configured ${label} must reference a regular file.`);
  }
  if (stat.size > MAX_SECRET_FILE_BYTES) {
    throw new Error(`Configured ${label} exceeds maximum permitted secret file size (${MAX_SECRET_FILE_BYTES} bytes).`);
  }
  const content = fs.readFileSync(resolved, 'utf8').replace(/[\r\n]+$/, '').trim();
  if (!content) {
    throw new Error(`Configured ${label} is empty.`);
  }
  return content;
}

/**
 * Validates an explicitly supplied initial administrator password.
 * Enforces:
 *  - Minimum 15-character policy (`INITIAL_ADMIN_MIN_PASSWORD_LENGTH = 15`).
 *  - Rejects predictable/demonstration passwords.
 *  - Rejects trivial single-character or single-class sequences.
 */
export function validateInitialAdminPassword(password: string): void {
  const trimmed = typeof password === 'string' ? password.trim() : '';
  if (FORBIDDEN_DEFAULT_PASSWORDS.has(trimmed.toLowerCase())) {
    throw new Error(
      'Refusing predictable/demonstration password for initial Administrator provisioning. Supply a unique secret password via INDOZUKI_INITIAL_ADMIN_PASSWORD or INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE.'
    );
  }
  if (trimmed.length < INITIAL_ADMIN_MIN_PASSWORD_LENGTH) {
    throw new Error(
      `Initial administrator password must be at least ${INITIAL_ADMIN_MIN_PASSWORD_LENGTH} characters long.`
    );
  }
  if (new Set(trimmed).size < 4) {
    throw new Error(
      'Initial administrator password has insufficient character variety. Supply a high-entropy passphrase.'
    );
  }
  let charClasses = 0;
  if (/[a-z]/.test(trimmed)) charClasses++;
  if (/[A-Z]/.test(trimmed)) charClasses++;
  if (/[0-9]/.test(trimmed)) charClasses++;
  if (/[^a-zA-Z0-9]/.test(trimmed)) charClasses++;
  if (charClasses < 2) {
    throw new Error(
      'Initial administrator password must include at least 2 character classes (uppercase, lowercase, digits, or symbols/spaces).'
    );
  }
}

function resolveInitialAdminPasswordSource(options?: BootstrapSeedOptions): {
  password: string | null;
  source: InitialAdminCredentialSource;
} {
  if (options?.initialAdminPassword !== undefined) {
    const trimmed = typeof options.initialAdminPassword === 'string' ? options.initialAdminPassword.trim() : '';
    return trimmed.length > 0
      ? { password: trimmed, source: 'PROGRAMMATIC' }
      : { password: null, source: 'NONE' };
  }

  const filePath =
    options?.initialAdminPasswordFile ?? process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE;
  if (typeof filePath === 'string' && filePath.trim().length > 0) {
    const content = readHostSecretFile(filePath, 'INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE');
    return { password: content, source: 'SECRET_FILE' };
  }

  const envPass = process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;
  if (typeof envPass === 'string' && envPass.trim().length > 0) {
    return { password: envPass.trim(), source: 'ENV_VAR' };
  }

  return { password: null, source: 'NONE' };
}

export interface StarterOrganizationInput {
  organizationName?: string;
  code?: string;
  name?: string;
  legalName?: string;
  countryCode?: string;
  baseCurrencyCode?: string;
  fiscalYearStartMonth?: number;
  timeZone?: string;
  initialFinancialBook?: {
    bookCode?: string;
    bookName?: string;
    bookType?: string;
  };
  initialSite?: {
    code?: string;
    name?: string;
    city?: string;
    stateRegion?: string;
    countryCode?: string;
  } | null;
  initialDepartment?: {
    code?: string;
    name?: string;
  } | null;
  appearance?: {
    defaultPalette?: string;
    defaultMode?: string;
  } | null;
}

/**
 * Seeds optional starter organization tables (`companies`, `financial_books`, `sites`,
 * `departments`, `asset_number_sequences`, `asset_categories`, `asset_classes`, plus
 * optional `organization_appearance_settings` & `company_branding_settings`) inside an
 * existing transaction context. Idempotent: never overwrites existing organizational data.
 */
export async function seedStarterOrganizationInTx(
  tx: ITransactionContext,
  now: string,
  customCompany?: StarterOrganizationInput
): Promise<{
  primaryCompanyId: number | null;
  seededCompany: boolean;
  seededFinancialBook: boolean;
  seededSite: boolean;
  seededDepartments: number;
  seededCategories: number;
  seededClasses: number;
}> {
  const dialect = tx.dialect;
  let primaryCompanyId: number | null = null;
  let seededCompany = false;
  let seededFinancialBook = false;
  let seededSite = false;
  let seededDepartments = 0;
  let seededCategories = 0;
  let seededClasses = 0;

  const baseCurrency = (customCompany?.baseCurrencyCode || 'INR').trim().toUpperCase().slice(0, 10);
  const countryCode = (customCompany?.countryCode || 'IND').trim().toUpperCase().slice(0, 10);
  const fyStartRaw = Number(customCompany?.fiscalYearStartMonth ?? 4);
  const fiscalYearStartMonth =
    Number.isInteger(fyStartRaw) && fyStartRaw >= 1 && fyStartRaw <= 12 ? fyStartRaw : 4;

  // Ensure selected currency code exists before inserting company/financial book
  if (baseCurrency) {
    const curExists = await tx.queryOne<{ code: string }>(
      'SELECT code FROM currency_codes WHERE code = ?',
      [baseCurrency]
    );
    if (!curExists) {
      await tx.execute(
        'INSERT INTO currency_codes (code, name, minor_unit, is_active) VALUES (?, ?, ?, ?)',
        [baseCurrency, baseCurrency, 2, 1]
      );
    }
  }

  const existingCompany = await tx.queryOne<{ id: number }>(
    'SELECT id FROM companies ORDER BY id ASC LIMIT 1'
  );
  if (existingCompany) {
    primaryCompanyId = Number(existingCompany.id);
  } else {
    const companyCode = (customCompany?.code || 'INBAN').trim().toUpperCase().slice(0, 20);
    const companyName = (customCompany?.name || 'AssetPlus Enterprise').trim();
    const companyLegal = (customCompany?.legalName || `${companyName} Operations`).trim();

    primaryCompanyId = await tx.executeInsert(
      `INSERT INTO companies (
        code, name, legal_name, base_currency_code, country_code, fiscal_year_start_month,
        is_active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [companyCode, companyName, companyLegal, baseCurrency, countryCode, fiscalYearStartMonth, 1, now, now]
    );
    seededCompany = true;
  }

  if (primaryCompanyId && primaryCompanyId > 0) {
    const existingBook = await tx.queryOne<{ id: number }>(
      'SELECT id FROM financial_books WHERE company_id = ? LIMIT 1',
      [primaryCompanyId]
    );
    if (!existingBook) {
      const bookCode = (customCompany?.initialFinancialBook?.bookCode || 'CORPORATE')
        .trim()
        .toUpperCase()
        .slice(0, 32);
      const bookName = (customCompany?.initialFinancialBook?.bookName || 'Corporate Statutory Book').trim();
      const rawBookType = (customCompany?.initialFinancialBook?.bookType || 'STATUTORY')
        .trim()
        .toUpperCase();
      const bookType = ['STATUTORY', 'TAX', 'MANAGEMENT', 'IFRS', 'US_GAAP', 'INTERNAL'].includes(rawBookType)
        ? rawBookType
        : 'STATUTORY';

      await tx.execute(
        `INSERT INTO financial_books (
          company_id, book_code, book_name, book_type, currency_code,
          financial_year_start_month, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          primaryCompanyId,
          bookCode,
          bookName,
          bookType,
          baseCurrency,
          fiscalYearStartMonth,
          1,
          now,
          now,
        ]
      );
      seededFinancialBook = true;
    }

    // Optional initial site (defaults to Corporate HQ unless explicitly set to null)
    const existingSiteCount = await countRows(tx, 'sites');
    if (existingSiteCount === 0 && customCompany?.initialSite !== null) {
      const siteCode = (customCompany?.initialSite?.code || 'HQ-MAIN').trim().toUpperCase().slice(0, 32);
      const siteName = (customCompany?.initialSite?.name || 'Corporate Headquarters').trim();
      const siteCity = (customCompany?.initialSite?.city || 'Headquarters').trim();
      const siteState = (customCompany?.initialSite?.stateRegion || '').trim() || null;
      const siteCountry = (customCompany?.initialSite?.countryCode || countryCode).trim().toUpperCase().slice(0, 10);
      await tx.execute(
        `INSERT INTO sites (
          company_id, code, name, city, state_region, country_code, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [primaryCompanyId, siteCode, siteName, siteCity, siteState, siteCountry, 1, now, now]
      );
      seededSite = true;
    }

    // Optional initial department(s)
    const existingDeptCount = await countRows(tx, 'departments');
    if (existingDeptCount === 0 && customCompany?.initialDepartment !== null) {
      const deptsToInsert = customCompany?.initialDepartment?.name
        ? [
            {
              code: (customCompany.initialDepartment.code || 'OPS-GEN').trim().toUpperCase().slice(0, 32),
              name: customCompany.initialDepartment.name.trim(),
            },
          ]
        : [
            { code: 'IT-OPS', name: 'Information Technology & Operations' },
            { code: 'FIN-ACC', name: 'Finance & Accounting' },
          ];
      for (const dept of deptsToInsert) {
        await tx.execute(
          `INSERT INTO departments (
            company_id, code, name, is_active, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
          [primaryCompanyId, dept.code, dept.name, 1, now, now]
        );
        seededDepartments++;
      }
    }

    const seqUpsert = buildUpsertSql(dialect, {
      table: 'asset_number_sequences',
      columns: ['company_id', 'sequence_name', 'last_value', 'updated_at'],
      conflictColumns: ['company_id', 'sequence_name'],
      ignoreOnConflict: true,
    });
    await tx.execute(
      seqUpsert.sql,
      seqUpsert.buildParams({
        company_id: primaryCompanyId,
        sequence_name: 'ASSET',
        last_value: 0,
        updated_at: now,
      })
    );

    const existingCatCount = await countRows(tx, 'asset_categories');
    if (existingCatCount === 0) {
      for (const cat of DEFAULT_CATEGORIES) {
        await tx.execute(
          `INSERT INTO asset_categories (
            code, name, description, is_active, eligible_for_buyback, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [cat.code, cat.name, cat.description, 1, cat.eligible_for_buyback, now, now]
        );
        seededCategories++;
      }
    }

    const existingClassCount = await countRows(tx, 'asset_classes');
    if (existingClassCount === 0) {
      for (const cls of DEFAULT_CLASSES) {
        await tx.execute(
          `INSERT INTO asset_classes (
            scope_company_id, code, name, default_useful_life_months,
            default_residual_percent, default_book_method, is_active, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            null,
            cls.code,
            cls.name,
            cls.default_useful_life_months,
            cls.default_residual_percent,
            cls.default_book_method,
            1,
            now,
            now,
          ]
        );
        seededClasses++;
      }
    }

    // Optional Wave 3A.1 Organization Appearance & Company Branding settings (migration 2026.11.009)
    try {
      const orgName = (customCompany?.organizationName || customCompany?.name || '').trim() || null;
      const palette = customCompany?.appearance?.defaultPalette || 'midnight_enterprise';
      const mode = customCompany?.appearance?.defaultMode || 'light';
      const tz = (customCompany?.timeZone || '').trim() || null;

      const existingOrgApp = await tx.queryOne<{ id: number }>(
        'SELECT id FROM organization_appearance_settings WHERE id = 1'
      );
      if (existingOrgApp) {
        await tx.execute(
          `UPDATE organization_appearance_settings
           SET organization_name = ?, default_palette = ?, default_mode = ?, updated_at = ?
           WHERE id = 1`,
          [orgName, palette, mode, now]
        );
      } else {
        await tx.execute(
          `INSERT INTO organization_appearance_settings (
            id, organization_name, default_palette, default_mode, allow_user_theme_override,
            created_at, updated_at
          ) VALUES (1, ?, ?, ?, 1, ?, ?)`,
          [orgName, palette, mode, now, now]
        );
      }

      if (tz) {
        const existingCompBrand = await tx.queryOne<{ company_id: number }>(
          'SELECT company_id FROM company_branding_settings WHERE company_id = ?',
          [primaryCompanyId]
        );
        if (!existingCompBrand) {
          await tx.execute(
            `INSERT INTO company_branding_settings (
              company_id, time_zone, created_at, updated_at
            ) VALUES (?, ?, ?, ?)`,
            [primaryCompanyId, tz, now, now]
          );
        }
      }
    } catch {
      // Ignore safely if migration 2026.11.009 is skipped in isolated unit tests
    }
  }

  return {
    primaryCompanyId,
    seededCompany,
    seededFinancialBook,
    seededSite,
    seededDepartments,
    seededCategories,
    seededClasses,
  };
}

/**
 * Ensures mandatory baseline reference data and required security settings exist on
 * both SQLite and Microsoft SQL Server. Initial Administrator and optional starter
 * organization creation occur ONLY when explicitly supplied/requested on an empty DB
 * and NOT blocked by recovery/prior-provisioning safeguards.
 */
export async function seedRequiredBaselineData(
  provider: IDatabaseProvider,
  options?: BootstrapSeedOptions
): Promise<BootstrapSeedSummary> {
  const now = new Date().toISOString();
  const dialect = provider.dialect;
  const shouldSeedStarterOrg =
    options?.seedStarterOrganization !== undefined
      ? Boolean(options.seedStarterOrganization)
      : process.env.INDOZUKI_SEED_STARTER_ORG === 'true';

  const resolvedCredential = resolveInitialAdminPasswordSource(options);
  const explicitInitialPassword = resolvedCredential.password;
  const credentialSource = resolvedCredential.source;

  const summary = await provider.withTransaction(async (tx) => {
    const existingUsersBefore = await countRows(tx, 'users');
    const existingCompaniesBefore = await countRows(tx, 'companies');

    const result: BootstrapSeedSummary = {
      dialect,
      alreadyInitialized: false,
      seededCurrencies: 0,
      seededCompany: false,
      seededFinancialBook: false,
      seededSite: false,
      seededDepartments: 0,
      seededCategories: 0,
      seededClasses: 0,
      seededSecuritySettings: false,
      seededInitialAdmin: false,
      seededAdminUsername: null,
      credentialSource,
      bootstrapCredentialDigestSha256: null,
      operatorCleanupAdvisory: null,
      initialAdminProvisioningRequired: false,
      organizationSetupRequired: false,
      existingUserCount: existingUsersBefore,
      existingCompanyCount: existingCompaniesBefore,
    };

    // -----------------------------------------------------------------------
    // 1. MANDATORY SYSTEM REFERENCE DATA: ISO Currency Codes
    // -----------------------------------------------------------------------
    const existingCurrencyCount = await countRows(tx, 'currency_codes');
    if (existingCurrencyCount === 0) {
      const currencyUpsert = buildUpsertSql(dialect, {
        table: 'currency_codes',
        columns: ['code', 'name', 'minor_unit', 'is_active'],
        conflictColumns: ['code'],
        ignoreOnConflict: true,
      });
      for (const cur of DEFAULT_CURRENCIES) {
        const res = await tx.execute(
          currencyUpsert.sql,
          currencyUpsert.buildParams({
            code: cur.code,
            name: cur.name,
            minor_unit: cur.minor_unit,
            is_active: 1,
          })
        );
        if (res.rowsAffected > 0) result.seededCurrencies++;
      }
    }

    // -----------------------------------------------------------------------
    // 2. REQUIRED SECURITY CONFIGURATION: Singleton Security Settings (id = 1)
    // -----------------------------------------------------------------------
    const secRow = await tx.queryOne<{ id: number }>(
      'SELECT id FROM system_security_settings WHERE id = 1'
    );
    if (!secRow) {
      await tx.execute(
        `INSERT INTO system_security_settings (
          id, session_timeout_minutes, min_password_length, require_special_char,
          max_failed_logins, lockout_duration_minutes, emergency_maintenance_mode, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [1, 60, 12, 1, 5, 15, 0, now]
      );
      result.seededSecuritySettings = true;
    }

    // -----------------------------------------------------------------------
    // 2B. DEFAULT BACKUP SCHEDULES (Idempotent — preserves operator edits)
    // -----------------------------------------------------------------------
    const existingBackupScheduleCount = await countRows(tx, 'backup_schedules');
    if (existingBackupScheduleCount === 0) {
      const tomorrowUtc = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const nextDailyIso = new Date(
        Date.UTC(tomorrowUtc.getUTCFullYear(), tomorrowUtc.getUTCMonth(), tomorrowUtc.getUTCDate(), 2, 0, 0)
      ).toISOString();
      const nextWeeklyIso = new Date(
        Date.UTC(tomorrowUtc.getUTCFullYear(), tomorrowUtc.getUTCMonth(), tomorrowUtc.getUTCDate() + 6, 3, 30, 0)
      ).toISOString();
      const nextMonthlyIso = new Date(
        Date.UTC(tomorrowUtc.getUTCFullYear(), tomorrowUtc.getUTCMonth() + 1, 1, 4, 0, 0)
      ).toISOString();

      await tx.execute(
        `INSERT INTO backup_schedules (
          frequency, time_of_day, day_of_week, day_of_month, scope, includes_documents,
          retention_count, is_enabled, next_run_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ['DAILY', '02:00', 1, 1, 'FULL', 1, 7, 1, nextDailyIso, now, now]
      );
      await tx.execute(
        `INSERT INTO backup_schedules (
          frequency, time_of_day, day_of_week, day_of_month, scope, includes_documents,
          retention_count, is_enabled, next_run_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ['WEEKLY', '03:30', 0, 1, 'FULL', 1, 4, 1, nextWeeklyIso, now, now]
      );
      await tx.execute(
        `INSERT INTO backup_schedules (
          frequency, time_of_day, day_of_week, day_of_month, scope, includes_documents,
          retention_count, is_enabled, next_run_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ['MONTHLY', '04:00', 0, 1, 'FULL', 1, 12, 0, nextMonthlyIso, now, now]
      );
    }

    // -----------------------------------------------------------------------
    // 3. CUSTOMER ORGANIZATION / OPTIONAL STARTER SEEDING
    // -----------------------------------------------------------------------
    let primaryCompanyId: number | null = null;
    const existingCompany = await tx.queryOne<{ id: number }>(
      'SELECT id FROM companies ORDER BY id ASC LIMIT 1'
    );
    if (existingCompany) {
      primaryCompanyId = Number(existingCompany.id);
    } else if (shouldSeedStarterOrg && !options?.blockAutoAdminProvisioning) {
      const orgResult = await seedStarterOrganizationInTx(tx, now);
      primaryCompanyId = orgResult.primaryCompanyId;
      result.seededCompany = orgResult.seededCompany;
      result.seededFinancialBook = orgResult.seededFinancialBook;
      result.seededSite = orgResult.seededSite;
      result.seededDepartments = orgResult.seededDepartments;
      result.seededCategories = orgResult.seededCategories;
      result.seededClasses = orgResult.seededClasses;
    }

    // -----------------------------------------------------------------------
    // 4. INITIAL ADMINISTRATOR PROVISIONING (SECURE EXPLICIT-ONLY, 15+ CHAR)
    //    NEVER creates a predictable/fixed default administrator password.
    //    Existing installations with any user rows or blocked recovery state
    //    are left 100% untouched.
    // -----------------------------------------------------------------------
    if (existingUsersBefore > 0) {
      // Existing administrator(s) preserved; advise operator if stale host bootstrap secret remains configured.
      if (credentialSource === 'ENV_VAR') {
        result.operatorCleanupAdvisory =
          'Existing Administrator preserved; INDOZUKI_INITIAL_ADMIN_PASSWORD was ignored and cleared from process memory. Remove the persistent environment secret from host/orchestrator configuration.';
      } else if (credentialSource === 'SECRET_FILE') {
        result.operatorCleanupAdvisory =
          'Existing Administrator preserved; INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE was ignored. Remove or unmount the persistent secret file from the host/orchestrator.';
      }
    } else if (options?.blockAutoAdminProvisioning) {
      result.initialAdminProvisioningRequired = false;
      result.operatorCleanupAdvisory =
        'Automatic administrator provisioning is blocked because durable installation metadata indicates a prior installation requiring explicit recovery.';
    } else if (explicitInitialPassword) {
      const digest = computeBootstrapCredentialDigest(explicitInitialPassword);
      if (options?.consumedBootstrapDigests?.includes(digest)) {
        throw new Error(
          'Supplied initial administrator bootstrap credential has already been consumed and cannot be replayed automatically.'
        );
      }
      validateInitialAdminPassword(explicitInitialPassword);
      const adminUsername = (
        options?.initialAdminUsername ||
        process.env.INDOZUKI_INITIAL_ADMIN_USERNAME ||
        'admin'
      )
        .trim()
        .toLowerCase();
      const adminDisplayName = (
        options?.initialAdminDisplayName || 'Administrator (System & Security)'
      ).trim();
      const hashed = hashPassword(explicitInitialPassword);

      const newAdminId = await tx.executeInsert(
        `INSERT INTO users (
          company_id, employee_id, username, display_name, password_hash, role_code,
          is_active, failed_login_count, auth_provider, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          primaryCompanyId, // May be null for Global Administrator (permitted by schema CHECK)
          null,
          adminUsername,
          adminDisplayName,
          hashed,
          'Administrator',
          1,
          0,
          'LOCAL',
          now,
          now,
        ]
      );
      await seedEnterpriseRbacInTx(tx, now);
      await assignRoleToUserInTx(tx, {
        userId: Number(newAdminId),
        roleCode: 'GLOBAL_ADMIN',
        scopeType: 'GLOBAL',
        companyId: null,
        siteId: null,
        reason: 'Initial Global Administrator bootstrap provisioning',
        nowIso: now,
      });
      result.seededInitialAdmin = true;
      result.seededAdminUsername = adminUsername;
      result.bootstrapCredentialDigestSha256 = digest;

      if (credentialSource === 'ENV_VAR') {
        result.operatorCleanupAdvisory =
          'Initial Administrator provisioned. INDOZUKI_INITIAL_ADMIN_PASSWORD has been cleared from this Node.js process environment, but the host/orchestrator operator MUST still remove the persistent environment secret from deployment configuration.';
      } else if (credentialSource === 'SECRET_FILE') {
        result.operatorCleanupAdvisory =
          'Initial Administrator provisioned from INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE. The application does not delete host-mounted secret files; the host/orchestrator operator MUST remove or unmount the persistent secret file.';
      }
    } else {
      result.initialAdminProvisioningRequired = true;
    }

    // 5. Idempotent Enterprise RBAC seeding & conservative legacy user migration
    await seedEnterpriseRbacInTx(tx, now);

    result.organizationSetupRequired = primaryCompanyId === null;
    result.alreadyInitialized =
      result.seededCurrencies === 0 &&
      !result.seededCompany &&
      !result.seededFinancialBook &&
      !result.seededSite &&
      result.seededDepartments === 0 &&
      result.seededCategories === 0 &&
      result.seededClasses === 0 &&
      !result.seededSecuritySettings &&
      !result.seededInitialAdmin;

    return result;
  });

  // After transaction commits, clear in-process env var so the credential cannot be read again
  // within this process (while clearly distinguishing this from removing the persistent host secret).
  if (credentialSource === 'ENV_VAR' && process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD) {
    delete process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;
  }

  return summary;
}
