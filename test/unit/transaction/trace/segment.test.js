/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint dot-notation: off */
'use strict'
const assert = require('node:assert')
const test = require('node:test')
const sinon = require('sinon')
const helper = require('#testlib/agent_helper.js')
const { match } = require('#test/assert')
const { DESTINATIONS } = require('#agentlib/config/attribute-filter.js')
const TraceSegment = require('#agentlib/transaction/trace/segment.js')
const Transaction = require('#agentlib/transaction/index.js')
const hashes = require('#agentlib/util/hashes.js')
const urltils = require('#agentlib/util/urltils.js')

function beforeEach(ctx) {
  ctx.nr = {}
  ctx.nr.agent = helper.loadMockedAgent()
  ctx.nr.agent.config.logging.diagnostics = true
}

function afterEach(ctx) {
  helper.unloadAgent(ctx.nr.agent)
}

test('TraceSegment', async (t) => {
  t.beforeEach(beforeEach)
  t.afterEach(afterEach)

  await t.test('has a name', (t) => {
    const { agent } = t.nr
    const success = new TraceSegment({
      config: agent.config,
      name: 'UnitTest',
      collect: true,
    })
    assert.equal(success.name, 'UnitTest')
  })

  await t.test('has a timer', (t) => {
    const { agent } = t.nr
    const segment = new TraceSegment({
      config: agent.config,
      name: 'UnitTest',
      collect: true,
    })
    assert.ok(segment.timer)
  })

  await t.test('does not start its timer on creation', (t) => {
    const { agent } = t.nr
    const segment = new TraceSegment({
      config: agent.config,
      name: 'UnitTest',
      collect: true,
    })
    assert.equal(segment.timer.isRunning(), false)
  })

  await t.test('does not crash when calculating exclusive time', (t) => {
    const { agent } = t.nr
    const trans = new Transaction(agent)
    const segment = new TraceSegment({
      config: agent.config,
      name: 'UnitTest',
      collect: true,
      parentId: trans.trace.root.id
    })
    trans.trace.segments.add(segment)
    segment.start()
    segment.touch()
    const duration = segment.getExclusiveDurationInMillis(trans.trace)
    assert.ok(duration > 0)
  })

  await t.test(
    'does not recompute the trace when the segment was never added to the trace tree',
    (t) => {
      const { agent } = t.nr
      const trans = new Transaction(agent)
      const collected = new TraceSegment({
        config: agent.config,
        name: 'Collected',
        collect: true,
        parentId: trans.trace.root.id
      })
      trans.trace.segments.add(collected)
      collected.timer.setDurationInMillis(5, trans.trace.root.timer.start)

      // Beyond `max_trace_segments`, `tracer.createSegment` creates the
      // segment with `collect: false` and never adds it to `trace.segments`.
      const uncollected = new TraceSegment({
        config: agent.config,
        name: 'Uncollected',
        collect: false,
        parentId: trans.trace.root.id
      })

      const computeSpy = sinon.spy(trans.trace, '_computeTotalTime')

      assert.equal(uncollected.getExclusiveDurationInMillis(trans.trace), null)
      assert.equal(computeSpy.callCount, 0)

      assert.equal(typeof collected.getExclusiveDurationInMillis(trans.trace), 'number')
      assert.equal(computeSpy.callCount, 1)

      // Calling again on the uncollected segment still returns null and still
      // never triggers another walk of the trace.
      assert.equal(uncollected.getExclusiveDurationInMillis(trans.trace), null)
      assert.equal(computeSpy.callCount, 1)
    }
  )

  await t.test(
    'computes exclusive duration for the root segment even when its own `_collect` is falsy',
    (t) => {
      const { agent } = t.nr
      const trans = new Transaction(agent)
      const { root } = trans.trace
      // `transaction.collect` is unset by default, so the root's `_collect`
      // is falsy even though the root is always part of the trace tree.
      assert.ok(!root._collect)

      root.timer.setDurationInMillis(10, root.timer.start)
      const child = trans.trace.add('Custom/Child')
      child.setDurationInMillis(5, root.timer.start)

      const computeSpy = sinon.spy(trans.trace, '_computeTotalTime')

      assert.equal(root.getExclusiveDurationInMillis(trans.trace), 5)
      assert.equal(computeSpy.callCount, 1)
    }
  )

  await t.test('memoizes the trace-wide computation across sibling segments', (t) => {
    const { agent } = t.nr
    const trans = new Transaction(agent)
    const child1 = trans.trace.add('Custom/Child1')
    child1.setDurationInMillis(5, Date.now())
    const child2 = trans.trace.add('Custom/Child2')
    child2.setDurationInMillis(7, Date.now())

    const computeSpy = sinon.spy(trans.trace, '_computeTotalTime')

    child1.getExclusiveDurationInMillis(trans.trace)
    child2.getExclusiveDurationInMillis(trans.trace)
    trans.trace.root.getExclusiveDurationInMillis(trans.trace)

    assert.equal(computeSpy.callCount, 1)
  })

  await t.test('allows the timer to be updated without ending it', (t) => {
    const { agent } = t.nr
    const segment = new TraceSegment({
      config: agent.config,
      name: 'UnitTest',
      collect: true,
    })
    segment.start()
    segment.touch()
    assert.equal(segment.timer.isRunning(), true)
    assert.ok(segment.getDurationInMillis() > 0)
  })

  await t.test('uses id passed in instead of unique id', (t) => {
    const { agent } = t.nr
    const id = hashes.makeId()
    const segment = new TraceSegment({
      id,
      config: agent.config,
      name: 'UnitTest',
      collect: true,
    })
    assert.equal(segment.id, id)
  })

  await t.test('should return the segment id when dt and spans are enabled', (t) => {
    const { agent } = t.nr
    const segment = new TraceSegment({
      config: agent.config,
      name: 'Test',
      collect: true,
    })
    agent.config.distributed_tracing.enabled = true
    agent.config.span_events.enabled = true
    assert.equal(segment.getSpanId(), segment.id)
  })

  await t.test('should return null when dt is disabled', (t) => {
    const { agent } = t.nr
    agent.config.distributed_tracing.enabled = false
    agent.config.span_events.enabled = true
    const segment = new TraceSegment({
      config: agent.config,
      name: 'Test',
      collect: true,
    })
    assert.equal(segment.getSpanId(), null)
  })

  await t.test('should return null when spans are disabled', (t) => {
    const { agent } = t.nr
    agent.config.distributed_tracing.enabled = true
    agent.config.span_events.enabled = false
    const segment = new TraceSegment({
      config: agent.config,
      name: 'Test',
      collect: true,
    })
    assert.ok(segment.getSpanId() === null)
  })

  await t.test('updates root segment timer when end() is called', (t, end) => {
    const { agent } = t.nr
    const trans = new Transaction(agent)
    const trace = trans.trace
    const segment = new TraceSegment({
      config: agent.config,
      name: 'Test',
      collect: true,
    })

    segment.setDurationInMillis(10, 0)

    setTimeout(() => {
      assert.equal(trace.root.timer.hrDuration, null)
      segment.end()
      assert.ok(trace.root.timer.getDurationInMillis() > segment.timer.getDurationInMillis() - 1) // alow for slop
      end()
    }, 10)
  })

  await t.test('toJSON should not modify attributes', (t) => {
    const { agent } = t.nr
    const transaction = new Transaction(agent)
    const segment = new TraceSegment({
      config: agent.config,
      name: 'TestSegment',
      collect: true,
    })
    transaction.trace.toJSON()
    assert.deepEqual(segment.getAttributes(), {})
  })

  await t.test('when ended stops its timer', (t) => {
    const { agent } = t.nr
    const segment = new TraceSegment({
      config: agent.config,
      name: 'UnitTest',
      collect: true,
    })
    segment.end()
    assert.equal(segment.timer.isRunning(), false)
  })

  await t.test('should produce JSON that conforms to the collector spec', (t) => {
    const { agent } = t.nr
    const transaction = new Transaction(agent)
    const trace = transaction.trace
    const segment = trace.add('DB/select/getSome')

    trace.setDurationInMillis(17, 0)
    segment.setDurationInMillis(14, 3)

    trace.end()

    // get serialized segment from trace
    const serializedSegment = trace.toJSON()[4][0]
    assert.deepEqual(serializedSegment, [
      3,
      17,
      'DB/select/getSome',
      { nr_exclusive_duration_millis: 14 },
      []
    ])
  })

  await t.test('#finalize should add nr_exclusive_duration_millis attribute', (t) => {
    const { agent } = t.nr
    const transaction = new Transaction(agent)
    const root = transaction.trace.root
    const segment = new TraceSegment({
      config: agent.config,
      name: 'TestSegment',
      collect: true,
      parentId: root.id
    })

    transaction.trace.segments.add(segment)
    segment._setExclusiveDurationInMillis(1)

    assert.deepEqual(segment.getAttributes(), {})

    segment.finalize(transaction.trace)

    assert.equal(segment.getAttributes()['nr_exclusive_duration_millis'], 1)
  })

  await t.test('should truncate when timer still running', (t) => {
    const { agent } = t.nr
    const segmentName = 'TestSegment'

    const transaction = new Transaction(agent)
    const root = transaction.trace.root
    const segment = new TraceSegment({
      config: agent.config,
      name: segmentName,
      collect: true,
      parentId: root.id
    })

    transaction.trace.segments.add(segment)

    // Force truncation
    sinon.stub(segment.timer, 'softEnd').returns(true)
    sinon.stub(segment.timer, 'endsAfter').returns(true)

    // Make root duration calculation predictable. The root timer must have a
    // fixed duration; otherwise it keeps reporting live wall-clock elapsed time,
    // which makes `_computeTotalTime`'s `rootDuration > root duration` check
    // (and thus this assertion) flaky on slower machines.
    root.timer.start = 1000
    root.overwriteDurationInMillis(1)
    segment.timer.start = 1001
    segment.overwriteDurationInMillis(3)

    segment.finalize(transaction.trace)

    assert.equal(segment.name, `Truncated/${segmentName}`)
    assert.equal(root.getDurationInMillis(), 4)
  })
})

