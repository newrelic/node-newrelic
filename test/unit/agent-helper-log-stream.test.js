/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const { Writable } = require('node:stream')
const { setImmediate: tick } = require('node:timers/promises')

const helper = require('#testlib/agent_helper.js')
const { DEFAULT_LOG_FILE, resolveTestLogFile } = require('#testlib/test-logging.js')

function collector() {
  const lines = []
  const stream = new Writable({
    write(chunk, _, callback) {
      lines.push(...chunk.toString().split('\n').filter(Boolean).map((line) => JSON.parse(line)))
      callback()
    }
  })
  return { lines, stream }
}

test('pipes agent logs to the provided stream', async (t) => {
  const logger = require('#agentlib/logger.js')
  const { lines, stream } = collector()
  const agent = helper.loadMockedAgent({ logging: { level: 'trace' } }, true, { logStream: stream })
  t.after(() => {
    if (helper.getAgent()) {
      helper.unloadAgent(agent)
    }
  })

  logger.info('captured message')
  await tick()
  assert.ok(lines.some((line) => line.msg === 'captured message'))

  helper.unloadAgent(agent)
  const count = lines.length
  logger.info('after unload')
  await tick()
  assert.equal(lines.length, count, 'should not receive logs after unload')
})

test('does not write a log file by default', {
  skip: resolveTestLogFile() !== undefined && 'log file writing was requested via NR_TEST_LOG_FILE'
}, (t) => {
  const before = fs.existsSync(DEFAULT_LOG_FILE)
  const agent = helper.instrumentMockedAgent()
  t.after(() => {
    helper.unloadAgent(agent)
  })

  assert.equal(process.env.NEW_RELIC_LOG_ENABLED, 'false')
  assert.equal(agent.config.logging.enabled, false)
  assert.equal(fs.existsSync(DEFAULT_LOG_FILE), before)
})
