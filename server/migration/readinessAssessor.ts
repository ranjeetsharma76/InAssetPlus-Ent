/**
 * Database Migration Readiness & Compatibility Assessor
 * Evaluates source SQLite integrity, dynamic schema compatibility, T-SQL auto-translations,
 * attachment integrity, batch volume estimates, and optional live SQL Server readiness.
 */

import { getDecryptedMssqlProfile } from '../database/cryptoConfig.ts';
import { MssqlConnectionTestResult, testMssqlConnection } from '../database/mssqlProvider.ts';
import { DocumentStorageMode, MssqlConnectionConfig } from '../database/types.ts';
import { DB_PATH, DOCS_DIR } from '../database/paths.ts';
import { introspectSqliteDatabase, SqliteDatabaseIntrospection } from './sqliteIntrospector.ts';
import {
  CompatibilityFinding,
  generateTsqlMigrationBlueprint,
  TsqlMigrationBlueprint,
} from './tsqlSchemaGenerator.ts';

export type ReadinessOverallStatus = 'READY' | 'READY_WITH_TRANSLATIONS' | 'BLOCKED';

export interface ReadinessAssessmentReport {
  assessedAt: string;
  overallStatus: ReadinessOverallStatus;
  canStartLiveMigration: boolean;
  canStartDryRunVerification: boolean;
  summary: {
    sourceFileSizeBytes: number;
    sqliteVersion: string;
    totalTables: number;
    totalRows: number;
    totalForeignKeys: number;
    totalIndexes: number;
    selfReferencingTablesCount: number;
    cyclicTablesCount: number;
    viewsCount: number;
    triggersCount: number;
    documentsTotal: number;
    documentsPresentOnDisk: number;
    documentsMissingOnDisk: number;
    documentsBytes: number;
    estimatedBatchesAt1000: number;
    blockingCount: number;
    warningCount: number;
    autoTranslatedCount: number;
  };
  sourceIntegrity: {
    quickCheckOk: boolean;
    messages: string[];
    foreignKeyViolationsCount: number;
  };
  targetConnection?: MssqlConnectionTestResult & { configured: boolean };
  findings: CompatibilityFinding[];
  tableSummary: Array<{
    loadOrder: number;
    tableName: string;
    rowCount: number;
    columnCount: number;
    foreignKeyCount: number;
    indexCount: number;
    isSingleIntegerIdentity: boolean;
    hasSelfReference: boolean;
    inDependencyCycle: boolean;
    pkColumns: string[];
    pkMin: number | string | null;
    pkMax: number | string | null;
    financialSums: Record<string, number>;
  }>;
  ddlPreviewLength: number;
}

export async function runReadinessAssessment(options?: {
  sourcePath?: string;
  docsDir?: string;
  targetDatabaseName?: string;
  documentStorageMode?: DocumentStorageMode;
  testTargetConnection?: boolean;
  mssqlProfileOverride?: MssqlConnectionConfig | null;
}): Promise<{
  report: ReadinessAssessmentReport;
  introspection: SqliteDatabaseIntrospection;
  blueprint: TsqlMigrationBlueprint;
}> {
  const sourcePath = options?.sourcePath ?? DB_PATH;
  const docsDir = options?.docsDir ?? DOCS_DIR;
  const profile = options?.mssqlProfileOverride ?? getDecryptedMssqlProfile();
  const targetDatabaseName = options?.targetDatabaseName || profile?.database || 'InAssetProd';
  const documentStorageMode: DocumentStorageMode = options?.documentStorageMode || 'mssql_blob';

  const introspection = introspectSqliteDatabase(sourcePath, docsDir);
  const blueprint = generateTsqlMigrationBlueprint(introspection, {
    targetDatabaseName,
    documentStorageMode,
  });

  let targetConnection: (MssqlConnectionTestResult & { configured: boolean }) | undefined;
  if (options?.testTargetConnection) {
    if (profile) {
      const testRes = await testMssqlConnection(profile);
      targetConnection = { ...testRes, configured: true };
    } else {
      targetConnection = {
        configured: false,
        success: false,
        latencyMs: 0,
        databaseExists: false,
        canCreateDatabase: false,
        canCreateTables: false,
        error: 'No SQL Server connection profile has been configured yet.',
      };
    }
  }

  const blockingCount = blueprint.findings.filter((f) => f.severity === 'BLOCKING').length;
  const warningCount = blueprint.findings.filter((f) => f.severity === 'WARNING').length;
  const autoTranslatedCount = blueprint.findings.filter((f) => f.severity === 'AUTO_TRANSLATED').length;

  let overallStatus: ReadinessOverallStatus = 'READY';
  if (blockingCount > 0) {
    overallStatus = 'BLOCKED';
  } else if (autoTranslatedCount > 0 || warningCount > 0) {
    overallStatus = 'READY_WITH_TRANSLATIONS';
  }

  const estimatedBatchesAt1000 = introspection.tables.reduce(
    (acc, t) => acc + Math.max(t.rowCount > 0 ? Math.ceil(t.rowCount / 1000) : 0, 0),
    0
  );

  const tableMap = new Map(introspection.tables.map((t) => [t.name, t]));
  const tableSummary = blueprint.tablePlans.map((plan) => {
    const src = tableMap.get(plan.tableName)!;
    return {
      loadOrder: plan.loadOrder,
      tableName: plan.tableName,
      rowCount: src.rowCount,
      columnCount: src.columns.length,
      foreignKeyCount: src.foreignKeys.length,
      indexCount: src.indexes.length,
      isSingleIntegerIdentity: plan.isSingleIntegerIdentity,
      hasSelfReference: plan.hasSelfReference,
      inDependencyCycle: plan.inDependencyCycle,
      pkColumns: plan.primaryKeyColumns,
      pkMin: src.pkMin,
      pkMax: src.pkMax,
      financialSums: src.financialSums,
    };
  });

  const canStartDryRunVerification = blockingCount === 0;
  const canStartLiveMigration =
    blockingCount === 0 &&
    Boolean(profile) &&
    (targetConnection ? targetConnection.success : true);

  const report: ReadinessAssessmentReport = {
    assessedAt: new Date().toISOString(),
    overallStatus,
    canStartLiveMigration,
    canStartDryRunVerification,
    summary: {
      sourceFileSizeBytes: introspection.fileSizeBytes,
      sqliteVersion: introspection.sqliteVersion,
      totalTables: introspection.tables.length,
      totalRows: introspection.totalRows,
      totalForeignKeys: introspection.totalForeignKeys,
      totalIndexes: introspection.totalIndexes,
      selfReferencingTablesCount: blueprint.selfReferencingTables.length,
      cyclicTablesCount: blueprint.cyclicTables.length,
      viewsCount: introspection.views.length,
      triggersCount: introspection.triggers.length,
      documentsTotal: introspection.documents.totalDocumentRecords,
      documentsPresentOnDisk: introspection.documents.filesPresentOnDisk,
      documentsMissingOnDisk: introspection.documents.filesMissingOnDisk,
      documentsBytes: introspection.documents.totalBytesOnDisk,
      estimatedBatchesAt1000,
      blockingCount,
      warningCount,
      autoTranslatedCount,
    },
    sourceIntegrity: {
      quickCheckOk: introspection.integrityCheckOk,
      messages: introspection.integrityCheckMessages,
      foreignKeyViolationsCount: introspection.foreignKeyViolationsCount,
    },
    targetConnection,
    findings: blueprint.findings,
    tableSummary,
    ddlPreviewLength: blueprint.fullDdlScript.length,
  };

  return { report, introspection, blueprint };
}