test('with children created from URLs', async (t) => {
  t.beforeEach((ctx) => {
    beforeEach(ctx)
    ctx.nr.agent.config.attributes.enabled = true
    ctx.nr.agent.config.attributes.include.push('request.parameters.*')
    ctx.nr.agent.config.emit('attributes.include')

    const transaction = new Transaction(ctx.nr.agent)
    const trace = transaction.trace
    const url = new URL('http://localhost/test?test1=value1&test2&test3=50&test4=')
    const data = urltils.scrubAndParseParameters(url)
    transaction.url = data.path

    const webChild = trace.add(url)
    transaction.baseSegment = webChild
    transaction.addRequestParameters(data.parameters)
    transaction.finalizeNameFromWeb(200)

    trace.setDurationInMillis(1, 0)
    webChild.setDurationInMillis(1, 0)

    trace.end()
    ctx.nr.webChild = webChild
    ctx.nr.trace = trace
  })

  t.afterEach(afterEach)

  await t.test('should return the URL minus any query parameters', (t) => {
    const { webChild } = t.nr
    assert.equal(webChild.name, 'WebTransaction/NormalizedUri/*')
  })

  await t.test('should have attributes on the child segment', (t) => {
    const { webChild } = t.nr
    assert.ok(webChild.getAttributes())
  })

  await t.test('should have the parameters that were passed in the query string', (t) => {
    const { webChild } = t.nr
    const attributes = webChild.getAttributes()
    assert.equal(attributes['request.parameters.test1'], 'value1')
    assert.equal(attributes['request.parameters.test3'], '50')
  })

  await t.test('should set bare parameters to true (as in present)', (t) => {
    const { webChild } = t.nr
    assert.equal(webChild.getAttributes()['request.parameters.test2'], true)
  })

  await t.test('should set parameters with empty values to ""', (t) => {
    const { webChild } = t.nr
    assert.equal(webChild.getAttributes()['request.parameters.test4'], '')
  })

  await t.test('should serialize the segment with the parameters', (t) => {
    const { trace } = t.nr
    // get serialized segment from trace
    const serializedSegment = trace.toJSON()[4][0]
    assert.deepEqual(serializedSegment, [
      0,
      1,
      'WebTransaction/NormalizedUri/*',
      {
        nr_exclusive_duration_millis: 1,
        'request.parameters.test1': 'value1',
        'request.parameters.test2': true,
        'request.parameters.test3': '50',
        'request.parameters.test4': ''
      },
      []
    ])
  })
})

