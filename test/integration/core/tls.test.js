/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const assert = require('node:assert')
const fs = require('node:fs')
const http2 = require('node:http2')
const https = require('node:https')
const test = require('node:test')
const tls = require('node:tls')

const helper = require('#testlib/agent_helper.js')
const shimmer = require('#agentlib/shimmer.js')
const symbols = require('#agentlib/symbols.js')
const { generateCerts, startTlsServer } = require('#testlib/tls-certs.js')

const certs = generateCerts()
const originalRejectUnauthorized = process.env.NODE_TLS_REJECT_UNAUTHORIZED

function eventsOf(agent, type) {
  return agent.customEventAggregator.events.toArray()
    .filter(([intrinsics]) => intrinsics.type === type)
    .map(([, attributes]) => attributes)
}

function get(url, options) {
  return new Promise((resolve, reject) => {
    https.get(url, options, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    }).on('error', reject)
  })
}

function rawConnect(options) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(options, () => resolve(socket))
    socket.on('error', reject)
  })
}

test.before(() => {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
})

test.after(() => {
  fs.rmSync(certs.dir, { recursive: true, force: true })
  if (originalRejectUnauthorized === undefined) {
    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
  } else {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = originalRejectUnauthorized
  }
})

async function setup(ctx, config) {
  const rsa = await startTlsServer(certs.rsa)
  const ec = await startTlsServer(certs.ec)
  const agent = helper.instrumentMockedAgent(config)
  agent.config.entity_guid = 'ENTITY-GUID'
  ctx.nr = { agent, rsa, ec }
}

function teardown(ctx) {
  ctx.nr.rsa.server.close()
  ctx.nr.ec.server.close()
  helper.unloadAgent(ctx.nr.agent)
}

test('with tls_instrumentation.enabled', async (t) => {
  t.beforeEach((ctx) => setup(ctx, { tls_instrumentation: { enabled: true } }))
  t.afterEach(teardown)

  await t.test('should record https.get handshakes', async (t) => {
    const { agent, rsa } = t.nr
    assert.equal(await get(`https://localhost:${rsa.port}/`, { ca: certs.ca }), 200)

    const [details] = eventsOf(agent, 'SSLConnectionDetails')
    assert.equal(details.peerHostName, 'localhost')
    assert.equal(details.peerPort, rsa.port)
    assert.equal(details.protocolVersion, 'TLSv1.3')
    assert.equal(details.principalName, 'CN=localhost,OU=Platform,O=Acme\\, Inc.,C=US')
    assert.equal(details.entityGuid, 'ENTITY-GUID')
    assert.equal(details.language, 'nodejs')

    const leaf = eventsOf(agent, 'SSLPeerCertificate').find((event) => event.sequence === 0)
    assert.equal(leaf.serialNumber, 'abc')
    assert.equal(leaf.keyAlgorithm, 'RSA')
    assert.equal(leaf.keySize, 3072)
    assert.equal(leaf.entityGuid, 'ENTITY-GUID')
  })

  await t.test('should record fetch handshakes', async (t) => {
    const { agent, ec } = t.nr
    const response = await fetch(`https://localhost:${ec.port}/`)
    assert.equal(await response.text(), 'ok')

    const [details] = eventsOf(agent, 'SSLConnectionDetails')
    assert.equal(details.peerHostName, 'localhost')
    assert.equal(details.peerPort, ec.port)
    const leaf = eventsOf(agent, 'SSLPeerCertificate').find((event) => event.sequence === 0)
    assert.equal(leaf.keyAlgorithm, 'EC')
    assert.equal(leaf.keySize, 384)
    assert.equal(leaf.serialNumber, '1234')
  })

  await t.test('should record raw tls.connect handshakes', async (t) => {
    const { agent, rsa } = t.nr
    const socket = await rawConnect({ host: '127.0.0.1', port: rsa.port, servername: 'localhost', ca: certs.ca })
    socket.destroy()

    const [details] = eventsOf(agent, 'SSLConnectionDetails')
    assert.equal(details.peerHostName, 'localhost')
    assert.equal(details.peerPort, rsa.port)
  })

  await t.test('should record the legacy tls.connect(port, host) signature', async (t) => {
    const { agent, rsa } = t.nr
    const socket = await new Promise((resolve, reject) => {
      const s = tls.connect(rsa.port, 'localhost', { ca: certs.ca }, () => resolve(s))
      s.on('error', reject)
    })
    socket.destroy()

    const [details] = eventsOf(agent, 'SSLConnectionDetails')
    assert.equal(details.peerHostName, 'localhost')
    assert.equal(details.peerPort, rsa.port)
  })

  await t.test('should record http2.connect handshakes', async (t) => {
    const { agent, rsa } = t.nr
    const server = http2.createSecureServer({ key: certs.rsa.key, cert: certs.rsa.chain })
    server.on('stream', (stream) => stream.respond({ ':status': 200 }, { endStream: true }))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    const { port } = server.address()

    const session = http2.connect(`https://localhost:${port}`, { ca: certs.ca })
    const status = await new Promise((resolve, reject) => {
      session.on('error', reject)
      const request = session.request({ ':path': '/' })
      request.on('response', (headers) => resolve(headers[':status']))
      request.on('error', reject)
      request.end()
    })
    session.close()

    assert.equal(status, 200)
    const details = eventsOf(agent, 'SSLConnectionDetails')
    assert.equal(details.length, 1)
    assert.equal(details[0].peerHostName, 'localhost')
    assert.equal(details[0].peerPort, port)
    assert.notEqual(port, rsa.port)
  })

  await t.test('should record one connection details event across clients and repeats in a window', async (t) => {
    const { agent, rsa } = t.nr
    for (let i = 0; i < 3; i++) {
      await get(`https://localhost:${rsa.port}/`, { ca: certs.ca, agent: false })
    }

    assert.equal(eventsOf(agent, 'SSLConnectionDetails').length, 1)
    assert.equal(eventsOf(agent, 'SSLPeerCertificate').length, 2)
  })

  await t.test('should not break the connection when the aggregator throws', async (t) => {
    const { agent, rsa } = t.nr
    agent.customEventAggregator.add = () => { throw new Error('boom') }

    assert.equal(await get(`https://localhost:${rsa.port}/`, { ca: certs.ca }), 200)
  })

  await t.test('should record nothing when custom events are disabled', async (t) => {
    const { agent, rsa } = t.nr
    agent.config.custom_insights_events.enabled = false

    assert.equal(await get(`https://localhost:${rsa.port}/`, { ca: certs.ca }), 200)
    assert.equal(agent.customEventAggregator.length, 0)
  })
})

test('with high security mode', async (t) => {
  t.beforeEach((ctx) => setup(ctx, { high_security: true, tls_instrumentation: { enabled: true } }))
  t.afterEach(teardown)

  await t.test('should record nothing', async (t) => {
    const { agent, rsa } = t.nr
    assert.equal(await get(`https://localhost:${rsa.port}/`, { ca: certs.ca }), 200)
    assert.equal(agent.customEventAggregator.length, 0)
  })
})

test('without tls_instrumentation.enabled', async (t) => {
  t.beforeEach((ctx) => setup(ctx))
  t.afterEach(teardown)

  await t.test('should leave tls.connect untouched and record nothing', async (t) => {
    const { agent, rsa } = t.nr
    assert.equal(tls.connect[symbols.unwrap], undefined)
    assert.equal(shimmer._subscribers['nr:tls'], undefined)

    assert.equal(await get(`https://localhost:${rsa.port}/`, { ca: certs.ca }), 200)
    assert.equal(agent.customEventAggregator.length, 0)
  })
})
