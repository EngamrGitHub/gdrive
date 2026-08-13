'use strict';

/**
 * Email-address extraction utilities.
 * Pure functions, fully unit-testable.
 */

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

/**
 * Return all email addresses found in an arbitrary text blob, in order.
 * @param {string} text
 * @returns {string[]}
 */
function extractEmails(text) {
  if (!text) return [];
  const matches = String(text).match(EMAIL_RE);
  return matches ? Array.from(new Set(matches.map((m) => m.toLowerCase()))) : [];
}

/**
 * Pick a single target email according to a strategy.
 * @param {object} parsed - { subject, text, html, replyTo }
 * @param {'body_first_email'|'subject_first_email'|'reply_to'} strategy
 * @returns {string|null}
 */
function pickTargetEmail(parsed, strategy) {
  switch (strategy) {
    case 'subject_first_email':
      return extractEmails(parsed.subject)[0] || null;
    case 'reply_to':
      return (parsed.replyTo || '').toLowerCase() || null;
    case 'body_first_email':
    default: {
      const fromBody = extractEmails(`${parsed.text || ''} ${parsed.html || ''}`);
      if (fromBody.length) return fromBody[0];
      return extractEmails(parsed.subject)[0] || null;
    }
  }
}

module.exports = { extractEmails, pickTargetEmail };