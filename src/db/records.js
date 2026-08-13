'use strict';

/**
 * Data-access layer for the `records` table.
 * Thin wrappers around prepared statements for safety + speed.
 *
 * Uses `node:sqlite` named parameters (`:name`) with plain-object bindings.
 */
const { getDb } = require('./index');

// Statement cache - prepared once, reused.
let cache = null;

function stmts() {
  if (cache) return cache;
  const db = getDb();
  cache = {
    insert: db.prepare(`
      INSERT OR IGNORE INTO records
        (message_id, from_email, subject, target_email, status, received_at, updated_at)
      VALUES
        (:message_id, :from_email, :subject, :target_email, 'received', :now, :now)
    `),
    getById: db.prepare('SELECT * FROM records WHERE id = ?'),
    getByMessageId: db.prepare('SELECT * FROM records WHERE message_id = ?'),
    updateStatus: db.prepare(`
      UPDATE records
         SET status = :status,
             attempt = :attempt,
             error = :error,
             transferred_count = :transferred_count,
             skipped_count = :skipped_count,
             processed_at = :processed_at,
             updated_at = :updated_at
       WHERE id = :id
    `),
    markProcessing: db.prepare(`
      UPDATE records SET status = 'processing', attempt = attempt + 1, updated_at = :now
       WHERE id = :id
    `),
    recent: db.prepare(`
      SELECT * FROM records ORDER BY received_at DESC LIMIT ? OFFSET ?
    `),
    countsByStatus: db.prepare(`
      SELECT status, COUNT(*) AS count
        FROM records
      GROUP BY status
    `),
  };
  return cache;
}

/**
 * Insert a new record for an incoming email. Returns {id, created} - if the
 * message_id already existed (dedupe), created is false and no new row is added.
 */
function createRecord({ messageId, fromEmail, subject, targetEmail }) {
  const s = stmts();
  const now = new Date().toISOString();
  const info = s.insert.run({
    message_id: messageId,
    from_email: fromEmail || null,
    subject: subject || null,
    target_email: targetEmail || null,
    now,
  });
  // node:sqlite returns changes via info.changes
  if (info.changes === 0) {
    const existing = s.getByMessageId.get(messageId);
    return { id: existing.id, created: false };
  }
  // node:sqlite returns lastInsertRowid as info.lastInsertRowid
  return { id: info.lastInsertRowid, created: true };
}

function getRecord(id) {
  return stmts().getById.get(id);
}

function markProcessing(id) {
  stmts().markProcessing.run({ id, now: new Date().toISOString() });
}

function finalizeRecord(id, { status, error = null, transferredCount = 0, skippedCount = 0 }) {
  const now = new Date().toISOString();
  stmts().updateStatus.run({
    id,
    status,
    attempt: 0, // attempt was already incremented by markProcessing
    error,
    transferred_count: transferredCount,
    skipped_count: skippedCount,
    processed_at: now,
    updated_at: now,
  });
}

function recent(limit = 50, offset = 0) {
  return stmts().recent.all(limit, offset);
}

function countsByStatus() {
  return stmts().countsByStatus.all();
}

module.exports = {
  createRecord,
  getRecord,
  markProcessing,
  finalizeRecord,
  recent,
  countsByStatus,
};