test('with parameters parsed out by framework', async (t) => {
  t.beforeEach((ctx) => {
    beforeEach(ctx)
    ctx.nr.agent.config.attributes.enabled = true

    const transaction = new Transaction(ctx.nr.agent)
    const trace = transaction.trace
    trace.mer = 6

    const url = '/test'
    const params = {}

    // Express uses positional parameters sometimes
    params[0] = 'first'
    params[1] = 'another'
    params.test3 = '50'

    const webChild = trace.add(url)
    transaction.trace.attributes.addAttributes(DESTINATIONS.TRANS_SCOPE, params)
    transaction.baseSegment = webChild
    transaction.url = url
    transaction.finalizeNameFromWeb(200)

    trace.setDurationInMillis(1, 0)
    webChild.setDurationInMillis(1, 0)

    trace.end()
    ctx.nr.webChild = webChild
    ctx.nr.trace = trace
  })
  t.afterEach(afterEach)

  await t.test('should return the URL minus any query parameters', (t) => {
    const { webChild } = t.nr
    assert.equal(webChild.name, 'WebTransaction/NormalizedUri/*')
  })

  await t.test('should have attributes on the trace', (t) => {
    const { trace } = t.nr
    assert.ok(trace.attributes.get(DESTINATIONS.TRANS_TRACE))
  })

  await t.test('should have the positional parameters from the params array', (t) => {
    const { trace } = t.nr
    const attributes = trace.attributes.get(DESTINATIONS.TRANS_TRACE)
    assert.equal(attributes[0], 'first')
    assert.equal(attributes[1], 'another')
  })

  await t.test('should have the named parameter from the params array', (t) => {
    const { trace } = t.nr
    assert.equal(trace.attributes.get(DESTINATIONS.TRANS_TRACE)['test3'], '50')
  })

  await t.test('should serialize the segment with the parameters', (t) => {
    const { trace } = t.nr
    const expected = [
      0,
      1,
      'WebTransaction/NormalizedUri/*',
      {
        nr_exclusive_duration_millis: 1,
        0: 'first',
        1: 'another',
        test3: '50'
      },
      []
    ]
    // get serialized segment from trace
    const serializedSegment = trace.toJSON()[4][0]
    assert.deepEqual(serializedSegment, expected)
  })
})

