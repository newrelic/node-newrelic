/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Writable } = require('node:stream')
const { setImmediate: tick } = require('node:timers/promises')

const helper = require('#testlib/agent_helper.js')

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

test('does not write a log file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-agent-helper-'))
  const filepath = path.join(dir, 'newrelic_agent.log')
  const agent = helper.instrumentMockedAgent({ logging: { enabled: true, filepath } })
  t.after(() => {
    helper.unloadAgent(agent)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  assert.equal(agent.config.logging.filepath, filepath)
  assert.equal(fs.existsSync(filepath), false)
})
