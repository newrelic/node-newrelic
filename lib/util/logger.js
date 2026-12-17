/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const stringify = require('json-stringify-safe')
const util = require('util')
const os = require('node:os')
const { Readable, Writable } = require('node:stream')
const { fs } = require('#agentlib/util/unwrapped-core.js')

/**
 * A logging utility with methods `info`, `warn`, `error`, `fatal`, `debug`,
 * and `trace`. This logger is very similar to Pino.
 *
 * Each method supports the following invocation signatures:
 *
 * @example
 * // Logs a single string.
 * logger.info('hello world')
 *
 * @example
 * // Logs an interpolated string.
 * logger.info('hello %s', 'world')
 *
 * @example
 * // Logs with data properties inlined:
 * logger.info({a: 1, b: 2}, 'logged data')
 * // e.g. `{ a: 1, b: 2, msg: 'logged data', level: 30 }`
 *
 * @example
 * // Recommended for keeping data usable:
 * logger.info({ data: { the: 'data', that: 'is important' }}, 'some message')
 * // ^ only the `data` key will be inlined at the top level. The sub-properties
 * // will still be nested under the data key.
 *
 * @type {object}
 * @alias AgentLogger
 */
module.exports = Logger

const LEVELS = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60
}

/**
 * The recognized logging level names, keyed to their numeric severity.
 *
 * @type {Object<string, number>}
 */
Logger.LEVELS = LEVELS

// The maximum string length in V8 was somewhere around 256M characters for a
// long time. Note that is characters, not bytes. This limit was upped to around
// 1G characters sometime during Node 8's lifetime (before 8.3.0 I believe).
// Using 128M characters as limit to keep the logger well away from the limit
// and not balloon host machine's memory.
const MAX_LOG_BUFFER = 1024 * 1024 * 128 // 128M characters

util.inherits(Logger, Readable)

function Logger(options, extra) {
  if (!(this instanceof Logger)) {
    return new Logger(options, extra)
  }

  Readable.call(this)
  const passedInLevel = this.coerce(options.level)
  this.options = {
    _level: passedInLevel,
    enabled: options.enabled === undefined ? true : options.enabled,
    configured: options.configured === undefined ? true : !!options.configured,
    auditLogging: options.auditLogging
  }
  this._nestedLog = false
  this.name = options.name
  this.hostname = options.hostname || os.hostname()
  this.extra = extra || Object.create(null)
  this.buffer = ''
  this.reading = false
  this.logQueue = []
  // The stream the logger is currently piped to, and whether the logger
  // created it (and is therefore responsible for ending it).
  this._destination = null
  this._ownsDestination = false
  if (options.stream) {
    this.pipe(options.stream)
    this._destination = options.stream
  }
}
Logger.MAX_LOG_BUFFER = MAX_LOG_BUFFER

/**
 * Applies user configuration to the logger after it has been read from the
 * user's `newrelic.js` file or environment. Queued logs are automatically
 * flushed to the destination stream after applying the configuration.
 *
 * @param {object} options Logger options the user is allowed to set.
 */
Logger.prototype.configure = function configure(options) {
  if (options.name !== undefined) {
    this.name = options.name
  }

  if (options.enabled !== undefined) {
    this.options.enabled = options.enabled
  }

  if (options.level !== undefined) {
    this.options._level = this.coerce(options.level)
  }

  if (options.auditLogging !== undefined) {
    this.options.auditLogging = options.auditLogging
  }

  this.options.configured = true
  this._flushQueuedLogs()
}

/**
 * Applies the logging settings from a finalized agent configuration: the
 * logger is configured with the user's settings, and, when logging is
 * enabled, the destination stream is set.
 *
 * @param {AgentConfig} config The finalized agent configuration.
 * @param {object} [params] Method parameters.
 * @param {Writable} [params.stream] When provided, this stream is used as the
 * destination instead of the configured `logging.filepath`.
 */
Logger.prototype.applyAgentConfig = function applyAgentConfig(config, { stream } = {}) {
  // The logger must be configured before the destination is set, because
  // setting the destination flushes the queued logs.
  this.configure({
    name: 'newrelic',
    level: config.logging.level,
    enabled: config.logging.enabled,
    auditLogging: config.audit_log?.enabled === true
  })

  if (config.logging.enabled === false) {
    return
  }

  this.setDestination({ stream, filepath: config.logging.filepath })
}

