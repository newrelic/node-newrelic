/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const crypto = require('node:crypto')
const net = require('node:net')

const WINDOW_MS = 60 * 60 * 1000
const MAX_EVENTS_PER_TYPE = 100
const MAX_STRING_LENGTH = 4096
const MAX_CHAIN_LENGTH = 16

const ownHosts = require('../../collector/own-hosts')

// The security agent falls back to this when `security.validator_service_url` is empty.
const DEFAULT_VALIDATOR_URL = 'wss://csec.nr-data.net'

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

const GROUPS = new Map([
  ['prime256v1', 'secp256r1'], ['secp256r1', 'secp256r1'], ['p-256', 'secp256r1'],
  ['secp384r1', 'secp384r1'], ['p-384', 'secp384r1'],
  ['secp521r1', 'secp521r1'], ['p-521', 'secp521r1'],
  ['x25519', 'x25519'], ['x448', 'x448'],
  ['x25519mlkem768', 'X25519MLKEM768'],
  ['secp256r1mlkem768', 'SecP256r1MLKEM768'],
  ['secp384r1mlkem1024', 'SecP384r1MLKEM1024']
])

const ATTRIBUTE_NAMES = new Map([
  ['cn', 'CN'], ['l', 'L'], ['st', 'ST'], ['o', 'O'], ['ou', 'OU'], ['c', 'C'],
  ['street', 'STREET'], ['dc', 'DC'], ['uid', 'UID'], ['userid', 'UID'],
  ['emailaddress', 'emailAddress'], ['serialnumber', 'serialNumber'],
  ['jurisdictionc', 'jurisdictionC'], ['jurisdictionst', 'jurisdictionST'],
  ['jurisdictionl', 'jurisdictionL'], ['businesscategory', 'businessCategory'],
  ['postalcode', 'postalCode'],
  ['title', '2.5.4.12'], ['sn', '2.5.4.4'], ['gn', '2.5.4.42'], ['initials', '2.5.4.43'],
  ['generationqualifier', '2.5.4.44'], ['dnqualifier', '2.5.4.46'], ['name', '2.5.4.41'],
  ['description', '2.5.4.13'], ['pseudonym', '2.5.4.65'], ['organizationidentifier', '2.5.4.97'],
  ['unstructuredname', '1.2.840.113549.1.9.2'], ['unstructuredaddress', '1.2.840.113549.1.9.8']
])

const KEY_NAMES = { rsa: 'RSA', ec: 'EC', ed25519: 'Ed25519', ed448: 'Ed448', dsa: 'DSA' }

/**
 * Collects an inventory of the TLS connections an application opens and
 * reports it as `SSLConnectionDetails` and `SSLPeerCertificate` custom events.
 *
 * Events share the customer's custom event budget, so each distinct connection
 * is recorded once an hour and at most 100 events of each type are recorded
 * per hour. Events go straight to the agent's custom event aggregator when the
 * handshake completes; nothing is staged or timed.
 */
class TlsInventory {
  #agent
  #logger
  #seen = new Map()
  #counts = { [CONNECTION_EVENT]: 0, [CERTIFICATE_EVENT]: 0 }
  #windowStart = 0
  #failureLogged = false
  #validatorUrl
  #validatorHost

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
      if (!this.recording || this.#capped() || typeof socket?.prependOnceListener !== 'function') {
        return
      }

      const target = targetOf(args)
      if (this.#isAgentTraffic(target)) {
        return
      }

      // The listener runs before the application's, so a callback that destroys the socket synchronously
      // can't hide the handshake. Its slot is lent to the listener limit so it never counts toward the
      // application's own budget of `secureConnect` listeners.
      const limit = socket.getMaxListeners()
      if (limit > 0) {
        socket.setMaxListeners(limit + 1)
      }
      socket.prependOnceListener('secureConnect', () => {
        try {
          if (limit > 0 && socket.getMaxListeners() === limit + 1) {
            socket.setMaxListeners(limit)
          }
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
   * Forgets what has been recorded, starting a new hour.
   */
  stop() {
    this.#seen.clear()
    this.#windowStart = 0
    this.#counts[CONNECTION_EVENT] = 0
    this.#counts[CERTIFICATE_EVENT] = 0
  }

  #capped() {
    return Date.now() - this.#windowStart < WINDOW_MS &&
      this.#counts[CONNECTION_EVENT] >= MAX_EVENTS_PER_TYPE &&
      this.#counts[CERTIFICATE_EVENT] >= MAX_EVENTS_PER_TYPE
  }

  #isAgentTraffic({ host, sni }) {
    const config = this.#agent.config
    const traceObserver = config.infinite_tracing?.trace_observer?.host
    const agentHosts = [config.host, traceObserver, this.#validatorHostname()]
    return [host, sni].some((name) => name != null && (agentHosts.includes(name) || ownHosts.has(name)))
  }

  // Parsed once per configured URL, so a changed setting is still picked up.
  #validatorHostname() {
    const url = this.#agent.config.security?.validator_service_url || DEFAULT_VALIDATOR_URL
    if (url !== this.#validatorUrl) {
      this.#validatorUrl = url
      this.#validatorHost = hostnameOf(url)
    }
    return this.#validatorHost
  }

  #fail(error) {
    if (this.#failureLogged) {
      return
    }
    this.#failureLogged = true
    this.#logger.debug(error, 'Unable to record TLS connection details.')
  }

  #record(socket, target) {
    if (!this.recording || this.#capped()) {
      return
    }

    const peerHostName = target.sni ?? target.host ?? socket.remoteAddress
    const peerPort = target.port ?? validPort(socket.remotePort)
    const cipher = socket.getCipher() ?? {}
    const protocolVersion = socket.getProtocol() ?? undefined

