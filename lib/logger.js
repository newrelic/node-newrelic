/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const { Writable } = require('node:stream')
const Logger = require('./util/logger')
const fs = require('./util/unwrapped-core').fs

// create bootstrapping logger
const logger = new Logger({
  name: 'newrelic_bootstrap',
  level: 'info',

  // logger is configured below.  Logs are queued until configured
  configured: false
})

module.exports = logger

// By default, log output is discarded. Only the agent bootstrap (see
// `useConfiguredDestination`) writes to the destination named by the
// configuration. This allows configuration objects to be created, e.g. by
// tests and tooling, without creating log files.
const noopStream = new Writable({
  write(chunk, encoding, callback) {
    callback()
  }
})
let destination = noopStream
let useConfigured = false
logger.pipe(noopStream)

/**
 * Indicates that the configured log destination (a file, stdout, or stderr)
 * should replace the default no-op destination when configuration has
 * finished loading. This must be invoked before the configuration is loaded
 * so that logs queued during bootstrapping are flushed to the configured
 * destination.
 */
logger.useConfiguredDestination = function useConfiguredDestination() {
  useConfigured = true
}

// Once configuration has finished loading and parsing we need to reconfigure
// the logger with the settings therein, and flush the buffer that has been
// accumulating since construction. The destination is attached first so that
// the flushed logs reach it. It is only ever attached once per process, even
// when many configurations are loaded (as happens when running tests).
process.on('nr-config-load-complete', (config) => {
  if (useConfigured === true && config.logging.enabled !== false && destination === noopStream) {
    destination = createDestination(config.logging.filepath)
    logger.unpipe(noopStream)
    logger.pipe(destination)
  }

  // Apply the user supplied logging configuration to the logger instance:
  logger.configure({
    name: 'newrelic',
    level: config.logging.level,
    enabled: config.logging.enabled,
    auditLogging: config.audit_log?.enabled === true
  })
})

/**
 * Creates the stream that log output will be written to.
 *
 * @param {string} filepath The configured `logging.filepath`: `stdout`,
 * `stderr`, or the path of a file.
 *
 * @returns {object} A writable stream.
 */
function createDestination(filepath) {
  switch (filepath) {
    case 'stdout': {
      return process.stdout
    }

    case 'stderr': {
      return process.stderr
    }

    default: {
      const stream = fs.createWriteStream(filepath, { flags: 'a+', mode: 0o600 })
      stream.on('error', function logStreamOnError(error) {
        // Since the logger didn't work correctly, issue a warning to the
        // process's stderr through core's facility:
        console.error('New Relic failed to open log file', filepath)
        console.error(error)
      })
      return stream
    }
  }
}
