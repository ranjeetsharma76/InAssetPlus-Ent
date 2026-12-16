import crypto from 'node:crypto';

// Exact historical SHA-256 hashes of the superseded Phase-0 no-op `SELECT 1;` baseline entry
export const LEGACY_NOOP_SQLITE_BASELINE_SHA256 = crypto
  .createHash('sha256')
  .update('2026.01.001|sqlite|baseline_inasset_core_and_itam_eam|SELECT 1;')
  .digest('hex');

export const LEGACY_NOOP_MSSQL_BASELINE_SHA256 = crypto
  .createHash('sha256')
  .update('2026.01.001|mssql|baseline_inasset_core_and_itam_eam|SELECT 1;')
  .digest('hex');
