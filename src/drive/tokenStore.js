'use strict';

/**
 * Persisted Google OAuth token store.
 * The dashboard writes tokens here after the OAuth callback; the automated
 * worker reads them here so it can act without any human logging into the UI.
 *
 * Stored as a single JSON file on disk. For multi-user deployments, swap this
 * file for a DB-backed implementation (the interface is intentionally tiny).
 */
const fs = require('fs');
const path = require('path');
const { config } = require('../config');
const logger = require('../utils/logger');

const TOKEN_DIR = path.resolve(config.root, 'data');
const TOKEN_FILE = path.join(TOKEN_DIR, 'google_tokens.json');

function ensureDir() {
  if (!fs.existsSync(TOKEN_DIR)) fs.mkdirSync(TOKEN_DIR, { recursive: true });
}

/**
 * Save the token object returned by google.auth.OAuth2.getToken().
 * @param {object} tokens
 */
function saveTokens(tokens) {
  ensureDir();
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(tokens, null, 2));
  logger.info({ path: TOKEN_FILE }, 'Google tokens persisted');
}

/**
 * Load persisted tokens, or null if none saved yet.
 * @returns {object|null}
 */
function loadTokens() {
  if (!fs.existsSync(TOKEN_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
  } catch (e) {
    logger.error({ err: e.message }, 'Failed to read persisted tokens');
    return null;
  }
}

function hasTokens() {
  return !!loadTokens();
}

function clearTokens() {
  if (fs.existsSync(TOKEN_FILE)) fs.unlinkSync(TOKEN_FILE);
}

module.exports = { saveTokens, loadTokens, hasTokens, clearTokens, TOKEN_FILE };