test('with attributes.enabled set to false', async (t) => {
  t.beforeEach((ctx) => {
    beforeEach(ctx)
    ctx.nr.agent.config.attributes.enabled = false

    const transaction = new Transaction(ctx.nr.agent)
    const trace = transaction.trace
    const url = '/test?test1=value1&test2&test3=50&test4='

    const webChild = trace.add(url)
    webChild.addAttribute('test', 'non-null value')
    transaction.baseSegment = webChild
    transaction.url = url
    transaction.finalizeNameFromWeb(200)

    trace.setDurationInMillis(1, 0)
    webChild.setDurationInMillis(1, 0)
    ctx.nr.webChild = webChild
    ctx.nr.trace = trace
  })
  t.afterEach(afterEach)

  await t.test('should return the URL minus any query parameters', (t) => {
    const { webChild } = t.nr
    assert.equal(webChild.name, 'WebTransaction/NormalizedUri/*')
  })

  await t.test('should have no attributes on the child segment', (t) => {
    const { webChild } = t.nr
    assert.deepEqual(webChild.getAttributes(), {})
  })

  await t.test('should serialize the segment without the parameters', (t) => {
    const { trace } = t.nr
    const expected = [0, 1, 'WebTransaction/NormalizedUri/*', {}, []]
    // get serialized segment from trace
    const serializedSegment = trace.toJSON()[4][0]
    assert.deepEqual(serializedSegment, expected)
  })
})

