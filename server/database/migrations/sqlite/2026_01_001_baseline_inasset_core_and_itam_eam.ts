// Schema migration 2026.01.001 (sqlite): baseline_inasset_core_and_itam_eam
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';
import { SQLITE_BASELINE_UP_SQL } from '../../baselineSchema.ts';
import { LEGACY_NOOP_SQLITE_BASELINE_SHA256 } from '../legacyChecksums.ts';

export const m_2026_01_001_baseline_inasset_core_and_itam_eam: SchemaMigrationDefinition = {
    version: '2026.01.001',
    name: 'baseline_inasset_core_and_itam_eam',
    description:
      'Genuine baseline schema establishing all 66 core, financial, verification, governance, ITAM, and EAM tables, foreign keys, check constraints, and indexes.',
    provider: 'sqlite',
    destructive: false,
    upSql: SQLITE_BASELINE_UP_SQL,
    acceptedLegacyChecksums: [LEGACY_NOOP_SQLITE_BASELINE_SHA256],
  };
