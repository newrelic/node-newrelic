/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'
const assert = require('node:assert')
const test = require('node:test')
const DESTINATIONS = require('../../../../lib/config/attribute-filter').DESTINATIONS
const NAMES = require('../../../../lib/metrics/names')
const helper = require('../../../lib/agent_helper')
const createHttp2ResponseServer = require('./fixtures/http2')
const events = require('node:events')
const nodeVersion = Number(/^v?(\d+)/.exec(process.version)[1])
const { undiciConnection } = require('#agentlib/symbols.js')

const beforeEach = async (ctx) => {
  const { server, baseUrl, responses, host, port } = await createHttp2ResponseServer()
  const agent = await helper.instrumentMockedAgent({ span_events: { attributes: { include: ['request.parameters.*'] } } })
  const http2 = require('node:http2')

  ctx.nr = {
    server,
    baseUrl,
    responses,
    host,
    port,
    path: '/',
    protocol: 'http',
    method: 'POST',
    agent,
    http2
  }
}

const afterEach = (ctx) => {
  helper.unloadAgent(ctx.nr.agent)
  if (ctx.nr?.server) { // not all tests use the actual server
    ctx.nr.server.destroy()
  }
}

test('http2 outbound request', async (t) => {
  t.beforeEach(beforeEach)
  t.afterEach(afterEach)

  const checkName = (t, end, name) => {
    const { transaction } = t.nr
    const [, child] = transaction.trace.getChildren(transaction.trace.root.id)
    assert.equal(child.name, name)
    end()
  }

  await t.test('should add unscoped metrics for an external request', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      makeRequest(
        http2,
        {
          port,
          protocol,
          host,
          path: '/a?b=c&d=e&f=g',
          method: 'GET'
        },
        finish
      )
    })

    function finish() {
      t.nr.transaction.end()
      const expectedNames = [
            `External/${host}:${port}/http2`,
            `External/${host}:${port}/all`,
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
      end()
    }
  })

  await t.test('should omit query parameters from path if attributes.enabled is false', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    agent.config.attributes.enabled = false
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      makeRequest(
        http2,
        {
          port,
          protocol,
          host,
          path: '/asdf?a=b&another=yourself&thing&grownup=true',
          method: 'GET'
        },
        finish
      )
    })

    function finish() {
      const { transaction } = t.nr
      const [, child] = transaction.trace.getChildren(transaction.trace.root.id)
      assert.deepEqual(child.getAttributes(), {})
      end()
    }
  })

  await t.test('should omit query parameters from path if high_security is true', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    agent.config.high_security = true
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      makeRequest(
        http2,
        {
          port,
          protocol,
          host,
          path: '/asdf?a=b&another=yourself&thing&grownup=true',
          method: 'GET'
        },
        finish
      )
    })

    function finish() {
      const { transaction } = t.nr
      const [, child] = transaction.trace.getChildren(transaction.trace.root.id)
      assert.deepEqual(child.getAttributes(), {
        procedure: 'GET',
        url: `http://${host}:${port}/asdf`
      })
      end()
    }
  })

  await t.test('should obfuscate url path if url_obfuscation regex pattern is set', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    agent.config.url_obfuscation = {
      enabled: true,
      regex: {
        pattern: '.*',
        replacement: '/***'
      }
    }
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      makeRequest(
        http2,
        {
          port,
          protocol,
          host,
          path: '/asdf/foo/bar/baz?test=123&test2=456',
          method: 'GET'
        },
        finish
      )
    })

    function finish() {
      const { transaction } = t.nr
      const [, child] = transaction.trace.getChildren(transaction.trace.root.id)
      assert.equal(child.name, `External/${host}:${port}/***`)
      assert.deepEqual(child.getAttributes(), {
        procedure: 'GET',
        url: `http://${host}:${port}/***`
      })
      end()
    }
  })

  await t.test('should strip query parameters from path in transaction trace segment', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      makeRequest(
        http2,
        {
          port,
          protocol,
          host,
          path: '/asdf?a=b&another=yourself&thing&grownup=true6',
          method: 'GET'
        },
        finish
      )
    })

    function finish() {
      const { transaction } = t.nr
      const [, child] = transaction.trace.getChildren(transaction.trace.root.id)
      const attrs = child.getAttributes()
      assert.equal(attrs.url, `${protocol}://${host}:${port}/asdf`)
      assert.equal(attrs.procedure, 'GET')
      end()
    }
  })

  await t.test('should save query parameters from path if attributes.enabled is true', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    agent.config.attributes.enabled = true
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      makeRequest(
        http2,
        {
          port,
          protocol,
          host,
          path: '/asdf?a=b&another=yourself&thing&grownup=true',
          method: 'GET'
        },
        finish
      )
    })

    function finish() {
      const { transaction } = t.nr
      const [, child] = transaction.trace.getChildren(transaction.trace.root.id)
      const spanAttrs = child.attributes.get(DESTINATIONS.SPAN_EVENT)
      assert.deepEqual(
        spanAttrs,
        {
          hostname: host,
          port,
          url: `http://${host}:${port}/asdf`,
          'http.statusCode': 200,
          procedure: 'GET',
          'request.parameters.a': 'b',
          'request.parameters.another': 'yourself',
          'request.parameters.thing': true,
          'request.parameters.grownup': 'true'
        }
      )
      end()
    }
  })

  await t.test('should accept a simple path with no parameters', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    const path = '/newrelic'
    const name = NAMES.EXTERNAL.PREFIX + host + ':' + port + path
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      makeRequest(
        http2,
        {
          port,
          protocol,
          host,
          path,
          method: 'GET'
        },
        () => checkName(t, end, name)
      )
    })
  })

  await t.test('should purge trailing slash', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    const path = '/newrelic/'
    const name = NAMES.EXTERNAL.PREFIX + host + ':' + port + '/newrelic'
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      makeRequest(
        http2,
        {
          port,
          protocol,
          host,
          path,
          method: 'GET'
        },
        () => checkName(t, end, name)
      )
    })
  })

  await t.test('should not crash if path is not set', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    const name = NAMES.EXTERNAL.PREFIX + host + ':' + port + '/'
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      makeRequest(
        http2,
        {
          port,
          protocol,
          host,
          method: 'GET'
        },
        () => checkName(t, end, name)
      )
    })
  })

  await t.test('should parse raw headers if headers are not an object', { skip: nodeVersion < 22 }, (t, end) => {
    // Raw headers as a stream option were introduced in Node v22, so we skip anything earlier.
    const { agent, http2, port, protocol, host } = t.nr
    const path = '/rawHeaders?first=1&second=2'
    const name = NAMES.EXTERNAL.PREFIX + host + ':' + port + '/rawHeaders'
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      assert.doesNotThrow(() => {
        makeRequest(
          http2,
          {
            protocol,
            host,
            port,
            testing: { overrideHeaders: [':path', path] }
          },
          finish
        )
      })
    })
    async function finish() {
      const { transaction } = t.nr
      const [, child] = transaction.trace.getChildren(transaction.trace.root.id)
      assert.equal(child.name, name)
      assert.deepEqual(
        child.attributes.get(DESTINATIONS.SPAN_EVENT),
        {
          hostname: host,
          port,
          url: `http://${host}:${port}/rawHeaders`,
          'http.statusCode': 200,
          procedure: 'GET',
          'request.parameters.first': '1',
          'request.parameters.second': '2'
        }
      )
      end()
    }
  })

  await t.test('should be able to use host header if authority is not set', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    const path = '/noAuthority?first=1&second=2'
    const name = NAMES.EXTERNAL.PREFIX + host + ':' + port + '/noAuthority'
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      assert.doesNotThrow(() => {
        makeRequest(
          http2,
          {
            host,
            port,
            protocol,
            path,
            method: 'GET',
            testing: { overrideHeaders: { ':path': path, host: `${host}:${port}`, ':method': 'GET' } }
          },
          finish
        )
      })
    })
    async function finish() {
      const { transaction } = t.nr
      const [, child] = transaction.trace.getChildren(transaction.trace.root.id)
      assert.equal(child.name, name)
      assert.deepEqual(
        child.attributes.get(DESTINATIONS.SPAN_EVENT),
        {
          hostname: host,
          port,
          url: `http://${host}:${port}/noAuthority`,
          'http.statusCode': 200,
          procedure: 'GET',
          'request.parameters.first': '1',
          'request.parameters.second': '2'
        }
      )
      end()
    }
  })

  await t.test('should be able to use :authority pseudoheader if host/port is not set', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    const path = '/noHost?first=1&second=2'
    const name = NAMES.EXTERNAL.PREFIX + host + ':' + port + '/noHost'
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      assert.doesNotThrow(() => {
        makeRequest(
          http2,
          {
            host, // for connect
            port, // for connect
            protocol,
            method: 'GET',
            testing: { overrideHeaders: { ':path': path, ':authority': `${host}:${port}` } }
          },
          finish
        )
      })
    })
    async function finish() {
      const { transaction } = t.nr
      const [, child] = transaction.trace.getChildren(transaction.trace.root.id)
      assert.equal(child.name, name)
      assert.deepEqual(
        child.attributes.get(DESTINATIONS.SPAN_EVENT),
        {
          hostname: host,
          port,
          url: `http://${host}:${port}/noHost`,
          'http.statusCode': 200,
          procedure: 'GET',
          'request.parameters.first': '1',
          'request.parameters.second': '2'
        }
      )
      end()
    }
  })

  await t.test('should use the request authority, not the connect authority, when a session is multiplexed/rerouted across authorities', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    const path = '/rerouted?first=1&second=2'
    const reroutedAuthority = 'rerouted-host.example:1234'
    const name = NAMES.EXTERNAL.PREFIX + reroutedAuthority + '/rerouted'
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      assert.doesNotThrow(() => {
        makeRequest(
          http2,
          {
            host, // used only to establish the underlying connection
            port,
            protocol,
            method: 'GET',
            // simulates one http2 session (one underlying connection) being used
            // to request a different authority than the one it was connected with,
            // e.g. a multiplexed/rerouted session
            testing: { overrideHeaders: { ':path': path, ':method': 'GET', ':authority': reroutedAuthority } }
          },
          finish
        )
      })
    })

    function finish() {
      const { transaction } = t.nr
      const [, child] = transaction.trace.getChildren(transaction.trace.root.id)
      assert.equal(child.name, name, 'segment name should reflect the rerouted authority')
      transaction.end()

      const expectedNames = [
        `External/${reroutedAuthority}/http2`,
        `External/${reroutedAuthority}/all`,
        'External/allWeb',
        'External/all'
      ]
      expectedNames.forEach((metricName) => {
        const metric = agent.metrics.getOrCreateMetric(metricName)
        assert.equal(
          metric.callCount,
          1,
          `should record unscoped external metric of ${metricName} for the rerouted authority`
        )
      })

      const staleMetric = agent.metrics.getOrCreateMetric(`External/${host}:${port}/http2`)
      assert.equal(
        staleMetric.callCount,
        0,
        'should not record metrics under the original connect authority'
      )
      end()
    }
  })

  await t.test('should not crash when headers are null', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    const path = '/nullHead'
    const name = NAMES.EXTERNAL.PREFIX + host + ':' + port + path
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      assert.doesNotThrow(() => {
        makeRequest(
          http2,
          {
            host,
            port,
            protocol,
            path,
            method: 'GET',
            testing: { headers: null }
          },
          () => checkName(t, end, name)
        )
      })
    })
  })

  await t.test('should not crash when headers are empty', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    const path = '/emptyHead'
    const name = NAMES.EXTERNAL.PREFIX + host + ':' + port + path
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      assert.doesNotThrow(() => {
        makeRequest(
          http2,
          {
            host,
            port,
            protocol,
            path,
            method: 'GET',
            testing: { headers: {} }
          },
          () => checkName(t, end, name)
        )
      })
    })
  })

  await t.test('should conform to external segment spec', (t, end) => {
    const { agent, http2, protocol, host, port } = t.nr
    const path = '/path'
    helper.runInTransaction(agent, function () {
      t.nr.transaction = agent.getTransaction()
      makeRequest(
        http2,
        {
          protocol,
          host,
          port,
          path,
          method: 'GET'
        },
        finish
      )
    })

    function finish() {
      const { transaction } = t.nr
      const [, child] = transaction.trace.getChildren(transaction.trace.root.id)
      const attributes = child.getAttributes()
      assert.equal(attributes.url, `${protocol}://${host}:${port}${path}`)
      assert.equal(attributes.procedure, 'GET')
      end()
    }
  })

  await t.test('should start and end segment', (t, end) => {
    const { agent, http2, protocol, host, port } = t.nr
    let segment
    helper.runInTransaction(agent, async function () {
      t.nr.transaction = agent.getTransaction()
      segment = agent.tracer.getSegment()

      assert.ok(segment.timer.hrstart instanceof Array)
      assert.equal(segment.timer.hrDuration, null)
      makeRequest(
        http2,
        {
          protocol,
          host,
          port,
          path: '/',
          method: 'GET'
        },
        finish
      )
    })

    async function finish() {
      const { transaction } = t.nr
      const [, child] = transaction.trace.getChildren(transaction.trace.root.id)

      assert.ok(child.timer.hrDuration instanceof Array)
      assert.ok(child.timer.getDurationInMillis() > 0)
      transaction.end()
      end()
    }
  })

  await t.test('should not modify parent segment when parent segment opaque', (t, end) => {
    const { agent, http2, protocol, host, port } = t.nr
    const path = '/asdf?a=123&b=abcde'
    helper.runInTransaction(agent, function (transaction) {
      t.nr.transaction = transaction
      const parentSegment = agent.tracer.createSegment({
        name: 'ParentSegment',
        parent: transaction.trace.root,
        transaction
      })
      parentSegment.opaque = true
      t.nr.parentSegment = parentSegment
      agent.tracer.setSegment({ transaction, segment: parentSegment }) // make the current active segment
      makeRequest(
        http2,
        {
          protocol,
          host,
          port,
          path,
          method: 'GET'
        },
        finish
      )
    })

    function finish() {
      const segment = agent.tracer.getSegment()

      assert.equal(segment, t.nr.parentSegment)
      assert.equal(segment.name, 'ParentSegment')

      const attributes = segment.getAttributes()
      assert.ok(!attributes['request.parameters.a'])
      assert.ok(!attributes['request.parameters.b'])

      const children = t.nr.transaction.trace.getChildren(t.nr.parentSegment.id)
      assert.equal(children.length, 0, 'should not create a child segment under an opaque parent')
      end()
    }
  })

  await t.test('should not inject DT headers when parent segment is opaque', (t, end) => {
    const { agent, http2, protocol, host, port } = t.nr
    agent.config.distributed_tracing.enabled = true
    agent.config.trusted_account_key = 190
    agent.config.account_id = 190
    agent.config.primary_application_id = '389103'
    helper.runInTransaction(agent, function (transaction) {
      t.nr.transaction = transaction
      const parentSegment = agent.tracer.createSegment({
        name: 'ParentSegment',
        parent: transaction.trace.root,
        transaction
      })
      parentSegment.opaque = true
      agent.tracer.setSegment({ transaction, segment: parentSegment })
      makeRequest(
        http2,
        {
          protocol,
          host,
          port,
          path: '/',
          method: 'GET'
        },
        finish
      )
    })

    function finish(err, responseHeaders) {
      assert.ok(!err)
      assert.ok(!responseHeaders.traceparent, 'should not inject traceparent header when parent segment is opaque')
      assert.ok(!responseHeaders.newrelic, 'should not inject newrelic header when parent segment is opaque')
      end()
    }
  })

  await t.test('should not record segments and should not error if not run in a transaction', (t, end) => {
    // Raw headers as a stream option were introduced in Node v22, so we skip anything earlier.
    const { agent, http2, port, protocol, host } = t.nr
    const path = '/first?second=2&third=3'
    assert.doesNotThrow(() => {
      makeRequest(
        http2,
        {
          protocol,
          host,
          port,
          path
        },
        finish
      )
    })
    async function finish(err, responseHeaders) {
      assert.ok(!err)
      const events = agent.transactionEventAggregator.events.toArray()
      assert.equal(events.length, 0, 'should not create transaction events')
      assert.ok(!responseHeaders.traceparent, 'should not inject traceparent header outside a transaction')
      assert.ok(!responseHeaders.newrelic, 'should not inject newrelic header outside a transaction')
      assert.equal(agent.metrics.getMetric(`External/${host}:${port}/http2`), undefined, 'should not record an http2 external metric')
      assert.equal(agent.metrics.getMetric('External/all'), undefined, 'should not record an External/all metric')
      end()
    }
  })

  await t.test('should not create an external segment if the transaction ends before the request is made', (t, end) => {
    const { agent, http2, port, protocol, host } = t.nr
    const path = '/endedBeforeRequest'
    helper.runInTransaction(agent, function (transaction) {
      t.nr.transaction = transaction
      transaction.end()
      assert.doesNotThrow(() => {
        makeRequest(
          http2,
          {
            protocol,
            host,
            port,
            path,
            method: 'GET'
          },
          finish
        )
      })
    })

    function finish(err, responseHeaders) {
      assert.ok(!err)
      const { transaction } = t.nr
      const children = transaction.trace.getChildren(transaction.trace.root.id)
      assert.equal(children.length, 0, 'should not create an external segment once the transaction has ended')
      assert.ok(!responseHeaders.traceparent, 'should not inject traceparent header once the transaction has ended')
      assert.ok(!responseHeaders.newrelic, 'should not inject newrelic header once the transaction has ended')
      end()
    }
  })

  await t.test('should not throw when request() is called without headers', (t, end) => {
    const { agent, http2, host, port } = t.nr
    helper.runInTransaction(agent, function (transaction) {
      const session = http2.connect(`http://${host}:${port}`)
      let req
      assert.doesNotThrow(() => {
        req = session.request()
      })
      req.on('response', (headers) => {
        assert.equal(headers[':status'], 200)
        req.resume()
        req.on('end', () => {
          session.close()
          const child = transaction.trace
            .getChildren(transaction.trace.root.id)
            .find((segment) => segment.name.startsWith(NAMES.EXTERNAL.PREFIX))
          assert.equal(child.name, `External/${host}:${port}/`)
          end()
        })
      })
      req.end()
    })
  })

  await t.test('should record the default port when the connect URL omits it', (t, end) => {
    const net = require('node:net')
    const { agent, http2, host, port } = t.nr
    helper.runInTransaction(agent, function (transaction) {
      // connect to the default http port, but route the socket to the test server
      const session = http2.connect(`http://${host}`, {
        createConnection: () => net.connect(port, host)
      })
      const req = session.request({ ':path': '/', ':method': 'GET' })
      req.on('response', () => {
        req.on('data', () => {})
        req.on('end', () => {
          session.close()
          // createConnection adds a net.connect segment alongside the external
          const child = transaction.trace
            .getChildren(transaction.trace.root.id)
            .find((segment) => segment.name.startsWith(NAMES.EXTERNAL.PREFIX))
          assert.equal(child.name, `External/${host}/`)
          const spanAttrs = child.attributes.get(DESTINATIONS.SPAN_EVENT)
          assert.equal(spanAttrs.port, 80)
          assert.equal(spanAttrs.url, `http://${host}/`)
          end()
        })
      })
      req.end()
    })
  })

  await t.test('should parse the authority of an IPv6 connection', async (t) => {
    const { agent, http2 } = t.nr
    const server = http2.createServer((req, res) => res.end())
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen({ host: '::1', port: 0 }, resolve)
      })
    } catch (err) {
      t.skip(`IPv6 loopback is not available: ${err.code}`)
      return
    }
    t.after(() => server.close())
    const { port } = server.address()

    const child = await helper.runInTransaction(agent, (transaction) => new Promise((resolve) => {
      const session = http2.connect(`http://[::1]:${port}`)
      const req = session.request({ ':path': '/search?token=abc', ':method': 'GET' })
      req.resume()
      req.on('end', () => {
        session.close()
        resolve(transaction.trace
          .getChildren(transaction.trace.root.id)
          .find((segment) => segment.name.startsWith(NAMES.EXTERNAL.PREFIX)))
      })
      req.end()
    }))

    assert.equal(child.name, `External/[::1]:${port}/search`)
    const spanAttrs = child.attributes.get(DESTINATIONS.SPAN_EVENT)
    assert.equal(spanAttrs.hostname, '[::1]')
    assert.equal(spanAttrs.port, port)
    assert.equal(spanAttrs.url, `http://[::1]:${port}/search`)
  })

  await t.test('should drop the query string when the request URL cannot be parsed', (t, end) => {
    const { agent, http2, host, port } = t.nr
    helper.runInTransaction(agent, function (transaction) {
      const session = http2.connect(`http://${host}:${port}`)
      // a :path without a leading slash cannot be joined into a valid URL
      const req = session.request({ ':path': 'noslash?token=abc', ':method': 'GET' })
      req.on('error', () => {}) // the server rejects the malformed path
      req.on('close', () => {
        session.close()
        const child = transaction.trace
          .getChildren(transaction.trace.root.id)
          .find((segment) => segment.name.startsWith(NAMES.EXTERNAL.PREFIX))
        assert.equal(child.name, 'External/unknownnoslash')
        const spanAttrs = child.attributes.get(DESTINATIONS.SPAN_EVENT)
        assert.equal(spanAttrs.url, 'https://unknownnoslash')
        assert.equal(Object.keys(spanAttrs).some((key) => key.startsWith('request.parameters.')), false)
        end()
      })
      req.end()
    })
  })
})

