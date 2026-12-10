# AssetPlus Enterprise Edition — Backup & Restore Security Report

**Application:** AssetPlus Enterprise Edition (Standalone)  
**Date:** 2026-11-27  
**Defect Reference:** `DEF-05` (P0 — Closed)

---

## 1. Original Defect Summary (Independent Source Review Findings)

Prior to Wave 1B.1 remediation, `server/routes/adminBackupRoutes.ts` exhibited eight P0 security and data-integrity flaws:
1. Deleted operational records before validating or staging backup data.
2. Disabled SQLite foreign-key enforcement globally without pre-commit verification.
3. Caught and swallowed per-table copy exceptions while continuing restoration.
4. Preserved active `user_sessions` rows across database replacement.
5. Caught top-level restoration exceptions without reliably failing closed.
6. Returned `success: true` even after partial table restoration failures.
7. Defaulted a missing `PRAGMA integrity_check` result to `'ok'`.
8. Claimed atomicity without transactional or safety-snapshot rollback guarantees.

---

## 2. Remediated Security Controls & Threat Coverage

| Threat / Attack Vector | Control Implemented | Verification Evidence |
|---|---|---|
| Unauthorized backup creation, download, or restoration | Strict `Administrator` role enforcement + explicit password re-authentication (`admin_password`) on restore; DB-independent recovery credential path supported during recovery mode | `wave1b1Remediation.test.ts` (Tests 1, 3), `wave1b1cClosureAcceptance.test.ts` (Test 5) |
| Tampered backup file on disk | Timing-safe SHA-256 check against cataloged `backups.sha256_hash` before extraction | `wave1b1Remediation.test.ts` (Test 3) |
| Tampered inner SQLite inside `.inasset-backup` | Manifest v2 `db_sha256` timing-safe verification against extracted SQLite file | `wave1b1cClosureAcceptance.test.ts` (Test 5B) |
| Archive path traversal (Tar-Slip) & symlink/device injection | Pre-extraction `tar -tvzf` listing inspection rejecting `..`, absolute paths, symlinks, hard links, FIFOs, and device nodes | `wave1b1Remediation.test.ts` (Test 3) |
| Corrupt, truncated, or incomplete SQLite backup | Staged `PRAGMA integrity_check = ok` (fail-closed on null/missing), `PRAGMA foreign_key_check = 0`, and required-table schema check | `wave1b1Remediation.test.ts` (Test 3) |
| Restoring legacy weak password hashes (`pbkdf2_test_hash` / plaintext / unknown) | Staged scan of `users` forces any active `LOCAL` account with non-`scrypt$` hash to `is_active = 0` and `password_hash = 'LOCKED_LEGACY_CREDENTIAL_RESET_REQUIRED'`; verifies >=1 active `scrypt$` Administrator remains | `wave1b1cClosureAcceptance.test.ts` (Test 5D) |
| Session fixation / resurrection of pre-Wave-1A plaintext sessions | Unconditional `DELETE FROM user_sessions` inside the restore transaction; all users must re-authenticate post-restore | `wave1b1Remediation.test.ts` (Test 1), `wave1b1cClosureAcceptance.test.ts` (Test 5D) |
| Schema downgrade or checksum tampering | Staged verification of historical `schema_migrations` checksums; older supported DBs (`2026.11.003`/`2026.11.004`) upgraded through `runPendingMigrations()` in staging; unknown/tampered/future versions rejected | `wave1b1cClosureAcceptance.test.ts` (Test 5D) |
| Concurrent writes / background jobs corrupting live restore | Exclusive restore lock middleware returns HTTP `503` maintenance mode to concurrent requests; registered schedulers (`alertEngine`, `reportGovernance`) suspended before apply and resumed in `finally` | `wave1b1cClosureAcceptance.test.ts` (Test 5C) |
| Partial commit / silent `success: true` on failure | Pre-restore `VACUUM INTO` safety snapshot, SQLite transaction rollback, filesystem rollback + DB fallback restore on post-commit error; never returns `success: true` on error | `wave1b1Remediation.test.ts` (Test 4) |
| Abrupt process crash mid-filesystem-swap | Durable `0o600` `.restore-in-progress.json` marker records `phase`, `safetyFilePath`, and `docsBackupSwapDir` for operator recovery | `wave1b1cClosureAcceptance.test.ts` (Test 5E) |
| Secret Vault overwrite or key loss during DB restore | Vault files, keyring manifest, runtime config, and installation state are strictly excluded from backup archives and never modified during restore | `BACKUP_AND_RESTORE_ARCHITECTURE.md`, `wave1b1cClosureAcceptance.test.ts` |

---

## 3. Residual Limitations

1. **Cross-Layer Crash Window:** Hard process termination (`SIGKILL` / host power loss) between SQLite transaction commit and filesystem `asset-documents/` swap cannot be made kernel-atomic across two storage engines; it is mitigated by the durable `.restore-in-progress.json` marker and preserved pre-restore safety snapshot.
2. **SQL Server Backups:** In-app backup/restore is intentionally scoped to SQLite; Microsoft SQL Server deployments must use native SQL Server backup/restore procedures.
3. **External Off-Host Storage:** Application backups are stored inside `data/backups/` on the host container until explicitly downloaded by an administrator or replicated by external host backup tooling.
