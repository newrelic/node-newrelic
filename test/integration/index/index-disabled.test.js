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
const path = require('node:path')

test('loading the application via index.js with agent disabled', () => {
  process.env.NEW_RELIC_HOME = path.join(__dirname, '/..')
  process.env.NEW_RELIC_ENABLED = 'false'
  const api = require('../../../index.js')

  assert.ok(api, 'should have an API')
  assert.equal(api.agent, undefined, 'should not have an associated agent')
})
