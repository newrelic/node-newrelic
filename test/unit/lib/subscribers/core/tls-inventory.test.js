/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const test = require('node:test')
const tls = require('node:tls')

const helper = require('#testlib/agent_helper.js')
const { generateCerts, startTlsServer } = require('#testlib/tls-certs.js')
const TlsInventory = require('#agentlib/subscribers/core/tls-inventory.js')
const logger = require('#agentlib/logger.js')

const connect = tls.connect

async function handshake({ inventory, port, certs, options = {} }) {
  const socket = connect({ host: 'localhost', port, ca: certs.ca, ...options })
  const args = [{ host: 'localhost', port, ...options }]
  inventory.watch(socket, args)
  await new Promise((resolve, reject) => {
    socket.once('secureConnect', resolve)
    socket.once('error', reject)
  })
  return socket
}

function eventsOf(agent, type) {
  return agent.customEventAggregator.events.toArray()
    .filter(([intrinsics]) => intrinsics.type === type)
    .map(([, attributes]) => attributes)
}

function stubSocket(socket) {
  const snapshot = {
    cipher: socket.getCipher(),
    protocol: socket.getProtocol(),
    certificate: socket.getPeerCertificate(),
    chain: socket.getPeerCertificate(true)
  }
  const stub = new EventEmitter()
  Object.assign(stub, {
    getCipher: () => snapshot.cipher,
    getProtocol: () => snapshot.protocol,
    getPeerCertificate: (detailed) => (detailed ? snapshot.chain : snapshot.certificate),
    getEphemeralKeyInfo: () => { return { type: 'ECDH', name: 'X25519', size: 253 } }
  })
  return stub
}

async function snapshotOf({ inventory, agent, port, certs }) {
  const real = await handshake({ inventory, port, certs })
  const template = stubSocket(real)
  real.destroy()
  inventory.flush()
  agent.customEventAggregator.clear()
  return template
}

