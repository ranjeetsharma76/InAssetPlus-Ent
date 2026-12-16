/**
 * AssetPlus Enterprise Edition — Audit A-10: money columns stored as exact decimals
 *
 * One list of every currency-amount column that older modules created as REAL (SQLite) / FLOAT
 * (SQL Server). Rates, percentages, hours, ages and meter readings are not money and stay FLOAT.
 *
 *  - SQL Server: migration 2026.12.013 converts each column to DECIMAL(19,4) (exact storage and sums).
 *  - SQLite:     the same migration rounds stored values to 4 decimals and adds triggers that keep
 *                every new or changed value rounded, so sums cannot pick up binary-float noise.
 *  - The SQLite -> SQL Server migration tool maps these columns to DECIMAL(19,4) too.
 *
 * Ledger, disposal and depreciation amounts already use decimal text / roundToMinor and are not listed.
 */

export const MONEY_SCALE = 4;
export const MSSQL_MONEY_TYPE = 'DECIMAL(19,4)';

export const MONEY_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  asset_catalog_items: ['benchmark_cost'],
  asset_disposals: ['gst_output_amount', 'gst_itc_reversal_sec18_6', 'gst_payable_amount'],
  asset_warranty_claims: ['claimed_amount', 'recovered_amount'],
  assets: ['itc_claimed_amount'],
  budget_commitments: ['amount'],
  budget_forecast_items: ['unit_cost', 'amount'],
  budget_revisions: ['amount'],
  budget_targets: ['capex_budget', 'opex_budget'],
  capex_plan_allocations: ['planned_capex', 'planned_opex', 'revised_capex', 'revised_opex'],
  capex_plans: ['total_planned_capex', 'total_planned_opex'],
  contract_renewals: ['previous_recurring_cost', 'new_recurring_cost', 'previous_annual_value', 'new_annual_value'],
  contract_sla_logs: ['penalty_credit_amount'],
  contracts: ['recurring_cost', 'annual_value'],
  eam_spare_part_movements: ['unit_cost'],
  eam_spare_parts: ['unit_cost'],
  eam_work_order_parts: ['unit_cost_at_use'],
  eam_work_orders: ['labor_cost', 'parts_cost', 'total_cost'],
  employee_buyback_applications: ['capitalized_cost', 'offer_price'],
  itam_software_licenses: ['unit_cost'],
  procurement_receipts: ['unit_cost', 'invoice_amount', 'variance_amount'],
  procurement_requests: ['estimated_unit_cost', 'total_cost'],
};

export function isMoneyColumn(table: string, column: string): boolean {
  const cols = MONEY_COLUMNS[String(table).toLowerCase()];
  return Boolean(cols && cols.includes(String(column).toLowerCase()));
}

/** Name prefix of the SQLite rounding triggers (the SQL Server side uses DECIMAL columns instead). */
export const MONEY_TRIGGER_PREFIX = 'trg_money_';

/** SQLite: round existing values and keep future writes rounded to MONEY_SCALE decimals. */
export function buildSqliteMoneyMigrationSql(): string[] {
  const out: string[] = [];
  for (const [table, cols] of Object.entries(MONEY_COLUMNS)) {
    const setList = cols.map((c) => `${c} = ROUND(${c}, ${MONEY_SCALE})`).join(', ');
    const whenNew = cols.map((c) => `NEW.${c} IS NOT ROUND(NEW.${c}, ${MONEY_SCALE})`).join(' OR ');
    out.push(`UPDATE ${table} SET ${setList};`);
    out.push(`DROP TRIGGER IF EXISTS ${MONEY_TRIGGER_PREFIX}${table}_ai;`);
    out.push(`DROP TRIGGER IF EXISTS ${MONEY_TRIGGER_PREFIX}${table}_au;`);
    out.push(
      `CREATE TRIGGER ${MONEY_TRIGGER_PREFIX}${table}_ai AFTER INSERT ON ${table} WHEN ${whenNew}\n` +
        `BEGIN UPDATE ${table} SET ${setList} WHERE rowid = NEW.rowid; END;`
    );
    out.push(
      `CREATE TRIGGER ${MONEY_TRIGGER_PREFIX}${table}_au AFTER UPDATE OF ${cols.join(', ')} ON ${table} WHEN ${whenNew}\n` +
        `BEGIN UPDATE ${table} SET ${setList} WHERE rowid = NEW.rowid; END;`
    );
  }
  return out;
}

