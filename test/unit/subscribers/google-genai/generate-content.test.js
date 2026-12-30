/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const GenerateContent = require('#agentlib/subscribers/google-genai/generate-content.js')

test('should keep the request timestamp when Gemini echoes an input part', () => {
  const agent = {
    config: { shouldRecordAiContent: () => true },
    tracer: { getTransaction: () => null }
  }
  const subscriber = new GenerateContent({ agent, logger: { child: () => { return {} } } })
  const ctx = { segment: { id: 'span', timer: { start: 123 } }, transaction: { traceId: 'trace' } }
  const request = { contents: ['Repeat this', 'echo'] }
  const response = { text: 'echo' }
  const messages = subscriber.getMessages({ request, response })
  const events = messages.map((message, index) => subscriber.createCompletionMessage({
    ctx, request, response, message, index, completionId: 'summary'
  }))

  assert.equal(events.length, 3)
  for (const input of events.slice(0, 2)) {
    assert.equal(input.role, 'user')
    assert.equal(input.is_response, undefined)
    assert.equal(input.timestamp, ctx.segment.timer.start)
  }
  assert.equal(events[2].role, 'assistant')
  assert.equal(events[2].is_response, true)
  assert.equal(events[2].timestamp, undefined)
})
