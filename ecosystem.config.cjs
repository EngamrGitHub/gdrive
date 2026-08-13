/**
 * PM2 ecosystem config - zero-touch 24/7 deployment.
 *
 * Starts BOTH the dashboard (server.js) and the automated worker (worker.js).
 * PM2 will:
 *   - restart on crash (max_restarts)
 *   - restart on boot (run `pm2 save` + `pm2 startup` once)
 *   - rotate logs
 *
 * Usage:
 *   npm run pm2:start     # start both
 *   pm2 status            # see live status
 *   pm2 logs              # tail logs
 *   pm2 stop all          # stop
 */
module.exports = {
  apps: [
    {
      name: 'gdrive-dashboard',
      script: 'server.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      restart_delay: 3000,
      watch: false,
      env: { NODE_ENV: 'production' },
      out_file: './logs/dashboard-out.log',
      error_file: './logs/dashboard-error.log',
      merge_logs: true,
      time: true,
    },
    {
      name: 'gdrive-worker',
      script: 'worker.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 20,
      restart_delay: 5000,
      watch: false,
      env: { NODE_ENV: 'production' },
      out_file: './logs/worker-out.log',
      error_file: './logs/worker-error.log',
      merge_logs: true,
      time: true,
    },
  ],
};