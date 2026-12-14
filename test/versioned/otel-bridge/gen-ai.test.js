/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')

const helper = require('../../lib/agent_helper')
const { removeModules } = require('../../lib/cache-buster')
const { findSegment } = require('../../lib/metrics_helper')
const createOpenAIMockServer = require('../openai/mock-server')

const MODEL = 'gpt-5.6-luna'
const SPAN_NAME = `chat ${MODEL}`

test.beforeEach(async (ctx) => {
  const agent = helper.instrumentMockedAgent({
    instrumentation: {
      // Disable New Relic's own openai instrumentation so the only GenAI
      // telemetry comes from the OTel instrumentation via the bridge.
      openai: { enabled: false }
    },
    opentelemetry: {
      enabled: true,
      traces: { enabled: true }
    }
  })
  agent.config.entity_guid = 'guid-123456'
  agent.config.license_key = 'license-123456'

  const { registerInstrumentations } = require('@opentelemetry/instrumentation')
  const { OpenAIInstrumentation } = require('@opentelemetry/instrumentation-openai')
  const instrumentation = new OpenAIInstrumentation()
  registerInstrumentations({ instrumentations: [instrumentation] })

  const { host, port, server } = await createOpenAIMockServer()
  const { OpenAI } = require('openai')
  const client = new OpenAI({
    apiKey: 'fake-versioned-test-key',
    baseURL: `http://${host}:${port}`
  })

  ctx.nr = { agent, client, host, instrumentation, port, server }
})

test.afterEach((ctx) => {
  ctx.nr.instrumentation.disable()
  helper.unloadAgent(ctx.nr.agent)
  ctx.nr.server.close()
  removeModules(['openai'])
})

test('should keep the OTel span name for a gen ai client span', async (t) => {
  const { agent, client, host, port } = t.nr

  await helper.runInTransaction(agent, async (tx) => {
    const result = await client.chat.completions.create({
      model: MODEL,
      messages: [{ role: 'user', content: 'You are a mathematician.' }]
    })
    assert.equal(result.choices[0].message.content, '1 plus 2 is 3.')
    tx.end()

    const genAiSegment = findSegment(tx.trace, tx.trace.root, SPAN_NAME)
    assert.ok(genAiSegment, `should create a segment named ${SPAN_NAME}`)
    assert.equal(
      findSegment(tx.trace, tx.trace.root, 'External/unknown'),
      undefined,
      'should not synthesize the gen ai span as an external'
    )

    const externalName = `External/${host}:${port}/chat/completions`
    const externalSegment = findSegment(tx.trace, genAiSegment, externalName)
    assert.ok(externalSegment, 'should nest the http external segment under the gen ai segment')

    const spanEvent = agent.spanEventAggregator.getEvents().find(
      (s) => s.intrinsics.name === SPAN_NAME
    )
    assert.ok(spanEvent, 'should create a span event for the gen ai span')
    assert.equal(spanEvent.intrinsics.category, 'generic')
    assert.equal(spanEvent.attributes['gen_ai.operation.name'], 'chat')
    assert.equal(spanEvent.attributes['gen_ai.request.model'], MODEL)
    assert.equal(spanEvent.attributes['gen_ai.system'], 'openai')
    assert.equal(spanEvent.attributes['gen_ai.response.model'], 'gpt-3.5-turbo-0613')
    assert.equal(spanEvent.attributes['gen_ai.usage.input_tokens'], 53)
    assert.equal(spanEvent.attributes['gen_ai.usage.output_tokens'], 11)
  })
})

test('should record the model call as an external only once', async (t) => {
  const { agent, client, host, port } = t.nr

  await helper.runInTransaction(agent, async (tx) => {
    await client.chat.completions.create({
      model: MODEL,
      messages: [{ role: 'user', content: 'You are a mathematician.' }]
    })
    tx.end()

    const { unscoped } = tx.metrics
    assert.equal(unscoped['External/all'].callCount, 1, 'should record one external call')
    assert.equal(unscoped[`External/${host}:${port}/all`].callCount, 1)
    assert.equal(unscoped['External/unknown/all'], undefined, 'should not record a synthesized external')
    assert.ok(unscoped[SPAN_NAME], 'should record a generic metric named from the span')
  })
})
