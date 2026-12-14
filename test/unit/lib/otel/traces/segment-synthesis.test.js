/*
 * Copyright 2024 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const { SpanKind, TraceFlags } = require('@opentelemetry/api')

const helper = require('#testlib/agent_helper.js')
const hashes = require('#agentlib/util/hashes.js')
const SegmentSynthesizer = require('#agentlib/otel/traces/segment-synthesis.js')
const { SamplingDecision } = require('#agentlib/otel/constants.js')
const NrTracerProvider = require('#agentlib/otel/traces/nr-tracer-provider.js')
const createMockLogger = require('../../../mocks/logger')
const {
  createConsumerSpan,
  createDbSpan,
  createDbClientSpan,
  createGenAiClientSpan,
  createSpan,
  createHttpClientSpan,
  createHttpServerSpan,
  createMongoDbSpan,
  createRedisDbSpan,
  createRpcServerSpan,
  createMemcachedDbSpan,
  createProducerSpan,
} = require('../fixtures')
const {
  ATTR_MESSAGING_DESTINATION,
  ATTR_MESSAGING_SYSTEM,
} = require('#agentlib/otel/traces/constants.js')

test.beforeEach((ctx) => {
  const loggerMock = createMockLogger()
  const agent = helper.loadMockedAgent()
  const synthesizer = new SegmentSynthesizer(agent, { logger: loggerMock })
  const provider = new NrTracerProvider({
    // Always sample, and never invoke a processor automatically -- these
    // tests exercise the `processor` under test directly via `onStart`/`onEnd`.
    sampler: { shouldSample: () => { return { decision: SamplingDecision.RECORD_AND_SAMPLED } } },
    processor: { onStart() {}, onEnd() {} }
  })

  const tracer = provider.getTracer('default')
  ctx.nr = {
    agent,
    loggerMock,
    synthesizer,
    tracer
  }
})

test.afterEach((ctx) => {
  helper.unloadAgent(ctx.nr.agent)
})

test('should create http external segment from otel http client span', (t, end) => {
  const { agent, synthesizer, tracer } = t.nr

  helper.runInTransaction(agent, (tx) => {
    const span = createHttpClientSpan({ tracer })
    const { segment, transaction } = synthesizer.synthesize(span)
    assert.equal(tx.id, transaction.id)
    assert.equal(segment.id, span.spanContext().spanId)
    assert.equal(segment.name, 'External/www.newrelic.com/search')
    assert.equal(segment.parentId, tx.trace.root.id)
    assert.equal(synthesizer.logger.debug.callCount, 0)
    tx.end()
    end()
  })
})

test('should create http external segment with url as /unknown when it cannot parse url', (t, end) => {
  const { agent, synthesizer, tracer } = t.nr
  helper.runInTransaction(agent, (tx) => {
    const span = createHttpClientSpan({ tracer })
    span.attributes['url.full'] = 'bogus'
    const { segment, transaction } = synthesizer.synthesize(span)
    assert.equal(tx.id, transaction.id)
    assert.equal(segment.id, span.spanContext().spanId)
    assert.equal(segment.name, 'External/www.newrelic.com/unknown')
    assert.equal(segment.parentId, tx.trace.root.id)
    assert.equal(synthesizer.logger.debug.callCount, 1)
    const [call] = synthesizer.logger.debug.args
    assert.deepEqual(call, ['Could not parse URL %s: %s', 'bogus', 'Invalid URL'])
    tx.end()
    end()
  })
})

test('should create http external segment with url as /unknown when url.full does not exist', (t, end) => {
  const { agent, synthesizer, tracer } = t.nr
  helper.runInTransaction(agent, (tx) => {
    const span = createHttpClientSpan({ tracer })
    delete span.attributes['url.full']
    const { segment, transaction } = synthesizer.synthesize(span)
    assert.equal(tx.id, transaction.id)
    assert.equal(segment.id, span.spanContext().spanId)
    assert.equal(segment.name, 'External/www.newrelic.com/unknown')
    assert.equal(segment.parentId, tx.trace.root.id)
    assert.equal(synthesizer.logger.debug.callCount, 0)
    tx.end()
    end()
  })
})

test('should create db segment', (t, end) => {
  const { agent, synthesizer, tracer } = t.nr
  helper.runInTransaction(agent, (tx) => {
    const span = createDbClientSpan({ tracer })
    const { segment, transaction } = synthesizer.synthesize(span)
    assert.equal(tx.id, transaction.id)
    assert.equal(segment.id, span.spanContext().spanId)
    assert.equal(segment.name, 'Datastore/statement/custom-db/test-table/select')
    assert.equal(segment.parentId, tx.trace.root.id)
    tx.end()
    end()
  })
})

test('should create db segment and get collection from db.mongodb.collection', (t, end) => {
  const { agent, synthesizer, tracer } = t.nr
  helper.runInTransaction(agent, (tx) => {
    const span = createMongoDbSpan({ tracer })
    const { segment, transaction } = synthesizer.synthesize(span)
    assert.equal(tx.id, transaction.id)
    assert.equal(segment.id, span.spanContext().spanId)
    assert.equal(segment.name, 'Datastore/statement/mongodb/test-collection/insert')
    assert.equal(segment.parentId, tx.trace.root.id)
    tx.end()
    end()
  })
})

test('should create db segment and get operation from db.statement when system is redis', (t, end) => {
  const { agent, synthesizer, tracer } = t.nr
  helper.runInTransaction(agent, (tx) => {
    const span = createRedisDbSpan({ tracer })
    const { segment, transaction } = synthesizer.synthesize(span)
    assert.equal(tx.id, transaction.id)
    assert.equal(segment.id, span.spanContext().spanId)
    assert.equal(segment.name, 'Datastore/operation/redis/hset')
    assert.equal(segment.parentId, tx.trace.root.id)
    tx.end()
    end()
  })
})

test('should create db segment and get operation from db.operation when system is memcached', (t, end) => {
  const { agent, synthesizer, tracer } = t.nr
  helper.runInTransaction(agent, (tx) => {
    const span = createMemcachedDbSpan({ tracer })
    const { segment, transaction } = synthesizer.synthesize(span)
    assert.equal(tx.id, transaction.id)
    assert.equal(segment.id, span.spanContext().spanId)
    assert.equal(segment.name, 'Datastore/operation/memcached/set')
    assert.equal(segment.parentId, tx.trace.root.id)
    tx.end()
    end()
  })
})

test('should log table and operation as unknown when the db.system.name, db.sql.table and db.operation to not exist as span attributes', (t, end) => {
  const { agent, synthesizer, tracer } = t.nr
  helper.runInTransaction(agent, (tx) => {
    const span = createDbSpan({ tracer })
    const { segment, transaction } = synthesizer.synthesize(span)
    assert.equal(tx.id, transaction.id)
    assert.equal(segment.id, span.spanContext().spanId)
    assert.equal(segment.name, 'Datastore/statement/custom-db/unknown/unknown')
    assert.equal(segment.parentId, tx.trace.root.id)
    tx.end()
    end()
  })
})

test('should create rpc segment', (t) => {
  const { synthesizer, tracer } = t.nr
  const spanContext = {
    spanId: hashes.makeId(),
    traceId: hashes.makeId(),
    traceFlags: TraceFlags.SAMPLED
  }
  const span = createRpcServerSpan({ tracer, spanContext })
  const { segment, transaction } = synthesizer.synthesize(span)
  assert.equal(segment.name, 'test-span')
  assert.equal(segment.id, span.spanContext().spanId)
  assert.equal(segment.parentId, transaction.trace.root.id)
  assert.ok(transaction)
  assert.equal(transaction.traceId, span.spanContext().traceId)
  assert.equal(transaction.baseSegment.name, segment.name)
  transaction.end()
})

test('should create http server segment', (t) => {
  const { synthesizer, tracer } = t.nr
  const spanContext = {
    spanId: hashes.makeId(),
    traceId: hashes.makeId(),
    traceFlags: TraceFlags.SAMPLED
  }
  const span = createHttpServerSpan({ tracer, spanContext })
  const { segment, transaction } = synthesizer.synthesize(span)
  assert.equal(segment.name, 'test-span')
  assert.equal(segment.id, span.spanContext().spanId)
  assert.equal(segment.parentId, transaction.trace.root.id)
  assert.ok(transaction)
  assert.equal(transaction.traceId, span.spanContext().traceId)
  assert.equal(transaction.baseSegment.name, segment.name)
  transaction.end()
})

test('should not create tx if one already exists when a server span is created', (t, end) => {
  const { agent, synthesizer, tracer } = t.nr
  helper.runInTransaction(agent, (tx) => {
    tx.name = 'test-tx'
    const span = createHttpServerSpan({ tracer })
    const { segment, transaction, rule } = synthesizer.synthesize(span)
    assert.deepEqual(tx, transaction)
    assert.equal(segment.name, 'test-span')
    assert.equal(segment.id, span.spanContext().spanId)
    assert.equal(segment.parentId, tx.trace.root.id)
    // The rule is cached and shared across every span that matches it for
    // the life of the agent (see RulesEngine). Synthesizing a nested server
    // span (one with an already-active transaction) must not mutate it.
    assert.equal(rule.txTransformation.type, 'web')

    end()
  })
})

test('rule.txTransformation is not corrupted by a nested server span for later root spans', (t) => {
  const { agent, synthesizer, tracer } = t.nr
  let outerTx

  helper.runInTransaction(agent, (tx) => {
    outerTx = tx
    tx.name = 'test-tx'
    // A server span created while a transaction is already active is folded
    // into an internal segment on the existing transaction.
    const nestedSpan = createHttpServerSpan({ tracer })
    const nestedResult = synthesizer.synthesize(nestedSpan)
    assert.equal(nestedResult.transaction, tx)
    tx.end()
  })

  // `helper.runInTransaction` runs its callback synchronously, so there is no
  // active transaction here -- this is a genuinely root server span matching
  // the exact same rule as the nested span above. It must still get a fully
  // populated `txTransformation`, proving the rule object cached inside the
  // (reused) `synthesizer`'s `RulesEngine` was not mutated by the nested span.
  const rootSpan = createHttpServerSpan({ tracer })
  const rootResult = synthesizer.synthesize(rootSpan)
  assert.notEqual(rootResult.transaction, outerTx)
  assert.equal(rootResult.rule.txTransformation.type, 'web')
  assert.equal(rootResult.rule.txTransformation.name.verb, 'http.method')

  rootResult.transaction.end()
})

test('rule.txTransformation is not corrupted by a nested consumer span for later root spans', (t) => {
  const { agent, synthesizer, tracer } = t.nr
  let outerTx

  helper.runInTransaction(agent, (tx) => {
    outerTx = tx
    tx.name = 'test-tx'
    // A consumer span created while a transaction is already active is
    // folded into an internal segment on the existing transaction.
    const nestedSpan = createConsumerSpan({ tracer })
    const nestedResult = synthesizer.synthesize(nestedSpan)
    assert.equal(nestedResult.transaction, tx)
    tx.end()
  })

  // `helper.runInTransaction` runs its callback synchronously, so there is no
  // active transaction here -- this is a genuinely root consumer span
  // matching the exact same rule as the nested span above. It must still get
  // a fully populated `txTransformation`, proving the rule object cached
  // inside the (reused) `synthesizer`'s `RulesEngine` was not mutated by the
  // nested span.
  const rootSpan = createConsumerSpan({ tracer })
  const rootResult = synthesizer.synthesize(rootSpan)
  assert.notEqual(rootResult.transaction, outerTx)
  assert.equal(rootResult.rule.txTransformation.type, 'message')
  assert.ok(rootResult.rule.txTransformation.name.templateValue.includes('messaging.operation'))

  rootResult.transaction.end()
})

test('should create producer segment', (t, end) => {
  const { agent, synthesizer, tracer } = t.nr
  helper.runInTransaction(agent, (tx) => {
    const span = createProducerSpan({ tracer })
    const { segment, transaction } = synthesizer.synthesize(span)
    assert.equal(tx.id, transaction.id)
    assert.equal(segment.id, span.spanContext().spanId)
    assert.equal(segment.name, 'MessageBroker/messaging-lib/send/Produce/Named/test-topic')
    assert.equal(segment.parentId, tx.trace.root.id)
    tx.end()
    end()
  })
})

test('should create internal custom segment', (t, end) => {
  const { agent, synthesizer, tracer } = t.nr
  helper.runInTransaction(agent, (tx) => {
    const span = createSpan({
      name: 'doer-of-stuff',
      kind: SpanKind.INTERNAL,
      tracer
    })
    const { segment, transaction } = synthesizer.synthesize(span)
    assert.equal(tx.id, transaction.id)
    assert.equal(segment.id, span.spanContext().spanId)
    assert.equal(segment.name, 'doer-of-stuff')
    assert.equal(segment.parentId, tx.trace.root.id)
    tx.end()
    end()
  })
})

test('should create segment named from the span for a gen ai client span', (t, end) => {
  const { agent, synthesizer, tracer } = t.nr
  helper.runInTransaction(agent, (tx) => {
    const span = createGenAiClientSpan({ tracer })
    const { segment, transaction, rule } = synthesizer.synthesize(span)
    assert.equal(rule.name, 'OtelGenAiClient')
    assert.equal(tx.id, transaction.id)
    assert.equal(segment.id, span.spanContext().spanId)
    assert.equal(segment.name, 'chat gpt-5.6-luna')
    assert.equal(segment.parentId, tx.trace.root.id)
    assert.equal(rule.type, 'passthrough')
    assert.equal(segment.spanKind, 'client', 'should keep the OTel span kind')
    segment.touch()
    tx.end()

    assert.ok(tx.metrics.getMetric('chat gpt-5.6-luna'), 'should record a generic metric named from the span')
    const externalMetrics = Object.keys(tx.metrics.unscoped).filter((name) => name.startsWith('External/'))
    assert.deepEqual(externalMetrics, [], 'should not record external metrics')
    end()
  })
})

test('should create consumer segment from otel span', (t) => {
  const { synthesizer, tracer } = t.nr
  const spanContext = {
    spanId: hashes.makeId(),
    traceId: hashes.makeId(),
    traceFlags: TraceFlags.SAMPLED
  }
  const span = createConsumerSpan({ tracer, spanContext })
  const { segment, transaction } = synthesizer.synthesize(span)
  transaction.end()
  assert.equal(segment.name, 'test-span')
  assert.equal(segment.id, span.spanContext().spanId)
  assert.equal(transaction.traceId, span.spanContext().traceId)
  assert.equal(segment.parentId, transaction.trace.root.id)
  assert.equal(transaction.baseSegment, segment)
})

test('should not create tx if one already exists when a consumer span is created', (t, end) => {
  const { agent, synthesizer, tracer } = t.nr
  helper.runInTransaction(agent, (tx) => {
    tx.name = 'test-tx'
    const span = createSpan({ tracer, kind: SpanKind.CONSUMER })
    span.name = 'test-span'
    span.setAttribute('messaging.operation', 'receive')
    span.setAttribute(ATTR_MESSAGING_SYSTEM, 'msgqueuer')
    span.setAttribute(ATTR_MESSAGING_DESTINATION, 'dest1')

    const { segment, transaction } = synthesizer.synthesize(span)
    assert.deepEqual(tx, transaction)
    assert.equal(segment.name, 'test-span')
    assert.equal(segment.id, span.spanContext().spanId)
    assert.equal(segment.parentId, tx.trace.root.id)
    end()
  })
})

test('should log warning span does not match a rule', (t, end) => {
  const { agent, synthesizer, loggerMock, tracer } = t.nr

  helper.runInTransaction(agent, (tx) => {
    const span = createSpan({ name: 'test-span', kind: 'bogus', tracer })
    const data = synthesizer.synthesize(span)
    assert.ok(!data)
    assert.deepEqual(loggerMock.debug.args[0], [
      'Cannot match a rule to span name: %s, kind %s',
      'test-span',
      'bogus'
    ])
    tx.end()
    end()
  })
})
