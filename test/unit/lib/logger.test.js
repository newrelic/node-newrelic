/*
 * Copyright 2022 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// This test suite verifies that the bootstrapping logger works as intended.
// The bootstrapping logger is used prior to configuration being fully
// parsed and validated. It accumulates logs until configuration is ready,
// and then reconfigures itself to the production logger and flushes the
// accumulated data to the configured final destination stream.

const test = require('node:test')
const assert = require('node:assert')
const { Writable } = require('node:stream')
const { removeMatchedModules } = require('#testlib/cache-buster.js')

test.beforeEach((ctx) => {
  const configLoadListeners = process.listeners('nr-config-load-complete')
  // The module cache is cleared after each test, so the logger loaded below
  // uses a new copy of `fs`.
  const { fs } = require('#agentlib/util/unwrapped-core.js')
  ctx.nr = {
    fs,
    configLoadListeners,
    logger: require('#agentlib/logger.js')
  }

  // Make sure we don't pollute our logs.
  ctx.nr.errorLogs = []
  ctx.nr.originalConsoleError = global.console.error
  global.console.error = (...args) => {
    ctx.nr.errorLogs.push(args)
  }

  ctx.nr.written = []
  ctx.nr.destinationStream = new Writable({
    write(chunk, encoding, cb) {
      ctx.nr.written.push(chunk.toString())
      cb()
    }
  })
  ctx.nr.origCreateWriteStream = fs.createWriteStream
  ctx.nr.createStreamArgs = []
  fs.createWriteStream = (path, options) => {
    Array.prototype.push.apply(ctx.nr.createStreamArgs, [path, options])
    return ctx.nr.destinationStream
  }
})

test.afterEach((ctx) => {
  const { fs } = ctx.nr
  fs.createWriteStream = ctx.nr.origCreateWriteStream
  removeMatchedModules(/unwrapped-core\.js/)
  removeMatchedModules(/logger\.js/)
  global.console.error = ctx.nr.originalConsoleError
  // Each test loads a new logger instance. Remove its listener so that it does
  // not react to configuration loads in later tests.
  process.removeAllListeners('nr-config-load-complete')
  for (const listener of ctx.nr.configLoadListeners) {
    process.on('nr-config-load-complete', listener)
  }
})

test('should configure the logger (logging enabled + filepath)', (t) => {
  const { logger } = t.nr
  logger.useConfiguredDestination()

  let configureOptions
  logger.configure = (opts) => { configureOptions = opts }
  let pipe
  logger.pipe = (p) => { pipe = p }

  process.emit('nr-config-load-complete', {
    logging: {
      enabled: true,
      filepath: '/foo/bar/baz',
      level: 'debug'
    },
    audit_log: {
      enabled: false
    }
  })
  assert.deepStrictEqual(
    configureOptions,
    {
      auditLogging: false,
      enabled: true,
      level: 'debug',
      name: 'newrelic'
    },
    'invokes .configure with the correct options'
  )

  assert.deepStrictEqual(
    t.nr.createStreamArgs,
    ['/foo/bar/baz', { flags: 'a+', mode: 0o600 }],
    'should create a new write stream to specific file'
  )

  assert.equal(
    pipe,
    t.nr.destinationStream,
    'should assign a new stream for the destination'
  )

  const expectedError = new Error('stuff blew up')
  t.nr.destinationStream.emit('error', expectedError)

  assert.deepStrictEqual(
    t.nr.errorLogs[0],
    [
      'New Relic failed to open log file',
      '/foo/bar/baz'
    ],
    'should log error to console when it occurs'
  )
})

test('should configure the logger (logging enabled + stderr)', (t) => {
  const { logger } = t.nr
  logger.useConfiguredDestination()
  let pipe
  logger.pipe = (p) => { pipe = p }

  process.emit('nr-config-load-complete', {
    logging: {
      enabled: true,
      filepath: 'stderr',
      level: 'debug'
    }
  })

  assert.equal(pipe, process.stderr, 'should use process.stderr for output')
})

test('should configure the logger (logging enabled + stdout)', (t) => {
  const { logger } = t.nr
  logger.useConfiguredDestination()
  let pipe
  logger.pipe = (p) => { pipe = p }

  process.emit('nr-config-load-complete', {
    logging: {
      enabled: true,
      filepath: 'stdout',
      level: 'debug'
    }
  })

  assert.ok(pipe, process.stdout, 'should use process.stdout for output')
})

test('should configure the logger (logging disabled)', (t) => {
  const { logger } = t.nr
  logger.useConfiguredDestination()
  let configureOptions
  logger.configure = (opts) => { configureOptions = opts }
  let pipe
  logger.pipe = (p) => { pipe = p }

  process.emit('nr-config-load-complete', {
    logging: {
      enabled: false,
      filepath: 'stdout',
      level: 'debug'
    }
  })

  assert.deepStrictEqual(
    configureOptions,
    {
      auditLogging: false,
      enabled: false,
      level: 'debug',
      name: 'newrelic'
    },
    'invokes .configure with the correct options'
  )

  assert.equal(pipe, undefined, 'should not call pipe when logging is disabled')
})

test('should not configure the logger when no config load completes', (t) => {
  const { logger } = t.nr
  let configureOptions
  logger.configure = (opts) => { configureOptions = opts }
  assert.equal(configureOptions, undefined, 'should not call logger.configure')
})

test('should only pipe once across multiple config loads', (t) => {
  const { logger } = t.nr
  logger.useConfiguredDestination()
  let pipeCount = 0
  logger.pipe = () => { pipeCount += 1 }

  const config = {
    logging: {
      enabled: true,
      filepath: 'stdout',
      level: 'debug'
    }
  }

  // The logger reconfigures on each `nr-config-load-complete`, but it must only
  // pipe to a destination once; re-piping the shared logger stream on every load
  // would stack `data`/`end` listeners on it.
  process.emit('nr-config-load-complete', config)
  process.emit('nr-config-load-complete', config)
  process.emit('nr-config-load-complete', config)

  assert.equal(pipeCount, 1, 'should invoke pipe exactly once')
})

test('should discard logs when the configured destination is not requested', (t) => {
  const { logger } = t.nr
  let pipe
  logger.pipe = (p) => { pipe = p }

  process.emit('nr-config-load-complete', {
    logging: {
      enabled: true,
      filepath: '/foo/bar/baz',
      level: 'debug'
    }
  })

  assert.deepStrictEqual(t.nr.createStreamArgs, [], 'should not create a write stream')
  assert.equal(pipe, undefined, 'should not pipe to a new destination')
})

test('should replace the no-op destination with the configured one', (t) => {
  const { logger } = t.nr
  logger.useConfiguredDestination()
  const unpiped = []
  const originalUnpipe = logger.unpipe
  logger.unpipe = function (stream) {
    unpiped.push(stream)
    return originalUnpipe.call(this, stream)
  }

  process.emit('nr-config-load-complete', {
    logging: {
      enabled: true,
      filepath: '/foo/bar/baz',
      level: 'debug'
    }
  })

  assert.equal(unpiped.length, 1, 'should unpipe the no-op destination')
  assert.notEqual(unpiped[0], t.nr.destinationStream)
})

test('should only open the log file once across multiple config loads', (t) => {
  const { logger } = t.nr
  logger.useConfiguredDestination()

  const config = {
    logging: {
      enabled: true,
      filepath: '/foo/bar/baz',
      level: 'debug'
    }
  }
  process.emit('nr-config-load-complete', config)
  process.emit('nr-config-load-complete', config)
  process.emit('nr-config-load-complete', config)

  assert.deepStrictEqual(
    t.nr.createStreamArgs,
    ['/foo/bar/baz', { flags: 'a+', mode: 0o600 }],
    'should create the write stream once'
  )
})

test('should flush queued logs to the configured destination', async (t) => {
  const { logger } = t.nr
  logger.useConfiguredDestination()
  logger.info('queued before configuration')
  assert.deepStrictEqual(t.nr.written, [], 'should not write before configuration')

  process.emit('nr-config-load-complete', {
    logging: {
      enabled: true,
      filepath: '/foo/bar/baz',
      level: 'info'
    }
  })
  await new Promise((resolve) => setImmediate(resolve))

  const entries = t.nr.written.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  assert.equal(entries.length, 1)
  assert.equal(entries[0].msg, 'queued before configuration')
})