test('with attributes.enabled set', async (t) => {
  t.beforeEach((ctx) => {
    beforeEach(ctx)
    ctx.nr.agent.config.attributes.enabled = true
    ctx.nr.agent.config.attributes.include = ['request.parameters.*']
    ctx.nr.agent.config.attributes.exclude = [
      'request.parameters.test1',
      'request.parameters.test4'
    ]
    ctx.nr.agent.config.emit('attributes.exclude')

    const transaction = new Transaction(ctx.nr.agent)
    const trace = transaction.trace
    const url = '/test?test1=value1&test2&test3=50&test4='
    const parsedUrl = new URL('http://localhost' + url)

    const webChild = trace.add(url)
    transaction.baseSegment = webChild
    const data = urltils.scrubAndParseParameters(parsedUrl)
    transaction.addRequestParameters(data.parameters)
    transaction.url = data.path
    transaction.finalizeNameFromWeb(200)
    webChild.markAsWeb(transaction)

    trace.setDurationInMillis(1, 0)
    webChild.setDurationInMillis(1, 0)
    ctx.nr.attributes = webChild.getAttributes()
    ctx.nr.webChild = webChild

    trace.end()
    ctx.nr.trace = trace
  })
  t.afterEach(afterEach)

  await t.test('should return the URL minus any query parameters', (t) => {
    const { webChild } = t.nr
    assert.equal(webChild.name, 'WebTransaction/NormalizedUri/*')
  })

  await t.test('should have attributes on the child segment', (t) => {
    const { attributes } = t.nr
    assert.ok(attributes)
  })

  await t.test('should filter the parameters that were passed in the query string', (t) => {
    const { attributes } = t.nr
    assert.equal(attributes['test1'], undefined)
    assert.equal(attributes['request.parameters.test1'], undefined)

    assert.equal(attributes['test3'], undefined)
    assert.equal(attributes['request.parameters.test3'], '50')

    assert.equal(attributes['test4'], undefined)
    assert.equal(attributes['request.parameters.test4'], undefined)
  })

  await t.test('should set bare parameters to true (as in present)', (t) => {
    const { attributes } = t.nr
    assert.equal(attributes['test2'], undefined)
    assert.equal(attributes['request.parameters.test2'], true)
  })

  await t.test('should serialize the segment with the parameters', (t) => {
    const { trace } = t.nr
    // get the specific segment from serialized trace
    const serializedSegment = trace.toJSON()[4][0]
    assert.deepEqual(serializedSegment, [
      0,
      1,
      'WebTransaction/NormalizedUri/*',
      {
        nr_exclusive_duration_millis: 1,
        'request.parameters.test2': true,
        'request.parameters.test3': '50'
      },
      []
    ])
  })
})

test('when serialized', async (t) => {
  t.beforeEach((ctx) => {
    const agent = helper.loadMockedAgent()
    const transaction = new Transaction(agent)
    const segment = transaction.trace.add('UnitTest')

    ctx.nr = {
      agent,
      segment,
      transaction,
    }

    ctx.nr.agent.config.logging.diagnostics = true
  })

  t.afterEach((ctx) => {
    helper.unloadAgent(ctx.nr.agent)
  })

  await t.test('should create a plain JS array', (t) => {
    const { segment, transaction } = t.nr
    segment.end()
    const js = transaction.trace.toJSON()[4][0]

    assert.ok(Array.isArray(js))
    assert.equal(typeof js[0], 'number')
    assert.equal(typeof js[1], 'number')

    assert.equal(js[2], 'UnitTest')

    assert.equal(typeof js[3], 'object')

    assert.ok(Array.isArray(js[4]))
    assert.equal(js[4].length, 0)
  })
})

