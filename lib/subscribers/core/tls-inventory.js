/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const crypto = require('node:crypto')

const WINDOW_MS = 5000
const MAX_EVENTS_PER_TYPE = 1000
const MAX_STRING_LENGTH = 4096
const MAX_CHAIN_LENGTH = 16

const CONNECTION_EVENT = 'SSLConnectionDetails'
const CERTIFICATE_EVENT = 'SSLPeerCertificate'

/* eslint-disable sonarjs/no-hardcoded-ip */
const SIGNATURE_NAMES = {
  '1.2.840.113549.1.1.5': 'sha1WithRSAEncryption',
  '1.2.840.113549.1.1.11': 'sha256WithRSAEncryption',
  '1.2.840.113549.1.1.12': 'sha384WithRSAEncryption',
  '1.2.840.113549.1.1.13': 'sha512WithRSAEncryption',
  '1.2.840.113549.1.1.10': 'rsassaPss',
  '1.2.840.10045.4.3.2': 'ecdsa-with-SHA256',
  '1.2.840.10045.4.3.3': 'ecdsa-with-SHA384',
  '1.2.840.10045.4.3.4': 'ecdsa-with-SHA512',
  '1.3.101.112': 'ED25519',
  '1.3.101.113': 'ED448'
}
/* eslint-enable sonarjs/no-hardcoded-ip */

const KEY_NAMES = { rsa: 'RSA', ec: 'EC', ed25519: 'Ed25519', ed448: 'Ed448', dsa: 'DSA' }

/**
 * Collects an inventory of the TLS connections an application opens and
 * reports it as `SSLConnectionDetails` and `SSLPeerCertificate` custom events.
 *
 * Events are staged for one window and handed to the agent's custom event
 * aggregator when the window closes. That lets `expirationInMillis` be computed
 * at flush time, and bounds both the number of events and the memory the
 * inventory holds. The window timer only runs while something is staged and
 * never keeps the process alive.
 */
class TlsInventory {
  #agent
  #logger
  #seen = new Set()
  #pending = { [CONNECTION_EVENT]: new Map(), [CERTIFICATE_EVENT]: new Map() }
  #timer = null
  #failureLogged = false

  /**
   * @param {object} params Constructor parameters.
   * @param {object} params.agent The New Relic agent.
   * @param {object} params.logger An agent logger.
   */
  constructor({ agent, logger }) {
    this.#agent = agent
    this.#logger = logger
  }

  /**
   * Whether the agent's configuration allows custom events to be recorded.
   *
   * @returns {boolean} `true` when events may be recorded.
   */
  get recording() {
    const config = this.#agent.config
    return config.high_security !== true &&
      config.api?.custom_events_enabled !== false &&
      config.custom_insights_events?.enabled !== false
  }

  /**
   * Attaches to a socket returned by `tls.connect` and records its handshake
   * once it completes. Never throws.
   *
   * @param {object} socket The `TLSSocket` returned by `tls.connect`.
   * @param {Array} args The arguments `tls.connect` was called with.
   */
  watch(socket, args) {
    try {
      if (!this.recording || typeof socket?.once !== 'function') {
        return
      }

      const target = targetOf(args)
      if (this.#isAgentTraffic(target)) {
        return
      }

      socket.once('secureConnect', () => {
        try {
          this.#record(socket, target)
        } catch (error) {
          this.#fail(error)
        }
      })
    } catch (error) {
      this.#fail(error)
    }
  }

  /**
   * Moves everything staged in the current window to the custom event
   * aggregator and starts a new window.
   */
  flush() {
    this.#seen.clear()
    const recording = this.recording
    for (const [type, staged] of Object.entries(this.#pending)) {
      if (recording) {
        for (const { attributes, timestamp } of staged.values()) {
          try {
            this.#emit(type, attributes, timestamp)
          } catch (error) {
            this.#fail(error)
          }
        }
      }
      staged.clear()
    }
  }

  /**
   * Discards anything staged and stops the window timer.
   */
  stop() {
    clearInterval(this.#timer)
    this.#timer = null
    this.#seen.clear()
    for (const staged of Object.values(this.#pending)) {
      staged.clear()
    }
  }

  #isAgentTraffic({ host }) {
    const config = this.#agent.config
    return host != null && (host === config.host || host === config.infinite_tracing?.trace_observer?.host)
  }

  #fail(error) {
    if (this.#failureLogged) {
      return
    }
    this.#failureLogged = true
    this.#logger.debug(error, 'Unable to record TLS connection details.')
  }

  #record(socket, target) {
    if (!this.recording) {
      return
    }

    const peerHostName = target.host
    const peerPort = target.port ?? validPort(socket.remotePort)
    const cipher = socket.getCipher() ?? {}
    const protocolVersion = socket.getProtocol() ?? undefined
    // `getPeerX509Certificate` is avoided on purpose: on current Node releases
    // calling it makes later `getPeerCertificate` calls, including the
    // application's own, come back empty.
    const raw = socket.getPeerCertificate()?.raw
    if (!raw) {
      return
    }

    const digest = crypto.createHash('sha256').update(raw).digest('hex')
    if (!this.#markSeen([peerHostName, peerPort, protocolVersion, cipher.name, digest])) {
      return
    }

    const chain = certificateChain(socket.getPeerCertificate(true))
    this.#stage(CONNECTION_EVENT, {
      peerHostName,
      peerPort,
      protocolVersion,
      cipherSuite: cipher.standardName || cipher.name,
      principalName: distinguishedName(chain[0].x509.subject),
      keyExchangeGroup: socket.getEphemeralKeyInfo?.()?.name,
      language: 'nodejs',
      host: this.#agent.config.getDisplayHost()
    })

    chain.forEach(({ legacy, x509 }, sequence) => {
      this.#stage(CERTIFICATE_EVENT, certificateAttributes({ legacy, x509, peerHostName, peerPort, sequence }))
    })
  }

  #markSeen(parts) {
    const key = parts.join('\u0000')
    if (this.#seen.has(key) || this.#seen.size >= MAX_EVENTS_PER_TYPE) {
      return false
    }
    this.#seen.add(key)
    this.#arm()
    return true
  }

  #stage(type, attributes) {
    const staged = this.#pending[type]
    const cleaned = clean(attributes)
    const key = JSON.stringify(cleaned)
    if (staged.has(key) || staged.size >= MAX_EVENTS_PER_TYPE) {
      return
    }
    staged.set(key, { attributes: cleaned, timestamp: Date.now() })
  }

  #arm() {
    if (this.#timer) {
      return
    }
    this.#timer = setInterval(() => {
      this.flush()
      if (this.#seen.size === 0) {
        clearInterval(this.#timer)
        this.#timer = null
      }
    }, WINDOW_MS)
    this.#timer.unref()
  }

  #emit(type, attributes, timestamp) {
    const { entity_guid: entityGuid } = this.#agent.config
    const event = { ...attributes }
    if (entityGuid) {
      event.entityGuid = entityGuid
    }
    if (typeof event.expiresEpochMillis === 'number') {
      event.expirationInMillis = event.expiresEpochMillis - Date.now()
    }
    // eslint-disable-next-line sonarjs/pseudo-random
    this.#agent.customEventAggregator.add([{ type, timestamp }, event], Math.random())
  }
}

