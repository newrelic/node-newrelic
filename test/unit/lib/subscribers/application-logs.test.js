/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const assert = require('node:assert')
const test = require('node:test')
const helper = require('#testlib/agent_helper.js')
const loggerMock = require('../../mocks/logger')
const ApplicationLogsSubscriber = require('#agentlib/subscribers/application-logs.js')

function createSubscriber(agent) {
  agent.config.instrumentation.pino = { enabled: true }
  return new ApplicationLogsSubscriber({
    agent,
    logger: loggerMock(),
    packageName: 'pino',
    channelName: 'test-channel'
  })
}

test('is enabled when application logging is enabled', (t) => {
  const agent = helper.loadMockedAgent()
  t.after(() => helper.unloadAgent(agent))
  assert.equal(createSubscriber(agent).enabled, true)
})

test('is disabled and does not forward in serverless mode', (t) => {
  const agent = helper.loadMockedAgent({
    serverless_mode: { enabled: true },
    application_logging: { enabled: true, forwarding: { enabled: true } }
  })
  t.after(() => helper.unloadAgent(agent))
  const subscriber = createSubscriber(agent)

  assert.equal(subscriber.enabled, false)
  assert.equal(subscriber.isLogForwardingEnabled(), false)
  assert.equal(subscriber.isLocalDecoratingEnabled(), false)
  assert.equal(subscriber.isMetricsEnabled(), false)
})
