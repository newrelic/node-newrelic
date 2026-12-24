/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const test = require('node:test')
const tls = require('node:tls')

const helper = require('#testlib/agent_helper.js')
const shimmer = require('#agentlib/shimmer.js')
const TlsSubscriber = require('#agentlib/subscribers/core/tls.js')
const subscriberConfigs = require('#agentlib/subscriber-configs.js')
const logger = require('#agentlib/logger.js')
const symbols = require('#agentlib/symbols.js')

test('TlsSubscriber', async (t) => {
  t.afterEach((ctx) => {
    helper.unloadAgent(ctx.nr.agent)
  })

  await t.test('should be registered for the tls module', (t) => {
    t.nr = { agent: helper.loadMockedAgent() }
    assert.deepEqual(subscriberConfigs.tls, [{ path: './core/tls', instrumentations: [] }])
  })

  await t.test('should be disabled by default', (t) => {
    const agent = helper.loadMockedAgent()
    t.nr = { agent }
    assert.equal(new TlsSubscriber({ agent, logger }).enabled, false)
  })

  await t.test('should be enabled by tls_instrumentation.enabled', (t) => {
    const agent = helper.loadMockedAgent({ tls_instrumentation: { enabled: true } })
    t.nr = { agent }
    assert.equal(new TlsSubscriber({ agent, logger }).enabled, true)
  })

  await t.test('should be disabled by instrumentation.tls.enabled', (t) => {
    const agent = helper.loadMockedAgent({ tls_instrumentation: { enabled: true }, instrumentation: { tls: { enabled: false } } })
    t.nr = { agent }
    assert.equal(new TlsSubscriber({ agent, logger }).enabled, false)
  })

  await t.test('should disable without having built an inventory', (t) => {
    const agent = helper.loadMockedAgent()
    t.nr = { agent }
    assert.doesNotThrow(() => new TlsSubscriber({ agent, logger }).disable())
  })

  await t.test('should wrap tls.connect and watch the sockets it returns', (t) => {
    const agent = helper.loadMockedAgent({ tls_instrumentation: { enabled: true } })
    t.nr = { agent }
    const socket = new EventEmitter()
    const fakeTls = { connect: (...args) => Object.assign(socket, { args }) }
    const subscriber = new TlsSubscriber({ agent, logger })
    subscriber.instrument(fakeTls)

    assert.equal(typeof fakeTls.connect[symbols.unwrap], 'function')
    assert.equal(fakeTls.connect(443, 'example.com'), socket)
    assert.deepEqual(socket.args, [443, 'example.com'])
    assert.equal(socket.listenerCount('secureConnect'), 1)
  })

  await t.test('should return the socket even if the inventory throws', (t) => {
    const agent = helper.loadMockedAgent({ tls_instrumentation: { enabled: true } })
    t.nr = { agent }
    const socket = new EventEmitter()
    socket.once = () => { throw new Error('boom') }
    const fakeTls = { connect: () => socket }
    new TlsSubscriber({ agent, logger }).instrument(fakeTls)

    assert.equal(fakeTls.connect(), socket)
  })

  await t.test('should install nothing when tls_instrumentation.enabled is false', (t) => {
    const agent = helper.instrumentMockedAgent()
    t.nr = { agent }

    assert.equal(tls.connect[symbols.unwrap], undefined)
    assert.equal(shimmer._subscribers['nr:tls'], undefined)
  })

  await t.test('should wrap tls.connect when tls_instrumentation.enabled is true and unwrap it on unload', (t) => {
    const agent = helper.instrumentMockedAgent({ tls_instrumentation: { enabled: true } })

    assert.equal(typeof tls.connect[symbols.unwrap], 'function')
    assert.ok(shimmer._subscribers['nr:tls'])

    helper.unloadAgent(agent)
    t.nr = { agent: helper.loadMockedAgent() }
    assert.equal(tls.connect[symbols.unwrap], undefined)
  })
})
