'use strict';

/**
 * Single-record processing pipeline.
 *
 * For each accepted email message:
 *   1. Insert / dedupe a DB record (status = 'received').
 *   2. Validate a target email was extracted.
 *   3. Mark status = 'processing'.
 *   4. Execute the Google Drive ownership transfer.
 *   5. Finalize the record (status = 'transferred' | 'failed' | 'skipped').
 *
 * Wrapped in a hard timeout so a stuck Drive API call can never block the queue.
 */
const { config } = require('../config');
const logger = require('../utils/logger');
const records = require('../db/records');
const { transferOwnership } = require('../drive/ownership');
const { loadTokens } = require('../drive/tokenStore');

/**
 * Race a promise against a timeout. Rejects with a TimeoutError on expiry.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} label
 * @returns {Promise<T>}
 */
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Process one parsed email message end-to-end.
 * Never throws - failures are captured into the DB record.
 * @param {object} parsed - normalized message from the IMAP listener
 */
async function processMessage(parsed) {
  // 1. Dedupe + insert
  const { id, created } = records.createRecord({
    messageId: parsed.messageId,
    fromEmail: parsed.fromEmail,
    subject: parsed.subject,
    targetEmail: parsed.targetEmail,
  });

  if (!created) {
    logger.info({ id, messageId: parsed.messageId }, 'Duplicate message - skipping');
    return;
  }

  // 2. Validate target
  if (!parsed.targetEmail || !parsed.targetEmail.includes('@')) {
    records.finalizeRecord(id, { status: 'skipped', error: 'No target email could be extracted' });
    logger.warn({ id }, 'No target email extracted - marked skipped');
    return;
  }

  // 3. Load Google tokens (captured once via the dashboard)
  const tokens = loadTokens();
  if (!tokens) {
    records.finalizeRecord(id, {
      status: 'failed',
      error: 'Google OAuth tokens not found. Complete OAuth in the dashboard first.',
    });
    logger.error({ id }, 'No Google tokens available - cannot transfer ownership');
    return;
  }

  // 4. Mark processing
  records.markProcessing(id);

  // 5. Execute transfer (with hard timeout)
  try {
    const result = await withTimeout(
      transferOwnership(tokens, parsed.targetEmail, { batchSize: 100 }),
      config.worker.perRecordTimeoutMs,
      `transferOwnership -> ${parsed.targetEmail}`
    );

    records.finalizeRecord(id, {
      status: 'transferred',
      transferredCount: result.transferredCount,
      skippedCount: result.skippedCount,
    });
    logger.info(
      { id, target: parsed.targetEmail, transferred: result.transferredCount, skipped: result.skippedCount },
      'Ownership transfer complete'
    );
  } catch (err) {
    records.finalizeRecord(id, { status: 'failed', error: err.message });
    logger.error({ id, err: err.message }, 'Ownership transfer failed');
  }
}

module.exports = { processMessage };