test('http trace headers', async (t) => {
  t.beforeEach(beforeEach)
  t.afterEach(afterEach)

  function formatHeaders(headers, type) {
    if (type === 'raw') {
      const rawHeaders = []
      for (const [key, value] of Object.entries(headers)) {
        rawHeaders.push(key, value)
      }
      return rawHeaders
    }
    return headers
  }

  const headersForTest = ['object']
  if (nodeVersion >= 22) {
    headersForTest.push('raw')
  }
  for await (const requestHeaders of headersForTest) {
    await t.test(`header type (${requestHeaders}): should add DT headers when 'distributed_tracing' is enabled`, (t, end) => {
      const { agent, http2, protocol, host, port, path } = t.nr
      agent.config.trusted_account_key = 190
      agent.config.account_id = 190
      agent.config.primary_application_id = '389103'
      const testHeaders = formatHeaders({ host: `${host}:${port}`, ':path': path, ':method': 'GET' }, requestHeaders)

      helper.runInTransaction(agent, function () {
        t.nr.transaction = agent.getTransaction()
        // add host header correctly for this test's header type
        makeRequest(
          http2,
          {
            protocol,
            host,
            port,
            testing: { overrideHeaders: testHeaders }
          },
          finish
        )
      })

      function finish(err, headers) {
        const transaction = agent.getTransaction()
        const [, child] = transaction.trace.getChildren(transaction.trace.root.id)
        assert.ok(!err)
        assert.equal(child.name, `External/${host}:${port}${path}`)
        assert.ok(headers.traceparent, 'traceparent header')
        const [version, traceId, parentSpanId, sampledFlag] = headers.traceparent.split('-')
        assert.equal(version, '00')
        assert.equal(traceId, transaction.traceId)
        assert.equal(parentSpanId, child.id)
        assert.equal(sampledFlag, '01')
        end()
      }
    })

    await t.test(`header type (${requestHeaders}): should add unsampled flag to traceparent when transaction is not sampled`, (t, end) => {
      const { agent, http2, protocol, host, port, path } = t.nr
      agent.config.trusted_account_key = 190
      agent.config.account_id = 190
      agent.config.primary_application_id = '389103'
      const testHeaders = formatHeaders({ host: `${host}:${port}`, ':path': path, ':method': 'GET' }, requestHeaders)

      helper.runInTransaction(agent, function (tx) {
        // A priority marks the sampling decision as made.
        tx.sampled = false
        tx.priority = 0.5
        makeRequest(
          http2,
          { protocol, host, port, testing: { overrideHeaders: testHeaders } },
          (err, headers) => {
            assert.ok(!err)
            const [, traceId, , sampledFlag] = headers.traceparent.split('-')
            assert.equal(traceId, tx.traceId)
            assert.equal(sampledFlag, '00')
            end()
          }
        )
      })
    })

    await t.test(`header type (${requestHeaders}): should add synthetics header when it exists on transaction`, (t, end) => {
      const { agent, http2, protocol, host, port, path } = t.nr
      agent.config.encoding_key = 'testEncodingKey'
      const testHeaders = formatHeaders({ host: `${host}:${port}`, ':path': path, ':method': 'GET' }, requestHeaders)

      helper.runInTransaction(agent, function () {
        const tx = agent.getTransaction()
        tx.syntheticsHeader = 'synthHeader'
        tx.syntheticsInfoHeader = 'synthInfoHeader'
        t.nr.transaction = tx
        makeRequest(
          http2,
          {
            protocol,
            host,
            port,
            testing: { overrideHeaders: testHeaders }
          },
          finish
        )
      })

      function finish(err, headers) {
        assert.ok(!err)
        assert.ok(headers['x-newrelic-synthetics'], 'synthetics header')
        assert.equal(headers['x-newrelic-synthetics'], 'synthHeader')
        assert.ok(headers['x-newrelic-synthetics-info'], 'synthetics info header')
        assert.equal(headers['x-newrelic-synthetics-info'], 'synthInfoHeader')
        end()
      }
    })
  }
})

