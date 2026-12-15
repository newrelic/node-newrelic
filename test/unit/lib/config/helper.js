/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const Config = require('#agentlib/config/index.js')

class TestConfigLogger {
  #logs = {
    debug: [],
    error: [],
    info: [],
    trace: [],
    warn: []
  }

  get logs() { return this.#logs }

  child() {
    return this
  }

  debug(...args) {
    this.#logs.debug.push(args)
  }

  error(...args) {
    this.#logs.error.push(args)
  }

  info(...args) {
    this.#logs.info.push(args)
  }

  trace(...args) {
    this.#logs.trace.push(args)
  }

  warn(...args) {
    this.#logs.warn.push(args)
  }
}

function idempotentEnv(envConfig, initialConfig, callback) {
  const saved = {}

  // Allow idempotentEnv to be called w/o initialConfig
  if (typeof initialConfig === 'function') {
    callback = initialConfig
    initialConfig = {}
  }

  Object.keys(envConfig).forEach((key) => {
    // process.env is not a normal object
    if (Object.hasOwnProperty.call(process.env, key)) {
      saved[key] = process.env[key]
    }

    process.env[key] = envConfig[key]
  })
  try {
    // We don't need to generate a log file in the current working directory
    // when the test is not specifically testing the filepath.
    if (!initialConfig?.logging) {
      initialConfig.logging = { filepath: 'null' }
    } else if (!initialConfig.logging.filepath) {
      initialConfig.logging.filepath = 'null'
    }
    const loggerInstance = new TestConfigLogger()
    const tc = Config.initialize(initialConfig, { logger: loggerInstance })
    callback(tc, loggerInstance)
  } finally {
    Object.keys(envConfig).forEach((finalKey) => {
      if (saved[finalKey]) {
        process.env[finalKey] = saved[finalKey]
      } else {
        delete process.env[finalKey]
      }
    })
  }
}

module.exports = {
  idempotentEnv
}
