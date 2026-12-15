/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// These tests load the agent through its bootstrap process, which will
// default to writing a log file into the current working directory. This is
// not necessary for the tests, so we disable logging.
process.env.NEW_RELIC_LOG_ENABLED = 'false'

const test = require('node:test')
const assert = require('node:assert')

const sinon = require('sinon')

const indexPath = require.resolve('../../index.js')

test('index.js', async (t) => {
  t.beforeEach((ctx) => {
    ctx.nr = {
      sandbox: sinon.createSandbox(),
      env: { ...process.env }
    }
  })

  t.afterEach((ctx) => {
    ctx.nr.sandbox.restore()
    process.env = ctx.nr.env
    delete require.cache[indexPath]
    delete require.cache.__NR_cache
  })

  await t.test('should export the cached api when newrelic was already loaded', (t) => {
    const cachedApi = {
      agent: { recordSupportability: t.nr.sandbox.stub() }
    }
    require.cache.__NR_cache = cachedApi

    const api = require('../../index.js')

    assert.equal(api, cachedApi, 'should export the cached api')
    assert.equal(cachedApi.agent.recordSupportability.callCount, 1)
    assert.equal(cachedApi.agent.recordSupportability.args[0][0], 'Agent/DoubleLoad')
  })

  await t.test('should export the bootstrapped api and cache it', () => {
    process.env.NEW_RELIC_ENABLED = 'false'

    const api = require('../../index.js')

    assert.equal(api.constructor.name, 'Stub', 'should export the stub api')
    assert.equal(api.agent, undefined, 'should not have an associated agent')
    assert.equal(require.cache.__NR_cache, api, 'should cache the exported api')
  })
})
