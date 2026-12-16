import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Read the installed .env (INASSET_DATA_DIR etc.) when run from the application folder
try {
  await import('dotenv/config');
} catch {
  // dotenv not installed (source checkout without dependencies): environment variables only
}

const dataDir = path.resolve(process.env.INASSET_DATA_DIR || path.join(process.cwd(), 'data'));
const statePath = path.resolve(process.env.INASSET_INSTALLATION_STATE_PATH || path.join(dataDir, 'installation-state.json'));

if (fs.existsSync(statePath)) {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (raw?.state === 'PROVISIONED') {
      console.error(`[SetupToken] Installation is already PROVISIONED (${statePath}). First-run setup token is not needed.`);
      process.exit(1);
    }
  } catch {
    // Ignore malformed state file; operator may be troubleshooting pre-setup
  }
}

fs.mkdirSync(dataDir, { recursive: true });
const token = `hst_setup_${crypto.randomBytes(24).toString('hex')}`;
const tokenFile = path.join(dataDir, '.setup-bootstrap.token');

fs.writeFileSync(tokenFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 });

console.log('');
console.log('=================================================================');
console.log('  AssetPlus — Single-Use Host Setup Bootstrap Token Issued');
console.log('=================================================================');
console.log(`Token      : ${token}`);
console.log(`Token File : ${tokenFile}`);
console.log('');
console.log('Ensure the backend process starts with these environment settings:');
console.log('  NODE_ENV=production');
console.log(`  INASSET_DATA_DIR=${dataDir}`);
console.log('  INASSET_ALLOW_NEW_PRODUCTION_INSTALL=true');
console.log(`  INDOZUKI_SETUP_BOOTSTRAP_TOKEN_FILE=${tokenFile}`);
console.log('  INDOZUKI_SETUP_TOKEN_TTL_SECONDS=3600');
console.log('');
console.log('Or paste directly as an env var on cloud/PaaS hosts:');
console.log(`  INDOZUKI_SETUP_BOOTSTRAP_TOKEN=${token}`);
console.log('');
console.log('Security note: Remove the token file and INASSET_ALLOW_NEW_PRODUCTION_INSTALL');
console.log('after completing the 8-step Installation Wizard.');
console.log('');
