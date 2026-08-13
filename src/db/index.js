'use strict';

/**
 * SQLite persistence layer (built-in `node:sqlite`, no native build required).
 *
 * Single shared connection. The `records` table is the single source of truth
 * for every processed email.
 *
 * NOTE on `node:sqlite` API differences vs better-sqlite3:
 *   - Named parameters use the `:name` form in SQL and a plain object {name:val}.
 *   - Statements are synchronous (same as better-sqlite3).
 *   - `db.prepare(sql).all/get/run(...)` returns rows directly.
 */
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const { config } = require('../config');
const logger = require('../utils/logger');

let db = null;

/** Ensure the parent directory of the DB file exists (zero-touch setup). */
function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/**
 * Open (or reuse) the DB connection and run migrations.
 * Idempotent - safe to call from server.js, worker.js, and migrate.js.
 * @returns {DatabaseSync}
 */
function getDb() {
  if (db) return db;

  ensureDir(config.db.path);
  db = new DatabaseSync(config.db.path);
  db.exec('PRAGMA journal_mode = WAL'); // crash-safe, fast concurrent reads
  db.exec('PRAGMA foreign_keys = ON');

  runMigrations(db);
  logger.info({ path: config.db.path }, 'SQLite database opened');
  return db;
}

/** Versioned migrations. Append, never edit historical entries. */
function runMigrations(dbInstance) {
  dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY
    );

    CREATE TABLE IF NOT EXISTS records (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id   TEXT UNIQUE NOT NULL,          -- IMAP Message-ID header (dedupe key)
      from_email   TEXT,
      subject       TEXT,
      target_email  TEXT,                          -- extracted recipient for ownership transfer
      status        TEXT NOT NULL DEFAULT 'received',
      -- status lifecycle:
      --   received -> processing -> transferred | failed | skipped
      attempt      INTEGER NOT NULL DEFAULT 0,
      error        TEXT,
      transferred_count INTEGER DEFAULT 0,
      skipped_count      INTEGER DEFAULT 0,
      received_at  TEXT NOT NULL,                  -- ISO8601
      processed_at TEXT,
      updated_at   TEXT NOT NULL                   -- ISO8601
    );

    CREATE INDEX IF NOT EXISTS idx_records_status ON records(status);
    CREATE INDEX IF NOT EXISTS idx_records_received ON records(received_at DESC);
  `);

  // Seed schema_version if fresh
  const row = dbInstance.prepare('SELECT COUNT(*) AS c FROM schema_version').get();
  if (row.c === 0) {
    dbInstance.prepare('INSERT INTO schema_version(version) VALUES (?)').run(1);
  }
}

/** Close the connection (graceful shutdown). */
function closeDb() {
  if (db) {
    db.close();
    db = null;
    logger.info('SQLite database closed');
  }
}

module.exports = { getDb, closeDb };