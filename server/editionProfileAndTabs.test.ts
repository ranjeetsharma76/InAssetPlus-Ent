import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EDITION_PROFILES,
  filterAllowedAppsByEdition,
  getEditionProfile,
  isApiPathAllowedInEdition,
  normalizeEditionId,
} from '../shared/editionProfile.ts';
import {
  buildConsolidatedSidebarSections,
  getModuleSubTabs,
} from '../src/lib/sidebarConfig.ts';

test('3-Tier Edition Profile: STANDARD, MIDMARKET, and ENTERPRISE app/API/tab gating', () => {
  assert.equal(normalizeEditionId('smb'), 'STANDARD');
  assert.equal(normalizeEditionId('inteva'), 'MIDMARKET');
  assert.equal(normalizeEditionId(undefined), 'ENTERPRISE');

  const allApps = ['itam', 'eam', 'operations', 'finance', 'admin', 'portal'] as const;

  // 1. STANDARD (100-1,000 non-manufacturing)
  const std = getEditionProfile('STANDARD');
  assert.deepEqual(filterAllowedAppsByEdition(allApps, std), ['operations', 'finance', 'admin', 'portal']);
  assert.equal(isApiPathAllowedInEdition('/eam/assets', std).allowed, false);
  assert.equal(isApiPathAllowedInEdition('/itam/hardware', std).allowed, false);
  assert.equal(isApiPathAllowedInEdition('/admin/db-migration/status', std).allowed, false);
  assert.equal(isApiPathAllowedInEdition('/automation/jobs', std).allowed, false);
  assert.equal(isApiPathAllowedInEdition('/financials/enterprise/cwip', std).allowed, false);
  assert.equal(isApiPathAllowedInEdition('/assets', std).allowed, true);
  assert.equal(isApiPathAllowedInEdition('/closes', std).allowed, true);

  const stdSections = buildConsolidatedSidebarSections({
    allowedApps: [...allApps],
    counts: { assetCount: 10, pendingCloseCount: 1, criticalAlertsCount: 0 },
    edition: std,
  });
  const stdNavIds = stdSections.flatMap((s) => s.items.map((i) => i.id));
  assert.ok(!stdNavIds.includes('eam'));
  assert.ok(!stdNavIds.includes('itam'));
  assert.ok(stdNavIds.includes('asset-register'));
  assert.ok(stdNavIds.includes('finance'));

  const stdAdminTabs = getModuleSubTabs('administration', std).map((t) => t.tab);
  assert.deepEqual(stdAdminTabs, ['admin-users', 'admin-appearance', 'admin-secrets', 'admin-backup']);

  // 2. MIDMARKET (up to 5,000 with small factories)
  const mid = EDITION_PROFILES.MIDMARKET;
  assert.deepEqual(filterAllowedAppsByEdition(allApps, mid), [...allApps]);
  assert.equal(isApiPathAllowedInEdition('/eam/work-orders', mid).allowed, true);
  assert.equal(isApiPathAllowedInEdition('/itam/software', mid).allowed, true);
  assert.equal(isApiPathAllowedInEdition('/admin/db-migration/status', mid).allowed, false);
  assert.equal(isApiPathAllowedInEdition('/automation/outbox', mid).allowed, false);

  // 3. ENTERPRISE (full suite)
  const ent = EDITION_PROFILES.ENTERPRISE;
  assert.equal(isApiPathAllowedInEdition('/admin/db-migration/status', ent).allowed, true);
  assert.equal(isApiPathAllowedInEdition('/automation/jobs', ent).allowed, true);
  assert.deepEqual(
    getModuleSubTabs('administration', ent).map((t) => t.tab),
    [
      'admin-users',
      'admin-appearance',
      'admin-secrets',
      'admin-backup',
      'admin-db-migration',
      'admin-automation',
    ]
  );
  assert.equal(getModuleSubTabs('finance', ent).length, 8);
  assert.equal(getModuleSubTabs('asset-register', ent).length, 4);
});
