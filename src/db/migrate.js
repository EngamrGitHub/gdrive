'use strict';

/**
 * Standalone migration entrypoint: `npm run db:migrate`.
 * Opens the DB (which runs migrations) then exits.
 */
const { getDb, closeDb } = require('./index');
const logger = require('../utils/logger');

getDb();
logger.info('Migrations applied successfully.');
closeDb();