function validPort(port) {
  return Number.isInteger(port) && port > 0 ? port : undefined
}

function targetOf(args) {
  const [first, second, third] = args
  if (first !== null && typeof first === 'object') {
    return { host: first.servername || first.host || undefined, port: validPort(Number(first.port)) }
  }
  const options = second !== null && typeof second === 'object' ? second : third ?? {}
  const host = options.servername || (typeof second === 'string' ? second : options.host)
  const port = typeof first === 'number' || typeof first === 'string' ? first : options.port
  return { host: host || undefined, port: validPort(Number(port)) }
}

function certificateChain(leaf) {
  const chain = []
  let cert = leaf
  while (cert?.raw && chain.length < MAX_CHAIN_LENGTH) {
    chain.push({ legacy: cert, x509: new crypto.X509Certificate(cert.raw) })
    const next = cert.issuerCertificate
    if (!next || next === cert || next.raw?.equals(cert.raw)) {
      break
    }
    cert = next
  }
  return chain
}

function certificateAttributes({ legacy, x509, peerHostName, peerPort, sequence }) {
  const keyAlgorithm = keyAlgorithmOf(x509)
  const hasSizedKey = keyAlgorithm === 'RSA' || keyAlgorithm === 'EC'
  return {
    peerHostName,
    peerPort,
    sequence,
    principalName: distinguishedName(x509.subject),
    issuerName: distinguishedName(x509.issuer),
    serialNumber: serialHex(x509.serialNumber),
    expiresEpochMillis: x509.validToDate?.getTime() ?? Date.parse(x509.validTo),
    keyAlgorithm,
    keySize: hasSizedKey ? legacy.bits : undefined,
    signatureAlgorithm: signatureAlgorithmOf(x509),
    language: 'nodejs'
  }
}

function keyAlgorithmOf(x509) {
  const type = x509.publicKey?.asymmetricKeyType
  return KEY_NAMES[type] ?? type
}

function signatureAlgorithmOf(x509) {
  const oid = x509.signatureAlgorithmOid ?? signatureOidFromDer(x509.raw)
  return oid ? SIGNATURE_NAMES[oid] ?? oid : undefined
}

/**
 * Reads the outer `signatureAlgorithm` OID from a DER certificate for Node
 * releases whose `X509Certificate` does not expose it.
 *
 * @param {Buffer} der The DER encoded certificate.
 * @returns {string|undefined} The dotted OID.
 */
function signatureOidFromDer(der) {
  const header = (offset) => {
    let length = der[offset + 1]
    let start = offset + 2
    if (length & 0x80) {
      const count = length & 0x7f
      length = 0
      for (let i = 0; i < count; i++) {
        length = length * 256 + der[start + i]
      }
      start += count
    }
    return { start, end: start + length }
  }

  const certificate = header(0)
  const tbs = header(certificate.start)
  const algorithm = header(tbs.end)
  const oid = header(algorithm.start)
  const bytes = der.subarray(oid.start, oid.end)
  if (bytes.length === 0) {
    return undefined
  }
  const parts = [Math.floor(bytes[0] / 40), bytes[0] % 40]
  let value = 0
  for (const byte of bytes.subarray(1)) {
    value = value * 128 + (byte & 0x7f)
    if (!(byte & 0x80)) {
      parts.push(value)
      value = 0
    }
  }
  return parts.join('.')
}

/**
 * Converts the multi-line name Node reports, which lists the most general RDN
 * first and already escapes values per RFC 2253, into a distinguished name with
 * the most specific RDN first.
 *
 * @param {string} name The `subject` or `issuer` of an `X509Certificate`.
 * @returns {string} The RFC 2253 distinguished name.
 */
function distinguishedName(name) {
  return name.split('\n').reverse().join(',')
}

function serialHex(serial) {
  return /^[0-9a-f]+$/i.test(serial ?? '') ? BigInt(`0x${serial}`).toString(16) : undefined
}

function clean(attributes) {
  const out = {}
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === 'string') {
      out[key] = value.slice(0, MAX_STRING_LENGTH)
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value
    }
  }
  return out
}

module.exports = TlsInventory