test('getSpanContext', async (t) => {
  t.beforeEach((ctx) => {
    const agent = helper.loadMockedAgent({
      distributed_tracing: {
        enabled: true
      }
    })
    const transaction = new Transaction(agent)
    const segment = new TraceSegment({
      config: agent.config,
      name: 'UnitTest',
      collect: true,
    })
    ctx.nr = {
      agent,
      segment,
      transaction
    }
  })

  t.afterEach((ctx) => {
    helper.unloadAgent(ctx.nr.agent)
  })

  await t.test('should not initialize with a span context', (t) => {
    const { segment } = t.nr
    assert.ok(!segment._spanContext)
  })

  await t.test('should create a new context when empty', (t) => {
    const { segment } = t.nr
    const spanContext = segment.getSpanContext()
    assert.ok(spanContext)
  })

  await t.test('should not create a new context when empty and DT disabled', (t) => {
    const { agent } = t.nr
    agent.config.distributed_tracing.enabled = false
    const segment = new TraceSegment({
      config: agent.config,
      name: 'UnitTest',
      collect: true,
    })
    const spanContext = segment.getSpanContext()
    assert.ok(!spanContext)
  })

  await t.test('should not create a new context when empty and Spans disabled', (t) => {
    const { agent } = t.nr
    agent.config.span_events.enabled = false
    const segment = new TraceSegment({
      config: agent.config,
      name: 'UnitTest',
      collect: true,
    })
    const spanContext = segment.getSpanContext()
    assert.ok(!spanContext)
  })

  await t.test('should return existing span context', (t) => {
    const { segment } = t.nr
    const originalContext = segment.getSpanContext()
    const secondContext = segment.getSpanContext()
    assert.equal(originalContext, secondContext)
  })
})

test('addSpanLink', async (t) => {
  t.beforeEach((ctx) => {
    const agent = helper.loadMockedAgent({
      distributed_tracing: {
        enabled: true
      }
    })
    ctx.nr = {
      logs: {
        trace: []
      }
    }
    const logger = {
      trace(...args) {
        ctx.nr.logs.trace.push(args)
      }
    }
    const transaction = new Transaction(agent)
    const segment = new TraceSegment({
      config: agent.config,
      name: 'UnitTest',
      collect: true,
    }, { logger })

    ctx.nr.agent = agent
    ctx.nr.segment = segment
    ctx.nr.transaction = transaction
  })

  t.afterEach((ctx) => {
    helper.unloadAgent(ctx.nr.agent)
  })

  await test('adds link to the internal array', (t) => {
    const { segment } = t.nr
    assert.equal(segment.spanLinks.length, 0)
    const added = segment.addSpanLink({ fake: 'link' })
    assert.equal(added, true)
    assert.equal(segment.spanLinks.length, 1)
    assert.deepStrictEqual(segment.spanLinks[0], { fake: 'link' })
  })

  await test('logs message if array is full', (t) => {
    const { segment } = t.nr
    assert.equal(segment.spanLinks.length, 0)
    for (let i = 0; i < 100; i += 1) {
      segment.addSpanLink({ fake: 'link' })
    }
    assert.equal(segment.spanLinks.length, 100)

    const added = segment.addSpanLink({ to: 'drop' })
    assert.equal(added, false)
    assert.equal(segment.spanLinks.length, 100)
    for (const link of segment.spanLinks) {
      assert.deepStrictEqual(link, { fake: 'link' })
    }
    match(t.nr.logs.trace, [
      [
        { spanLink: { to: 'drop' } },
        'Span links limit reached. Not adding new link.'
      ]
    ])
  })
})

test('addTimedEvent', async (t) => {
  t.beforeEach((ctx) => {
    const agent = helper.loadMockedAgent({
      distributed_tracing: {
        enabled: true
      }
    })
    ctx.nr = {
      logs: {
        trace: []
      }
    }
    const logger = {
      trace(...args) {
        ctx.nr.logs.trace.push(args)
      }
    }
    const transaction = new Transaction(agent)
    const segment = new TraceSegment({
      config: agent.config,
      name: 'UnitTest',
      collect: true,
    }, { logger })

    ctx.nr.agent = agent
    ctx.nr.segment = segment
    ctx.nr.transaction = transaction
  })

  t.afterEach((ctx) => {
    helper.unloadAgent(ctx.nr.agent)
  })

  await test('adds event to the internal array', (t) => {
    const { segment } = t.nr
    assert.equal(segment.timedEvents.length, 0)
    const added = segment.addTimedEvent({ fake: 'event' })
    assert.equal(added, true)
    assert.equal(segment.timedEvents.length, 1)
    assert.deepStrictEqual(segment.timedEvents[0], { fake: 'event' })
  })

  await test('logs message if array is full', (t) => {
    const { segment } = t.nr
    assert.equal(segment.timedEvents.length, 0)
    for (let i = 0; i < 100; i += 1) {
      segment.addTimedEvent({ fake: 'event' })
    }
    assert.equal(segment.timedEvents.length, 100)

    const added = segment.addTimedEvent({ to: 'drop' })
    assert.equal(added, false)
    assert.equal(segment.timedEvents.length, 100)
    for (const event of segment.timedEvents) {
      assert.deepStrictEqual(event, { fake: 'event' })
    }
    match(t.nr.logs.trace, [
      [
        { timedEvent: { to: 'drop' } },
        'Timed event limit reached. Not adding new event.'
      ]
    ])
  })
})

