/**
 * INDOZUKI – Enterprise Secret Management Service Verification Suite (Phase 1 Hardened)
 * Proves all Acceptance Criteria end-to-end:
 *  1. Automatic first-time key provisioning (RMK + DEK, sealed outside data/)
 *  2. Encryption & decryption across all 5 secret categories + AAD tamper rejection
 *  3. Application restart continuity (unseal & decrypt without re-provisioning)
 *  4. Windows Server DPAPI (native Crypt32 preferred, PowerShell fallback, persisted scope, automatic NTFS ACLs)
 *  5. Fail-closed key-loss & corrupt-manifest detection (Locked Recovery Mode; NEVER silently regenerates keys)
 *  6. Controlled DEK rotation & RMK rewrapping with zero secret loss
 *  7. Passphrase-protected backup, non-destructive validation & cross-host DR restoration
 *  8. Non-destructive migration from legacy INASSET_CONFIG_KEY vault + explicit keyfile retirement
 *  9. Azure Key Vault Managed Identity, portable manifest, multi-instance sharing & cache invalidation
 * 10. Linux/container production fail-safe guard, ephemeral /etc & /tmp prohibition & orchestrator secret file
 * 11. Controlled locked-empty-vault re-initialization safeguards & SHA-256 audit chain continuity
 * 12. Legacy v1 production fallback retirement verification
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AzureKeyVaultProtector,
  CommandRunner,
  EnvInjectedMasterKeyProtector,
  FetchLike,
  isEphemeralKeystorePath,
  LinuxOsKeystoreProtector,
  NativeDpapiBinding,
  OrchestratorSecretFileProtector,
  resolveAutoProtector,
  resolvePersistentKeystoreDir,
  UnconfiguredProductionProtector,
  WindowsDpapiProtector,
} from './secrets/protectors.ts';
import {
  SecretManagementService,
  SYSTEM_SECRET_IDS,
  VaultLockedError,
} from './secrets/secretManagementService.ts';
import { encryptSecretPayload, getMasterKeyStatus } from './database/cryptoConfig.ts';

function makeTempDirs(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, 'app-data');
  const keystoreDir = path.join(root, 'os-keystore');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(keystoreDir, { recursive: true });
  return { root, dataDir, keystoreDir };
}

test('1 & 2 & 3. Auto-provisioning, 5-category encryption, AAD tamper guard, restart continuity & zero plaintext leakage', async () => {
  const { root, dataDir, keystoreDir } = makeTempDirs('indozuki-sec-core-');

  try {
    const protectorA = new LinuxOsKeystoreProtector({
      keystoreDir,
      appDataDir: dataDir,
      allowEphemeralForTesting: true,
    });
    assert.equal(protectorA.productionGrade, false, 'Local software sealing must never claim productionGrade=true');

    const svc = new SecretManagementService({
      dataDir,
      keystoreDir,
      protector: protectorA,
    });

    // 1. Automatic first-time provisioning
    const initStatus = await svc.initialize('system:first-boot');
    assert.equal(initStatus.vaultState, 'HEALTHY');
    assert.equal(initStatus.provisioningStatus, 'AUTO_PROVISIONED');
    assert.equal(initStatus.activeRmkVersion, 1);
    assert.equal(initStatus.activeDekVersion, 1);
    assert.equal(initStatus.protector.productionGrade, false);
    assert.ok(initStatus.activeRmkFingerprint && initStatus.activeRmkFingerprint.length === 16);

    // Ensure RMK material is stored OUTSIDE dataDir
    const dataFiles = fs.readdirSync(dataDir);
    assert.equal(dataFiles.some((f) => f.includes('rmk-v')), false, 'RMK sealed file must never live inside dataDir');
    const keystoreFiles = fs.readdirSync(keystoreDir);
    assert.equal(keystoreFiles.some((f) => f.includes('rmk-v1')), true, 'RMK sealed file must reside in out-of-data keystore');

    // 2. Store secrets across all 5 enterprise categories
    const testSecrets = [
      {
        id: SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE,
        name: 'Primary SQL Server',
        category: 'database' as const,
        metadata: { server: 'sql-prod-01.corp.local', port: 1433, database: 'InAssetProd', username: 'inasset_svc' },
        sensitiveValues: { password: 'SqlProd!Ultra$ecret#2026' },
      },
      {
        id: 'smtp.corporate',
        name: 'Corporate Office365 SMTP',
        category: 'smtp' as const,
        metadata: { host: 'smtp.office365.com', port: 587, username: 'alerts@indozuki.com' },
        sensitiveValues: { password: 'SmtpRelay!SecretToken99' },
      },
      {
        id: 'api.sap_erp',
        name: 'SAP S/4HANA Integration',
        category: 'api_key' as const,
        metadata: { provider: 'SAP', endpointUrl: 'https://sap.corp.local/api' },
        sensitiveValues: { apiKey: 'sap_live_api_key_88441122', clientSecret: 'sap_webhook_secret_7733' },
      },
      {
        id: 'ldap.corp_ad',
        name: 'Corporate Active Directory',
        category: 'ldap_ad' as const,
        metadata: { serverUrl: 'ldaps://dc01.corp.local:636', domain: 'CORP.LOCAL', bindDn: 'CN=svc,DC=corp,DC=local' },
        sensitiveValues: { bindPassword: 'LdapBind!Password2026' },
      },
      {
        id: 'app.signing_key',
        name: 'Finance Export Signing Key',
        category: 'custom' as const,
        metadata: { scope: 'finance-export' },
        sensitiveValues: { secretValue: 'CustomAppHmac!SigningSecret42' },
      },
    ];

    for (const s of testSecrets) {
      const summary = await svc.upsertSecret({ ...s, actor: 'admin' });
      assert.equal(summary.id, s.id);
      assert.equal(summary.dekVersion, 1);
      const summaryStr = JSON.stringify(summary);
      for (const secretVal of Object.values(s.sensitiveValues)) {
        assert.equal(summaryStr.includes(secretVal), false, 'Sanitized summary must never contain plaintext secret');
      }
    }

    // Verify self-test passes (including AAD tamper rejection)
    const selfTest = await svc.runSelfTest('admin');
    assert.equal(selfTest.passed, true);
    assert.equal(selfTest.rmkUnsealOk, true);
    assert.equal(selfTest.dekUnwrapOk, true);
    assert.equal(selfTest.canaryDecryptOk, true);
    assert.equal(selfTest.roundTripEncryptDecryptOk, true);
    assert.equal(selfTest.aadTamperRejectionOk, true);
    assert.equal(selfTest.secretsVerifiedCount, 5);
    assert.equal(selfTest.secretsFailedCount, 0);

    // Zero plaintext scan across ALL files on disk (dataDir + keystoreDir)
    const allPlainSecrets = testSecrets.flatMap((s) => Object.values(s.sensitiveValues));
    for (const dir of [dataDir, keystoreDir]) {
      for (const fname of fs.readdirSync(dir)) {
        const content = fs.readFileSync(path.join(dir, fname), 'utf8');
        for (const secretVal of allPlainSecrets) {
          assert.equal(content.includes(secretVal), false, `Plaintext secret leaked in ${fname}`);
        }
      }
    }

    // 3. Application restart & simulated container recreation continuity (no hostname/machine-id dependency)
    const svcRestarted = new SecretManagementService({
      dataDir,
      keystoreDir,
      protector: new LinuxOsKeystoreProtector({
        keystoreDir,
        appDataDir: dataDir,
        allowEphemeralForTesting: true,
      }),
    });
    const restartStatus = await svcRestarted.initialize('system:restart');
    assert.equal(restartStatus.vaultState, 'HEALTHY');
    assert.equal(restartStatus.activeRmkFingerprint, initStatus.activeRmkFingerprint);
    assert.equal(restartStatus.totalSecrets, 5);

    for (const s of testSecrets) {
      const dec = svcRestarted.getDecryptedSecretInternal(s.id);
      assert.ok(dec);
      assert.deepEqual(dec.sensitiveValues, s.sensitiveValues);
    }

    // Verify tamper-evident audit chain
    const chain = svcRestarted.verifyAuditChainIntegrity();
    assert.equal(chain.valid, true);
    assert.ok(chain.checkedCount >= 7);
    const csv = svcRestarted.buildAuditCsv();
    assert.ok(csv.includes('AUTO_PROVISION'));
    assert.ok(csv.includes('STARTUP_UNLOCK'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('4. Windows Server DPAPI: native Crypt32 binding (no PowerShell), persisted scope, automatic NTFS ACLs & identity mismatch lockout', async () => {
  const { root, dataDir, keystoreDir } = makeTempDirs('indozuki-dpapi-');

  const makeSimulatedNativeDpapi = (machineId: string, serviceUser: string): NativeDpapiBinding => ({
    protectData(data, entropy, scope) {
      const key = crypto
        .createHash('sha256')
        .update(`NATIVE-DPAPI|${machineId}|${scope}|${scope === 'CurrentUser' ? serviceUser : 'MACHINE'}|${entropy ? Buffer.from(entropy).toString('utf8') : ''}`)
        .digest();
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(Buffer.from(data)), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), enc]);
    },
    unprotectData(data, entropy, scope) {
      const key = crypto
        .createHash('sha256')
        .update(`NATIVE-DPAPI|${machineId}|${scope}|${scope === 'CurrentUser' ? serviceUser : 'MACHINE'}|${entropy ? Buffer.from(entropy).toString('utf8') : ''}`)
        .digest();
      const raw = Buffer.from(data);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
    },
  });

  const aclCommands: Array<{ command: string; args: string[] }> = [];
  const aclOnlyRunner: CommandRunner = {
    run(command, args) {
      aclCommands.push({ command, args });
      // Ensure PowerShell is NEVER invoked when native DPAPI binding is present!
      assert.equal(command, 'icacls', 'Native DPAPI binding must avoid invoking powershell.exe');
      return { status: 0, stdout: 'processed file', stderr: '' };
    },
  };

  try {
    // 4a. Windows Server 1 running with native Crypt32 + LocalMachine scope + automatic NTFS ACL enforcement
    const winProtector1 = new WindowsDpapiProtector({
      scope: 'LocalMachine',
      keystoreDir,
      runner: aclOnlyRunner,
      nativeDpapi: makeSimulatedNativeDpapi('WIN-PROD-SRV01', 'NT SERVICE\\IndozukiInAsset'),
      serviceIdentity: 'NT SERVICE\\IndozukiInAsset',
      enforceAcls: true,
      allowEphemeralForTesting: true,
    });

    const svc1 = new SecretManagementService({ dataDir, keystoreDir, protector: winProtector1 });
    const status1 = await svc1.initialize('windows:first-boot');
    assert.equal(status1.vaultState, 'HEALTHY');
    assert.equal(status1.protector.type, 'windows_dpapi');
    assert.equal(status1.protector.dpapiScope, 'LocalMachine');
    assert.equal(status1.protector.dpapiBackend, 'native_crypt32');
    assert.equal(status1.protector.aclEnforced, true);

    // Verify icacls stripped inheritance and removed Users / Everyone / Authenticated Users
    assert.ok(aclCommands.length >= 2, 'Expected icacls enforcement on both keystore directory and sealed blob');
    assert.ok(aclCommands.some((c) => c.args.includes('/inheritance:r') && c.args.includes('Users') && c.args.includes('Everyone')));

    await svc1.upsertSecret({
      id: 'smtp.win_relay',
      name: 'Windows Exchange Relay',
      category: 'smtp',
      metadata: { host: 'exchange.corp.local', port: 587 },
      sensitiveValues: { password: 'WinExchange!DpapiProtected2026' },
      actor: 'admin',
    });

    // 4b. Reboot where env var drifted to CurrentUser — persisted manifest scope (LocalMachine) MUST be honored!
    const svcAfterEnvDrift = new SecretManagementService({
      dataDir,
      keystoreDir,
      protector: new WindowsDpapiProtector({
        scope: 'CurrentUser', // Simulated env drift!
        keystoreDir,
        runner: aclOnlyRunner,
        nativeDpapi: makeSimulatedNativeDpapi('WIN-PROD-SRV01', 'NT SERVICE\\IndozukiInAsset'),
        serviceIdentity: 'NT SERVICE\\IndozukiInAsset',
        enforceAcls: true,
        allowEphemeralForTesting: true,
      }),
    });
    const driftRebootStatus = await svcAfterEnvDrift.initialize('windows:reboot-env-drift');
    assert.equal(driftRebootStatus.vaultState, 'HEALTHY');
    assert.equal(driftRebootStatus.protector.dpapiScope, 'LocalMachine', 'Manifest persisted dpapiScope must be honored');
    assert.equal(
      svcAfterEnvDrift.getDecryptedSecretInternal('smtp.win_relay')?.sensitiveValues.password,
      'WinExchange!DpapiProtected2026'
    );

    // 4c. Fail-closed when ACL enforcement fails on a fresh Windows host
    const failingAclRunner: CommandRunner = {
      run: () => ({ status: 5, stdout: '', stderr: 'Access is denied.' }),
    };
    const failingAclProtector = new WindowsDpapiProtector({
      scope: 'CurrentUser',
      keystoreDir,
      runner: failingAclRunner,
      nativeDpapi: makeSimulatedNativeDpapi('WIN-PROD-SRV02', 'NT SERVICE\\IndozukiInAsset'),
      serviceIdentity: 'NT SERVICE\\IndozukiInAsset',
      enforceAcls: true,
      allowEphemeralForTesting: true,
    });
    await assert.rejects(
      () => failingAclProtector.sealRmk(crypto.randomBytes(32), 1),
      /Failed to enforce restrictive NTFS ACLs/
    );

    // 4d. Wrong machine attempting to unseal MUST enter LOCKED_RECOVERY_REQUIRED (never regenerate!)
    const svcWrongHost = new SecretManagementService({
      dataDir,
      keystoreDir,
      protector: new WindowsDpapiProtector({
        scope: 'LocalMachine',
        keystoreDir,
        runner: aclOnlyRunner,
        nativeDpapi: makeSimulatedNativeDpapi('WIN-OTHER-SRV99', 'NT SERVICE\\IndozukiInAsset'),
        serviceIdentity: 'NT SERVICE\\IndozukiInAsset',
        enforceAcls: true,
        allowEphemeralForTesting: true,
      }),
    });
    const lockedStatus = await svcWrongHost.initialize('windows:wrong-host');
    assert.equal(lockedStatus.vaultState, 'LOCKED_RECOVERY_REQUIRED');
    assert.equal(lockedStatus.activeRmkFingerprint, status1.activeRmkFingerprint, 'Must NEVER silently regenerate RMK');
    assert.throws(() => svcWrongHost.getDecryptedSecretInternal('smtp.win_relay'), VaultLockedError);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('5 & 6 & 7. Controlled DEK rotation, RMK rewrap, Protected Key Backup, Validation & Cross-Server DR Restore', async () => {
  const host1 = makeTempDirs('indozuki-host1-');
  const host2 = makeTempDirs('indozuki-host2-dr-');

  try {
    const svcHost1 = new SecretManagementService({
      dataDir: host1.dataDir,
      keystoreDir: host1.keystoreDir,
      protector: new LinuxOsKeystoreProtector({
        keystoreDir: host1.keystoreDir,
        appDataDir: host1.dataDir,
        hostIdentityOverride: 'server-prod-01',
        allowEphemeralForTesting: true,
      }),
    });

    await svcHost1.initialize('admin');
    await svcHost1.upsertSecret({
      id: SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE,
      name: 'Production MSSQL',
      category: 'database',
      metadata: { server: 'sql01.corp', port: 1433, database: 'InAssetProd', username: 'svc_inasset' },
      sensitiveValues: { password: 'ProdMssql!Password#881' },
      actor: 'admin',
    });
    await svcHost1.upsertSecret({
      id: 'api.webhook',
      name: 'ERP Webhook',
      category: 'api_key',
      metadata: { provider: 'ERP' },
      sensitiveValues: { apiKey: 'erp_live_secret_990011' },
      actor: 'admin',
    });

    // Reject weak backup passphrase
    await assert.rejects(() => svcHost1.exportProtectedBackup('short123', 'admin'), /at least 14 characters/);

    // 6a. Rotate DEK v1 -> v2 (zero secret loss)
    const dekRot = await svcHost1.rotateDek('admin', 'Quarterly rotation');
    assert.equal(dekRot.previousDekVersion, 1);
    assert.equal(dekRot.newDekVersion, 2);
    assert.equal(dekRot.reencryptedSecrets, 2);
    assert.equal(
      svcHost1.getDecryptedSecretInternal(SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE)?.sensitiveValues.password,
      'ProdMssql!Password#881'
    );
    assert.equal(svcHost1.getDecryptedSecretInternal('api.webhook')?.dekVersion, 2);

    // 6b. Rotate RMK v1 -> v2 & rewrap all DEKs
    const rmkRot = await svcHost1.rotateRmkAndRewrapDeks('admin', 'Annual RMK rewrap');
    assert.equal(rmkRot.previousRmkVersion, 1);
    assert.equal(rmkRot.newRmkVersion, 2);
    assert.equal(rmkRot.rewrappedDekCount, 2);
    assert.equal(
      svcHost1.getDecryptedSecretInternal('api.webhook')?.sensitiveValues.apiKey,
      'erp_live_secret_990011'
    );

    // 7a. Export passphrase-protected recovery bundle
    const recoveryPassphrase = 'Indozuki#DR-Recovery!2026-Strong';
    const bundle = await svcHost1.exportProtectedBackup(recoveryPassphrase, 'admin');
    assert.equal(bundle.format, 'INDOZUKI_KEY_RECOVERY_BUNDLE');
    assert.equal(bundle.rmkVersion, 2);
    assert.equal(bundle.activeDekVersion, 2);
    assert.equal(JSON.stringify(bundle).includes('ProdMssql!Password#881'), false);
    assert.equal(JSON.stringify(bundle).includes(recoveryPassphrase), false);

    // 7b. Validate bundle (wrong passphrase fails, tampered checksum fails, valid succeeds)
    const badPassVal = await svcHost1.validateRecoveryBundle(bundle, 'WrongPassphrase!2026', 'admin');
    assert.equal(badPassVal.valid, false);

    const tamperedBundle = { ...bundle, rmkVersion: 99 };
    const tamperedVal = await svcHost1.validateRecoveryBundle(tamperedBundle, recoveryPassphrase, 'admin');
    assert.equal(tamperedVal.valid, false);
    assert.ok(tamperedVal.error?.includes('SHA-256 mismatch'));

    const goodVal = await svcHost1.validateRecoveryBundle(bundle, recoveryPassphrase, 'admin');
    assert.equal(goodVal.valid, true);
    assert.equal(goodVal.integrityVerified, true);
    assert.equal(goodVal.passphraseVerified, true);
    assert.equal(goodVal.matchesLiveRmkFingerprint, true);

    // --- HOST 2 (DISASTER RECOVERY / SERVER MIGRATION): Copy ONLY encrypted vault + manifest (NO keystore!) ---
    fs.copyFileSync(svcHost1.vaultPath, path.join(host2.dataDir, 'secrets-vault.enc.json'));
    fs.copyFileSync(svcHost1.keyringPath, path.join(host2.dataDir, 'secrets-keyring.manifest.json'));

    const host2Protector = new EnvInjectedMasterKeyProtector({
      masterSecret: 'Host2-Kubernetes-Injected-Master-Secret-2026',
    });
    const svcHost2 = new SecretManagementService({
      dataDir: host2.dataDir,
      protector: host2Protector,
    });

    // Booting Host 2 without restoring backup MUST enter LOCKED_RECOVERY_REQUIRED (fail-closed!)
    const host2Locked = await svcHost2.initialize('system:dr-boot');
    assert.equal(host2Locked.vaultState, 'LOCKED_RECOVERY_REQUIRED');
    assert.equal(host2Locked.recoveryReadiness, 'RECOVERY_REQUIRED');
    assert.throws(() => svcHost2.getDecryptedSecretInternal('api.webhook'), VaultLockedError);

    // Restore from Protected Recovery Bundle -> seals RMK portably under Host 2's protector & unlocks!
    const restoreRes = await svcHost2.restoreFromRecoveryBundle(bundle, recoveryPassphrase, 'dr-admin');
    assert.equal(restoreRes.restored, true);
    assert.equal(restoreRes.rmkVersion, 2);
    assert.equal(restoreRes.activeDekVersion, 2);
    assert.equal(restoreRes.secretsVerified, 2);

    // Verify portable manifest storage created ZERO files in host2.keystoreDir
    assert.equal(fs.readdirSync(host2.keystoreDir).length, 0);

    // Verify 100% secret parity on Host 2 + survives Host 2 restart!
    assert.equal(
      svcHost2.getDecryptedSecretInternal(SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE)?.sensitiveValues.password,
      'ProdMssql!Password#881'
    );
    assert.equal(
      svcHost2.getDecryptedSecretInternal('api.webhook')?.sensitiveValues.apiKey,
      'erp_live_secret_990011'
    );

    const svcHost2Restarted = new SecretManagementService({
      dataDir: host2.dataDir,
      protector: host2Protector,
    });
    const host2AfterRestart = await svcHost2Restarted.initialize('system:dr-restart');
    assert.equal(host2AfterRestart.vaultState, 'HEALTHY');
    assert.equal(
      svcHost2Restarted.getDecryptedSecretInternal(SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE)?.sensitiveValues.password,
      'ProdMssql!Password#881'
    );
  } finally {
    fs.rmSync(host1.root, { recursive: true, force: true });
    fs.rmSync(host2.root, { recursive: true, force: true });
  }
});

test('8. Seamless non-destructive migration from existing INASSET_CONFIG_KEY vault with SHA-256 verification', async () => {
  const { root, dataDir, keystoreDir } = makeTempDirs('indozuki-legacy-mig-');

  try {
    const legacyKey = 'Legacy-InAsset-Config-Key-2026-AtLeast32Chars';
    const legacyRuntimePath = path.join(dataDir, 'db-runtime.enc.json');
    const legacyKeyfilePath = path.join(dataDir, '.inasset-config.key');

    const legacyProfile = {
      server: 'legacy-sql.corp.local',
      port: 1433,
      database: 'InAssetLegacyProd',
      authMode: 'sql',
      username: 'sa_inasset',
      password: 'LegacyMssql!Password#2025',
      encrypt: true,
      trustServerCertificate: false,
    };
    fs.writeFileSync(legacyKeyfilePath, legacyKey, { mode: 0o600 });
    fs.writeFileSync(
      legacyRuntimePath,
      JSON.stringify(
        {
          version: 1,
          activeProvider: 'sqlite',
          documentStorageMode: 'mssql_blob',
          encryptedMssqlProfile: encryptSecretPayload(legacyProfile, legacyKey),
          cutoverHistory: [],
        },
        null,
        2
      ),
      { mode: 0o600 }
    );

    const svc = new SecretManagementService({
      dataDir,
      keystoreDir,
      legacyRuntimeConfigPath: legacyRuntimePath,
      legacyKeyfilePath,
      legacyEnvKeyOverride: legacyKey,
      protector: new LinuxOsKeystoreProtector({
        keystoreDir,
        appDataDir: dataDir,
        allowEphemeralForTesting: true,
      }),
    });

    const status = await svc.initialize('system:upgrade');
    assert.equal(status.vaultState, 'HEALTHY');
    assert.equal(status.legacyMigration.status, 'MIGRATED_AND_VERIFIED');
    assert.equal(status.legacyMigration.migratedSecretIds.includes(SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE), true);

    assert.equal(fs.existsSync(svc.legacyBackupPath), true, 'Pre-migration legacy backup must be preserved');
    assert.equal(fs.existsSync(legacyKeyfilePath), true, 'Legacy keyfile must not be discarded automatically');

    const migrated = svc.getDecryptedSecretInternal(SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE);
    assert.ok(migrated);
    assert.equal(migrated.sensitiveValues.password, 'LegacyMssql!Password#2025');

    const retired = svc.retireLegacyKeyfile('admin');
    assert.equal(retired.status, 'LEGACY_KEYFILE_RETIRED');
    assert.equal(retired.legacyKeyfilePresent, false);
    assert.equal(fs.existsSync(legacyKeyfilePath), false);

    const svcAfterRetire = new SecretManagementService({
      dataDir,
      keystoreDir,
      legacyRuntimeConfigPath: legacyRuntimePath,
      legacyKeyfilePath,
      protector: new LinuxOsKeystoreProtector({
        keystoreDir,
        appDataDir: dataDir,
        allowEphemeralForTesting: true,
      }),
    });
    await svcAfterRetire.initialize('system:post-retire-restart');
    assert.equal(
      svcAfterRetire.getDecryptedSecretInternal(SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE)?.sensitiveValues.password,
      'LegacyMssql!Password#2025'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('9. Azure Key Vault Managed Identity: portable manifest, multi-instance sharing, key rotation & cache invalidation', async () => {
  const { root, dataDir } = makeTempDirs('indozuki-akv-multi-');

  // Simulated Azure Key Vault with versioned RSA-like KEKs (ver-1 -> ver-2) & Managed Identity endpoint
  const akvKeys: Record<string, Buffer> = {
    'ver-1': crypto.randomBytes(32),
    'ver-2': crypto.randomBytes(32),
  };
  let latestAkvVersion = 'ver-1';
  let tokenRequests = 0;

  const mockAkvFetch: FetchLike = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    // Managed Identity App Service / Container Apps endpoint
    if (url.startsWith('http://127.0.0.1:42922/msi/token')) {
      const headers = (init?.headers || {}) as Record<string, string>;
      assert.equal(headers['X-IDENTITY-HEADER'], 'mi-header-secret');
      tokenRequests++;
      return new Response(
        JSON.stringify({ access_token: `akv-mi-token-${tokenRequests}`, expires_in: 3600 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const authHeader = ((init?.headers || {}) as Record<string, string>)['Authorization'];
    assert.ok(authHeader?.startsWith('Bearer akv-mi-token-'));

    const body = JSON.parse(String(init?.body || '{}'));
    if (url.includes('/wrapkey')) {
      const ver = latestAkvVersion;
      const kek = akvKeys[ver];
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
      const raw = Buffer.from(body.value, 'base64url');
      const enc = Buffer.concat([cipher.update(raw), cipher.final()]);
      const wrapped = Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64url');
      return new Response(
        JSON.stringify({
          kid: `https://indozuki-prod.vault.azure.net/keys/rmk-kek/${ver}`,
          value: wrapped,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('/unwrapkey')) {
      const match = url.match(/\/keys\/rmk-kek\/([^/?]+)\/unwrapkey/);
      const ver = match ? match[1] : latestAkvVersion;
      const kek = akvKeys[ver];
      const raw = Buffer.from(body.value, 'base64url');
      const decipher = crypto.createDecipheriv('aes-256-gcm', kek, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
      return new Response(
        JSON.stringify({ value: plain.toString('base64url') }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response('Not found', { status: 404 });
  }) as FetchLike;

  const akvEnv = {
    IDENTITY_ENDPOINT: 'http://127.0.0.1:42922/msi/token',
    IDENTITY_HEADER: 'mi-header-secret',
    AZURE_CLIENT_ID: 'uami-client-id-1234',
  };

  try {
    // Instance A initializes vault using Azure Key Vault Managed Identity
    const protectorA = new AzureKeyVaultProtector({
      vaultUrl: 'https://indozuki-prod.vault.azure.net',
      keyName: 'rmk-kek',
      fetchImpl: mockAkvFetch,
      env: akvEnv,
    });
    const instanceA = new SecretManagementService({ dataDir, protector: protectorA });
    const statusA = await instanceA.initialize('azure:node-a');
    assert.equal(statusA.vaultState, 'HEALTHY');
    assert.equal(statusA.protector.portableWrappedRmk, true);
    assert.equal(statusA.protector.keyVaultKeyVersion, 'ver-1');

    // Verify wrapped RMK lives portably inside manifest (ZERO local .akv.json files!)
    const manifestDisk = JSON.parse(fs.readFileSync(instanceA.keyringPath, 'utf8'));
    assert.equal(manifestDisk.protector.sealedRef, 'akv-manifest://rmk-v1');
    assert.equal(manifestDisk.protector.sealedMeta.portable, true);
    assert.ok(manifestDisk.protector.sealedMeta.wrappedValue);

    await instanceA.upsertSecret({
      id: SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE,
      name: 'Azure SQL Managed Instance',
      category: 'database',
      metadata: { server: 'inasset.database.windows.net', port: 1433, database: 'InAssetProd' },
      sensitiveValues: { password: 'AzureSql!ManagedSecret#2026' },
      actor: 'admin',
    });

    // Instance B (replacement server / sibling container) unlocks shared storage with ZERO local RMK files copied!
    const protectorB = new AzureKeyVaultProtector({
      vaultUrl: 'https://indozuki-prod.vault.azure.net',
      keyName: 'rmk-kek',
      fetchImpl: mockAkvFetch,
      env: akvEnv,
    });
    const instanceB = new SecretManagementService({ dataDir, protector: protectorB });
    const statusB = await instanceB.initialize('azure:node-b');
    assert.equal(statusB.vaultState, 'HEALTHY');
    assert.equal(
      instanceB.getDecryptedSecretInternal(SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE)?.sensitiveValues.password,
      'AzureSql!ManagedSecret#2026'
    );

    // Azure Key Vault rotates KEK to ver-2; Instance A rotates DEK + RMK
    latestAkvVersion = 'ver-2';
    await instanceA.rotateDek('admin', 'Scheduled DEK rotation');
    await instanceA.rotateRmkAndRewrapDeks('admin', 'AKV KEK ver-2 rewrap');
    await instanceA.upsertSecret({
      id: 'smtp.azure_comm',
      name: 'Azure Communication Services SMTP',
      category: 'smtp',
      metadata: { host: 'smtp.azurecomm.net', port: 587 },
      sensitiveValues: { password: 'AcsSmtp!RotatedSecret99' },
      actor: 'admin',
    });
    assert.equal(instanceA.getStatus().protector.keyVaultKeyVersion, 'ver-2');

    // Instance B invalidates cache & refreshes to AKV ver-2 + RMK v2 + DEK v2 automatically!
    const tokensBeforeRefresh = tokenRequests;
    const syncedSecret = await instanceB.getDecryptedSecretInternalAsync('smtp.azure_comm');
    assert.ok(syncedSecret);
    assert.equal(syncedSecret.sensitiveValues.password, 'AcsSmtp!RotatedSecret99');
    assert.equal(syncedSecret.dekVersion, 2);
    assert.equal(instanceB.getStatus().protector.keyVaultKeyVersion, 'ver-2');
    assert.ok(tokenRequests > tokensBeforeRefresh, 'Cache invalidation must re-acquire token after keyring refresh');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('10. Linux/Container production fail-safe guard, ephemeral /etc & /tmp prohibition & orchestrator secret file', async () => {
  const { root, dataDir } = makeTempDirs('indozuki-linux-prod-');

  try {
    // 10a. Ephemeral paths MUST be rejected for persistent custody
    assert.equal(isEphemeralKeystorePath('/tmp/indozuki'), true);
    assert.equal(isEphemeralKeystorePath('/var/tmp/indozuki'), true);
    assert.equal(isEphemeralKeystorePath('/etc/indozuki/keystore'), true);
    assert.throws(
      () => resolvePersistentKeystoreDir({ explicitDir: '/tmp/indozuki-bad' }),
      /Refused ephemeral keystore path/
    );
    assert.throws(
      () => resolvePersistentKeystoreDir({ explicitDir: '/etc/indozuki/keystore' }),
      /Refused ephemeral keystore path/
    );

    // 10b. Production Linux without KMS / orchestrator secret MUST select UnconfiguredProductionProtector & fail safely!
    const prodProtector = resolveAutoProtector({
      appDataDir: dataDir,
      forcePlatform: 'linux',
      env: { NODE_ENV: 'production' },
    });
    assert.equal(prodProtector.type, 'unconfigured_production');
    assert.equal(prodProtector.productionGrade, false);
    assert.equal(prodProtector.prerequisiteMissing, true);

    const svcProdBlocked = new SecretManagementService({ dataDir, protector: prodProtector });
    const blockedStatus = await svcProdBlocked.initialize('system:prod-boot');
    assert.equal(blockedStatus.vaultState, 'UNINITIALIZED');
    assert.equal(blockedStatus.provisioningStatus, 'PREREQUISITE_REQUIRED');
    assert.equal(blockedStatus.encryptionHealth, 'CRITICAL');
    assert.equal(fs.existsSync(svcProdBlocked.keyringPath), false, 'Must NEVER silently generate unrecoverable vault in production');
    assert.ok(blockedStatus.lockedReason?.includes('Azure Key Vault'));

    // 10c. Orchestrator-mounted secret file (Kubernetes / Docker / Vault Agent) works portably & survives container recreation
    const mountedSecretFile = path.join(root, 'k8s-secret-key');
    fs.writeFileSync(mountedSecretFile, 'K8s-CSI-Orchestrator-Managed-Master-Secret-2026!', { mode: 0o600 });

    const orchProtector = resolveAutoProtector({
      appDataDir: dataDir,
      forcePlatform: 'linux',
      env: { NODE_ENV: 'production', INDOZUKI_MASTER_KEY_FILE: mountedSecretFile },
    });
    assert.equal(orchProtector.type, 'orchestrator_secret_file');
    assert.equal(orchProtector.productionGrade, true);
    assert.equal(orchProtector.portableWrappedRmk, true);

    const svcContainer1 = new SecretManagementService({ dataDir, protector: orchProtector });
    const c1Status = await svcContainer1.initialize('k8s:pod-1');
    assert.equal(c1Status.vaultState, 'HEALTHY');
    await svcContainer1.upsertSecret({
      id: 'api.erp_k8s',
      name: 'ERP API',
      category: 'api_key',
      metadata: { provider: 'ERP' },
      sensitiveValues: { apiKey: 'k8s_container_recreation_secret_42' },
      actor: 'admin',
    });

    // Simulate brand-new recreated container mounting the same persistent dataDir + orchestrator secret file
    const svcContainer2 = new SecretManagementService({
      dataDir,
      protector: new OrchestratorSecretFileProtector({ secretFilePath: mountedSecretFile }),
    });
    const c2Status = await svcContainer2.initialize('k8s:pod-2-recreated');
    assert.equal(c2Status.vaultState, 'HEALTHY');
    assert.equal(
      svcContainer2.getDecryptedSecretInternal('api.erp_k8s')?.sensitiveValues.apiKey,
      'k8s_container_recreation_secret_42'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('11. Controlled locked-empty-vault re-initialization safeguards, corrupt manifest fail-closed & audit chain preservation', async () => {
  const { root, dataDir, keystoreDir } = makeTempDirs('indozuki-reinit-');
  const keystoreDir2 = path.join(root, 'persistent-keystore-2');
  const archiveDir = path.join(root, 'archive-locked-vault');

  try {
    // Provision vault, add 1 secret, then wipe keystore so vault enters LOCKED_RECOVERY_REQUIRED
    const svc1 = new SecretManagementService({
      dataDir,
      keystoreDir,
      protector: new LinuxOsKeystoreProtector({ keystoreDir, appDataDir: dataDir, allowEphemeralForTesting: true }),
    });
    await svc1.initialize('admin');
    await svc1.upsertSecret({
      id: 'smtp.must_not_lose',
      name: 'Critical SMTP',
      category: 'smtp',
      metadata: { host: 'smtp.corp.local' },
      sensitiveValues: { password: 'DoNotLoseThisPassword!123' },
      actor: 'admin',
    });

    // Wipe keystore -> fail-closed LOCKED_RECOVERY_REQUIRED
    fs.rmSync(keystoreDir, { recursive: true, force: true });
    fs.mkdirSync(keystoreDir, { recursive: true });

    const svcLockedNonEmpty = new SecretManagementService({
      dataDir,
      keystoreDir: keystoreDir2,
      protector: new LinuxOsKeystoreProtector({
        keystoreDir: keystoreDir2,
        appDataDir: dataDir,
        allowEphemeralForTesting: true,
      }),
    });
    const lockedStatus = await svcLockedNonEmpty.initialize('system:boot');
    assert.equal(lockedStatus.vaultState, 'LOCKED_RECOVERY_REQUIRED');

    // MUST REFUSE re-initialization when vault contains >= 1 secret!
    await assert.rejects(
      () =>
        svcLockedNonEmpty.reinitializeLockedEmptyVault({
          actor: 'admin',
          archiveDir,
          reason: 'Should be rejected because 1 secret exists',
        }),
      /vault contains 1 encrypted secret/
    );

    // Now test locked EMPTY vault (0 secrets): re-initialization succeeds cleanly with archive & preserved audit chain
    const emptyVault = JSON.parse(fs.readFileSync(svc1.vaultPath, 'utf8'));
    emptyVault.entries = {};
    fs.writeFileSync(svc1.vaultPath, JSON.stringify(emptyVault, null, 2));

    const preEvents = svcLockedNonEmpty.readAuditLog().length;
    const reinitRes = await svcLockedNonEmpty.reinitializeLockedEmptyVault({
      actor: 'admin:phase1',
      archiveDir,
      reason: 'Approved Phase 1 Option B recovery of verified empty locked vault',
    });

    assert.equal(reinitRes.newStatus.vaultState, 'HEALTHY');
    assert.equal(fs.existsSync(path.join(archiveDir, 'secrets-keyring.manifest.json')), true);
    assert.equal(fs.existsSync(path.join(archiveDir, 'secrets-vault.enc.json')), true);
    assert.equal(fs.existsSync(path.join(archiveDir, 'ARCHIVE_MANIFEST.json')), true);

    // Verify full historical audit chain is intact AND contains VAULT_REINITIALIZED_EMPTY
    const auditChain = svcLockedNonEmpty.verifyAuditChainIntegrity();
    assert.equal(auditChain.valid, true);
    assert.ok(auditChain.checkedCount >= preEvents + 2);
    const events = svcLockedNonEmpty.readAuditLog();
    assert.equal(events[0].action, 'VAULT_REINITIALIZED_EMPTY');

    // Self-test passes on fresh vault
    const st = await svcLockedNonEmpty.runSelfTest('admin:phase1');
    assert.equal(st.passed, true);

    // Corrupt manifest JSON fails closed without silently regenerating keys
    fs.writeFileSync(svc1.keyringPath, '{corrupted-json');
    const svcCorrupt = new SecretManagementService({
      dataDir,
      keystoreDir: keystoreDir2,
      protector: new LinuxOsKeystoreProtector({
        keystoreDir: keystoreDir2,
        appDataDir: dataDir,
        allowEphemeralForTesting: true,
      }),
    });
    const corruptStatus = await svcCorrupt.initialize('system:corrupt-boot');
    assert.equal(corruptStatus.vaultState, 'LOCKED_RECOVERY_REQUIRED');
    assert.equal(fs.readFileSync(svc1.keyringPath, 'utf8'), '{corrupted-json', 'Corrupt manifest must never be overwritten');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('12. Legacy v1 fallback retirement verification (no .inasset-config.key fallback in production)', () => {
  const status = getMasterKeyStatus();
  assert.equal(status.source, 'secret_management_service');
  assert.equal(status.managedHierarchy, true);

  // Production guard blocks calling legacy encryptSecretPayload without explicit key material
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(
      () => encryptSecretPayload({ password: 'test' }),
      /Legacy v1 encryption fallback has been retired in production/
    );
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }

  // Ensure UnconfiguredProductionProtector always blocks direct seal/unseal
  const guard = new UnconfiguredProductionProtector();
  assert.rejects(() => guard.sealRmk(), /without a configured production key protector/);
});
