/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')

const helper = require('#testlib/agent_helper.js')

const BAGGAGE = [
  'userId=alice,isProduction=false',
  'serverNode=DF%2028'
]

test.beforeEach(async (ctx) => {
  ctx.nr = {}
  ctx.nr.agent = helper.instrumentMockedAgent({
    baggage: { propagation: { enabled: true } },
    distributed_tracing: { enabled: false }
  })

  // Require http after creating the agent so that it is instrumented.
  const http = require('node:http')
  const http2 = require('node:http2')
  ctx.nr.http = http

  // downstream represents and external service the instrumented app will
  // issue an outbound request to. This server should receive the propagated
  // baggage headers.
  ctx.nr.downstream = await startServer(http, (req, res) => {
    ctx.nr.downstreamBaggage = req.headersDistinct.baggage
    res.end('ok')
  })

  // downstreamH2 is an HTTP/2 variant of downstream. Node's HTTP/2 server
  // combines repeated fields in the parsed headers object, so the raw headers
  // are inspected to verify each baggage value was sent as its own field.
  ctx.nr.downstreamH2 = http2.createServer()
  ctx.nr.downstreamH2.on('stream', (stream, headers, flags, rawHeaders) => {
    ctx.nr.downstreamBaggage = rawHeaders.filter((value, i) => i % 2 === 1 && rawHeaders[i - 1] === 'baggage')
    stream.respond({ ':status': 200 })
    stream.end('ok')
  })
  await new Promise((resolve) => ctx.nr.downstreamH2.listen(0, '127.0.0.1', resolve))

  // upstream represents the server instrumented by the `newrelic` agent.
  // The request path determines which client issues the outbound request.
  ctx.nr.upstream = await startServer(http, (req, res) => {
    ctx.nr.upstreamBaggage = req.headersDistinct.baggage
    const { port } = ctx.nr.downstream.address()
    const url = `http://127.0.0.1:${port}/downstream`

    if (req.url === '/upstream/http2' || req.url === '/upstream/http2-raw') {
      const session = http2.connect(`http://127.0.0.1:${ctx.nr.downstreamH2.address().port}`)
      // `session.request` accepts either a headers object or a flat array
      // of raw name/value pairs. The agent handles each form separately.
      const headers = req.url === '/upstream/http2'
        ? { ':path': '/downstream' }
        : [':path', '/downstream']
      const h2req = session.request(headers)
      h2req.on('error', (error) => {
        session.close()
        res.statusCode = 500
        res.end(error.message)
      })
      h2req.on('end', () => {
        session.close()
        res.end('ok')
      })
      h2req.resume()
      h2req.end()
      return
    }

    if (req.url === '/upstream/fetch') {
      fetch(url)
        .then((downstreamRes) => downstreamRes.text())
        .then(() => res.end('ok'))
        .catch((error) => {
          res.statusCode = 500
          res.end(error.message)
        })
      return
    }

    http.get(url, (downstreamRes) => {
      downstreamRes.resume()
      downstreamRes.on('end', () => res.end('ok'))
    })
  })
})

test.afterEach((ctx) => {
  ctx.nr.upstream.close()
  ctx.nr.downstream.close()
  ctx.nr.downstreamH2.close()
  helper.unloadAgent(ctx.nr.agent)
})

test('propagates inbound baggage headers on outbound requests', async (t) => {
  const { http, upstream } = t.nr

  await doRequest(http, {
    port: upstream.address().port,
    path: '/upstream/http',
    baggage: BAGGAGE
  })

  assert.deepEqual(
    t.nr.upstreamBaggage,
    BAGGAGE,
    'upstream server should receive both baggage headers'
  )
  assert.deepEqual(
    t.nr.downstreamBaggage,
    BAGGAGE,
    'downstream server should receive propagated baggage headers'
  )
})

test('propagates inbound baggage headers on outbound fetch requests', async (t) => {
  const { http, upstream } = t.nr

  await doRequest(http, {
    port: upstream.address().port,
    path: '/upstream/fetch',
    baggage: BAGGAGE
  })

  assert.deepEqual(
    t.nr.upstreamBaggage,
    BAGGAGE,
    'upstream server should receive both baggage headers'
  )
  assert.deepEqual(
    t.nr.downstreamBaggage,
    BAGGAGE,
    'downstream server should receive propagated baggage headers'
  )
})

for (const [name, path] of [
  ['headers object', '/upstream/http2'],
  ['raw headers', '/upstream/http2-raw']
]) {
  test(`propagates inbound baggage headers on outbound http2 requests with ${name}`, async (t) => {
    const { http, upstream } = t.nr

    await doRequest(http, {
      port: upstream.address().port,
      path,
      baggage: BAGGAGE
    })

    assert.deepEqual(
      t.nr.upstreamBaggage,
      BAGGAGE,
      'upstream server should receive both baggage headers'
    )
    assert.deepEqual(
      t.nr.downstreamBaggage,
      BAGGAGE,
      'downstream server should receive propagated baggage headers'
    )
  })
}

async function startServer(http, handler) {
  const server = http.createServer(handler)
  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', (error) => {
      if (error) return reject(error)
      resolve()
    })
  })
  return server
}

function doRequest(http, { port, path, baggage }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'GET',
      // An array value results in one `baggage` header line per element.
      headers: { baggage }
    }, (res) => {
      res.resume()
      res.on('end', resolve)
    })
    req.on('error', reject)
    req.end()
  })
}