test('TraceSegment#captureExternalAttributes query parameters', async (t) => {
  t.afterEach(afterEach)

  const externalAttrs = {
    protocol: 'http:',
    hostname: 'localhost',
    host: 'localhost:8080',
    port: '8080',
    path: '/foo',
    method: 'GET',
    queryParams: { a: 'b', c: 'd' }
  }

  /**
   * Creates an agent and an external segment, then captures the external attributes.
   *
   * @param {object} ctx The test context.
   * @param {object} [config] Agent configuration overrides.
   * @returns {TraceSegment} The segment with the external attributes captured.
   */
  function captureExternal(ctx, config) {
    ctx.nr = { agent: helper.loadMockedAgent(config) }
    const segment = new TraceSegment({
      config: ctx.nr.agent.config,
      name: 'External/localhost:8080/foo',
      collect: true
    })
    segment.captureExternalAttributes(externalAttrs)
    return segment
  }

  await t.test('should not capture request.parameters.* by default', (t) => {
    const segment = captureExternal(t)

    for (const dest of ['SPAN_EVENT', 'TRANS_SEGMENT', 'TRANS_TRACE']) {
      const attrs = segment.attributes.get(DESTINATIONS[dest])
      assert.equal(attrs['request.parameters.a'], undefined, `${dest} should omit a`)
      assert.equal(attrs['request.parameters.c'], undefined, `${dest} should omit c`)
    }

    const spanAttrs = segment.attributes.get(DESTINATIONS.SPAN_EVENT)
    assert.equal(spanAttrs.hostname, 'localhost')
    assert.equal(spanAttrs.port, '8080')
    const attrs = segment.getAttributes()
    assert.equal(attrs.url, 'http://localhost:8080/foo')
    assert.equal(attrs.procedure, 'GET')
  })

  await t.test('should capture request.parameters.* when included globally', (t) => {
    const segment = captureExternal(t, { attributes: { include: ['request.parameters.*'] } })
    const attrs = segment.attributes.get(DESTINATIONS.SPAN_EVENT)
    assert.equal(attrs['request.parameters.a'], 'b')
    assert.equal(attrs['request.parameters.c'], 'd')
  })

  await t.test('should capture request.parameters.* when included for span events', (t) => {
    const segment = captureExternal(t, {
      span_events: { attributes: { include: ['request.parameters.*'] } }
    })
    const attrs = segment.attributes.get(DESTINATIONS.SPAN_EVENT)
    assert.equal(attrs['request.parameters.a'], 'b')
    assert.equal(attrs['request.parameters.c'], 'd')
    const traceAttrs = segment.attributes.get(DESTINATIONS.TRANS_SEGMENT)
    assert.equal(traceAttrs['request.parameters.a'], undefined)
  })

  await t.test('should capture request.parameters.* when included for transaction segments', (t) => {
    const segment = captureExternal(t, {
      transaction_segments: { attributes: { include: ['request.parameters.*'] } }
    })
    const segmentAttrs = segment.attributes.get(DESTINATIONS.TRANS_SEGMENT)
    assert.equal(segmentAttrs['request.parameters.a'], 'b')
    const spanAttrs = segment.attributes.get(DESTINATIONS.SPAN_EVENT)
    assert.equal(spanAttrs['request.parameters.a'], undefined)
  })

  await t.test('should honor excludes over a global include', (t) => {
    const segment = captureExternal(t, {
      attributes: { include: ['request.parameters.*'], exclude: ['request.parameters.c'] }
    })
    const attrs = segment.attributes.get(DESTINATIONS.SPAN_EVENT)
    assert.equal(attrs['request.parameters.a'], 'b')
    assert.equal(attrs['request.parameters.c'], undefined)
  })
})
