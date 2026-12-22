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
  ctx.nr.http = http

  // downstream represents and external service the instrumented app will
  // issue an outbound request to. This server should receive the propagated
  // baggage headers.
  ctx.nr.downstream = await startServer(http, (req, res) => {
    ctx.nr.downstreamBaggage = req.headersDistinct.baggage
    res.end('ok')
  })

  // upstream represents the server instrumented by the `newrelic` agent.
  // The request path determines which client issues the outbound request.
  ctx.nr.upstream = await startServer(http, (req, res) => {
    ctx.nr.upstreamBaggage = req.headersDistinct.baggage
    const { port } = ctx.nr.downstream.address()
    const url = `http://127.0.0.1:${port}/downstream`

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
