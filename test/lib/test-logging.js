/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// Test runs must not leave agent log files behind. By default, agent logging
// is disabled for every test process through the agent's own environment
// overrides (which take precedence over inline and file based configuration,
// and are inherited by child processes). A developer may opt in to a single
// log file by exporting `NR_TEST_LOG_FILE`:
//
//   export NR_TEST_LOG_FILE=1                 # writes <repo>/newrelic_agent.log
//   export NR_TEST_LOG_FILE=/tmp/nr-test.log  # writes the given path

const fs = require('node:fs')
const path = require('node:path')

const REPO_ROOT = path.resolve(__dirname, '../..')
const DEFAULT_LOG_FILE = path.join(REPO_ROOT, 'newrelic_agent.log')
const CONFIG_LOAD_EVENT = 'nr-config-load-complete'
const LOGGING_ENV_KEYS = [
  'NEW_RELIC_LOG',
  'NEW_RELIC_LOG_ENABLED',
  'NEW_RELIC_LOG_LEVEL'
]

/**
 * Determines the log file requested through `NR_TEST_LOG_FILE`.
 *
 * @param {object} [env] The environment to inspect.
 *
 * @returns {string|undefined} The absolute path of the requested log file, or
 * `undefined` when log file writing has not been requested.
 */
function resolveTestLogFile(env = process.env) {
  const value = env.NR_TEST_LOG_FILE?.trim()
  if (!value || /^(?:0|false)$/i.test(value)) {
    return
  }
  if (/^(?:1|true)$/i.test(value)) {
    return DEFAULT_LOG_FILE
  }
  return path.resolve(value)
}

/**
 * Configures the agent logging environment variables for test processes.
 * Values the developer has exported directly are left untouched. Safe to
 * invoke multiple times.
 *
 * @param {object} [env] The environment to update.
 *
 * @returns {string|undefined} The absolute path of the log file that will be
 * written, or `undefined` when logging is disabled.
 */
function applyTestLoggingEnv(env = process.env) {
  const logFile = resolveTestLogFile(env)
  if (logFile === undefined) {
    env.NEW_RELIC_LOG_ENABLED ??= 'false'
    return
  }
  env.NEW_RELIC_LOG ??= logFile
  return logFile
}

/**
 * Configures the logging environment at the start of a test run and, when a
 * log file has been requested, truncates it so that it only contains output
 * from the current run.
 *
 * @returns {string|undefined} The absolute path of the log file, or
 * `undefined` when logging is disabled.
 */
function startTestLogFile() {
  const logFile = applyTestLoggingEnv()
  if (logFile !== undefined) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true })
    fs.writeFileSync(logFile, '', { mode: 0o600 })
  }
  return logFile
}

/**
 * Builds the end of run notice describing the retained log file.
 *
 * @returns {string|undefined} The notice text, or `undefined` when no log
 * file was requested or none was written.
 */
function testLogNotice() {
  const logFile = resolveTestLogFile()
  if (logFile === undefined || fs.existsSync(logFile) === false) {
    return
  }
  const { size } = fs.statSync(logFile)
  return `New Relic agent log retained: ${logFile} (${size} bytes)\n`
}

/**
 * Writes the end of run notice, if there is one, to stderr.
 */
function printTestLogNotice() {
  const notice = testLogNotice()
  if (notice !== undefined) {
    process.stderr.write(notice)
  }
}

/**
 * Removes the agent logging environment variables, which the test harness sets
 * to disable (or redirect) agent log files, for the duration of a test. Use it
 * in tests whose assertions depend on logging configuration not being
 * overridden by the environment.
 *
 * Without the environment overrides, configurations built by the test may
 * enable logging to the default file path. The `nr-config-load-complete`
 * listeners (the global agent logger) are therefore detached for the duration
 * of the test so that no log file is opened.
 *
 * @param {object} t The test context whose completion restores the variables
 * and listeners.
 */
function withoutLoggingEnv(t) {
  const saved = {}
  for (const key of LOGGING_ENV_KEYS) {
    if (Object.hasOwn(process.env, key)) {
      saved[key] = process.env[key]
      delete process.env[key]
    }
  }
  const listeners = process.listeners(CONFIG_LOAD_EVENT)
  process.removeAllListeners(CONFIG_LOAD_EVENT)
  t.after(() => {
    Object.assign(process.env, saved)
    for (const listener of listeners) {
      process.on(CONFIG_LOAD_EVENT, listener)
    }
  })
}

module.exports = {
  DEFAULT_LOG_FILE,
  LOGGING_ENV_KEYS,
  applyTestLoggingEnv,
  printTestLogNotice,
  resolveTestLogFile,
  startTestLogFile,
  testLogNotice,
  withoutLoggingEnv
}
