/*
 * Copyright 2024 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// These tests construct configuration objects that will default to
// writing a log file into the current working directory. This is not
// necessary for the tests, so we disable them.
process.env.NEW_RELIC_LOG_ENABLED = 'false'

const test = require('node:test')
const assert = require('node:assert')
const Config = require('#agentlib/config/index.js')
const LlmTool = require('#agentlib/llm-events/langchain/tool.js')

test.beforeEach((ctx) => {
  ctx.nr = {}
  ctx.nr.agent = {
    config: new Config({
      app_name: ['test-app'],
      ai_monitoring: {
        basic_telemetry: {
          enabled: true
        },
        record_content: {
          enabled: true
        }
      }
    }),
    tracer: {
      getTransaction() {
        return ctx.nr.transaction
      }
    }
  }

  ctx.nr.transaction = {
    traceId: 'trace-1',
    trace: {
      custom: {
        get() {
          return {
            'llm.conversation_id': 'test-conversation'
          }
        }
      }
    }
  }

  ctx.nr.segment = {
    id: 'segment-1'
  }

  ctx.nr.runId = 'run-1'
  ctx.nr.metadata = { foo: 'foo' }
  ctx.nr.toolName = 'test-tool'
  ctx.nr.aiAgentName = 'test-agent'
  ctx.nr.description = 'test tool description'
  ctx.nr.input = 'input'
  ctx.nr.output = 'output'
})

test('constructs default instance', async (t) => {
  const event = new LlmTool(t.nr)
  assert.equal(event.input, 'input')
  assert.equal(event.output, 'output')
  assert.equal(event.name, 'test-tool')
  assert.equal(event.agent_name, 'test-agent')
  assert.equal(event.description, 'test tool description')
  assert.equal(event.run_id, 'run-1')
  assert.match(event.id, /[a-z0-9-]{32}/)
  assert.equal(event.span_id, 'segment-1')
  assert.equal(event.trace_id, 'trace-1')
  assert.equal(event['metadata.foo'], 'foo')
  assert.equal(event.ingest_source, 'Node')
  assert.equal(event.vendor, 'langchain')
})

test('respects record_content setting', async (t) => {
  t.nr.agent.config.ai_monitoring.record_content.enabled = false
  const event = new LlmTool(t.nr)
  assert.equal(event.input, undefined)
  assert.equal(event.output, undefined)
})
