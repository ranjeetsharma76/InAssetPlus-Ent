/**
 * Isolated deterministic financial fixture builder for legacy integration tests
 * (DEF-15 remediation — Wave 1A).
 *
 * Guarantees:
 * - Zero dependency on operational `data/inasset.db`
 * - Zero hardcoded passwords or legacy `pbkdf2_test_hash` bypasses
 * - Every test user receives a unique ephemeral strong password hashed with salted scrypt
 * - Applies all versioned SQLite migrations (2026.01.001 .. 2026.11.004)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  bootstrapApplicationDatabase,
  resetStartupStateForTests,
} from '../database/startupBootstrap.ts';
import { getActiveDb, shutdownDatabaseProviders } from '../database/providerRegistry.ts';
import { hashPassword } from '../middleware/authMiddleware.ts';
import { resetRateLimitersForTests } from '../middleware/securityHeadersAndRateLimit.ts';

export interface IsolatedLegacyFixture {
  tmpDir: string;
  dbPath: string;
  passwords: {
    admin: string;
    finance_maker: string;
    finance_checker: string;
    asset_mgr: string;
    viewer: string;
    zenith_maker: string;
  };
  userIds: {
    admin: number;
    finance_maker: number;
    finance_checker: number;
    asset_mgr: number;
    viewer: number;
    zenith_maker: number;
  };
  cleanup: () => Promise<void>;
}

function makeEphemeralPassword(label: string): string {
  return `Tst!${label}#${crypto.randomBytes(6).toString('hex')}9`;
}

export async function createIsolatedLegacyFinancialFixture(
  prefix: string
): Promise<IsolatedLegacyFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(tmpDir, 'isolated.db');
  const cfgPath = path.join(tmpDir, 'db-runtime.enc.json');
  const statePath = path.join(tmpDir, 'installation-state.json');

  const passwords = {
    admin: makeEphemeralPassword('Adm'),
    finance_maker: makeEphemeralPassword('Fm1'),
    finance_checker: makeEphemeralPassword('Fc1'),
    asset_mgr: makeEphemeralPassword('Am1'),
    viewer: makeEphemeralPassword('Vw1'),
    zenith_maker: makeEphemeralPassword('Zm2'),
  };

  const prevAdminEnv = process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;
  const prevDevDisposable = process.env.INDOZUKI_ALLOW_DISPOSABLE_DEV_INSTALL;
  const prevIpMax = process.env.ASSETPLUS_LOGIN_RATE_LIMIT_IP_MAX;
  const prevAcctMax = process.env.ASSETPLUS_LOGIN_RATE_LIMIT_ACCOUNT_MAX;

  process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = passwords.admin;
  process.env.INDOZUKI_ALLOW_DISPOSABLE_DEV_INSTALL = 'true';
  process.env.ASSETPLUS_LOGIN_RATE_LIMIT_IP_MAX = '500';
  process.env.ASSETPLUS_LOGIN_RATE_LIMIT_ACCOUNT_MAX = '500';

  await shutdownDatabaseProviders();
  resetStartupStateForTests();
  resetRateLimitersForTests();

  const boot = await bootstrapApplicationDatabase({
    configPath: cfgPath,
    sqliteDbPath: dbPath,
    installationStatePath: statePath,
    skipSecretInit: true,
  });
  if (!boot.businessApiReady) {
    throw new Error(`Isolated fixture DB failed to boot ready: ${JSON.stringify(boot)}`);
  }

  const db = getActiveDb();
  const now = '2026-01-01T00:00:00Z';

  await db.withTransaction(async (tx) => {
    // 1. Companies (Company 1 = Inteva India, Company 2 = Zenith Corp)
    await tx.execute(
      `INSERT INTO companies (id, code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES
         (1, 'INBAN', 'Inteva Production Pvt. Ltd.', 'Inteva Products India Private Limited', 'INR', 1, ?, ?),
         (2, 'ZENITH', 'Zenith Industrial Systems Pvt. Ltd.', 'Zenith Industrial Systems Private Limited', 'INR', 1, ?, ?)`,
      [now, now, now, now]
    );

    // 2. Sites
    await tx.execute(
      `INSERT INTO sites (id, company_id, code, name, city, country_code, is_active, created_at, updated_at)
       VALUES
         (1, 1, 'BLR-ITC', 'Bangalore ITC', 'Bengaluru', 'IND', 1, ?, ?),
         (2, 1, 'PUN-PL1', 'Pune Plant 1', 'Pune', 'IND', 1, ?, ?),
         (3, 1, 'PUN-PL2', 'Pune Plant 2', 'Pune', 'IND', 1, ?, ?),
         (4, 2, 'ZEN-HQ', 'Zenith HQ', 'Hyderabad', 'IND', 1, ?, ?)`,
      [now, now, now, now, now, now, now, now]
    );

    // 3. Departments
    await tx.execute(
      `INSERT INTO departments (id, company_id, code, name, is_active, created_at, updated_at)
       VALUES
         (1, 1, 'ENG', 'Engineering', 1, ?, ?),
         (2, 1, 'FIN', 'Finance', 1, ?, ?),
         (3, 1, 'OPS', 'Operations', 1, ?, ?),
         (4, 2, 'ZFIN', 'Zenith Finance', 1, ?, ?)`,
      [now, now, now, now, now, now, now, now]
    );

    // 4. Employees
    await tx.execute(
      `INSERT INTO employees (
         id, company_id, employee_number, first_name, last_name, display_name, email,
         department_id, site_id, employment_status, created_at, updated_at
       ) VALUES
         (1, 1, 'EMP-1001', 'Aarav', 'Sharma', 'Aarav Sharma', 'aarav@test.local', 1, 1, 'ACTIVE', ?, ?),
         (2, 1, 'EMP-1002', 'Priya', 'Nair', 'Priya Nair', 'priya@test.local', 2, 1, 'ACTIVE', ?, ?),
         (3, 1, 'EMP-1003', 'Vikram', 'Mehta', 'Vikram Mehta', 'vikram@test.local', 3, 2, 'ACTIVE', ?, ?),
         (4, 1, 'EMP-1004', 'Ananya', 'Rao', 'Ananya Rao', 'ananya@test.local', 2, 1, 'ACTIVE', ?, ?),
         (5, 1, 'EMP-1005', 'Rohan', 'Gupta', 'Rohan Gupta', 'rohan@test.local', 1, 1, 'ACTIVE', ?, ?)`,
      [now, now, now, now, now, now, now, now, now, now]
    );

    // 5. Vendors
    await tx.execute(
      `INSERT INTO vendors (id, scope_company_id, vendor_code, name, is_active, created_at, updated_at)
       VALUES
         (1, NULL, 'VND-DELL', 'Dell Technologies India', 1, ?, ?),
         (2, NULL, 'VND-APPLE', 'Apple India Enterprise', 1, ?, ?),
         (3, NULL, 'VND-CISCO', 'Cisco Systems Capital', 1, ?, ?),
         (4, NULL, 'VND-HERMAN', 'Herman Miller Seating', 1, ?, ?)`,
      [now, now, now, now, now, now, now, now]
    );

    // 6. Income Tax Blocks, Asset Categories & Classes (with eligible_for_buyback = 1 on LAPTOP)
    await tx.execute(
      `INSERT INTO income_tax_blocks (id, block_code, block_name, statutory_rate, description, is_active, created_at)
       VALUES
         (1, 'BLOCK_COMPUTERS_40', 'Computers & Software (40%)', 0.40, 'IT hardware & software', 1, ?),
         (2, 'BLOCK_PLANT_MACHINERY_15', 'Plant & Machinery (15%)', 0.15, 'Industrial machinery & equipment', 1, ?),
         (3, 'BLOCK_FURNITURE_FITTINGS_10', 'Furniture & Fittings (10%)', 0.10, 'Office fixtures & furniture', 1, ?)`,
      [now, now, now]
    );

    await tx.execute(
      `INSERT INTO asset_categories (id, code, name, is_active, eligible_for_buyback, tax_block_id, created_at, updated_at)
       VALUES
         (1, 'LAPTOP', 'Laptops & Mobile Workstations', 1, 1, 1, ?, ?),
         (2, 'SERVER', 'Enterprise Servers & Blades', 1, 0, 1, ?, ?),
         (3, 'NETWORKING', 'Routers, Switches & Firewalls', 1, 0, 1, ?, ?),
         (4, 'MACHINERY', 'Plant & CNC Machinery', 1, 0, 2, ?, ?),
         (5, 'FURNITURE', 'Ergonomic Office Furniture', 1, 0, 3, ?, ?),
         (6, 'TOOLS', 'Precision Metrology Tools', 1, 0, 2, ?, ?)`,
      [now, now, now, now, now, now, now, now, now, now, now, now]
    );

    await tx.execute(
      `INSERT INTO asset_classes (
         id, scope_company_id, code, name, default_useful_life_months, default_residual_percent,
         default_book_method, is_active, created_at, updated_at
       ) VALUES
         (1, NULL, 'CLS-IT-COMP', 'Computers & End-User IT', 36, '5.00', 'SLM', 1, ?, ?),
         (2, NULL, 'CLS-DC-INFRA', 'Data Center & Machinery', 60, '5.00', 'WDV', 1, ?, ?),
         (3, NULL, 'CLS-OFFICE-EQ', 'Office Fixtures & Furniture', 120, '10.00', 'SLM', 1, ?, ?)`,
      [now, now, now, now, now, now]
    );

    // 7. Users (admin = id 1 already provisioned by bootstrapApplicationDatabase with scrypt$)
    // Seed finance_maker (2), finance_checker (3), asset_mgr (4), viewer (5), zenith_maker (6)
    await tx.execute(
      `INSERT INTO users (
         id, company_id, employee_id, username, display_name, email, password_hash,
         role_code, sub_role, app_access_json, auth_provider, is_active, created_at, updated_at
       ) VALUES
         (2, 1, 2, 'finance_maker', 'Priya Nair (Finance Maker)', 'fm@test.local', ?, 'Finance', 'Maker', '["finance","operations","portal"]', 'LOCAL', 1, ?, ?),
         (3, 1, 4, 'finance_checker', 'Ananya Rao (Finance Checker)', 'fc@test.local', ?, 'Finance', 'Checker', '["finance","operations","portal"]', 'LOCAL', 1, ?, ?),
         (4, 1, 3, 'asset_mgr', 'Vikram Mehta (Asset Manager)', 'am@test.local', ?, 'AssetManager', 'Manager', '["itam","eam","operations","portal"]', 'LOCAL', 1, ?, ?),
         (5, 1, 5, 'viewer', 'Rohan Gupta (Viewer)', 'vw@test.local', ?, 'Viewer', 'Viewer', '["finance","itam","eam","operations","portal"]', 'LOCAL', 1, ?, ?),
         (6, 2, NULL, 'zenith_maker', 'Zenith Finance Maker', 'zm@zenith.local', ?, 'Finance', 'Maker', '["finance","operations","portal"]', 'LOCAL', 1, ?, ?)`,
      [
        hashPassword(passwords.finance_maker), now, now,
        hashPassword(passwords.finance_checker), now, now,
        hashPassword(passwords.asset_mgr), now, now,
        hashPassword(passwords.viewer), now, now,
        hashPassword(passwords.zenith_maker), now, now,
      ]
    );

    // 7b. Seed Enterprise RBAC assignments matching each synthetic fixture user's company & role
    await tx.execute(
      `INSERT INTO rbac_user_role_assignments (user_id, role_id, scope_type, company_id, site_id, is_active, assigned_by_user_id, created_at, updated_at)
       SELECT 2, id, 'COMPANY', 1, NULL, 1, 1, ?, ? FROM rbac_roles WHERE code = 'ACCOUNTANT'
       UNION ALL
       SELECT 3, id, 'COMPANY', 1, NULL, 1, 1, ?, ? FROM rbac_roles WHERE code = 'FINANCE_MANAGER'
       UNION ALL
       SELECT 4, id, 'COMPANY', 1, NULL, 1, 1, ?, ? FROM rbac_roles WHERE code = 'ASSET_MANAGER'
       UNION ALL
       SELECT 5, id, 'COMPANY', 1, NULL, 1, 1, ?, ? FROM rbac_roles WHERE code = 'VIEWER'
       UNION ALL
       SELECT 6, id, 'COMPANY', 2, NULL, 1, 1, ?, ? FROM rbac_roles WHERE code = 'ACCOUNTANT'`,
      [now, now, now, now, now, now, now, now, now, now]
    );

    // 8. Financial Books
    await tx.execute(
      `INSERT INTO financial_books (id, company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, created_at, updated_at)
       VALUES
         (1, 1, 'CORPORATE', 'Corporate Statutory Book (India)', 'STATUTORY', 'INR', 4, ?, ?),
         (2, 2, 'CORPORATE', 'Corporate Statutory Book (Zenith)', 'STATUTORY', 'INR', 4, ?, ?)`,
      [now, now, now, now]
    );

    // 9. Sequences
    await tx.execute(
      `INSERT INTO asset_number_sequences (company_id, sequence_name, last_value, updated_at)
       VALUES (1, 'ASSET', 13, ?), (1, 'DISPOSAL', 2, ?), (2, 'ASSET', 10, ?)`,
      [now, now, now]
    );

    // 10. Buyback Policy for Company 1
    await tx.execute(
      `INSERT INTO buyback_policies (
         id, company_id, policy_name, min_age_years, mid_tier_max_years,
         tier_5_to_6_pct, tier_over_6_pct, effective_from, effective_to,
         is_active, change_reason, created_by_user_id, created_at
       ) VALUES (
         1, 1, 'Approved Employee IT Asset Buyback Policy', 5.0, 6.0, 7.5, 5.0,
         '2024-04-01', NULL, 1, 'Baseline corporate IT buyback policy', 1, ?
       )`,
      [now]
    );

    // 11. Company 1 Assets 1..13 + Rev 1 Financial Profiles
    const assetDefs: Array<{
      id: number;
      num: string;
      name: string;
      catId: number;
      clsId: number;
      siteId: number;
      deptId: number;
      empId: number | null;
      acqDate: string;
      cost: string;
      capType: string;
      status: string;
      life: number;
      residual: string;
      method: 'SLM' | 'WDV';
      wdvRate: string | null;
      wdvBasis: string | null;
      conv: string;
      effFrom: string;
      domain: string;
    }> = [
      { id: 1, num: 'INA-INBAN-000001', name: 'Dell Precision 7780', catId: 1, clsId: 1, siteId: 1, deptId: 1, empId: 1, acqDate: '2025-04-01', cost: '123453.00', capType: 'CAPITALIZED', status: 'IN_USE', life: 60, residual: '4333.00', method: 'SLM', wdvRate: null, wdvBasis: null, conv: 'NEXT_MONTH', effFrom: '2025-04-01', domain: 'ITAM' },
      { id: 2, num: 'INA-INBAN-000002', name: 'PowerEdge R760 Server', catId: 2, clsId: 2, siteId: 3, deptId: 1, empId: 5, acqDate: '2025-04-01', cost: '123453.00', capType: 'CAPITALIZED', status: 'IN_USE', life: 60, residual: '4333.00', method: 'WDV', wdvRate: '0.40', wdvBasis: 'NOMINAL_ANNUAL_DIV_12', conv: 'NEXT_MONTH', effFrom: '2025-04-01', domain: 'ITAM' },
      { id: 3, num: 'INA-INBAN-000003', name: 'Apple MacBook Pro 16', catId: 1, clsId: 1, siteId: 2, deptId: 2, empId: 2, acqDate: '2025-01-15', cost: '80000.00', capType: 'CAPITALIZED', status: 'IN_USE', life: 24, residual: '10000.00', method: 'SLM', wdvRate: null, wdvBasis: null, conv: 'FULL_MONTH', effFrom: '2025-01-15', domain: 'ITAM' },
      { id: 4, num: 'INA-INBAN-000004', name: 'Cisco Catalyst 9300', catId: 3, clsId: 2, siteId: 1, deptId: 1, empId: 5, acqDate: '2025-06-15', cost: '150000.00', capType: 'CAPITALIZED', status: 'IN_USE', life: 36, residual: '5000.00', method: 'SLM', wdvRate: null, wdvBasis: null, conv: 'DAILY_PRORATA', effFrom: '2025-06-15', domain: 'ITAM' },
      { id: 5, num: 'INA-INBAN-000005', name: 'Herman Miller Aeron Chair', catId: 5, clsId: 3, siteId: 1, deptId: 3, empId: 3, acqDate: '2024-04-01', cost: '50000.00', capType: 'CAPITALIZED', status: 'IN_USE', life: 24, residual: '0.00', method: 'SLM', wdvRate: null, wdvBasis: null, conv: 'NEXT_MONTH', effFrom: '2024-04-01', domain: 'GENERAL' },
      { id: 6, num: 'INA-INBAN-000006', name: 'Logitech Rally Bar Mini', catId: 1, clsId: 1, siteId: 1, deptId: 3, empId: null, acqDate: '2025-04-01', cost: '12000.00', capType: 'EXPENSED', status: 'IN_STOCK', life: 12, residual: '0.00', method: 'SLM', wdvRate: null, wdvBasis: null, conv: 'NEXT_MONTH', effFrom: '2025-04-01', domain: 'ITAM' },
      { id: 7, num: 'INA-INBAN-000007', name: 'Lenovo ThinkPad X1 Gen 7', catId: 1, clsId: 1, siteId: 1, deptId: 1, empId: null, acqDate: '2021-04-01', cost: '75000.00', capType: 'CAPITALIZED', status: 'DISPOSED', life: 36, residual: '3750.00', method: 'SLM', wdvRate: null, wdvBasis: null, conv: 'NEXT_MONTH', effFrom: '2021-04-01', domain: 'ITAM' },
      { id: 8, num: 'INA-INBAN-000008', name: 'Haas VF-2 CNC Center', catId: 4, clsId: 2, siteId: 3, deptId: 3, empId: 3, acqDate: '2021-04-01', cost: '4200000.00', capType: 'CAPITALIZED', status: 'IN_USE', life: 60, residual: '210000.00', method: 'SLM', wdvRate: null, wdvBasis: null, conv: 'NEXT_MONTH', effFrom: '2021-04-01', domain: 'EAM' },
      { id: 9, num: 'INA-INBAN-000009', name: 'FANUC CRX-10iA Cobot', catId: 4, clsId: 2, siteId: 1, deptId: 1, empId: 5, acqDate: '2023-11-15', cost: '2950000.00', capType: 'CAPITALIZED', status: 'IN_USE', life: 48, residual: '147500.00', method: 'SLM', wdvRate: null, wdvBasis: null, conv: 'NEXT_MONTH', effFrom: '2023-11-15', domain: 'EAM' },
      { id: 10, num: 'INA-INBAN-000010', name: 'Mitutoyo Metrology Toolset', catId: 6, clsId: 2, siteId: 1, deptId: 3, empId: 3, acqDate: '2024-05-15', cost: '48500.00', capType: 'CAPITALIZED', status: 'IN_USE', life: 36, residual: '2425.00', method: 'SLM', wdvRate: null, wdvBasis: null, conv: 'NEXT_MONTH', effFrom: '2024-05-15', domain: 'EAM' },
      { id: 11, num: 'INA-INBAN-000011', name: 'Lenovo ThinkPad T14s Gen 2', catId: 1, clsId: 1, siteId: 1, deptId: 1, empId: 5, acqDate: '2021-05-10', cost: '96000.00', capType: 'CAPITALIZED', status: 'IN_USE', life: 48, residual: '4800.00', method: 'SLM', wdvRate: null, wdvBasis: null, conv: 'NEXT_MONTH', effFrom: '2021-05-10', domain: 'ITAM' },
      { id: 12, num: 'INA-INBAN-000012', name: 'Dell Latitude 7410 Laptop', catId: 1, clsId: 1, siteId: 2, deptId: 3, empId: 3, acqDate: '2020-04-15', cost: '110000.00', capType: 'CAPITALIZED', status: 'IN_USE', life: 48, residual: '5500.00', method: 'SLM', wdvRate: null, wdvBasis: null, conv: 'NEXT_MONTH', effFrom: '2020-04-15', domain: 'ITAM' },
      { id: 13, num: 'INA-INBAN-000013', name: 'Apple MacBook Pro 15 (2019)', catId: 1, clsId: 1, siteId: 1, deptId: 2, empId: null, acqDate: '2021-03-01', cost: '140000.00', capType: 'CAPITALIZED', status: 'DISPOSED', life: 48, residual: '7000.00', method: 'SLM', wdvRate: null, wdvBasis: null, conv: 'NEXT_MONTH', effFrom: '2021-03-01', domain: 'ITAM' },
    ];

    for (const a of assetDefs) {
      await tx.execute(
        `INSERT INTO assets (
           id, company_id, asset_number, asset_tag, name, category_id, asset_class_id,
           site_id, department_id, assigned_employee_id, acquisition_date, acquisition_cost,
           currency_code, capitalization_type, ownership_type, status, condition_code,
           operational_useful_life_months, asset_domain, created_at, created_by_user_id, updated_at, updated_by_user_id
         ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, 'OWNED', ?, 'GOOD', ?, ?, ?, 1, ?, 1)`,
        [
          a.id,
          a.num,
          `TAG-${a.id}`,
          a.name,
          a.catId,
          a.clsId,
          a.siteId,
          a.deptId,
          a.empId,
          a.acqDate,
          a.cost,
          a.capType,
          a.status,
          a.life,
          a.domain,
          now,
          now,
        ]
      );

      await tx.execute(
        `INSERT INTO asset_financial_profiles (
           company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
           capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
           book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
           effective_from, change_reason, created_by_user_id, created_at, approved_by_user_id, approved_at
         ) VALUES (1, ?, 1, 1, ?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, 'PER_PERIOD', ?, 'Initial capitalization', 1, ?, 3, ?)`,
        [
          a.id,
          a.acqDate,
          a.acqDate,
          a.capType,
          a.cost,
          a.residual,
          a.life,
          a.method,
          a.wdvRate,
          a.wdvBasis,
          a.conv,
          a.effFrom,
          now,
          now,
        ]
      );
    }

    // 12. Historical disposals for Asset 7 (inside FY25-26) and Asset 13 (FY26-27)
    await tx.execute(
      `INSERT INTO asset_disposals (
         company_id, asset_id, disposal_number, disposal_type, disposal_date,
         gross_book_value, accumulated_depreciation, net_book_value, sale_proceeds, disposal_expenses,
         profit_loss_amount, currency_code, buyer_or_vendor_name, reason, status,
         recorded_by_user_id, created_at, updated_at
       ) VALUES
         (1, 7, 'DSP-INBAN-000001', 'SCRAP', '2025-05-15', '75000.00', '71250.00', '3750.00', '5000.00', '250.00', '1000.00', 'INR', 'GreenTech E-Waste', 'End of useful life', 'APPROVED', 1, ?, ?),
         (1, 13, 'DSP-INBAN-000002', 'BUYBACK', '2026-08-20', '140000.00', '133000.00', '7000.00', '10500.00', '0.00', '3500.00', 'INR', 'EMP-1002 Priya Nair', 'Employee buyback', 'RECORDED', 1, ?, ?)`,
      [now, now, now, now]
    );

    // 13. Financial Year Closes (close_id 1 = APPROVED FY 2024-25; close_id 2 = DRAFT FY 2025-26)
    await tx.execute(
      `INSERT INTO financial_year_closes (
         id, company_id, financial_book_id, period_start, period_end, fiscal_year, revision_number,
         status, prepared_by_user_id, submitted_at, approved_by_user_id, approved_at, notes, created_at, updated_at
       ) VALUES
         (1, 1, 1, '2024-04-01', '2025-03-31', '2024-25', 1, 'APPROVED', 2, '2025-04-05T10:00:00Z', 3, '2025-04-08T15:30:00Z', 'Seeded FY 2024-25 approved close', '2025-04-05T09:00:00Z', '2025-04-08T15:30:00Z'),
         (2, 1, 1, '2025-04-01', '2026-03-31', '2025-26', 1, 'DRAFT', 2, NULL, NULL, NULL, 'Seeded FY 2025-26 draft close', ?, ?)`,
      [now, now]
    );

    // Asset 5 profile_id is 5 (inserted in order 1..13)
    await tx.execute(
      `INSERT INTO financial_close_snapshots (
         company_id, financial_book_id, close_id, period_start, period_end, asset_id, profile_id,
         method, engine_version, opening_cost, opening_nbv, period_depreciation, adjustment_amount,
         accumulated_depreciation, closing_nbv, currency_code, snapshot_hash, created_at
       ) VALUES (
         1, 1, 1, '2024-04-01', '2025-03-31', 5, 5,
         'SLM', '1.1.0-inasset-authoritative', '50000.00', '50000.00', '25000.00', '0.00',
         '25000.00', '25000.00', 'INR',
         'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', '2025-04-08T15:30:00Z'
       )`
    );

    await tx.execute(
      `INSERT INTO posting_batches (
         id, company_id, financial_book_id, close_id, batch_number, revision_number,
         status, created_by_user_id, approved_by_user_id, created_at, approved_at
       ) VALUES (1, 1, 1, 1, 'PB-2024-25-001', 1, 'RECORDED', 2, 3, '2025-04-08T15:30:00Z', '2025-04-08T15:35:00Z')`
    );

    await tx.execute(
      `INSERT INTO posting_batch_lines (
         company_id, financial_book_id, close_id, posting_batch_id, line_number,
         asset_id, account_code, account_name, description, debit_amount, credit_amount, currency_code
       ) VALUES
         (1, 1, 1, 1, 1, 5, 'GL-6100-DEP', 'Depreciation Expense', 'FY 2024-25 Depreciation', '25000.00', '0.00', 'INR'),
         (1, 1, 1, 1, 2, 5, 'GL-1820-ACCDEP', 'Accumulated Depreciation', 'FY 2024-25 Acc Depreciation', '0.00', '25000.00', 'INR')`
    );
  });

  // Ensure SQLite DB WAL is flushed cleanly before tests open auxiliary readers
  const flushCheck = new DatabaseSync(dbPath);
  flushCheck.close();

  return {
    tmpDir,
    dbPath,
    passwords,
    userIds: {
      admin: 1,
      finance_maker: 2,
      finance_checker: 3,
      asset_mgr: 4,
      viewer: 5,
      zenith_maker: 6,
    },
    cleanup: async () => {
      await shutdownDatabaseProviders();
      resetStartupStateForTests();
      if (prevAdminEnv === undefined) delete process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;
      else process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = prevAdminEnv;
      if (prevDevDisposable === undefined) delete process.env.INDOZUKI_ALLOW_DISPOSABLE_DEV_INSTALL;
      else process.env.INDOZUKI_ALLOW_DISPOSABLE_DEV_INSTALL = prevDevDisposable;
      if (prevIpMax === undefined) delete process.env.ASSETPLUS_LOGIN_RATE_LIMIT_IP_MAX;
      else process.env.ASSETPLUS_LOGIN_RATE_LIMIT_IP_MAX = prevIpMax;
      if (prevAcctMax === undefined) delete process.env.ASSETPLUS_LOGIN_RATE_LIMIT_ACCOUNT_MAX;
      else process.env.ASSETPLUS_LOGIN_RATE_LIMIT_ACCOUNT_MAX = prevAcctMax;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}
