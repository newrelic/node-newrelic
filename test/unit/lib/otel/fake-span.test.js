/*
 * Copyright 2025 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const helper = require('#testlib/agent_helper.js')
const FakeSpan = require('#agentlib/otel/fake-span.js')
const TraceSegment = require('#agentlib/transaction/trace/segment.js')

test.beforeEach((ctx) => {
  ctx.nr = {}
  ctx.nr.agent = helper.loadMockedAgent()
})

test.afterEach((ctx) => {
  helper.unloadAgent(ctx.nr.agent)
})

test('should create a fake span from segment and transaction', () => {
  const segment = { id: 'id' }
  const tx = { traceId: 'traceId', isSampled: () => true }
  const span = new FakeSpan(segment, tx)
  assert.equal(span.segmentId, 'id')
  assert.equal(span.traceId, 'traceId')
  const spanCtx = span.spanContext()
  assert.deepEqual(spanCtx, {
    spanId: 'id',
    traceId: 'traceId',
    traceFlags: 1
  })
})

test('should derive traceFlags from the transaction sampling decision', () => {
  const segment = { id: 'id' }
  for (const { sampled, expected } of [{ sampled: true, expected: 1 }, { sampled: false, expected: 0 }]) {
    const span = new FakeSpan(segment, { traceId: 'traceId', isSampled: () => sampled })
    assert.equal(span.spanContext().traceFlags, expected, `sampled: ${sampled}`)
  }
})

test('should make the sampling decision when the span context is read', (t) => {
  const { agent } = t.nr
  agent.config.distributed_tracing.sampler.root = 'always_off'
  const Samplers = require('#agentlib/samplers/index.js')
  agent.samplers = new Samplers(agent)
  helper.runInTransaction(agent, (tx) => {
    assert.equal(tx.sampled, null, 'no decision yet')
    const span = new FakeSpan({ id: 'id' }, tx)
    assert.equal(span.spanContext().traceFlags, 0)
    assert.equal(tx.sampled, false, 'decision was made by reading')
  })
})

test('addEvent should not force a sampling decision', (t) => {
  const { agent } = t.nr
  const segment = new TraceSegment({ id: 'id', config: agent.config, name: 'test-segment', parentId: 1, collect: true })
  helper.runInTransaction(agent, (tx) => {
    const span = new FakeSpan(segment, tx)
    span.addEvent('event')
    assert.equal(tx.sampled, null, 'adding an event does not decide')
  })
})

test('should add attributes to the segment', (t) => {
  const { agent } = t.nr
  const segment = new TraceSegment({
    id: 'id',
    config: agent.config,
    name: 'test-segment',
    parentId: 1,
    collect: true
  })
  const tx = { traceId: 'traceId', isSampled: () => true }
  const span = new FakeSpan(segment, tx)

  let instance = span.setAttribute('foo', 'bar')
  assert.deepEqual(segment.attributes.attributes.foo, {
    value: 'bar',
    destinations: 48,
    truncateExempt: false
  })
  assert.equal(instance, span)

  instance = span.setAttributes({ one: 1, two: 2 })
  assert.deepEqual(segment.attributes.attributes.one, {
    value: 1,
    destinations: 48,
    truncateExempt: false
  })
  assert.deepEqual(segment.attributes.attributes.two, {
    value: 2,
    destinations: 48,
    truncateExempt: false
  })
  assert.equal(instance, span)
})

test('addEvent should add a timed event to the segment', (t) => {
  const { agent } = t.nr
  const segment = new TraceSegment({
    id: 'id',
    config: agent.config,
    name: 'test-segment',
    parentId: 1,
    collect: true
  })
  const tx = { traceId: 'traceId', isSampled: () => true }
  const span = new FakeSpan(segment, tx)

  const instance = span.addEvent('foo', { bar: 'baz' })
  assert.equal(instance, span)
  assert.equal(segment.timedEvents.length, 1)

  const [intrinsics, userAttrs, agentAttrs] = segment.timedEvents[0].toJSON()
  assert.equal(intrinsics.name, 'foo')
  assert.equal(intrinsics.type, 'SpanEvent')
  assert.equal(intrinsics['span.id'], 'id')
  assert.equal(intrinsics['trace.id'], 'traceId')
  assert.equal(typeof intrinsics.timestamp, 'number')
  assert.deepEqual(userAttrs, {})
  assert.deepEqual(agentAttrs, { bar: 'baz' })
})

test('addEvent should add a timed event with no attributes given', (t) => {
  const { agent } = t.nr
  const segment = new TraceSegment({
    id: 'id',
    config: agent.config,
    name: 'test-segment',
    parentId: 1,
    collect: true
  })
  const tx = { traceId: 'traceId', isSampled: () => true }
  const span = new FakeSpan(segment, tx)

  span.addEvent('foo')
  assert.equal(segment.timedEvents.length, 1)
  const [, , agentAttrs] = segment.timedEvents[0].toJSON()
  assert.deepEqual(agentAttrs, {})
})

test('addEvent handles (string, number) passed in', (t) => {
  const { agent } = t.nr
  const segment = new TraceSegment({
    id: 'id',
    config: agent.config,
    name: 'test-segment',
    parentId: 1,
    collect: true
  })
  const tx = { traceId: 'traceId', isSampled: () => true }
  const span = new FakeSpan(segment, tx)

  const someTime = 1784564100000
  span.addEvent('my-exception', someTime)
  assert.equal(segment.timedEvents.length, 1)

  const [intrinsics, , agentAttrs] = segment.timedEvents[0].toJSON()
  assert.equal(intrinsics.name, 'my-exception')
  assert.equal(intrinsics.timestamp, someTime, `${someTime} is treated as a timestamp`)
  assert.deepEqual(agentAttrs, {})
})

test('should add links to spans', (t) => {
  const { agent } = t.nr
  const segment = new TraceSegment({
    id: 'id',
    config: agent.config,
    name: 'test-segment',
    parentId: 1,
    collect: true
  })
  const tx = { traceId: 'traceId', isSampled: () => true }
  const span = new FakeSpan(segment, tx)

  let instance = span.addLink({
    attributes: { foo: 'foo' }
  })
  assert.deepEqual(segment.spanLinks, [{
    attributes: { foo: 'foo' }
  }])
  assert.equal(instance, span)

  instance = span.addLinks([
    { attributes: { bar: 'bar' } },
    { attributes: { baz: 'baz' } }
  ])
  assert.deepEqual(segment.spanLinks, [

    { attributes: { foo: 'foo' } },
    { attributes: { bar: 'bar' } },
    { attributes: { baz: 'baz' } }
  ])
  assert.equal(instance, span)
})

test('setStatus should log warning', (t) => {
  const { agent } = t.nr
  const logs = []
  const logger = {
    warn(msg, name) {
      logs.push([msg, name])
    }
  }
  const segment = new TraceSegment({
    id: 'id',
    config: agent.config,
    name: 'test-segment',
    parentId: 1,
    collect: true
  })
  segment.logger = logger
  const tx = { traceId: 'traceId', isSampled: () => true }
  const span = new FakeSpan(segment, tx)

  const instance = span.setStatus({ code: -1 })
  assert.equal(instance, span)
  assert.deepEqual(logs, [[
    'setStatus is not implemented. Not setting status: %s.',
    -1
  ]])
})

test('updateName should log warning', (t) => {
  const { agent } = t.nr
  const logs = []
  const logger = {
    warn(msg, name) {
      logs.push([msg, name])
    }
  }
  const segment = new TraceSegment({
    id: 'id',
    config: agent.config,
    name: 'test-segment',
    parentId: 1,
    collect: true
  })
  segment.logger = logger
  const tx = { traceId: 'traceId', isSampled: () => true }
  const span = new FakeSpan(segment, tx)

  const instance = span.updateName('test')
  assert.equal(instance, span)
  assert.deepEqual(logs, [[
    'updateName is not implemented. Not setting name: %s.',
    'test'
  ]])
})

test('end should log warning', (t) => {
  const { agent } = t.nr
  const logs = []
  const logger = {
    warn(msg, name) {
      logs.push([msg, name])
    }
  }
  const segment = new TraceSegment({
    id: 'id',
    config: agent.config,
    name: 'test-segment',
    parentId: 1,
    collect: true
  })
  segment.logger = logger
  const tx = { traceId: 'traceId', isSampled: () => true }
  const span = new FakeSpan(segment, tx)

  const instance = span.end()
  assert.equal(instance, undefined)
  assert.deepEqual(logs, [[
    'end is not implemented. Not ending span.',
    undefined
  ]])
})

test('recording returns true', (t) => {
  const { agent } = t.nr
  const segment = new TraceSegment({
    id: 'id',
    config: agent.config,
    name: 'test-segment',
    parentId: 1,
    collect: true
  })
  const tx = { traceId: 'traceId', isSampled: () => true }
  const span = new FakeSpan(segment, tx)
  assert.deepEqual(span.isRecording(), true)
})

test('recordException should add a timed event from a string exception', (t) => {
  const { agent } = t.nr
  const segment = new TraceSegment({
    id: 'id',
    config: agent.config,
    name: 'test-segment',
    parentId: 1,
    collect: true
  })
  const tx = { traceId: 'traceId', isSampled: () => true }
  const span = new FakeSpan(segment, tx)

  const instance = span.recordException('a message')
  assert.equal(instance, undefined)
  assert.equal(segment.timedEvents.length, 1)

  const [intrinsics, , agentAttrs] = segment.timedEvents[0].toJSON()
  assert.equal(intrinsics.name, 'exception')
  assert.deepEqual(agentAttrs, { 'exception.message': 'a message' })
})

test('recordException should add a timed event from an Error exception', (t) => {
  const { agent } = t.nr
  const segment = new TraceSegment({
    id: 'id',
    config: agent.config,
    name: 'test-segment',
    parentId: 1,
    collect: true
  })
  const tx = { traceId: 'traceId', isSampled: () => true }
  const span = new FakeSpan(segment, tx)
  const error = new Error('boom')

  span.recordException(error)
  assert.equal(segment.timedEvents.length, 1)

  const [, , agentAttrs] = segment.timedEvents[0].toJSON()
  assert.equal(agentAttrs['exception.type'], 'Error')
  assert.equal(agentAttrs['exception.message'], 'boom')
  assert.equal(typeof agentAttrs['exception.stacktrace'], 'string')
  assert.ok(error.stack.startsWith(agentAttrs['exception.stacktrace']))
})

test('recordException should prefer exception.code over exception.name for the exception type', (t) => {
  const { agent } = t.nr
  const segment = new TraceSegment({
    id: 'id',
    config: agent.config,
    name: 'test-segment',
    parentId: 1,
    collect: true
  })
  const tx = { traceId: 'traceId', isSampled: () => true }
  const span = new FakeSpan(segment, tx)
  const error = new Error('file not found')
  error.code = 'ENOENT'

  span.recordException(error)
  assert.equal(segment.timedEvents.length, 1)

  const [, , agentAttrs] = segment.timedEvents[0].toJSON()
  assert.equal(agentAttrs['exception.type'], 'ENOENT')
  assert.equal(agentAttrs['exception.message'], 'file not found')
})

test('recordException should log a warning when the exception has no usable information', (t) => {
  const { agent } = t.nr
  const logs = []
  const logger = {
    warn(msg, name) {
      logs.push([msg, name])
    }
  }
  const segment = new TraceSegment({
    id: 'id',
    config: agent.config,
    name: 'test-segment',
    parentId: 1,
    collect: true
  })
  segment.logger = logger
  const tx = { traceId: 'traceId', isSampled: () => true }
  const span = new FakeSpan(segment, tx)

  span.recordException({})
  assert.equal(segment.timedEvents.length, 0)
  assert.deepEqual(logs, [[
    'Failed to record exception: %s.',
    {}
  ]])
})
