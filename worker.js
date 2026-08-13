'use strict';

/**
 * Automated worker process (the 24/7 engine).
 *
 * Responsibilities:
 *   - Validate required config (fail fast, never run silent).
 *   - Open the DB + run migrations.
 *   - Confirm Google OAuth tokens have been captured (via the dashboard).
 *   - Start the IMAP IDLE listener.
 *   - On any disconnect/error, reconnect with exponential backoff forever.
 *   - Graceful shutdown on SIGINT/SIGTERM (flush + close).
 *
 * Run with: `npm run worker`  or  `npm run pm2:start`
 */
const { config, assertRequired } = require('./src/config');
const logger = require('./src/utils/logger');
const { getDb, closeDb } = require('./src/db');
const { loadTokens } = require('./src/drive/tokenStore');
const { startListener } = require('./src/email/listener');
const { processMessage } = require('./src/queue/processor');

// 1. Config gate - refuse to start if the worker cannot possibly function.
assertRequired([
  'imap.host',
  'imap.user',
  'imap.pass',
  'google.clientId',
  'google.clientSecret',
]);

// 2. DB init (runs migrations).
getDb();

// 3. Confirm a human has completed OAuth at least once.
if (!loadTokens()) {
  logger.warn(
    'No Google OAuth tokens found. Open the dashboard (http://localhost:%d) and click "Authenticate with Google" ONCE, then restart the worker.',
    config.http.port
  );
}

let current = null;
let backoff = config.worker.reconnectBackoffMs;
let shuttingDown = false;

/**
 * The run loop: connect, idle, and reconnect on failure with capped backoff.
 */
async function runLoop() {
  while (!shuttingDown) {
    try {
      logger.info('Starting IMAP IDLE listener...');
      current = await startListener(processMessage, {
        onConnect: () => {
          backoff = config.worker.reconnectBackoffMs; // reset backoff on success
        },
        onDisconnect: () => {
          logger.warn('IMAP disconnected');
        },
      });

      // If startListener resolves without throwing, we've cleanly stopped.
      // Wait until stop() is called externally (graceful shutdown).
      await new Promise((resolve) => {
        const wait = setInterval(() => {
          if (shuttingDown) {
            clearInterval(wait);
            resolve();
          }
        }, 1000);
      });
    } catch (err) {
      logger.error({ err: err.message }, 'Listener crashed - will reconnect');
      if (current) {
        try {
          await current.stop();
        } catch (_) {}
        current = null;
      }
      if (shuttingDown) break;
      logger.info({ backoffMs: backoff }, 'Reconnecting in...');
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, config.worker.maxBackoffMs);
    }
  }
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down gracefully...');
  if (current) {
    try {
      await current.stop();
    } catch (_) {}
  }
  closeDb();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  logger.error({ reason: reason && reason.message }, 'unhandledRejection');
});
process.on('uncaughtException', (err) => {
  logger.error({ err: err.message, stack: err.stack }, 'uncaughtException - exiting');
  process.exit(1);
});

runLoop();