# AssetPlus Enterprise Edition — Backup Archive Format Specification

**Application:** AssetPlus Enterprise Edition (Standalone)  
**Specification Version:** Format Version `2`  
**Date:** 2026-11-27

---

## 1. Supported Artifact Formats

| Format | Extension | Scope | Container Type | Contents |
|---|---|---|---|---|
| Database-Only Snapshot | `.inasset-db` | `DB_ONLY` | Raw SQLite 3 database file | Consistent `VACUUM INTO` SQLite database (including `asset_document_blobs`) |
| Full Application Backup Archive | `.inasset-backup` | `FULL` | POSIX `tar` compressed with `gzip` (`.tar.gz`) | `manifest_<timestamp>.json`, `<name>.inasset-db`, optional `asset-documents/` directory tree |

Legacy unversioned `.inasset-backup` archives created prior to manifest v2 remain structurally inspectable if they contain a valid SQLite database and pass strict tar-entry and SQLite integrity/schema checks, while all newly generated archives emit `format_version: 2`.

---

## 2. Manifest v2 JSON Schema (`manifest_<timestamp>.json`)

```json
{
  "format_version": 2,
  "app": "AssetPlus Enterprise Edition",
  "created_at": "2026-11-27T12:00:00.000Z",
  "scope": "FULL",
  "schema_version": "2026.11.005",
  "db_filename": "Backup_20261127.inasset-db",
  "db_sha256": "<64-char-lowercase-hex-sha256>",
  "includes_documents": true,
  "includes_database_blobs": true,
  "excluded_recovery_layers": [
    "runtime_config",
    "installation_state",
    "secret_vault",
    "protected_key_backup"
  ],
  "notes": "Optional operator description"
}
```

### Mandatory Validation Rules During Restoration

1. **Outer Archive Digest:** SHA-256 of the `.inasset-backup` or `.inasset-db` file on disk MUST match the cataloged `backups.sha256_hash` using `crypto.timingSafeEqual`.
2. **Archive Entry Safety (Pre-Extraction `tar -tvzf` Scan):**
   - Rejects any entry starting with `/` or `\` (absolute path).
   - Rejects any entry containing `..` path traversal segments.
   - Rejects any symbolic link (`l`), hard link (`h`), FIFO (`p`), character device (`c`), or block device (`b`).
   - Rejects archives exceeding entry-count or extracted size safety caps.
3. **Manifest Integrity Checks (when manifest present):**
   - Must parse as valid JSON object.
   - `db_filename` (if present) must match the extracted SQLite filename (basename only, no path separators).
   - `db_sha256` (required in format version `2`) must be a 64-hex-character string matching the SHA-256 of the extracted SQLite database file via `crypto.timingSafeEqual`.
   - If `includes_documents === true` and `asset-documents/` is expected, extraction validates directory containment.
4. **SQLite Structural & Schema Checks (on Staged Copy):**
   - SQLite header magic bytes (`SQLite format 3\0`).
   - `PRAGMA integrity_check` MUST equal `'ok'` (missing or undefined result fails closed).
   - `PRAGMA foreign_key_check` MUST return `0` rows.
   - Required operational tables (`users`, `schema_migrations`, `system_security_settings`, `assets`, `companies`, etc.) MUST exist.
   - Applied `schema_migrations` checksums MUST match known immutable historical checksums; unrecognized or future schema versions fail closed.

---

## 3. HTTP Download Contract (`GET /api/admin/backups/:id/download`)

- **Authentication:** Administrator session required.
- **Headers:**
  - `Content-Type: application/octet-stream`
  - `Content-Disposition: attachment; filename="<sanitized-filename>"`
  - `X-Content-Type-Options: nosniff`
- **Path Safety:** Verifies `file_path` resolves strictly inside `BACKUPS_DIR` before streaming.
- **Integrity Verification:** Operators should verify downloaded file SHA-256 against the `sha256_hash` displayed in Backup History (or returned by `POST /api/admin/backups/:id/verify`).