test('http2 error handling', async (t) => {
  t.beforeEach(beforeEach)
  t.afterEach(afterEach)

  await t.test('agent should record if server returns an error', (t, end) => {
    const { agent, http2, protocol, host, port } = t.nr
    helper.runInTransaction(agent, async function () {
      t.nr.transaction = agent.getTransaction()
      assert.doesNotThrow(() => {
        makeRequest(
          http2,
          {
            protocol,
            host,
            port,
            path: '/errorCode?code=500',
            method: 'GET'
          },
          finish
        )
      })
      function finish(err) {
        const transaction = agent.getTransaction()
        const [, child] = transaction.trace.getChildren(transaction.trace.root.id)
        const spanAttributes = child.attributes.get(DESTINATIONS.SPAN_EVENT)

        assert.ok(err)
        assert.equal(err.code, 'ERR_HTTP2_STREAM_ERROR')
        assert.equal(spanAttributes['request.parameters.code'], 500)
        end()
      }
    })
  })

  await t.test('should collect errors only if they are not being handled', (t, end) => {
    const { agent, http2, protocol, host, port } = t.nr
    const path = '/'
    const emit = events.EventEmitter.prototype.emit
    events.EventEmitter.prototype.emit = function (evnt) {
      if (evnt === 'error') {
        this.once('error', function () {})
      }
      return emit.apply(this, arguments)
    }

    t.afterEach(() => {
      events.EventEmitter.prototype.emit = emit
    })

    helper.runInTransaction(agent, handled)
    const expectedCode = 'ERR_HTTP2_STREAM_ERROR'

    function handled(transaction) {
      const session = http2.connect(`${protocol}://${host}:${port}`)
      const req = session.request({
        ':path': '/destroy',
        ':method': 'GET'
      })

      req.on('close', function () {
        assert.equal(transaction.exceptions.length, 0)
        unhandled(transaction)
      })

      req.on('error', function (err) {
        assert.equal(err.code, expectedCode)
      })

      req.end()
    }

    function unhandled(transaction) {
      const session = http2.connect(`${protocol}://${host}:${port}${path}`)
      const req = session.request({
        ':path': '/destroy',
        ':method': 'GET'
      })

      req.on('close', function () {
        assert.equal(transaction.exceptions.length, 1)
        assert.equal(transaction.exceptions[0].error.code, expectedCode)
        end()
      })

      req.end()
    }
  })

  await t.test('should link an unhandled connection error to the external segment', (t, end) => {
    const { agent, http2, protocol, host } = t.nr
    const net = require('node:net')
    // handle the error only after the agent has checked for listeners, so it
    // captures the error and the emitter does not throw it
    const emit = events.EventEmitter.prototype.emit
    events.EventEmitter.prototype.emit = function (evnt) {
      if (evnt === 'error') {
        this.once('error', function () {})
      }
      return emit.apply(this, arguments)
    }
    t.after(() => {
      events.EventEmitter.prototype.emit = emit
    })

    // get a port nothing listens on, so the connection is refused. The error
    // reaches the stream from the session's socket, outside the external segment.
    const probe = net.createServer().listen(0, host, () => {
      const { port } = probe.address()
      probe.close(() => {
        helper.runInTransaction(agent, (transaction) => {
          const session = http2.connect(`${protocol}://${host}:${port}`)
          const req = session.request({ ':path': '/', ':method': 'GET' })

          req.on('close', () => {
            session.destroy()
            const [external] = transaction.trace
              .getChildren(transaction.trace.root.id)
              .filter((segment) => segment.name.startsWith(NAMES.EXTERNAL.PREFIX))
            assert.equal(transaction.exceptions.length, 1, 'should capture the error')
            const [exception] = transaction.exceptions
            assert.equal(exception.error.code, 'ERR_HTTP2_STREAM_CANCEL')
            assert.equal(exception.agentAttributes.spanId, external.id, 'should link the error to the external segment')
            end()
          })

          req.end()
        })
      })
    })
  })
})

