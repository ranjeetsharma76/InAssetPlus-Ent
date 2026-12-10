import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createIsolatedLegacyFinancialFixture } from './testFixtures/legacyFinancialFixture.ts';

process.env.INASSET_SKIP_AUTO_START = 'true';
process.env.INASSET_DISABLE_VITE = 'true';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (!Object.is(actual, expected)) {
    throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

async function loginAs(baseUrl: string, username: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const data = (await res.json()) as any;
  assert(res.ok && data.sessionToken, `Login failed for ${username}: ${JSON.stringify(data)}`);
  return String(data.sessionToken);
}

async function putProfile(
  baseUrl: string,
  assetId: number,
  token: string,
  body: Record<string, unknown>
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${baseUrl}/api/financials/asset/${assetId}/profile`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return { status: res.status, data };
}

export async function runStage2A3aProfileRevisionApiTests(): Promise<void> {
  const fixture = await createIsolatedLegacyFinancialFixture('inasset-2a3a-');
  let server: http.Server | null = null;

  try {
    const { createApp } = await import('../server.ts');
    const app = createApp();
    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const financeToken = await loginAs(baseUrl, 'finance_maker', fixture.passwords.finance_maker);
    const adminToken = await loginAs(baseUrl, 'admin', fixture.passwords.admin);
    const assetMgrToken = await loginAs(baseUrl, 'asset_mgr', fixture.passwords.asset_mgr);
    const viewerToken = await loginAs(baseUrl, 'viewer', fixture.passwords.viewer);

    const tmpDb = new DatabaseSync(fixture.dbPath);

    try {
      const asset1Before = tmpDb.prepare('SELECT * FROM assets WHERE id = 1').get() as any;
      const rev1Asset1Before = tmpDb
        .prepare('SELECT * FROM asset_financial_profiles WHERE asset_id = 1 AND profile_revision = 1')
        .get() as any;
      const rev1Asset3Before = tmpDb
        .prepare('SELECT * FROM asset_financial_profiles WHERE asset_id = 3 AND profile_revision = 1')
        .get() as any;
      const rev1Asset4Before = tmpDb
        .prepare('SELECT * FROM asset_financial_profiles WHERE asset_id = 4 AND profile_revision = 1')
        .get() as any;
      assertEqual(rev1Asset3Before.effective_from, '2025-01-15', 'Legacy asset 3 initial effective_from');
      assertEqual(rev1Asset4Before.effective_from, '2025-06-15', 'Legacy asset 4 initial effective_from');

      // 10. Unauthorized role cannot modify financial policy
      const mgrAttempt = await putProfile(baseUrl, 1, assetMgrToken, {
        useful_life_months: 60,
        effective_from: '2026-06-01',
        change_reason: 'Unauthorized role test',
      });
      assertEqual(mgrAttempt.status, 403, 'AssetManager rejected with 403');
      const viewerAttempt = await putProfile(baseUrl, 1, viewerToken, {
        useful_life_months: 60,
        effective_from: '2026-06-01',
        change_reason: 'Unauthorized viewer test',
      });
      assertEqual(viewerAttempt.status, 403, 'Viewer rejected with 403');
      console.log('[PASS] Test 10: Unauthorized roles rejected (403)');

      // 11. Missing change_reason rejected
      const missingReason = await putProfile(baseUrl, 1, financeToken, {
        useful_life_months: 72,
        effective_from: '2026-06-01',
        change_reason: '   ',
      });
      assertEqual(missingReason.status, 400, 'Blank change_reason rejected');
      console.log('[PASS] Test 11: Missing/blank change_reason rejected (400)');

      // 12. depreciable_cost below residual_value rejected
      const costBelowResid = await putProfile(baseUrl, 1, financeToken, {
        depreciable_cost: 4000,
        residual_value: 4333,
        effective_from: '2026-06-01',
        change_reason: 'Invalid cost < residual',
      });
      assertEqual(costBelowResid.status, 400, 'depreciable_cost < residual_value rejected');
      assert(
        String(costBelowResid.data.error).toLowerCase().includes('residual'),
        'Clear error message for cost < residual'
      );
      console.log('[PASS] Test 12: depreciable_cost below residual_value rejected (400)');

      // 2. Mid-month date rejected (not silently replaced)
      const midMonth = await putProfile(baseUrl, 1, financeToken, {
        useful_life_months: 72,
        effective_from: '2026-06-15',
        change_reason: 'Mid-month rejection test',
      });
      assertEqual(midMonth.status, 400, 'Mid-month effective_from rejected');
      console.log('[PASS] Test 2: Mid-month date rejected (400)');

      // 3. Invalid dates rejected
      for (const badDate of ['2026-13-01', '2026-00-01', '2026-02-30', '2026-6-01', 'not-a-date', 20260601]) {
        const badRes = await putProfile(baseUrl, 1, financeToken, {
          useful_life_months: 72,
          effective_from: badDate,
          change_reason: 'Invalid date rejection test',
        });
        assertEqual(badRes.status, 400, `Invalid date ${String(badDate)} rejected`);
      }
      console.log('[PASS] Test 3: Invalid calendar/format dates rejected (400)');

      // 5. Effective date within an approved FY rejected (2024-25 APPROVED: 2024-04-01..2025-03-31)
      // Asset 8 has capDate 2021-04-01, effective_from 2021-04-01
      const withinApprovedFy = await putProfile(baseUrl, 8, financeToken, {
        useful_life_months: 72,
        effective_from: '2025-02-01',
        change_reason: 'Attempt inside approved FY 2024-25',
      });
      assertEqual(withinApprovedFy.status, 400, 'Effective date within approved FY rejected');
      assert(
        String(withinApprovedFy.data.error).includes('Period Lock Violation'),
        `Period Lock Violation message returned: ${withinApprovedFy.data.error}`
      );
      console.log('[PASS] Test 5: Effective date within approved FY rejected (400 Period Lock Violation)');

      // 6. Effective date equal to approved FY period_end rejected
      // Insert an isolated test APPROVED close ending on 2026-03-01 for asset 8's company/book
      tmpDb
        .prepare(
          `INSERT INTO financial_year_closes
             (company_id, financial_book_id, period_start, period_end, fiscal_year, revision_number, status, prepared_by_user_id, created_at, updated_at)
           VALUES (1, 1, '2025-04-01', '2026-03-01', '2025-26-TEST', 1, 'APPROVED', 2, '2026-03-02T00:00:00Z', '2026-03-02T00:00:00Z')`
        )
        .run();

      const equalApprovedEnd = await putProfile(baseUrl, 8, financeToken, {
        useful_life_months: 72,
        effective_from: '2026-03-01',
        change_reason: 'Attempt equal to approved period_end',
      });
      assertEqual(equalApprovedEnd.status, 400, 'Effective date equal to approved period_end rejected');
      assert(
        String(equalApprovedEnd.data.error).includes('Period Lock Violation'),
        'Period Lock Violation on period_end boundary'
      );
      console.log('[PASS] Test 6: Effective date equal to approved period_end rejected (400 Period Lock Violation)');

      // 7 & 1. Effective date AFTER approved FY period_end & 1st day of month accepted
      const afterApprovedEnd = await putProfile(baseUrl, 8, financeToken, {
        useful_life_months: 72,
        effective_from: '2026-04-01',
        change_reason: 'Valid extension after approved close',
      });
      assertEqual(afterApprovedEnd.status, 200, 'First-of-month after approved close accepted');
      assertEqual(afterApprovedEnd.data.profileRevision, 2, 'Next profile_revision incremented to 2');
      assertEqual(afterApprovedEnd.data.effectiveFrom, '2026-04-01', 'Exact requested effectiveFrom stored');
      console.log('[PASS] Tests 1 & 7: Valid YYYY-MM-01 after approved FY period_end accepted (200)');

      // Verify REOPENED close follows reopening workflow (if changed to REOPENED, period within it becomes writable)
      tmpDb
        .prepare(`UPDATE financial_year_closes SET status = 'REOPENED' WHERE fiscal_year = '2025-26-TEST'`)
        .run();
      const reopenedRes = await putProfile(baseUrl, 9, financeToken, {
        useful_life_months: 60,
        effective_from: '2026-02-01',
        change_reason: 'Policy revision inside formally reopened FY',
      });
      assertEqual(reopenedRes.status, 200, 'REOPENED FY permits effective date within reopened year');

      // 8. Backdated revision earlier than latest revision rejected
      const backdatedBeforeRev2 = await putProfile(baseUrl, 8, adminToken, {
        useful_life_months: 84,
        effective_from: '2025-05-01',
        change_reason: 'Backdated earlier than rev 2',
      });
      assertEqual(backdatedBeforeRev2.status, 400, 'Effective date earlier than latest revision rejected');
      console.log('[PASS] Test 8: Backdated revision earlier than latest revision rejected (400)');

      // 4. Omitted effective_from defaults to first day of current calendar month
      const expectedCurrentMonthStart = `${new Date().toISOString().slice(0, 7)}-01`;
      const omittedRes = await putProfile(baseUrl, 1, adminToken, {
        book_method: 'WDV',
        book_wdv_rate: 0.4,
        change_reason: 'Switch Asset 1 to WDV using default effective month',
      });
      assertEqual(omittedRes.status, 200, 'Omitted effective_from succeeded');
      assertEqual(omittedRes.data.profileRevision, 2, 'Asset 1 next revision is 2');
      assertEqual(
        omittedRes.data.effectiveFrom,
        expectedCurrentMonthStart,
        'Omitted effective_from defaulted to current YYYY-MM-01'
      );
      console.log('[PASS] Test 4: Omitted effective_from defaults to first day of current calendar month');

      // 9. Existing revisions remain unchanged (append-only) + audit trail check + asset cost/life separation
      const rev1Asset1After = tmpDb
        .prepare('SELECT * FROM asset_financial_profiles WHERE asset_id = 1 AND profile_revision = 1')
        .get() as any;
      const rev2Asset1After = tmpDb
        .prepare('SELECT * FROM asset_financial_profiles WHERE asset_id = 1 AND profile_revision = 2')
        .get() as any;
      const asset1After = tmpDb.prepare('SELECT * FROM assets WHERE id = 1').get() as any;

      assertEqual(JSON.stringify(rev1Asset1After), JSON.stringify(rev1Asset1Before), 'Asset 1 Rev 1 row untouched');
      assertEqual(rev2Asset1After.effective_from, expectedCurrentMonthStart, 'Rev 2 persisted effective_from');
      assertEqual(asset1After.acquisition_cost, asset1Before.acquisition_cost, 'assets.acquisition_cost untouched');
      assertEqual(
        asset1After.operational_useful_life_months,
        asset1Before.operational_useful_life_months,
        'assets.operational_useful_life_months untouched'
      );

      const auditEntry = tmpDb
        .prepare(
          `SELECT * FROM audit_logs
           WHERE target_type = 'FINANCIAL_PROFILE' AND target_id = 1 AND event_type = 'PROFILE_REVISION_CREATED'
           ORDER BY id DESC LIMIT 1`
        )
        .get() as any;
      assert(auditEntry, 'Audit log recorded for PROFILE_REVISION_CREATED');
      const afterJson = JSON.parse(auditEntry.after_json);
      const beforeJson = JSON.parse(auditEntry.before_json);
      assertEqual(afterJson.effective_from, expectedCurrentMonthStart, 'Audit after_json records effective_from');
      assertEqual(beforeJson.effective_from, rev1Asset1Before.effective_from, 'Audit before_json records prior effective_from');
      assertEqual(afterJson.revision, 2, 'Audit after_json records revision 2');
      console.log('[PASS] Test 9: Existing revisions unchanged & audit trail records effective_from');

      // 13. Legacy mid-month stored records remain unchanged even when revising Asset 3
      const asset3Rev2 = await putProfile(baseUrl, 3, financeToken, {
        useful_life_months: 36,
        effective_from: '2026-06-01',
        change_reason: 'Extend Asset 3 life prospectively',
      });
      assertEqual(asset3Rev2.status, 200, 'Revising legacy mid-month asset prospectively succeeds');
      const rev1Asset3After = tmpDb
        .prepare('SELECT * FROM asset_financial_profiles WHERE asset_id = 3 AND profile_revision = 1')
        .get() as any;
      const rev1Asset4After = tmpDb
        .prepare('SELECT * FROM asset_financial_profiles WHERE asset_id = 4 AND profile_revision = 1')
        .get() as any;
      assertEqual(JSON.stringify(rev1Asset3After), JSON.stringify(rev1Asset3Before), 'Legacy Asset 3 Rev 1 untouched');
      assertEqual(JSON.stringify(rev1Asset4After), JSON.stringify(rev1Asset4Before), 'Legacy Asset 4 Rev 1 untouched');
      console.log('[PASS] Test 13: Legacy mid-month stored records remain completely unchanged');
      console.log('\nALL 13 STAGE 2A.3a PROFILE REVISION API TESTS PASSED.');
    } finally {
      tmpDb.close();
    }
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await fixture.cleanup();
  }
}

const invokedDirectly =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.includes('profileRevisionApi.test');
if (invokedDirectly) {
  runStage2A3aProfileRevisionApiTests().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
