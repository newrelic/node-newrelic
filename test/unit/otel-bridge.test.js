/*
 * Copyright 2025 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// The purpose of this test is to verify that the agent will refuse to start
// when any required Open Telemetry packages are not available and the bridge
// is supposed to be enabled. The idea being, we can remove the OTEL packages
// and start the agent with the bridge disabled in order to trim the size of
// AWS Lambda Layers.

const test = require('node:test')
const assert = require('node:assert')
const path = require('node:path')

const sinon = require('sinon')

const { Bootstrap } = require('../../bootstrap.js')
const createLoggerMock = require('./mocks/logger')

test('logs warning when missing otel packages', (t) => {
  const sandbox = sinon.createSandbox()
  t.after(() => sandbox.restore())

  const loggerMock = createLoggerMock(sandbox)
  const isOtelBridgeAvailable = sandbox.stub().returns(false)
  const Agent = sandbox.stub()
  const config = {
    agent_enabled: true,
    worker_threads: { enabled: false },
    opentelemetry: { enabled: true }
  }

  const bootstrap = new Bootstrap(0, {
    cache: {},
    logger: loggerMock,
    isOtelBridgeAvailable,
    configLoader: { getOrCreateInstance: () => config },
    Agent
  })
  const api = bootstrap.initialize()

  assert.equal(isOtelBridgeAvailable.callCount, 1)
  assert.equal(
    isOtelBridgeAvailable.args[0][0],
    path.resolve(__dirname, '../../bootstrap.js'),
    'should check for the bridge packages relative to the agent'
  )
  assert.deepEqual(
    loggerMock.warn.args,
    [['OpenTelemetry bridge enabled, but packages are missing. Not starting!']]
  )
  assert.equal(Agent.callCount, 0, 'should not create an agent')
  assert.equal(api.constructor.name, 'Stub', 'should export the stub api')
})