test('TlsInventory', async (t) => {
  const certs = generateCerts()
  const servers = {
    rsa: await startTlsServer(certs.rsa),
    ec: await startTlsServer(certs.ec)
  }

  t.after(() => {
    servers.rsa.server.close()
    servers.ec.server.close()
  })

  t.beforeEach((ctx) => {
    const agent = helper.loadMockedAgent({ tls_instrumentation: { enabled: true } })
    agent.config.entity_guid = 'ENTITY-GUID'
    const inventory = new TlsInventory({ agent, logger })
    ctx.nr = { agent, inventory }
  })

  t.afterEach((ctx) => {
    ctx.nr.inventory.stop()
    helper.unloadAgent(ctx.nr.agent)
  })

  await t.test('should record connection details and the certificate chain for an RSA-3072 leaf', async (t) => {
    const { agent, inventory } = t.nr
    const socket = await handshake({ inventory, port: servers.rsa.port, certs })
    socket.destroy()
    inventory.flush()

    const [details, ...rest] = eventsOf(agent, 'SSLConnectionDetails')
    assert.equal(rest.length, 0)
    assert.equal(details.peerHostName, 'localhost')
    assert.equal(details.peerPort, servers.rsa.port)
    assert.equal(details.protocolVersion, 'TLSv1.3')
    assert.match(details.cipherSuite, /^TLS_/)
    assert.equal(details.principalName, 'CN=localhost,OU=Platform,O=Acme\\, Inc.,C=US')
    assert.ok(!('keyExchangeGroup' in details) || typeof details.keyExchangeGroup === 'string')
    assert.equal(details.language, 'nodejs')
    assert.equal(details.host, agent.config.getDisplayHost())
    assert.equal(details.entityGuid, 'ENTITY-GUID')

    const certificates = eventsOf(agent, 'SSLPeerCertificate').sort((a, b) => a.sequence - b.sequence)
    assert.equal(certificates.length, 2)
    const [leaf, root] = certificates
    assert.equal(leaf.sequence, 0)
    assert.equal(leaf.serialNumber, 'abc')
    assert.equal(leaf.principalName, details.principalName)
    assert.equal(leaf.issuerName, 'CN=Test Root CA,O=Test Root')
    assert.equal(leaf.keyAlgorithm, 'RSA')
    assert.equal(leaf.keySize, 3072)
    assert.equal(leaf.signatureAlgorithm, 'ecdsa-with-SHA384')
    assert.equal(leaf.peerHostName, 'localhost')
    assert.equal(leaf.peerPort, servers.rsa.port)
    assert.equal(leaf.language, 'nodejs')
    assert.equal(leaf.entityGuid, 'ENTITY-GUID')
    assert.ok(Number.isInteger(leaf.expiresEpochMillis))
    assert.ok(leaf.expirationInMillis > 0 && leaf.expirationInMillis <= leaf.expiresEpochMillis - Date.now() + 1000)

    assert.equal(root.sequence, 1)
    assert.equal(root.principalName, 'CN=Test Root CA,O=Test Root')
    assert.equal(root.keyAlgorithm, 'EC')
    assert.equal(root.keySize, 384)
  })

  await t.test('should describe an EC P-384 leaf', async (t) => {
    const { agent, inventory } = t.nr
    const socket = await handshake({ inventory, port: servers.ec.port, certs })
    socket.destroy()
    inventory.flush()

    const [leaf] = eventsOf(agent, 'SSLPeerCertificate').filter((event) => event.sequence === 0)
    assert.equal(leaf.keyAlgorithm, 'EC')
    assert.equal(leaf.keySize, 384)
    assert.equal(leaf.serialNumber, '1234')
    assert.equal(leaf.principalName, 'CN=localhost')
  })

  await t.test('should report a named key exchange group from a real TLS 1.2 handshake', async (t) => {
    const { agent, inventory } = t.nr
    const socket = await handshake({ inventory, port: servers.rsa.port, certs, options: { maxVersion: 'TLSv1.2' } })
    socket.destroy()
    inventory.flush()

    const [details] = eventsOf(agent, 'SSLConnectionDetails')
    assert.equal(details.protocolVersion, 'TLSv1.2')
    assert.match(details.keyExchangeGroup, /^[A-Za-z0-9_-]+$/)
  })

  await t.test('should leave the peer certificate readable by the application', async (t) => {
    const { inventory } = t.nr
    const socket = await handshake({ inventory, port: servers.rsa.port, certs })
    assert.ok(socket.getPeerCertificate(true).raw)
    assert.ok(socket.getPeerCertificate().raw)
    socket.destroy()
  })

  await t.test('should record the key exchange group when the handshake exposes one', async (t) => {
    const { agent, inventory } = t.nr
    const socket = await snapshotOf({ inventory, agent, port: servers.rsa.port, certs })
    inventory.watch(socket, [{ host: 'localhost', port: 4444 }])
    socket.emit('secureConnect')
    inventory.flush()

    assert.equal(eventsOf(agent, 'SSLConnectionDetails')[0].keyExchangeGroup, 'X25519')
  })

  await t.test('should omit unknown values instead of recording placeholders', async (t) => {
    const { agent, inventory } = t.nr
    const socket = connect({ host: '127.0.0.1', port: servers.ec.port, ca: certs.ca, servername: '' })
    inventory.watch(socket, [{ port: servers.ec.port }])
    await new Promise((resolve) => socket.once('secureConnect', resolve))
    socket.destroy()
    inventory.flush()

    const [details] = eventsOf(agent, 'SSLConnectionDetails')
    assert.ok(!('peerHostName' in details))
    assert.equal(details.peerPort, servers.ec.port)
  })

  await t.test('should not record the same connection twice in one window', async (t) => {
    const { agent, inventory } = t.nr
    for (let i = 0; i < 3; i++) {
      const socket = await handshake({ inventory, port: servers.rsa.port, certs })
      socket.destroy()
    }
    inventory.flush()

    assert.equal(eventsOf(agent, 'SSLConnectionDetails').length, 1)
    assert.equal(eventsOf(agent, 'SSLPeerCertificate').length, 2)
  })

  await t.test('should record a repeated connection again in the next window', async (t) => {
    const { agent, inventory } = t.nr
    for (let i = 0; i < 2; i++) {
      const socket = await handshake({ inventory, port: servers.rsa.port, certs })
      socket.destroy()
      inventory.flush()
    }

    assert.equal(eventsOf(agent, 'SSLConnectionDetails').length, 2)
  })

  await t.test('should cap each event type at 1000 per window', async (t) => {
    const { agent, inventory } = t.nr
    const template = await snapshotOf({ inventory, agent, port: servers.rsa.port, certs })

    for (let port = 10000; port < 11200; port++) {
      const socket = Object.assign(new EventEmitter(), template)
      inventory.watch(socket, [{ host: 'localhost', port }])
      socket.emit('secureConnect')
    }
    inventory.flush()

    const added = agent.customEventAggregator.events.toArray()
    assert.equal(added.filter(([i]) => i.type === 'SSLConnectionDetails').length, 1000)
    assert.equal(added.filter(([i]) => i.type === 'SSLPeerCertificate').length, 1000)
  })

  await t.test('should truncate strings to 4096 characters', async (t) => {
    const { agent, inventory } = t.nr
    const socket = await snapshotOf({ inventory, agent, port: servers.rsa.port, certs })
    inventory.watch(socket, [{ host: 'h'.repeat(5000), port: 443 }])
    socket.emit('secureConnect')
    inventory.flush()

    const [details] = eventsOf(agent, 'SSLConnectionDetails')
    assert.equal(details.peerHostName.length, 4096)
  })

  await t.test('should record nothing in high security mode', async (t) => {
    const { agent, inventory } = t.nr
    agent.config.high_security = true
    const socket = await handshake({ inventory, port: servers.rsa.port, certs })
    socket.destroy()
    inventory.flush()

    assert.equal(agent.customEventAggregator.length, 0)
  })

  await t.test('should record nothing when custom events are disabled', async (t) => {
    const { agent, inventory } = t.nr
    for (const disable of [
      () => { agent.config.custom_insights_events.enabled = false },
      () => { agent.config.api.custom_events_enabled = false }
    ]) {
      disable()
      const socket = await handshake({ inventory, port: servers.rsa.port, certs })
      socket.destroy()
      inventory.flush()
      assert.equal(agent.customEventAggregator.length, 0)
      agent.config.custom_insights_events.enabled = true
      agent.config.api.custom_events_enabled = true
    }
  })

  await t.test('should drop staged events when recording is turned off before the window closes', async (t) => {
    const { agent, inventory } = t.nr
    const socket = await handshake({ inventory, port: servers.rsa.port, certs })
    socket.destroy()
    agent.config.high_security = true
    inventory.flush()

    assert.equal(agent.customEventAggregator.length, 0)
  })

  await t.test('should skip the collector connection', async (t) => {
    const { agent, inventory } = t.nr
    agent.config.host = 'localhost'
    const socket = await handshake({ inventory, port: servers.rsa.port, certs })
    socket.destroy()
    inventory.flush()

    assert.equal(agent.customEventAggregator.length, 0)
  })

  await t.test('should not throw into the connection when the aggregator throws', async (t) => {
    const { agent, inventory } = t.nr
    agent.customEventAggregator.add = () => { throw new Error('boom') }
    const socket = await handshake({ inventory, port: servers.rsa.port, certs })
    assert.doesNotThrow(() => inventory.flush())
    assert.equal(socket.authorized, true)
    socket.destroy()
  })

  await t.test('should not throw into the connection when reading the socket throws', async (t) => {
    const { inventory } = t.nr
    const socket = new EventEmitter()
    socket.getCipher = () => { throw new Error('boom') }
    inventory.watch(socket, [{ host: 'localhost', port: 1 }])
    assert.doesNotThrow(() => socket.emit('secureConnect'))
  })

  await t.test('should not throw when given something that is not a socket', (t) => {
    const { inventory } = t.nr
    assert.doesNotThrow(() => inventory.watch(undefined, undefined))
    assert.doesNotThrow(() => inventory.watch({}, []))
  })
})
