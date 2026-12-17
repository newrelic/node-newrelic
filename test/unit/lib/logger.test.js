/*
 * Copyright 2022 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// This test suite verifies that the bootstrapping logger works as intended.
// The bootstrapping logger is used prior to configuration being fully
// parsed and validated. It accumulates logs until the bootstrap process
// configures it and sets its final destination stream, at which point the
// accumulated data is flushed to that destination.

const test = require('node:test')
const assert = require('node:assert')
const { Writable } = require('node:stream')
const { removeMatchedModules } = require('#testlib/cache-buster.js')

test.beforeEach((ctx) => {
  ctx.nr = {
    logger: require('#agentlib/logger.js'),
    // Must be required after the logger so that we patch the same `fs`
    // instance the logger was loaded with.
    fs: require('#agentlib/util/unwrapped-core.js').fs
  }

  // Make sure we don't pollute our logs.
  ctx.nr.errorLogs = []
  ctx.nr.originalConsoleError = global.console.error
  global.console.error = (...args) => {
    ctx.nr.errorLogs.push(args)
  }

  ctx.nr.destinationStream = new Writable({
    write(chunk, encoding, cb) {
      cb()
    }
  })
  ctx.nr.origCreateWriteStream = ctx.nr.fs.createWriteStream
  ctx.nr.createStreamArgs = []
  ctx.nr.fs.createWriteStream = (path, options) => {
    Array.prototype.push.apply(ctx.nr.createStreamArgs, [path, options])
    return ctx.nr.destinationStream
  }
})

test.afterEach((ctx) => {
  ctx.nr.fs.createWriteStream = ctx.nr.origCreateWriteStream
  removeMatchedModules(/unwrapped-core\.js/)
  removeMatchedModules(/logger\.js/)
  global.console.error = ctx.nr.originalConsoleError
})

test('should export an unconfigured bootstrap logger', (t) => {
  const { logger } = t.nr

  assert.equal(logger.name, 'newrelic_bootstrap')
  assert.equal(logger.options.configured, false)

  logger.info('queued message')
  assert.equal(logger.logQueue.length, 1, 'should queue logs until configured')
  assert.equal(logger.buffer, '', 'should not format queued logs')
})

test('should set the destination to a file (filepath)', (t) => {
  const { logger } = t.nr
  let pipe
  logger.pipe = (p) => { pipe = p }

  logger.setDestination({ filepath: '/foo/bar/baz' })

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
  assert.deepStrictEqual(t.nr.errorLogs[1], [expectedError])
})

test('should set the destination to stderr', (t) => {
  const { logger } = t.nr
  let pipe
  logger.pipe = (p) => { pipe = p }

  logger.setDestination({ filepath: 'stderr' })

  assert.equal(pipe, process.stderr, 'should use process.stderr for output')
  assert.deepStrictEqual(t.nr.createStreamArgs, [], 'should not open a log file')
})

test('should set the destination to stdout', (t) => {
  const { logger } = t.nr
  let pipe
  logger.pipe = (p) => { pipe = p }

  logger.setDestination({ filepath: 'stdout' })

  assert.equal(pipe, process.stdout, 'should use process.stdout for output')
  assert.deepStrictEqual(t.nr.createStreamArgs, [], 'should not open a log file')
})

test('should set the destination to a no-op stream (null)', (t) => {
  const { logger } = t.nr
  let pipe
  logger.pipe = (p) => { pipe = p }

  logger.setDestination({ filepath: 'null' })

  assert.ok(pipe instanceof Writable, 'should pipe to a writable stream')
  assert.notEqual(pipe, process.stdout)
  assert.notEqual(pipe, process.stderr)
  assert.deepStrictEqual(t.nr.createStreamArgs, [], 'should not open a log file')
})

test('should prefer a provided stream over a filepath', (t) => {
  const { logger } = t.nr
  let pipe
  logger.pipe = (p) => { pipe = p }

  const stream = new Writable({ write(_, __, cb) { cb() } })
  logger.setDestination({ stream, filepath: '/foo/bar/baz' })

  assert.equal(pipe, stream, 'should pipe to the provided stream')
  assert.deepStrictEqual(t.nr.createStreamArgs, [], 'should not open a log file')
})

test('should write queued logs to the destination once configured', async (t) => {
  const { logger } = t.nr
  const lines = []
  const stream = new Writable({
    write(chunk, _, cb) {
      lines.push(...chunk.toString().trim().split('\n').map((l) => JSON.parse(l)))
      cb()
    }
  })

  logger.info('before configure')
  logger.debug('below configured level')
  logger.configure({ name: 'newrelic', level: 'info', enabled: true })
  logger.setDestination({ stream })
  logger.info('after destination')

  // The logger only starts flowing to its destination on a later tick.
  await new Promise((resolve) => setImmediate(resolve))

  const messages = lines.map((l) => l.msg).sort()
  assert.deepStrictEqual(messages, ['after destination', 'before configure'])
  assert.equal(lines[0].name, 'newrelic')
})

test('applyAgentConfig', async (t) => {
  await t.test('should configure the logger with the logging config', (t) => {
    const { logger } = t.nr
    let configureOptions
    logger.configure = (opts) => { configureOptions = opts }
    logger.setDestination = () => {}

    logger.applyAgentConfig({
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
  })

  await t.test('should enable audit logging when audit_log is enabled', (t) => {
    const { logger } = t.nr
    let configureOptions
    logger.configure = (opts) => { configureOptions = opts }
    logger.setDestination = () => {}

    logger.applyAgentConfig({
      logging: {
        enabled: true,
        filepath: 'stdout',
        level: 'info'
      },
      audit_log: {
        enabled: true
      }
    })

    assert.equal(configureOptions.auditLogging, true)
  })

  await t.test('should apply audit logging to the logger and its children', (t) => {
    const { logger } = t.nr
    const child = logger.child({ component: 'test' })
    assert.equal(logger.auditEnabled(), false)

    logger.applyAgentConfig({
      logging: {
        enabled: true,
        filepath: 'null',
        level: 'info'
      },
      audit_log: {
        enabled: true
      }
    })

    assert.equal(logger.traceEnabled(), false)
    assert.equal(logger.auditEnabled(), true)
    assert.equal(child.auditEnabled(), true)
  })

  await t.test('should not set a destination when logging is disabled', (t) => {
    const { logger } = t.nr
    let configureOptions
    logger.configure = (opts) => { configureOptions = opts }
    let setDestinationCalled = false
    logger.setDestination = () => { setDestinationCalled = true }
    let pipe
    logger.pipe = (p) => { pipe = p }

    logger.applyAgentConfig({
      logging: {
        enabled: false,
        filepath: '/foo/bar/baz',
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
    assert.equal(setDestinationCalled, false, 'should not set a destination')
    assert.equal(pipe, undefined, 'should not call pipe when logging is disabled')
    assert.deepStrictEqual(t.nr.createStreamArgs, [], 'should not open a log file')
  })

  await t.test('should set the destination from the configured filepath', (t) => {
    const { logger } = t.nr
    logger.configure = () => {}
    let destinationParams
    logger.setDestination = (params) => { destinationParams = params }

    logger.applyAgentConfig({
      logging: {
        enabled: true,
        filepath: '/foo/bar/baz',
        level: 'info'
      }
    })

    assert.deepStrictEqual(destinationParams, { stream: undefined, filepath: '/foo/bar/baz' })
  })

  await t.test('should prefer a provided stream over the configured filepath', (t) => {
    const { logger } = t.nr
    let pipe
    logger.pipe = (p) => { pipe = p }

    const stream = new Writable({ write(_, __, cb) { cb() } })
    logger.applyAgentConfig(
      {
        logging: {
          enabled: true,
          filepath: '/foo/bar/baz',
          level: 'info'
        }
      },
      { stream }
    )

    assert.equal(pipe, stream, 'should pipe to the provided stream')
    assert.deepStrictEqual(t.nr.createStreamArgs, [], 'should not open a log file')
  })

  await t.test('should configure the logger before setting the destination', (t) => {
    const { logger } = t.nr
    const calls = []
    logger.configure = () => { calls.push('configure') }
    logger.setDestination = () => { calls.push('setDestination') }

    logger.applyAgentConfig({
      logging: {
        enabled: true,
        filepath: 'stdout',
        level: 'info'
      }
    })

    assert.deepStrictEqual(calls, ['configure', 'setDestination'])
  })
})

test('destination tracking', async (t) => {
  await t.test('should only write to the most recent destination', async (t) => {
    const { logger } = t.nr
    const received = { first: [], second: [] }
    const collect = (name) => new Writable({
      write(chunk, _, cb) {
        received[name].push(...chunk.toString().trim().split('\n').map((l) => JSON.parse(l).msg))
        cb()
      }
    })
    const first = collect('first')
    const second = collect('second')

    logger.configure({ name: 'newrelic', level: 'info', enabled: true })
    logger.setDestination({ stream: first })
    logger.info('one')
    await new Promise((resolve) => setImmediate(resolve))

    logger.setDestination({ stream: second })
    logger.info('two')
    await new Promise((resolve) => setImmediate(resolve))

    assert.deepStrictEqual(received.first, ['one'])
    assert.deepStrictEqual(received.second, ['two'])
  })

  await t.test('should end a destination it opened when it is replaced', (t) => {
    const { logger } = t.nr

    logger.setDestination({ filepath: '/foo/bar/baz' })
    assert.equal(t.nr.destinationStream.writableEnded, false)

    logger.setDestination({ filepath: 'null' })
    assert.equal(
      t.nr.destinationStream.writableEnded,
      true,
      'should end the file stream it opened'
    )
  })

  await t.test('should end the no-op stream it created when it is replaced', (t) => {
    const { logger } = t.nr
    let nullStream
    logger.pipe = (p) => { nullStream ??= p }

    logger.setDestination({ filepath: 'null' })
    assert.ok(nullStream instanceof Writable, 'should create a no-op stream')
    assert.equal(nullStream.writableEnded, false)

    logger.setDestination({ filepath: 'stdout' })
    assert.equal(nullStream.writableEnded, true, 'should end the no-op stream it created')
  })

  await t.test('should not end a provided stream when it is replaced', (t) => {
    const { logger } = t.nr
    const stream = new Writable({ write(_, __, cb) { cb() } })

    logger.setDestination({ stream })
    logger.setDestination({ filepath: 'null' })

    assert.equal(stream.writableEnded, false, 'should leave the provided stream open')
  })

  for (const name of ['stdout', 'stderr']) {
    await t.test(`should not end ${name} when it is replaced`, (t) => {
      const { logger } = t.nr
      logger.pipe = () => {}
      logger.unpipe = () => {}
      const originalEnd = process[name].end
      let ended = false
      process[name].end = () => { ended = true }
      t.after(() => { process[name].end = originalEnd })

      logger.setDestination({ filepath: name })
      logger.setDestination({ filepath: 'null' })

      assert.equal(ended, false, `should leave ${name} open`)
    })
  }
})
