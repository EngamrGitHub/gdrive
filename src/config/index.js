'use strict';

/**
 * Centralized, validated configuration loader.
 * Every module imports from here - no scattered process.env reads.
 */
const path = require('path');
require('dotenv').config();

const root = path.resolve(__dirname, '..', '..');

function bool(val, def = false) {
  if (val === undefined || val === '') return def;
  return /^(1|true|yes|on)$/i.test(String(val).trim());
}

function int(val, def) {
  const n = parseInt(val, 10);
  return Number.isFinite(n) ? n : def;
}

const env = process.env.NODE_ENV || 'development';

const config = {
  env,
  isProd: env === 'production',
  root,

  http: {
    port: int(process.env.PORT, 5000),
  },

  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    redirectUri: process.env.REDIRECT_URI || `http://localhost:5000/oauth2callback`,
    scopes: [
      'https://www.googleapis.com/auth/drive',
      'https://www.googleapis.com/auth/userinfo.email',
    ],
  },

  imap: {
    host: process.env.IMAP_HOST || 'imap.gmail.com',
    port: int(process.env.IMAP_PORT, 993),
    secure: bool(process.env.IMAP_SECURE, true),
    user: process.env.IMAP_USER || '',
    pass: process.env.IMAP_PASS || '',
    mailbox: process.env.IMAP_MAILBOX || 'INBOX',
    subjectFilter: process.env.EMAIL_SUBJECT_FILTER
      ? new RegExp(process.env.EMAIL_SUBJECT_FILTER, 'i')
      : null,
    targetStrategy: process.env.EMAIL_TARGET_STRATEGY || 'body_first_email',
    markSeen: bool(process.env.EMAIL_MARK_SEEN, true),
  },

  worker: {
    catchupLimit: int(process.env.WORKER_CATCHUP_LIMIT, 50),
    reconnectBackoffMs: int(process.env.WORKER_RECONNECT_BACKOFF_MS, 5000),
    maxBackoffMs: int(process.env.WORKER_MAX_BACKOFF_MS, 5 * 60 * 1000),
    allowedSenders: (process.env.ALLOWED_SENDERS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    perRecordTimeoutMs: int(process.env.PER_RECORD_TIMEOUT_MS, 120000),
  },

  db: {
    path: path.resolve(root, process.env.DB_PATH || './data/records.db'),
  },

  log: {
    level: process.env.LOG_LEVEL || 'info',
  },
};

/**
 * Fail fast if a required value is missing. Prevents silent misconfiguration
 * of the 24/7 worker. The dashboard (server.js) tolerates missing Google creds
 * (simulation mode), so those are validated lazily by the worker only.
 */
function assertRequired(keys) {
  const missing = keys.filter((k) => {
    const v = k.split('.').reduce((o, p) => (o ? o[p] : undefined), config);
    return v === undefined || v === null || v === '';
  });
  if (missing.length) {
    // eslint-disable-next-line no-console
    console.error(`\n[FATAL] Missing required config: ${missing.join(', ')}\n`);
    process.exit(1);
  }
}

module.exports = { config, assertRequired };