/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const assert = require('node:assert')
const crypto = require('node:crypto')
const { X509Certificate } = crypto
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const test = require('node:test')
const tls = require('node:tls')

const helper = require('#testlib/agent_helper.js')
const { generateCerts, startTlsServer } = require('#testlib/tls-certs.js')
const TlsInventory = require('#agentlib/subscribers/core/tls-inventory.js')

const { distinguishedName } = TlsInventory
const logger = require('#agentlib/logger.js')
const ownHosts = require('#agentlib/collector/own-hosts.js')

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

function clone(template, extra = {}) {
  const { getCipher, getProtocol, getPeerCertificate, getEphemeralKeyInfo } = template
  return Object.assign(new EventEmitter(), { getCipher, getProtocol, getPeerCertificate, getEphemeralKeyInfo }, extra)
}

async function snapshotOf({ inventory, agent, port, certs }) {
  const real = await handshake({ inventory, port, certs })
  const template = stubSocket(real)
  real.destroy()
  inventory.stop()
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
    fs.rmSync(certs.dir, { recursive: true, force: true })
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

    assert.equal(eventsOf(agent, 'SSLConnectionDetails')[0].keyExchangeGroup, 'x25519')
  })

  await t.test('should fall back to the address connected to when there is no host or SNI name', async (t) => {
    const { agent, inventory } = t.nr
    const socket = connect({ host: '127.0.0.1', port: servers.ec.port, ca: certs.ca, servername: '' })
    inventory.watch(socket, [{ port: servers.ec.port }])
    await new Promise((resolve) => socket.once('secureConnect', resolve))
    socket.destroy()

    const [details] = eventsOf(agent, 'SSLConnectionDetails')
    assert.equal(details.peerHostName, '127.0.0.1')
    assert.equal(details.peerPort, servers.ec.port)
  })

  await t.test('should not record the same connection twice in one window', async (t) => {
    const { agent, inventory } = t.nr
    for (let i = 0; i < 3; i++) {
      const socket = await handshake({ inventory, port: servers.rsa.port, certs })
      socket.destroy()
    }

    assert.equal(eventsOf(agent, 'SSLConnectionDetails').length, 1)
    assert.equal(eventsOf(agent, 'SSLPeerCertificate').length, 2)
  })

  await t.test('should record a repeated connection again after an hour', async (t) => {
    const { agent, inventory } = t.nr
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    for (let i = 0; i < 2; i++) {
      const socket = await handshake({ inventory, port: servers.rsa.port, certs })
      socket.destroy()
      t.mock.timers.tick(60 * 60 * 1000)
    }

    assert.equal(eventsOf(agent, 'SSLConnectionDetails').length, 2)
  })

  await t.test('should cap each event type at 100 per hour', async (t) => {
    const { agent, inventory } = t.nr
    const template = await snapshotOf({ inventory, agent, port: servers.rsa.port, certs })

    for (let port = 10000; port < 10150; port++) {
      const socket = clone(template)
      inventory.watch(socket, [{ host: 'localhost', port }])
      socket.emit('secureConnect')
    }

    const added = agent.customEventAggregator.events.toArray()
    assert.equal(added.filter(([i]) => i.type === 'SSLConnectionDetails').length, 100)
    assert.equal(added.filter(([i]) => i.type === 'SSLPeerCertificate').length, 100)
  })

  await t.test('should truncate strings to 4096 characters', async (t) => {
    const { agent, inventory } = t.nr
    const socket = await snapshotOf({ inventory, agent, port: servers.rsa.port, certs })
    inventory.watch(socket, [{ host: 'h'.repeat(5000), port: 443 }])
    socket.emit('secureConnect')

    const [details] = eventsOf(agent, 'SSLConnectionDetails')
    assert.equal(details.peerHostName.length, 4096)
  })

  await t.test('should record nothing in high security mode', async (t) => {
    const { agent, inventory } = t.nr
    agent.config.high_security = true
    const socket = await handshake({ inventory, port: servers.rsa.port, certs })
    socket.destroy()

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
      assert.equal(agent.customEventAggregator.length, 0)
      agent.config.custom_insights_events.enabled = true
      agent.config.api.custom_events_enabled = true
    }
  })

  await t.test('should skip hosts the collector calls have used, such as a preconnect redirect host', async (t) => {
    const { agent, inventory } = t.nr
    ownHosts.add('redirect.collector.test')
    const socket = await snapshotOf({ inventory, agent, port: servers.rsa.port, certs })
    inventory.watch(socket, [{ host: 'redirect.collector.test', port: 443 }])
    socket.emit('secureConnect')
    inventory.watch(clone(socket), [{ host: '127.0.0.1', servername: 'redirect.collector.test', port: 443 }])

    assert.equal(socket.listenerCount('secureConnect'), 0)
    assert.equal(agent.customEventAggregator.length, 0)
  })

  await t.test('should prefer the SNI name over the host', async (t) => {
    const { agent, inventory } = t.nr
    const socket = await snapshotOf({ inventory, agent, port: servers.rsa.port, certs })
    inventory.watch(socket, [{ host: '127.0.0.1', servername: 'sni.example', port: 443 }])
    socket.emit('secureConnect')

    assert.equal(eventsOf(agent, 'SSLConnectionDetails')[0].peerHostName, 'sni.example')
  })

  await t.test('should map runtime group names to IANA names and omit non-groups', async (t) => {
    const { agent, inventory } = t.nr
    const template = await snapshotOf({ inventory, agent, port: servers.rsa.port, certs })
    const expected = { prime256v1: 'secp256r1', X25519: 'x25519', secp384r1: 'secp384r1', X25519MLKEM768: 'X25519MLKEM768', ffdhe2048: undefined }
    let port = 20000
    for (const [runtime, iana] of Object.entries(expected)) {
      const socket = clone(template, { getEphemeralKeyInfo: () => { return { name: runtime } } })
      inventory.watch(socket, [{ host: 'localhost', port }])
      socket.emit('secureConnect')
      const details = eventsOf(agent, 'SSLConnectionDetails').find((event) => event.peerPort === port)
      assert.equal(details.keyExchangeGroup, iana, runtime)
      port++
    }
  })

  await t.test('should join multi-valued RDNs with + and no spaces', async (t) => {
    const { agent, inventory } = t.nr
    const multi = await startTlsServer(certs.multi)
    const socket = await handshake({ inventory, port: multi.port, certs })
    socket.destroy()
    multi.server.close()

    const [details] = eventsOf(agent, 'SSLConnectionDetails')
    assert.equal(details.principalName, 'OU=Dept+CN=localhost,C=US')
  })

  await t.test('should write the golden certificate subject exactly', () => {
    const pem = fs.readFileSync(path.join(__dirname, 'fixtures', 'golden-dn-cert.pem'))
    const cert = new X509Certificate(pem)
    assert.equal(distinguishedName(cert.subject), 'OU=Dept+CN=localhost,O=Café,emailAddress=a@x.test,C=US')
    assert.equal(distinguishedName(cert.issuer), 'OU=Dept+CN=localhost,O=Café,emailAddress=a@x.test,C=US')
  })

  await t.test('should write unlisted attribute names as dotted OIDs', () => {
    assert.equal(distinguishedName('title=Dr\nCN=a + street=x'), 'CN=a+STREET=x,2.5.4.12=Dr')
  })

  await t.test('should still record app connections to the configured proxy host', async (t) => {
    const { agent, inventory } = t.nr
    agent.config.proxy_host = 'localhost'
    const socket = await handshake({ inventory, port: servers.rsa.port, certs })
    socket.destroy()

    assert.equal(eventsOf(agent, 'SSLConnectionDetails').length, 1)
  })

  await t.test('should do no work once both hourly caps are reached', async (t) => {
    const { agent, inventory } = t.nr
    const template = await snapshotOf({ inventory, agent, port: servers.rsa.port, certs })
    for (let port = 30000; port < 30100; port++) {
      const socket = clone(template)
      inventory.watch(socket, [{ host: 'localhost', port }])
      socket.emit('secureConnect')
    }

    let reads = 0
    const late = clone(template, {
      getPeerCertificate: () => {
        reads++
        return template.getPeerCertificate()
      }
    })
    inventory.watch(late, [{ host: 'localhost', port: 31000 }])
    late.emit('secureConnect')

    assert.equal(late.listenerCount('secureConnect'), 0)
    assert.equal(reads, 0)
  })

  await t.test('should skip the security agent validator host', async (t) => {
    const { agent, inventory } = t.nr
    agent.config.security.validator_service_url = 'wss://localhost:8443/path'
    const socket = await handshake({ inventory, port: servers.rsa.port, certs })
    socket.destroy()

    assert.equal(agent.customEventAggregator.length, 0)
  })

  await t.test('should skip the default validator host when the URL is empty', async (t) => {
    const { agent, inventory } = t.nr
    agent.config.security.validator_service_url = ''
    const socket = clone(await snapshotOf({ inventory, agent, port: servers.rsa.port, certs }))
    inventory.watch(socket, [{ host: 'csec.nr-data.net', port: 443 }])

    assert.equal(socket.listenerCount('secureConnect'), 0)
  })

  await t.test('should not throw on a malformed validator URL', async (t) => {
    const { agent, inventory } = t.nr
    agent.config.security.validator_service_url = 'not a url'
    const socket = await handshake({ inventory, port: servers.rsa.port, certs })
    socket.destroy()

    assert.equal(eventsOf(agent, 'SSLConnectionDetails').length, 1)
  })

  await t.test('should emit a chain whole or not at all when the certificate cap is near', async (t) => {
    const { agent, inventory } = t.nr
    const rsa = await snapshotOf({ inventory, agent, port: servers.rsa.port, certs })
    const ec = await snapshotOf({ inventory, agent, port: servers.ec.port, certs })
    const rsaChain = rsa.getPeerCertificate(true)
    const ecChain = ec.getPeerCertificate(true)
    const longChain = { ...rsaChain, issuerCertificate: ecChain }
    const long = clone(rsa, { getPeerCertificate: (detailed) => (detailed ? longChain : rsaChain) })

    const record = (socket, port) => {
      inventory.watch(socket, [{ host: 'localhost', port }])
      socket.emit('secureConnect')
    }
    for (let port = 40000; port < 40049; port++) {
      record(clone(rsa), port)
    }
    assert.equal(eventsOf(agent, 'SSLPeerCertificate').length, 98)

    record(long, 41000)
    assert.equal(eventsOf(agent, 'SSLConnectionDetails').length, 50)
    assert.equal(eventsOf(agent, 'SSLPeerCertificate').length, 98)

    record(clone(rsa), 41001)
    assert.equal(eventsOf(agent, 'SSLConnectionDetails').length, 51)
    assert.equal(eventsOf(agent, 'SSLPeerCertificate').length, 98, 'a skipped chain spends the rest of the certificate budget')
  })

  await t.test('should skip the collector connection', async (t) => {
    const { agent, inventory } = t.nr
    agent.config.host = 'localhost'
    const socket = await handshake({ inventory, port: servers.rsa.port, certs })
    socket.destroy()

    assert.equal(agent.customEventAggregator.length, 0)
  })

  await t.test('should not throw into the connection when the aggregator throws', async (t) => {
    const { agent, inventory } = t.nr
    agent.customEventAggregator.add = () => { throw new Error('boom') }
    const socket = await handshake({ inventory, port: servers.rsa.port, certs })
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

  await t.test('should log a failure and not throw when the agent has no config', () => {
    const debugCalls = []
    const inventory = new TlsInventory({ agent: {}, logger: { debug: (...args) => debugCalls.push(args) } })
    const socket = new EventEmitter()

    assert.doesNotThrow(() => inventory.watch(socket, [{ host: 'localhost', port: 1 }]))
    assert.equal(socket.listenerCount('secureConnect'), 0)
    assert.equal(debugCalls.length, 1)
    assert.equal(debugCalls[0][1], 'Unable to record TLS connection details.')
  })

  await t.test('should log only the first recording failure', (t) => {
    const { agent } = t.nr
    const debugCalls = []
    const inventory = new TlsInventory({ agent, logger: { debug: (...args) => debugCalls.push(args) } })
    for (const port of [1, 2]) {
      const socket = new EventEmitter()
      socket.getCipher = () => { throw new Error('boom') }
      inventory.watch(socket, [{ host: 'localhost', port }])
      socket.emit('secureConnect')
    }

    assert.equal(debugCalls.length, 1)
    assert.equal(debugCalls[0][1], 'Unable to record TLS connection details.')
  })

  await t.test('should record nothing when high security mode is turned on before the handshake completes', async (t) => {
    const { agent, inventory } = t.nr
    const template = await snapshotOf({ inventory, agent, port: servers.rsa.port, certs })
    const socket = clone(template)
    inventory.watch(socket, [{ host: 'localhost', port: 50000 }])
    agent.config.high_security = true
    socket.emit('secureConnect')

    assert.equal(agent.customEventAggregator.length, 0)
  })

  await t.test('should drop a handshake that completes after the hourly caps are reached', async (t) => {
    const { agent, inventory } = t.nr
    const template = await snapshotOf({ inventory, agent, port: servers.rsa.port, certs })
    const pending = clone(template)
    inventory.watch(pending, [{ host: 'localhost', port: 50001 }])
    for (let port = 50002; port < 50102; port++) {
      const socket = clone(template)
      inventory.watch(socket, [{ host: 'localhost', port }])
      socket.emit('secureConnect')
    }
    const before = agent.customEventAggregator.length

    pending.emit('secureConnect')

    assert.equal(agent.customEventAggregator.length, before)
    assert.equal(eventsOf(agent, 'SSLConnectionDetails').length, 100)
  })

  await t.test('should record nothing for a handshake with no peer certificate, and not remember it', async (t) => {
    const { agent, inventory } = t.nr
    const template = await snapshotOf({ inventory, agent, port: servers.rsa.port, certs })
    const anonymous = clone(template, { getPeerCertificate: () => { return {} } })
    inventory.watch(anonymous, [{ host: 'localhost', port: 50200 }])
    anonymous.emit('secureConnect')
    assert.equal(agent.customEventAggregator.length, 0)

    const socket = clone(template)
    inventory.watch(socket, [{ host: 'localhost', port: 50200 }])
    socket.emit('secureConnect')
    assert.equal(eventsOf(agent, 'SSLConnectionDetails').length, 1)
  })

  await t.test('should read the host from the options when called with a port and options', async (t) => {
    const { agent, inventory } = t.nr
    const socket = clone(await snapshotOf({ inventory, agent, port: servers.rsa.port, certs }))
    inventory.watch(socket, [443, { host: 'options.example' }])
    socket.emit('secureConnect')

    const [details] = eventsOf(agent, 'SSLConnectionDetails')
    assert.equal(details.peerHostName, 'options.example')
    assert.equal(details.peerPort, 443)
  })

  await t.test('should not count toward the application\'s secureConnect listener limit', async (t) => {
    const { inventory } = t.nr
    const warnings = []
    const onWarning = (warning) => warnings.push(warning.name)
    process.on('warning', onWarning)
    t.after(() => process.off('warning', onWarning))

    const socket = connect({ host: 'localhost', port: servers.rsa.port, ca: certs.ca })
    inventory.watch(socket, [{ host: 'localhost', port: servers.rsa.port }])
    for (let i = 0; i < 9; i++) {
      socket.on('secureConnect', () => {})
    }
    // The tenth application listener, so the agent's would be the eleventh.
    await new Promise((resolve, reject) => {
      socket.once('secureConnect', resolve)
      socket.once('error', reject)
    })
    await new Promise((resolve) => setImmediate(resolve))
    socket.destroy()

    assert.deepEqual(warnings, [])
    assert.equal(socket.getMaxListeners(), 10, 'the limit goes back once the agent\'s listener has run')
  })

  await t.test('should leave a limit the application changed, and an unlimited one, alone', (t) => {
    const { inventory } = t.nr
    const changed = new EventEmitter()
    inventory.watch(changed, [{ host: 'localhost', port: 1 }])
    changed.setMaxListeners(20)
    changed.emit('secureConnect')
    assert.equal(changed.getMaxListeners(), 20)

    const unlimited = new EventEmitter()
    unlimited.setMaxListeners(0)
    inventory.watch(unlimited, [{ host: 'localhost', port: 2 }])
    assert.equal(unlimited.getMaxListeners(), 0)
    unlimited.emit('secureConnect')
    assert.equal(unlimited.getMaxListeners(), 0)
  })

  await t.test('should record a handshake the application destroys in its own callback', async (t) => {
    const { agent, inventory } = t.nr
    const order = []
    const socket = await new Promise((resolve, reject) => {
      const s = connect({ host: 'localhost', port: servers.rsa.port, ca: certs.ca }, () => {
        order.push(`app callback saw ${eventsOf(agent, 'SSLConnectionDetails').length} events`)
        s.destroy()
        resolve(s)
      })
      inventory.watch(s, [{ host: 'localhost', port: servers.rsa.port }])
      s.on('secureConnect', () => order.push('app listener'))
      s.on('error', reject)
    })

    assert.deepEqual(order, ['app callback saw 1 events', 'app listener'])
    assert.equal(socket.destroyed, true)
    assert.equal(eventsOf(agent, 'SSLPeerCertificate').length, 2)
  })

  await t.test('should format an empty or missing distinguished name as an empty string', () => {
    assert.equal(distinguishedName(undefined), '')
    assert.equal(distinguishedName(''), '')
  })

  await t.test('should record a certificate with an empty subject', async (t) => {
    const { agent, inventory } = t.nr
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-tls-empty-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-keyout', 'k.pem', '-out', 'c.pem', '-subj', '/', '-days', '2', '-addext', 'subjectAltName=critical,DNS:localhost'], { cwd: dir, stdio: 'pipe' })
    const server = await startTlsServer({ key: fs.readFileSync(path.join(dir, 'k.pem'), 'utf8'), chain: fs.readFileSync(path.join(dir, 'c.pem'), 'utf8') })
    t.after(() => server.server.close())

    const socket = await handshake({ inventory, port: server.port, certs, options: { ca: undefined, rejectUnauthorized: false } })
    socket.destroy()

    const [details] = eventsOf(agent, 'SSLConnectionDetails')
    assert.equal(details.principalName, '')
    const [leaf] = eventsOf(agent, 'SSLPeerCertificate')
    assert.equal(leaf.principalName, '')
    assert.equal(leaf.issuerName, '')
  })

  await t.test('should parse the validator URL once and notice when it changes', async (t) => {
    const { agent, inventory } = t.nr
    const template = clone(await snapshotOf({ inventory, agent, port: servers.rsa.port, certs }))
    const Original = globalThis.URL
    let parses = 0
    globalThis.URL = class extends Original {
      constructor(...args) {
        super(...args)
        parses++
      }
    }
    t.after(() => { globalThis.URL = Original })

    const listening = (host) => {
      const socket = clone(template)
      inventory.watch(socket, [{ host, port: 443 }])
      return socket.listenerCount('secureConnect') === 1
    }

    agent.config.security.validator_service_url = 'wss://first.example/path'
    assert.equal(listening('first.example'), false)
    assert.equal(listening('first.example'), false)
    assert.equal(listening('other.example'), true)
    assert.equal(parses, 1)

    agent.config.security.validator_service_url = 'wss://second.example/path'
    assert.equal(listening('first.example'), true)
    assert.equal(listening('second.example'), false)
    assert.equal(parses, 2)
  })

  await t.test('should read only the leaf once the certificate budget is spent', async (t) => {
    const { agent, inventory } = t.nr
    const template = await snapshotOf({ inventory, agent, port: servers.rsa.port, certs })
    for (let port = 60000; port < 60050; port++) {
      const socket = clone(template)
      inventory.watch(socket, [{ host: 'localhost', port }])
      socket.emit('secureConnect')
    }
    assert.equal(eventsOf(agent, 'SSLPeerCertificate').length, 100)

    const Original = crypto.X509Certificate
    let parses = 0
    crypto.X509Certificate = class extends Original {
      constructor(...args) {
        super(...args)
        parses++
      }
    }
    t.after(() => { crypto.X509Certificate = Original })
    const detailedReads = []
    const late = clone(template, {
      getPeerCertificate: (detailed) => {
        detailedReads.push(detailed)
        return template.getPeerCertificate(detailed)
      }
    })
    inventory.watch(late, [{ host: 'localhost', port: 61000 }])
    late.emit('secureConnect')

    assert.equal(eventsOf(agent, 'SSLConnectionDetails').length, 51)
    assert.equal(eventsOf(agent, 'SSLPeerCertificate').length, 100)
    assert.equal(parses, 1)
    assert.deepEqual(detailedReads, [undefined])
  })
})