test('http2 caller-managed connection (e.g. undici)', async (t) => {
  const net = require('node:net')
  t.beforeEach(beforeEach)
  t.afterEach(afterEach)

  /**
   * Supplies the connection socket via `createConnection` (as undici does),
   * optionally stamping it with the undici symbol before http2 assigns it to
   * `session.socket`, drives a request, and returns the external child segments.
   *
   * @param {object} t node:test context
   * @param {Function} finish invoked with the collected results
   * @param {object} opts options
   * @param {boolean} opts.stamp whether to stamp the socket with the undici symbol
   */
  const runRequest = (t, finish, { stamp }) => {
    const { agent, http2, host, port } = t.nr
    helper.runInTransaction(agent, function () {
      const transaction = agent.getTransaction()
      const session = http2.connect(`http://${host}:${port}`, {
        createConnection() {
          const socket = net.connect(port, host)
          if (stamp === true) {
            socket[undiciConnection] = true
          }
          return socket
        }
      })

      const req = session.request({ ':path': '/', ':method': 'GET' })
      req.setEncoding('utf8')
      req.on('response', () => {
        req.on('data', () => {})
        req.on('end', () => {
          session.close()
          transaction.end()
          const externals = transaction.trace
            .getChildren(transaction.trace.root.id)
            .flatMap(function collect(seg) {
              const kids = transaction.trace.getChildren(seg.id).flatMap(collect)
              return seg.name.startsWith(NAMES.EXTERNAL.PREFIX) ? [seg, ...kids] : kids
            })
          finish({ agent, externals, host, port })
        })
      })
      req.end()
    })
  }

  await t.test('should NOT create an http2 external when the socket is undici-owned', (t, end) => {
    runRequest(t, ({ agent, externals, host, port }) => {
      assert.equal(externals.length, 0, 'should not create any http2 external segment')
      const metric = agent.metrics.getMetric(`External/${host}:${port}/http2`)
      assert.equal(metric, undefined, 'should not record an http2 external metric')
      end()
    }, { stamp: true })
  })

  await t.test('should create an http2 external when the socket is not undici-owned', (t, end) => {
    runRequest(t, ({ agent, externals, host, port }) => {
      assert.equal(externals.length, 1, 'should create exactly one http2 external segment')
      const metric = agent.metrics.getOrCreateMetric(`External/${host}:${port}/http2`)
      assert.equal(metric.callCount, 1, 'should record the http2 external metric')
      end()
    }, { stamp: false })
  })
})

