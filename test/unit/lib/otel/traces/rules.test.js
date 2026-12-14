/*
 * Copyright 2024 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// Based upon https://github.com/open-telemetry/opentelemetry-js/blob/8fc76896595aac912bf9e15d4f19c167317844c8/packages/opentelemetry-sdk-trace-base/test/common/Span.test.ts#L851

const test = require('node:test')
const assert = require('node:assert')

const { ROOT_CONTEXT, SpanKind } = require('@opentelemetry/api')
const { RulesEngine } = require('#agentlib/otel/traces/rules.js')
const { SamplingDecision } = require('#agentlib/otel/constants.js')
const NrTracerProvider = require('#agentlib/otel/traces/nr-tracer-provider.js')
const provider = new NrTracerProvider({
  // Always sample, and never invoke a processor automatically -- these
  // tests exercise the `processor` under test directly via `onStart`/`onEnd`.
  sampler: { shouldSample: () => { return { decision: SamplingDecision.RECORD_AND_SAMPLED } } },
  processor: { onStart() {}, onEnd() {} }
})
const tracer = provider.getTracer('default')

test('engine returns correct matching rule', () => {
  const engine = new RulesEngine()
  const span = tracer.startSpan('test-span', { kind: SpanKind.SERVER }, ROOT_CONTEXT)
  span.setAttribute('http.request.method', 'GET')
  span.end()

  const rule = engine.test(span)
  assert.notEqual(rule, undefined)
  assert.equal(rule.name, 'OtelHttpServer1_23')
})

test('consumer does not match fallback rule', () => {
  const engine = new RulesEngine()
  const span = tracer.startSpan('test-span', { kind: SpanKind.CONSUMER }, ROOT_CONTEXT)
  span.setAttribute('messaging.operation', 'create')
  span.setAttribute('messaging.system', 'rabbitmq')
  span.setAttribute('messaging.destination.name', 'test-queue')
  span.end()

  const rule = engine.test(span)
  assert.notEqual(rule, undefined)
  assert.equal(rule.name, 'OtelMessagingConsumer1_24')
})

test('consumer matches fallback rule', () => {
  const engine = new RulesEngine()
  const span = tracer.startSpan('test-span', { kind: SpanKind.CONSUMER }, ROOT_CONTEXT)
  span.end()

  const rule = engine.test(span)
  assert.notEqual(rule, undefined)
  assert.equal(rule.name, 'FallbackConsumer')
})

test('fallback server rule is met', () => {
  const engine = new RulesEngine()
  const span = tracer.startSpan('test-span', { kind: SpanKind.SERVER }, ROOT_CONTEXT)
  span.setAttribute('foo.bar', 'baz')
  span.end()

  const rule = engine.test(span)
  assert.notEqual(rule, undefined)
  assert.equal(rule.name, 'FallbackServer')
})

test('fallback client rule is met', () => {
  const engine = new RulesEngine()
  const span = tracer.startSpan('test-span', { kind: SpanKind.CLIENT }, ROOT_CONTEXT)
  span.setAttribute('foo.bar', 'baz')
  span.end()

  const rule = engine.test(span)
  assert.notEqual(rule, undefined)
  assert.equal(rule.name, 'FallbackClient')
})

test('fallback producer rule is met', () => {
  const engine = new RulesEngine()
  const span = tracer.startSpan('test-span', { kind: SpanKind.PRODUCER }, ROOT_CONTEXT)
  span.setAttribute('foo.bar', 'baz')
  span.end()

  const rule = engine.test(span)
  assert.notEqual(rule, undefined)
  assert.equal(rule.name, 'FallbackProducer')
})

test('fallback internal rule is met', () => {
  const engine = new RulesEngine()
  const span = tracer.startSpan('test-span', { kind: SpanKind.INTERNAL }, ROOT_CONTEXT)
  span.setAttribute('foo.bar', 'baz')
  span.end()

  const rule = engine.test(span)
  assert.notEqual(rule, undefined)
  assert.equal(rule.name, 'Fallback')
})

test('gen ai client span matches OtelGenAiClient rule', () => {
  const engine = new RulesEngine()
  const span = tracer.startSpan('chat gpt-5.6-luna', { kind: SpanKind.CLIENT }, ROOT_CONTEXT)
  span.setAttribute('gen_ai.operation.name', 'chat')
  span.setAttribute('gen_ai.request.model', 'gpt-5.6-luna')
  span.setAttribute('server.address', 'api.openai.com')
  span.end()

  const rule = engine.test(span)
  assert.notEqual(rule, undefined)
  assert.equal(rule.name, 'OtelGenAiClient')
  assert.equal(rule.type, 'passthrough')
})

test('gen ai client span with http attributes matches OtelGenAiClient before the http client rules', () => {
  const engine = new RulesEngine()
  const span = tracer.startSpan('chat gpt-5.6-luna', { kind: SpanKind.CLIENT }, ROOT_CONTEXT)
  span.setAttribute('gen_ai.operation.name', 'chat')
  span.setAttribute('http.request.method', 'POST')
  span.setAttribute('server.address', 'api.openai.com')
  span.setAttribute('url.full', 'https://api.openai.com/v1/chat/completions')
  span.end()

  const rule = engine.test(span)
  assert.notEqual(rule, undefined)
  assert.equal(rule.name, 'OtelGenAiClient')
})

test('gen ai internal span matches fallback internal rule', () => {
  const engine = new RulesEngine()
  const span = tracer.startSpan('execute_tool get_weather', { kind: SpanKind.INTERNAL }, ROOT_CONTEXT)
  span.setAttribute('gen_ai.operation.name', 'execute_tool')
  span.end()

  const rule = engine.test(span)
  assert.notEqual(rule, undefined)
  assert.equal(rule.name, 'Fallback')
})

test('scope_name rule is met', () => {
  const engine = new RulesEngine()
  const span = tracer.startSpan('test-span', { kind: SpanKind.CLIENT }, ROOT_CONTEXT)
  span.setAttribute('db.system.name', 'postgresql')
  span.instrumentationScope = { name: 'prisma' }
  span.end()

  const rule = engine.test(span)
  assert.notEqual(rule, undefined)
  assert.equal(rule.name, 'OtelDbClientPrisma1_40')
})

test('scope_version matching rule is met', () => {
  const rule = {
    name: 'test-rule',
    type: 'db',
    matcher: {
      required_span_kinds: ['client'],
      required_attribute_keys: ['db.system'],
      scope_version: '^1.0.0'
    },
    attributes: [{
      key: 'db.system',
      target: 'segment',
      name: 'product'
    }]
  }
  const engine = new RulesEngine({ rules: [rule] })
  const span = tracer.startSpan('test-span', { kind: SpanKind.CLIENT }, ROOT_CONTEXT)
  span.setAttribute('db.system', 'test-db')
  span.instrumentationScope = { version: '1.2.3' }
  span.end()

  const foundRule = engine.test(span)
  assert.notEqual(foundRule, undefined)
  assert.equal(foundRule.name, rule.name)
})

test('scope_version does not satisfy', () => {
  const rule = {
    name: 'test-rule',
    type: 'db',
    matcher: {
      required_span_kinds: ['client'],
      required_attribute_keys: ['db.system'],
      scope_version: '^1.0.0'
    },
    attributes: [{
      key: 'db.system',
      target: 'segment',
      name: 'product'
    }]
  }
  const engine = new RulesEngine({ rules: [rule] })
  const span = tracer.startSpan('test-span', { kind: SpanKind.CLIENT }, ROOT_CONTEXT)
  span.setAttribute('db.system', 'test-db')
  span.instrumentationScope = { version: '2.0.0' }
  span.end()

  const foundRule = engine.test(span)
  assert.equal(foundRule, undefined)
})
