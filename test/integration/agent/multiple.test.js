/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// These tests load the agent through its bootstrap process, which will
// default to writing a log file into the current working directory. This is
// not necessary for the tests, so we disable logging.
process.env.NEW_RELIC_LOG_ENABLED = 'false'

const test = require('node:test')
const assert = require('node:assert')

const metricPrefix = require('../../../lib/metrics/names').SUPPORTABILITY.PREFIX

test('Multiple require("newrelic")', () => {
  process.env.NEW_RELIC_ENABLED = true
  process.env.NEW_RELIC_APP_NAME = 'agent test'

  const path = require.resolve('../../../index.js')
  const first = require(path)

  delete require.cache[path]

  const second = require(path)

  assert.equal(first, second)
  const doubleLoadMetric = second.agent.metrics.getOrCreateMetric(`${metricPrefix}Agent/DoubleLoad`)
  assert.equal(doubleLoadMetric.callCount, 1, 'should have tried to double-load the agent once')
})
