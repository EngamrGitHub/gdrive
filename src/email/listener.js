'use strict';

/**
 * IMAP IDLE listener.
 *
 * IDLE keeps the TCP connection open and lets the server PUSH a notification
 * the instant a new message arrives - no polling, no wasted requests. When a
 * new message is signalled we fetch + parse it and hand it to the callback.
 *
 * On any disconnect the worker orchestrator reconnects with exponential
 * backoff (see worker.js), giving us true 24/7 uptime.
 */
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { config } = require('../config');
const logger = require('../utils/logger');
const { pickTargetEmail } = require('../utils/emailExtract');

/**
 * Create a configured ImapFlow instance (not yet connected).
 * @returns {ImapFlow}
 */
function createClient() {
  return new ImapFlow({
    host: config.imap.host,
    port: config.imap.port,
    secure: config.imap.secure,
    auth: { user: config.imap.user, pass: config.imap.pass },
    logger: false, // imapflow's own logger is noisy; we log what we need
    socketTimeout: 0, // never time out an idle socket
  });
}

/**
 * Fetch + parse a single message by UID.
 * @param {ImapFlow} client
 * @param {number} uid
 * @returns {Promise<object>} normalized { messageId, fromEmail, subject, text, html, replyTo, targetEmail }
 */
async function fetchAndParse(client, uid) {
  const msg = await client.fetchOne(uid, { envelope: true, source: true, internalDate: true }, { uid: true });
  if (!msg) return null;

  const parsed = await simpleParser(msg.source);

  const fromEmail = parsed.from && parsed.from.value && parsed.from.value[0]
    ? parsed.from.value[0].address
    : null;
  const replyTo = parsed.replyTo && parsed.replyTo.value && parsed.replyTo.value[0]
    ? parsed.replyTo.value[0].address
    : null;

  const normalized = {
    uid,
    messageId: parsed.messageId || `${config.imap.user}:${uid}`, // fallback dedupe key
    fromEmail: fromEmail ? fromEmail.toLowerCase() : null,
    subject: parsed.subject || '',
    text: parsed.text || '',
    html: parsed.html || '',
    replyTo: replyTo ? replyTo.toLowerCase() : null,
    date: parsed.date ? parsed.date.toISOString() : new Date().toISOString(),
  };

  normalized.targetEmail = pickTargetEmail(normalized, config.imap.targetStrategy);
  return normalized;
}

/**
 * Decide whether a parsed message should be processed.
 * Honours subject filter + optional allow-list of sender addresses.
 * @param {object} parsed
 * @returns {boolean}
 */
function shouldProcess(parsed) {
  if (config.imap.subjectFilter && !config.imap.subjectFilter.test(parsed.subject || '')) {
    return false;
  }
  const allow = config.worker.allowedSenders;
  if (allow.length && parsed.fromEmail && !allow.includes(parsed.fromEmail)) {
    return false;
  }
  return true;
}

/**
 * Process the catch-up queue: the last N unseen messages present on startup.
 * Useful so the worker handles mail that arrived while it was down.
 * @param {ImapFlow} client
 * @param {(msg:object)=>Promise} handler
 */
async function processCatchup(client, handler) {
  const lock = await client.getMailboxLock(config.imap.mailbox);
  try {
    const limit = config.worker.catchupLimit;
    let count = 0;
    for await (const msg of client.fetch({ seen: false }, { uid: true }, { uid: true })) {
      if (count >= limit) break;
      count++;
      try {
        const parsed = await fetchAndParse(client, msg.uid);
        if (parsed && shouldProcess(parsed)) await handler(parsed);
      } catch (e) {
        logger.warn({ err: e.message, uid: msg.uid }, 'catchup parse error');
      }
    }
    logger.info({ catchupProcessed: count }, 'Catch-up scan complete');
  } finally {
    lock.release();
  }
}

/**
 * Start the IDLE listener.
 *
 * @param {(msg:object)=>Promise<void>} handler - called for each new matching message
 * @param {object} [lifecycle] - optional { onConnect, onDisconnect } hooks for the orchestrator
 * @returns {Promise<{ stop: () => Promise<void> }>}
 */
async function startListener(handler, lifecycle = {}) {
  const client = createClient();

  await client.connect();
  logger.info({ host: config.imap.host, mailbox: config.imap.mailbox }, 'IMAP connected');
  if (lifecycle.onConnect) lifecycle.onConnect();

  // Catch up on anything missed before we started idling.
  await processCatchup(client, handler);

  // Begin IDLE. imapflow emits 'exists' when the mailbox message count grows.
  const lock = await client.getMailboxLock(config.imap.mailbox);

  const onExists = async (info) => {
    try {
      // The new message's UID is info.count mapped to the latest sequence number.
      // Fetch by the newest uid range to be safe.
      const msgs = await client.fetch(
        { uid: `${info.uid || '*'}` },
        { uid: true },
        { uid: true }
      );
      for await (const m of msgs) {
        const parsed = await fetchAndParse(client, m.uid);
        if (!parsed) continue;
        if (!shouldProcess(parsed)) {
          logger.debug({ uid: m.uid, subject: parsed.subject }, 'Skipping (filter mismatch)');
          continue;
        }
        logger.info({ uid: m.uid, from: parsed.fromEmail, subject: parsed.subject }, 'New message received');
        if (config.imap.markSeen) {
          await client.messageFlagsAdd(m.uid, ['\\Seen'], { uid: true });
        }
        await handler(parsed);
      }
    } catch (e) {
      logger.error({ err: e.message }, 'IDLE handler error');
    }
  };

  client.on('exists', onExists);

  return {
    stop: async () => {
      client.off('exists', onExists);
      try {
        lock.release();
      } catch (_) {}
      try {
        await client.logout();
      } catch (_) {}
      if (lifecycle.onDisconnect) lifecycle.onDisconnect();
    },
  };
}

module.exports = { startListener, createClient, fetchAndParse, shouldProcess };