    // `getPeerX509Certificate` is avoided on purpose: on current Node releases
    // calling it makes later `getPeerCertificate` calls, including the
    // application's own, come back empty.
    const leaf = socket.getPeerCertificate()
    const raw = leaf?.raw
    if (!raw) {
      return
    }

    const digest = crypto.createHash('sha256').update(raw).digest('hex')
    if (!this.#admit([peerHostName, peerPort, protocolVersion, cipher.name, digest])) {
      return
    }

    // A chain is emitted whole or not at all, and a chain that doesn't fit spends the rest of the budget.
    // Once the budget is spent only the leaf is needed, for the connection's principal name.
    const budget = MAX_EVENTS_PER_TYPE - this.#counts[CERTIFICATE_EVENT]
    const chain = budget > 0 ? certificateChain(socket.getPeerCertificate(true)) : [leaf]
    const fits = chain.length <= budget
    const leafX509 = new crypto.X509Certificate(raw)
    const parsed = fits
      ? chain.map((legacy, sequence) => {
        return { legacy, x509: sequence === 0 ? leafX509 : new crypto.X509Certificate(legacy.raw) }
      })
      : []

    this.#emit(CONNECTION_EVENT, {
      peerHostName,
      peerPort,
      protocolVersion,
      cipherSuite: cipher.standardName || cipher.name,
      principalName: distinguishedName(leafX509.subject),
      keyExchangeGroup: groupName(socket.getEphemeralKeyInfo?.()?.name),
      language: 'nodejs',
      host: this.#agent.config.getDisplayHost()
    })

    if (!fits) {
      this.#counts[CERTIFICATE_EVENT] = MAX_EVENTS_PER_TYPE
      return
    }
    parsed.forEach(({ legacy, x509 }, sequence) => {
      this.#emit(CERTIFICATE_EVENT, certificateAttributes({ legacy, x509, peerHostName, peerPort, sequence }))
    })
  }

  /**
   * Decides whether a connection is new this hour and the budget allows it.
   * Only admitted connections are remembered, so the map stays small.
   *
   * @param {Array} parts The values that identify the connection.
   * @returns {boolean} `true` when the connection should be recorded.
   */
  #admit(parts) {
    const now = Date.now()
    if (now - this.#windowStart >= WINDOW_MS) {
      this.stop()
      this.#windowStart = now
    }

    const key = parts.join('\u0000')
    if (this.#seen.has(key) || this.#counts[CONNECTION_EVENT] >= MAX_EVENTS_PER_TYPE) {
      return false
    }
    this.#seen.set(key, now)
    return true
  }

  #emit(type, attributes) {
    this.#counts[type]++

    const event = clean(attributes)
    const { entity_guid: entityGuid } = this.#agent.config
    if (entityGuid) {
      event.entityGuid = entityGuid
    }
    if (typeof event.expiresEpochMillis === 'number') {
      event.expirationInMillis = event.expiresEpochMillis - Date.now()
    }
    // eslint-disable-next-line sonarjs/pseudo-random
    this.#agent.customEventAggregator.add([{ type, timestamp: Date.now() }, event], Math.random())
  }
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname
  } catch {
    return undefined
  }
}

function validPort(port) {
  return Number.isInteger(port) && port > 0 ? port : undefined
}

function isObject(value) {
  return value !== null && typeof value === 'object'
}

/**
 * Reads the host, SNI name and port out of the arguments `tls.connect` accepts:
 * `(options)`, `(port, host, options)`, `(port, options)` and `(path, options)`.
 *
 * @param {Array} args The `tls.connect` arguments.
 * @returns {object} The `host`, `sni` and `port`, each `undefined` when unknown.
 */
function targetOf(args) {
  const [first, second, third] = args
  let options = third
  let host
  let port
  if (isObject(first)) {
    options = first
    host = first.host
    port = first.port
  } else {
    if (isObject(second)) {
      options = second
    }
    host = typeof second === 'string' ? second : options?.host
    port = typeof first === 'number' || typeof first === 'string' ? first : options?.port
  }

  const servername = options?.servername
  return {
    host: host || undefined,
    sni: servername && net.isIP(servername) === 0 ? servername : undefined,
    port: validPort(Number(port))
  }
}

function certificateChain(leaf) {
  const chain = []
  let cert = leaf
  while (cert?.raw && chain.length < MAX_CHAIN_LENGTH) {
    chain.push(cert)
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
 * the most specific RDN first. The parts of a multi-valued RDN stay in the
 * order the certificate encodes them and are joined with `+`.
 *
 * @param {string} name The `subject` or `issuer` of an `X509Certificate`.
 * @returns {string} The RFC 2253 distinguished name.
 */
function distinguishedName(name) {
  // Node 22.16 reports `undefined` for an empty name, and later releases report `''`.
  if (!name) {
    return ''
  }
  return name
    .split('\n')
    .reverse()
    .map((rdn) => rdn.split(/(?<!\\) \+ /).map(attribute).join('+'))
    .join(',')
}

function attribute(part) {
  const split = part.indexOf('=')
  const key = part.slice(0, split)
  return `${ATTRIBUTE_NAMES.get(key.toLowerCase()) ?? key}=${part.slice(split + 1)}`
}

/**
 * Maps the group name OpenSSL reports to its IANA TLS Supported Groups name.
 *
 * @param {string} [name] The runtime's name for the key exchange group.
 * @returns {string|undefined} The IANA name, or `undefined` for anything that
 * is not a known group.
 */
function groupName(name) {
  return typeof name === 'string' ? GROUPS.get(name.toLowerCase()) : undefined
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
module.exports.certificateAttributes = certificateAttributes
module.exports.distinguishedName = distinguishedName