// Unlike http, http2 requests take place after an explicit connect is invoked
async function makeRequest(http2, params, cb) {
  const { protocol, host, port, path, method, headers: requestHeaders, body = '', testing = {} } = params
  let connectUrl
  let pathstring = ''
  if (path) {
    pathstring = path
  }
  // protocol is required by http2.connect()
  if (!protocol) {
    connectUrl = port ? `${host}:${port}${pathstring}` : `${host}`
  } else {
    connectUrl = port ? `${protocol}://${host}:${port}${pathstring}` : `${protocol}://${host}`
  }

  const session = await http2.connect(connectUrl)

  const http2Headers = {}

  if (method) {
    http2Headers[':method'] = method
  }
  if (path) {
    http2Headers[':path'] = path
  }

  let combinedHeaders = { ...requestHeaders, ...http2Headers }
  if (testing?.headers) {
    combinedHeaders = { ...testing.headers, ...http2Headers }
  } else if (testing?.overrideHeaders) {
    combinedHeaders = testing.overrideHeaders
  }

  const req = session.request(combinedHeaders)
  req.on('error', function (err) {
    cb(err)
  })

  req.setEncoding('utf8')
  let data = ''

  req.on('response', (headers) => {
    const responseHeaders = headers
    req.on('data', (chunk) => { data += chunk })
    req.on('end', () => {
      session.close()
      cb(null, responseHeaders, data)
    })
  })

  if (body) {
    return req.end(body)
  }
  req.end()
}