/**
 * Sets the logger destination to a provided stream, or to a named destination
 * stream. Any previously set destination is detached first, so that the logger
 * only ever writes to one destination. After setting the destination, any
 * queued logs will be flushed to the new destination.
 *
 * @param {object} params Method parameters.
 * @param {Writable} [params.stream] When provided, and looks like a writable
 * stream, this takes precedence.
 * @param {string} [params.filepath] If a stream is not provided, this value
 * will be used to construct a new stream. A user may provide either "stderr"
 * or "stdout" to specify the standard streams, or a full path to a destination
 * file (that will be opened as a new stream). Internally, the string "null"
 * may be supplied to target a no-op stream.
 */
Logger.prototype.setDestination = function setDestination({
  stream,
  filepath
} = {}) {
  if (this._destination) {
    this.unpipe(this._destination)
    // End the streams the logger opened itself. Never end the standard
    // streams or a caller-supplied stream.
    if (this._ownsDestination === true) {
      this._destination.end()
    }
    this._destination = null
    this._ownsDestination = false
  }

  if (stream && typeof stream.write === 'function') {
    // A valid writeable stream takes precedence.
    this.pipe(stream)
    this._destination = stream
    this._flushQueuedLogs()
    return
  }

  let dest
  let ownsDest = false
  switch (filepath) {
    case 'null': {
      // The `null` destination is intended for internal use only. It is
      // provided as a mechanism to disable generation of logs while testing.
      dest = new Writable({ write(_, __, cb) { cb() } })
      ownsDest = true
      break
    }

    case 'stdout': {
      dest = process.stdout
      break
    }

    case 'stderr': {
      dest = process.stderr
      break
    }

    default: {
      ownsDest = true
      dest = fs.createWriteStream(
        filepath,
        { flags: 'a+', mode: 0o600 }
      )
      dest.on('error', function logStreamOnError(error) {
        // Since the logger didn't work correctly, issue a warning to the
        // process's stderr through core's facility:
        console.error('New Relic failed to open log file', filepath)
        console.error(error)
      })
    }
  }
  this.pipe(dest)
  this._destination = dest
  this._ownsDestination = ownsDest
  this._flushQueuedLogs()
}

Logger.prototype.coerce = function coerce(value) {
  if (!isNaN(parseInt(value, 10)) && isFinite(value)) {
    // value is numeric
    if (value < 10) {
      value = 10
    }
    if (value > 60) {
      value = 60
    }

    return value
  }
  return LEVELS[value] || 50
}

const loggingFunctions = Object.create(null)

for (const _level of Object.keys(LEVELS)) {
  const level = Logger.prototype.coerce(LEVELS[_level])

  function log(extra) {
    if (!this.options.configured) {
      // queue a log line with level, args passed to logger and their respective extras
      this.logQueue.unshift({ level: _level, args: arguments, extra: this.extra })
      return
    }

    if (!this.options.enabled) {
      return false
    }
    if (level < this.options._level) {
      return false
    }

    const hasExtra = typeof extra === 'object'
    const args = Array.prototype.slice.call(arguments, hasExtra ? 1 : 0)
    return this.write(level, args, hasExtra ? extra : null)
  }

  loggingFunctions[_level] = function checkLevel() {
    log.apply(this, arguments)
  }

  const seenMessages = Object.create(null)
  loggingFunctions[_level + 'Once'] = function logOnce(key) {
    if (typeof key !== 'string') {
      this.debug('Attempted to key on a non-string in ' + _level + 'Once: ' + key)
      return
    }

    if (!this.options.enabled) {
      return false
    }
    if (level < this.options._level) {
      return false
    }

    if (seenMessages[key] !== true) {
      const args = Array.prototype.slice.call(arguments, 1)
      const writeSuccessful = log.apply(this, args)

      if (writeSuccessful) {
        seenMessages[key] = true
      }
    }
  }

  const seenPerInterval = Object.create(null)
  loggingFunctions[_level + 'OncePer'] = function logOncePer(key, interval) {
    if (typeof key !== 'string') {
      this.debug('Attempted to key on a non-string in ' + _level + 'Once: ' + key)
      return
    }

    if (!this.options.enabled) {
      return false
    }
    if (level < this.options._level) {
      return false
    }

    if (seenPerInterval[key] !== true) {
      const args = Array.prototype.slice.call(arguments, 2)
      const writeSuccessful = log.apply(this, args)

      if (writeSuccessful) {
        seenPerInterval[key] = true

        const clearSeen = setTimeout(function clearKey() {
          delete seenPerInterval[key]
        }, interval)

        clearSeen.unref()
      }
    }
  }

  loggingFunctions[_level + 'Enabled'] = function levelEnabled() {
    return level >= this.options._level
  }

  /**
   * Writes a log message if audit logging or trace logging is enabled.
   * We consider trace level logging equivalent to audit logging. But audit
   * logging can happen at _any_ log level greater than or equal to 'info'
   * level.
   *
   * @param {*} args The same arguments that would be passed to any level
   * named logging function.
   *
   * @returns {*} The result of the logging function or `undefined`.
   */
  loggingFunctions.audit = function audit(...args) {
    if (this.options.auditLogging === true) {
      return this.info.apply(this, args)
    }
    if (this.traceEnabled() === true) {
      return this.trace.apply(this, args)
    }
  }

  /**
   * Indicates is audit logging, or trace level logging, is enabled for
   * the current logger. This is helpful when an audit log is possible, but
   * there may be expensive operations needed for the log that do not need
   * to be run when audit logging is disabled.
   *
   * @returns {boolean} True if a log will be written. False otherwise.
   */
  loggingFunctions.auditEnabled = function auditEnabled() {
    return this.options.auditLogging === true || this.traceEnabled() === true
  }
}

