/*
 * Copyright 2021 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const { assertSegments, assertSpanKind } = require('../../lib/custom-assertions')
const { DESTINATIONS } = require('../../../lib/config/attribute-filter')
const helper = require('../../lib/agent_helper')
const metrics = require('../../lib/metrics_helper')
const { version: pkgVersion } = require('undici/package')
const semver = require('semver')
const fakeCert = require('../../lib/fake-cert')
const { startServer, defaultRoutesHandler } = require('../../lib/local-server')
const { assertPackageMetrics } = require('../../lib/custom-assertions')

test.beforeEach(async (ctx) => {
  const agent = helper.instrumentMockedAgent({ span_events: { attributes: { include: ['request.parameters.*'] } } })
  const undici = require('undici')
  const { version: pkgVersion } = require('undici/package.json')
  const { server, port } = await startServer(defaultRoutesHandler)
  const HOST = `localhost:${port}`
  const PORT = port
  const REQUEST_URL = `http://${HOST}`
  ctx.nr = {
    agent,
    pkgVersion,
    server,
    undici,
    HOST,
    PORT,
    REQUEST_URL
  }
})

test.afterEach(afterEach)

function afterEach(ctx) {
  helper.unloadAgent(ctx.nr.agent)
  ctx.nr.server.close()
}

test('should not fail if request not in a transaction', async (t) => {
  const { undici, REQUEST_URL } = t.nr
  const { statusCode } = await undici.request(REQUEST_URL, {
    path: '/post',
    method: 'POST',
    headers: {
      'Content-Type': 'application.json'
    },
    body: Buffer.from('{"key":"value"}')
  })

  assert.equal(statusCode, 200)
})

test('should create tracking metrics', (t, end) => {
  const { agent, pkgVersion, undici, REQUEST_URL } = t.nr
  if (helper.isSecurityAgentEnabled(agent) === true) {
    t.skip('security agent ships with undici that will take resolution priority')
    // https://github.com/nodejs/node/issues/61462
    afterEach(t)
    end()
    return
  }

  t.plan(5)
  helper.runInTransaction(agent, async () => {
    await undici.request(REQUEST_URL)
    assertPackageMetrics(
      { agent, pkg: 'undici', version: pkgVersion, subscriberType: true },
      { assert: t.assert }
    )
    end()
  })
})

test('should properly name segments', async (t) => {
  const { agent, undici, HOST, REQUEST_URL } = t.nr
  await helper.runInTransaction(agent, async (tx) => {
    const { statusCode } = await undici.request(REQUEST_URL, {
      path: '/post',
      method: 'POST',
      headers: {
        'Content-Type': 'application.json'
      },
      body: Buffer.from('{"key":"value"}')
    })
    assert.equal(statusCode, 200)

    const name = `External/${HOST}/post`
    assertSegments(tx.trace, tx.trace.root, [name], { exact: false })
    tx.end()
    assertSpanKind({ agent, segments: [{ name, kind: 'client' }] })
  })
})

test('should add HTTPS port to segment name when provided', async (t) => {
  const { agent, undici } = t.nr
  const { server: httpsServer, port, cert } = await startServer(
    (req, res) => {
      res.write('SSL response')
      res.end()
    },
    { secure: true, cert: fakeCert({ commonName: 'localhost' }) }
  )
  const client = new undici.Client(`https://localhost:${port}`, {
    tls: { ca: cert }
  })
  t.after(() => {
    httpsServer.close()
    client.close()
  })

  await helper.runInTransaction(agent, async (transaction) => {
    await client.request({ path: '/', method: 'GET' })

    assertSegments(transaction.trace, transaction.trace.root, [`External/localhost:${port}/`], {
      exact: false
    })

    transaction.end()
  })
})

test('should handle undici.Agent with rejectUnauthorized', { skip: semver.lt(pkgVersion, '5.2.0') }, async (t) => {
  const { agent, undici } = t.nr
  const { server: httpsServer, port } = await startServer(
    (req, res) => {
      res.write('SSL response')
      res.end()
    },
    { secure: true }
  )
  const customAgent = new undici.Agent({
    connect: { rejectUnauthorized: false }
  })
  t.after(() => {
    httpsServer.close()
  })

  await helper.runInTransaction(agent, async (transaction) => {
    const response = await undici.fetch(`https://localhost:${port}`, {
      dispatcher: customAgent
    })
    assert.equal(response.status, 200)
    const body = await response.text()
    assert.equal(body, 'SSL response')

    assertSegments(transaction.trace, transaction.trace.root, [`External/localhost:${port}/`], {
      exact: false
    })

    transaction.end()
  })
})

test('should add attributes to external segment', async (t) => {
  const { agent, undici, HOST, PORT, REQUEST_URL } = t.nr
  await helper.runInTransaction(agent, async (tx) => {
    const { statusCode } = await undici.request(REQUEST_URL, {
      path: '/get?a=b&c=d',
      method: 'GET'
    })
    assert.equal(statusCode, 200)
    const segment = metrics.findSegment(tx.trace, tx.trace.root, `External/${HOST}/get`)
    const attrs = segment.getAttributes()
    assert.equal(attrs.url, `${REQUEST_URL}/get`)
    assert.equal(attrs.procedure, 'GET')
    const spanAttrs = segment.attributes.get(DESTINATIONS.SPAN_EVENT)
    assert.equal(spanAttrs['http.statusCode'], 200)
    assert.equal(spanAttrs['http.statusText'], 'OK')
    assert.equal(spanAttrs['request.parameters.a'], 'b')
    assert.equal(spanAttrs['request.parameters.c'], 'd')
    assert.equal(spanAttrs.hostname, 'localhost')
    assert.equal(spanAttrs.port, `${PORT}`)
    tx.end()
  })
})

test('should add proper traceparent to outgoing headers', async (t) => {
  const { agent, undici, HOST, REQUEST_URL } = t.nr
  await helper.runInTransaction(agent, async (tx) => {
    const { statusCode, body } = await undici.request(REQUEST_URL, {
      path: '/headers',
      method: 'GET'
    })
    assert.equal(statusCode, 200)
    const segment = metrics.findSegment(tx.trace, tx.trace.root, `External/${HOST}/headers`)
    const { traceparent } = await body.json()
    const [version, traceId, parentSpan, sampledFlag] = traceparent.split('-')
    assert.equal(version, '00')
    assert.equal(traceId, tx.traceId)
    assert.equal(parentSpan, segment.id)
    assert.equal(sampledFlag, '01')
    tx.end()
  })
})

test('should add unsampled flag to traceparent when transaction is not sampled', async (t) => {
  const { agent, undici, REQUEST_URL } = t.nr
  await helper.runInTransaction(agent, async (tx) => {
    // A priority marks the sampling decision as made.
    tx.sampled = false
    tx.priority = 0.5
    const { body } = await undici.request(REQUEST_URL, { path: '/headers', method: 'GET' })
    const { traceparent } = await body.json()
    const [, traceId, , sampledFlag] = traceparent.split('-')
    assert.equal(tx.sampled, false)
    assert.equal(traceId, tx.traceId)
    assert.equal(sampledFlag, '00')
    tx.end()
  })
})

test('should add unscoped metrics for an external request', async (t) => {
  const { agent, undici, HOST, REQUEST_URL } = t.nr
  await helper.runInTransaction(agent, async (tx) => {
    const { statusCode } = await undici.request(REQUEST_URL, {
      path: '/get?a=b&c=d',
      method: 'GET'
    })
    assert.equal(statusCode, 200)
    tx.end()

    const expectedNames = [
      `External/${HOST}/undici`,
      `External/${HOST}/all`,
      'External/allWeb',
      'External/all'
    ]
    expectedNames.forEach((metricName) => {
      const metric = agent.metrics.getOrCreateMetric(metricName)
      assert.equal(
        metric.callCount,
        1,
        `should record unscoped external metric of ${metricName} for an undici request`
      )
    })
  })
})

test('should not create external segment if transaction is not active', async (t) => {
  const { agent, undici, HOST, REQUEST_URL } = t.nr
  await helper.runInTransaction(agent, async (tx) => {
    tx.end()
    const { statusCode, body } = await undici.request(REQUEST_URL, {
      path: '/headers',
      method: 'GET'
    })
    assert.equal(statusCode, 200)
    const segment = metrics.findSegment(tx.trace, tx.trace.root, `External/${HOST}/headers`)
    assert.ok(!segment, 'should not create external segment when transaction is inactive')
    const { traceparent } = await body.json()
    assert.ok(!traceparent, 'should not create traceparent when transaction is not active')
    assert.equal(tx.isDistributedTrace, null)
  })
})

test('concurrent requests', async (t) => {
  const { agent, undici, HOST, REQUEST_URL } = t.nr
  await helper.runInTransaction(agent, async (tx) => {
    const req1 = undici.request(REQUEST_URL, {
      path: '/post',
      method: 'POST',
      headers: {
        'Content-Type': 'application.json'
      },
      body: Buffer.from('{"key":"value"}')
    })
    const req2 = undici.request(REQUEST_URL, {
      path: '/put',
      method: 'PUT',
      headers: {
        'Content-Type': 'application.json'
      },
      body: Buffer.from('{"key":"value"}')
    })
    const [{ statusCode }, { statusCode: statusCode2 }] = await Promise.all([req1, req2])
    const { statusCode: statusCode3 } = await undici.request(REQUEST_URL, {
      path: '/delay/100',
      method: 'POST',
      headers: {
        'Content-Type': 'application.json'
      },
      body: Buffer.from('{"key":"value"}')
    })
    assert.equal(statusCode, 200)
    assert.equal(statusCode2, 200)
    assert.equal(statusCode3, 200)
    const postName = `External/${HOST}/post`
    const putName = `External/${HOST}/put`
    const delayName = `External/${HOST}/delay/100`
    const postSegment = metrics.findSegment(tx.trace, tx.trace.root, postName)
    const putSegment = metrics.findSegment(tx.trace, tx.trace.root, putName)
    const delaySegment = metrics.findSegment(tx.trace, tx.trace.root, delayName)
    // check the segments were ended in instrumentation
    assert.equal(postSegment.timer.state, 3)
    assert.equal(putSegment.timer.state, 3)
    assert.equal(delaySegment.timer.state, 3)

    assert.equal(postSegment.parentId, tx.trace.root.id)
    assert.equal(putSegment.parentId, tx.trace.root.id)
    assert.equal(delaySegment.parentId, tx.trace.root.id)

    assertSegments(tx.trace, tx.trace.root, [postSegment, putSegment, delaySegment], {
      exact: false
    })
    tx.end()
  })
})

test('concurrent requests in diff transaction', async (t) => {
  const { agent, undici, HOST, REQUEST_URL } = t.nr
  const tx1 = helper.runInTransaction(agent, async (tx) => {
    const { statusCode } = await undici.request(REQUEST_URL, {
      path: '/post',
      method: 'POST',
      headers: {
        'Content-Type': 'application.json'
      },
      body: Buffer.from('{"key":"value"}')
    })
    assert.equal(statusCode, 200)
    const postName = `External/${HOST}/post`
    const postSegment = metrics.findSegment(tx.trace, tx.trace.root, postName)
    assert.equal(postSegment.parentId, tx.trace.root.id)
    assert.equal(postSegment.timer.state, 3)
    tx.end()
  })

  const tx2 = helper.runInTransaction(agent, async(tx) => {
    const { statusCode } = await undici.request(REQUEST_URL, {
      path: '/put',
      method: 'PUT',
      headers: {
        'Content-Type': 'application.json'
      },
      body: Buffer.from('{"key":"value"}')
    })
    assert.equal(statusCode, 200)
    const putName = `External/${HOST}/put`
    const putSegment = metrics.findSegment(tx.trace, tx.trace.root, putName)
    assert.equal(putSegment.parentId, tx.trace.root.id)
    assert.equal(putSegment.timer.state, 3)
    tx.end()
  })

  await Promise.all([tx1, tx2])
})

test('invalid host', async (t) => {
  const { agent, undici } = t.nr
  await helper.runInTransaction(agent, async (tx) => {
    try {
      await undici.request('https://invalidurl', {
        path: '/foo',
        method: 'GET'
      })
    } catch (err) {
      assert.ok(err)
      assertSegments(tx.trace, tx.trace.root, ['External/invalidurl/foo'], { exact: false })
      assert.equal(tx.exceptions.length, 1)
      tx.end()
    }
  })
})

test('should add errors to transaction when external segment exists', async (t) => {
  const { agent, undici, HOST, REQUEST_URL } = t.nr
  const abortController = new AbortController()
  await helper.runInTransaction(agent, async (tx) => {
    try {
      const req = undici.request(REQUEST_URL, {
        path: '/delay/1000',
        signal: abortController.signal
      })
      setTimeout(() => {
        abortController.abort()
      }, 100)
      await req
    } catch {
      assertSegments(tx.trace, tx.trace.root, [`External/${HOST}/delay/1000`], { exact: false })
      assert.equal(tx.exceptions.length, 1)
      const expectedErrMsg = semver.gte(pkgVersion, '6.3.0')
        ? 'This operation was aborted'
        : 'Request aborted'
      assert.equal(tx.exceptions[0].error.message, expectedErrMsg)
      tx.end()
    }
  })
})

test('should not log error when `feature_flag.undici_error_tracking` is false', async (t) => {
  const { agent, undici } = t.nr
  agent.config.feature_flag.undici_error_tracking = false
  t.after(() => {
    agent.config.feature_flag.undici_error_tracking = true
  })
  await helper.runInTransaction(agent, async (tx) => {
    try {
      await undici.request('https://invalidurl', {
        path: '/foo',
        method: 'GET'
      })
    } catch (err) {
      assert.ok(err)
      assertSegments(tx.trace, tx.trace.root, ['External/invalidurl/foo'], { exact: false })
      assert.equal(tx.exceptions.length, 0)
      tx.end()
    }
  })
})

test('segments should end on error', async (t) => {
  const { server: socketEndServer } = await startServer((req) => req.socket.end())
  const { agent, undici } = t.nr

  t.after(() => {
    socketEndServer.close()
  })

  await helper.runInTransaction(agent, async (transaction) => {
    const { port } = socketEndServer.address()
    const req = undici.request(`http://localhost:${port}`)

    try {
      await req
    } catch {
      assertSegments(transaction.trace, transaction.trace.root, [`External/localhost:${port}/`], {
        exact: false
      })

      const segments = transaction.trace.getChildren(transaction.trace.root.id)
      const segment = segments[segments.length - 1]

      assert.ok(segment.timer.start, 'should have started')
      assert.ok(segment.timer.hasEnd(), 'should have ended')

      transaction.end()
    }
  })
})

test('400 status', async (t) => {
  const { agent, undici, HOST, REQUEST_URL } = t.nr
  await helper.runInTransaction(agent, async (tx) => {
    const { statusCode } = await undici.request(REQUEST_URL, {
      path: '/status/400',
      method: 'GET'
    })
    assert.equal(statusCode, 400)
    assertSegments(tx.trace, tx.trace.root, [`External/${HOST}/status/400`], { exact: false })
    tx.end()
  })
})

test('fetch', async (t) => {
  const { agent, undici, HOST, REQUEST_URL } = t.nr
  await helper.runInTransaction(agent, async (tx) => {
    const res = await undici.fetch(REQUEST_URL)
    assert.equal(res.status, 200)
    assertSegments(tx.trace, tx.trace.root, [`External/${HOST}/`], { exact: false })
    tx.end()
  })
})

test('stream', async (t) => {
  const { agent, undici, HOST, REQUEST_URL } = t.nr
  const { Writable } = require('stream')
  await helper.runInTransaction(agent, async (tx) => {
    await undici.stream(
      REQUEST_URL,
      {
        path: '/get'
      },
      ({ statusCode }) => {
        assert.equal(statusCode, 200)
        return new Writable({
          write(chunk, encoding, callback) {
            callback()
          }
        })
      }
    )
    assertSegments(tx.trace, tx.trace.root, [`External/${HOST}/get`], { exact: false })
    tx.end()
  })
})

test('pipeline', (t, end) => {
  const { agent, undici, HOST, REQUEST_URL } = t.nr
  const { pipeline, PassThrough, Readable, Writable } = require('stream')
  helper.runInTransaction(agent, (tx) => {
    pipeline(
      new Readable({
        read() {
          this.push(Buffer.from('undici'))
          this.push(null)
        }
      }),
      undici.pipeline(
        REQUEST_URL,
        {
          path: '/get'
        },
        ({ statusCode, body }) => {
          assert.equal(statusCode, 200)
          return pipeline(body, new PassThrough(), () => {})
        }
      ),
      new Writable({
        write(chunk, _, callback) {
          callback()
        },
        final(callback) {
          callback()
        }
      }),
      (err) => {
        assert.ok(!err)
        assertSegments(tx.trace, tx.trace.root, [`External/${HOST}/get`], { exact: false })
        tx.end()
        end()
      }
    )
  })
})