/**
 * SQL Server: convert each FLOAT money column to DECIMAL(19,4). A type change is blocked by a
 * DEFAULT or CHECK constraint on the column, so those are dropped and recreated with the same
 * name and definition. Columns that are already DECIMAL, missing, or used in an index are skipped.
 * Idempotent.
 */
export function buildMssqlMoneyMigrationSql(): string[] {
  const values = Object.entries(MONEY_COLUMNS)
    .flatMap(([t, cols]) => cols.map((c) => `(N'${t}', N'${c}')`))
    .join(',\n    ');
  return [
    `DECLARE @cols TABLE (t SYSNAME, c SYSNAME);
INSERT INTO @cols (t, c) VALUES
    ${values};

DECLARE @t SYSNAME, @c SYSNAME, @oid INT, @colid INT, @nullable BIT, @sql NVARCHAR(MAX),
        @dfName SYSNAME, @dfDef NVARCHAR(MAX);
DECLARE @checks TABLE (name SYSNAME, def NVARCHAR(MAX));

DECLARE money_cur CURSOR LOCAL FAST_FORWARD FOR SELECT t, c FROM @cols;
OPEN money_cur;
FETCH NEXT FROM money_cur INTO @t, @c;
WHILE @@FETCH_STATUS = 0
BEGIN
  SET @oid = OBJECT_ID(N'[dbo].' + QUOTENAME(@t), N'U');
  SET @colid = NULL;
  SELECT @colid = col.column_id, @nullable = col.is_nullable
    FROM sys.columns col JOIN sys.types ty ON ty.user_type_id = col.user_type_id
   WHERE col.object_id = @oid AND col.name = @c AND ty.name IN (N'float', N'real');

  IF @colid IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM sys.index_columns ic WHERE ic.object_id = @oid AND ic.column_id = @colid)
  BEGIN
    SET @dfName = NULL; SET @dfDef = NULL;
    SELECT @dfName = dc.name, @dfDef = dc.definition
      FROM sys.default_constraints dc WHERE dc.parent_object_id = @oid AND dc.parent_column_id = @colid;
    DELETE FROM @checks;
    INSERT INTO @checks (name, def)
      SELECT cc.name, cc.definition FROM sys.check_constraints cc
       WHERE cc.parent_object_id = @oid
         AND (cc.parent_column_id = @colid OR cc.definition LIKE N'%[[]' + @c + N']%');

    IF @dfName IS NOT NULL
    BEGIN
      SET @sql = N'ALTER TABLE [dbo].' + QUOTENAME(@t) + N' DROP CONSTRAINT ' + QUOTENAME(@dfName);
      EXEC sp_executesql @sql;
    END
    SET @sql = N'';
    SELECT @sql = @sql + N'ALTER TABLE [dbo].' + QUOTENAME(@t) + N' DROP CONSTRAINT ' + QUOTENAME(name) + N'; ' FROM @checks;
    IF LEN(@sql) > 0 EXEC sp_executesql @sql;

    SET @sql = N'ALTER TABLE [dbo].' + QUOTENAME(@t) + N' ALTER COLUMN ' + QUOTENAME(@c) + N' ${MSSQL_MONEY_TYPE} '
             + CASE WHEN @nullable = 1 THEN N'NULL' ELSE N'NOT NULL' END;
    EXEC sp_executesql @sql;

    IF @dfName IS NOT NULL
    BEGIN
      SET @sql = N'ALTER TABLE [dbo].' + QUOTENAME(@t) + N' ADD CONSTRAINT ' + QUOTENAME(@dfName)
               + N' DEFAULT ' + @dfDef + N' FOR ' + QUOTENAME(@c);
      EXEC sp_executesql @sql;
    END
    SET @sql = N'';
    SELECT @sql = @sql + N'ALTER TABLE [dbo].' + QUOTENAME(@t) + N' WITH CHECK ADD CONSTRAINT ' + QUOTENAME(name)
                + N' CHECK ' + def + N'; ' FROM @checks;
    IF LEN(@sql) > 0 EXEC sp_executesql @sql;
  END

  FETCH NEXT FROM money_cur INTO @t, @c;
END
CLOSE money_cur;
DEALLOCATE money_cur;`,
  ];
}
