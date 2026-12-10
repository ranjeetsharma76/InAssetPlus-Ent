/**
 * InAsset Enterprise Platform — PM2 Process Manager Configuration
 * Use this file on Windows Server to run InAsset backend as a persistent service behind IIS.
 *
 * Command to start:
 *   npx pm2 start ecosystem.config.cjs
 *   npx pm2 save
 *   npx pm2-service-install (to auto-start on Windows reboot)
 */
module.exports = {
  apps: [
    {
      name: 'inasset-enterprise',
      script: './dist/server.js',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
        PORT: 3000,
      },
    },
  ],
};
