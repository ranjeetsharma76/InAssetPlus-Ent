// Schema migration 2026.12.010 (sqlite): stage1_statutory_compliance_schema
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_010_stage1_statutory_compliance_schema: SchemaMigrationDefinition = {
    version: '2026.12.010',
    name: 'stage1_statutory_compliance_schema',
    description:
      'Adds Indian statutory compliance fields: company tax_regime/effective_tax_rate, asset HSN/ITC/GST/shift_mode/residual_justification, CWIP Schedule III start/expected/suspension fields, disposal GST/Sec 18(6) fields, vendor MSME fields, and missing Income Tax Appendix I blocks.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `ALTER TABLE companies ADD COLUMN tax_regime TEXT NOT NULL DEFAULT '115BAA';`,
      `ALTER TABLE companies ADD COLUMN effective_tax_rate REAL NOT NULL DEFAULT 0.2517;`,
      `ALTER TABLE assets ADD COLUMN hsn_code TEXT NULL;`,
      `ALTER TABLE assets ADD COLUMN itc_eligibility TEXT NOT NULL DEFAULT 'ELIGIBLE';`,
      `ALTER TABLE assets ADD COLUMN itc_claimed_amount REAL NOT NULL DEFAULT 0;`,
      `ALTER TABLE assets ADD COLUMN gst_rate_pct REAL NOT NULL DEFAULT 18;`,
      `ALTER TABLE assets ADD COLUMN shift_mode TEXT NOT NULL DEFAULT 'SINGLE';`,
      `ALTER TABLE assets ADD COLUMN residual_justification TEXT NULL;`,
      `ALTER TABLE asset_cwip_projects ADD COLUMN project_start_date TEXT NULL;`,
      `ALTER TABLE asset_cwip_projects ADD COLUMN expected_completion_date TEXT NULL;`,
      `ALTER TABLE asset_cwip_projects ADD COLUMN is_temporarily_suspended INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE asset_cwip_projects ADD COLUMN suspended_since_date TEXT NULL;`,
      `ALTER TABLE asset_cwip_projects ADD COLUMN suspension_reason TEXT NULL;`,
      `ALTER TABLE asset_disposals ADD COLUMN hsn_code TEXT NULL;`,
      `ALTER TABLE asset_disposals ADD COLUMN gst_rate_pct REAL NOT NULL DEFAULT 0;`,
      `ALTER TABLE asset_disposals ADD COLUMN gst_output_amount REAL NOT NULL DEFAULT 0;`,
      `ALTER TABLE asset_disposals ADD COLUMN gst_itc_reversal_sec18_6 REAL NOT NULL DEFAULT 0;`,
      `ALTER TABLE asset_disposals ADD COLUMN gst_payable_amount REAL NOT NULL DEFAULT 0;`,
      `ALTER TABLE vendors ADD COLUMN msme_category TEXT NULL;`,
      `ALTER TABLE vendors ADD COLUMN msme_udyam_number TEXT NULL;`,
      `INSERT OR IGNORE INTO income_tax_blocks (block_code, block_name, statutory_rate, description, is_active, created_at)
       SELECT v.block_code, v.block_name, v.statutory_rate, v.description, 1, datetime('now')
       FROM (
         SELECT 'BLOCK_RESIDENTIAL_BUILDINGS_5' AS block_code, 'Buildings (Residential)' AS block_name, 0.05 AS statutory_rate, 'Buildings used mainly for residential purposes except hotels/boarding houses (Appendix I)' AS description
         UNION ALL SELECT 'BLOCK_TEMP_STRUCTURES_40', 'Purely Temporary Erections', 0.40, 'Purely temporary erections such as wooden structures (Appendix I)'
         UNION ALL SELECT 'BLOCK_POLLUTION_ENERGY_40', 'Pollution Control & Energy Saving Devices', 0.40, 'Air/water pollution control equipment, solid waste recycling, renewable & energy-saving devices (Appendix I)'
         UNION ALL SELECT 'BLOCK_COMMERCIAL_HIRE_VEHICLES_30', 'Motor Buses, Lorries & Taxis (On Hire)', 0.30, 'Motor buses, motor lorries and motor taxis used in a business of running them on hire (Appendix I)'
       ) v
       WHERE EXISTS (SELECT 1 FROM income_tax_blocks WHERE block_code = 'BLOCK_COMPUTERS_40');`,
    ],
  };
