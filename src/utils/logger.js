'use strict';

/**
 * Structured logger built on pino.
 * - production: line-delimited JSON to stdout (log aggregators love this).
 * - development: pretty colorized output via pino-pretty.
 */
const pino = require('pino');
const { config } = require('../config');

const transport = config.isProd
  ? undefined // raw JSON to stdout
  : {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:HH:MM:ss.l',
        ignore: 'pid,hostname',
        singleLine: false,
      },
    };

const logger = pino({
  level: config.log.level,
  base: { service: 'gdrive-ownership-suite' },
  transport,
});

module.exports = logger;