Logger.prototype._flushQueuedLogs = function _flushQueuedLogs() {
  while (this.logQueue.length) {
    const { level, args, extra } = this.logQueue.shift()
    // log an entry now that the logger has been configured
    this[level](extra, ...args)
  }
}

Object.assign(Logger.prototype, loggingFunctions)

Logger.prototype.child = function child(extra) {
  const childLogger = Object.create(loggingFunctions)

  childLogger.extra = Object.assign(Object.create(null), this.extra, extra)

  const parent = this
  childLogger.logQueue = parent.logQueue
  childLogger.options = parent.options

  childLogger.write = function write(level, args, _extra) {
    _extra = getPropertiesToLog(_extra)
    _extra = Object.assign(Object.create(null), this.extra, _extra)

    return parent.write(level, args, _extra)
  }

  childLogger.setEnabled = Logger.prototype.setEnabled
  childLogger.child = Logger.prototype.child

  return childLogger
}

Logger.prototype.level = function level(lvl) {
  this.options._level = this.coerce(lvl)
}

Logger.prototype.setEnabled = function setEnabled(enabled) {
  if (typeof enabled === 'boolean') {
    this.options.enabled = enabled
  }
}

Logger.prototype._read = function _read() {
  if (this.buffer.length !== 0) {
    this.reading = this.push(this.buffer)
    this.buffer = ''
  } else {
    this.reading = true
  }
}

/**
 * For performance reasons, we do not support %j because we will have
 * already converted the objects to strings.
 *
 * @param {string} level log entry level
 * @param {Array} args arguments to stringify
 * @param {object} extra data to log
 *
 * @returns {boolean} True if the log was written successfully, false otherwise.
 */
Logger.prototype.write = function write(level, args, extra) {
  if (this._nestedLog) {
    // This log is downstream of another log call and should be ignored
    return false
  }
  this._nestedLog = true
  for (let i = 0, l = args.length; i < l; ++i) {
    if (typeof args[i] === 'function') {
      args[i] = args[i].valueOf()
    } else if (typeof args[i] === 'object') {
      try {
        // possibility of circular references in logging lines
        // use `json-stringify-safe` to prevent failure to serialize
        args[i] = stringify(args[i])
      } catch {
        this.debug('Failed to stringify object for log')
        args[i] = '[UNPARSABLE OBJECT]'
      }
    }
  }

  const entry = new Entry(this, level, util.format.apply(util, args))

  Object.assign(entry, this.extra, getPropertiesToLog(extra))

  let data = ''
  try {
    // `entry` also carries `extra` properties, which can hold arbitrary
    // caller-supplied data -- same circular-reference risk as above.
    data = stringify(entry) + '\n'
  } catch {
    this.debug('Unable to stringify log message')
  }

  if (this.reading) {
    this.reading = this.push(data)
  } else if (this.buffer.length + data.length < MAX_LOG_BUFFER) {
    this.buffer += data
  } else if (process.emitWarning) {
    process.emitWarning(
      'Dropping log message, buffer would overflow.',
      'NewRelicWarning',
      'NRWARN001'
    )
  }
  this._nestedLog = false
  return true
}

function Entry(logger, level, msg) {
  this.v = 0
  this.level = level
  this.name = logger.name
  this.hostname = logger.hostname
  this.pid = process.pid
  this.time = new Date().toISOString()
  this.msg = msg
}

function getPropertiesToLog(extra) {
  const obj = Object.assign(Object.create(null), extra)
  // Error properties (message, stack) are not enumerable, so getting them directly
  if (extra instanceof Error) {
    decorateFromErrorInstance(obj, extra)
  } else if (extra?.error != null) {
    obj.error = {}
    decorateFromErrorInstance(obj.error, extra.error)
  }
  return obj
}

function decorateFromErrorInstance(toDecorate, errorInstance) {
  const names = Object.getOwnPropertyNames(errorInstance)
  for (const name of names) {
    toDecorate[name] = errorInstance[name]
  }
}
