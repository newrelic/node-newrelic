/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// `fake-cert.js` cannot make these: node-forge has no ECDSA and writes each
// subject attribute as its own RDN. So keys come from `node:crypto` and the
// certificate DER is built here.

const { generateKeyPairSync, sign } = require('node:crypto')
const https = require('node:https')

const ATTRIBUTES = {
  C: ['2.5.4.6', 0x13],
  O: ['2.5.4.10', 0x0c],
  OU: ['2.5.4.11', 0x0c],
  CN: ['2.5.4.3', 0x0c],
  emailAddress: ['1.2.840.113549.1.9.1', 0x16]
}

function length(n) {
  if (n < 0x80) {
    return [n]
  }
  return n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]
}

function tlv(tag, ...parts) {
  const body = Buffer.concat(parts.map((part) => Buffer.from(part)))
  return Buffer.concat([Buffer.from([tag, ...length(body.length)]), body])
}

const seq = (...parts) => tlv(0x30, ...parts)

function oid(dotted) {
  const [first, second, ...rest] = dotted.split('.').map(Number)
  const bytes = [first * 40 + second]
  for (const arc of rest) {
    const groups = [arc & 0x7f]
    for (let n = arc >> 7; n > 0; n >>= 7) groups.unshift((n & 0x7f) | 0x80)
    bytes.push(...groups)
  }
  return tlv(0x06, bytes)
}

function utcTime(date) {
  return tlv(0x17, date.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z')
}

/**
 * Encodes an OpenSSL `-subj` style name, such as `/C=US/OU=Dept+CN=localhost`,
 * where `+` joins the attributes of a multi-valued RDN.
 *
 * @param {string} subject The name.
 * @returns {Buffer} The DER Name.
 */
function name(subject) {
  const rdns = subject.split('/').filter(Boolean).map((rdn) => tlv(0x31, ...rdn.split('+').map((pair) => {
    const split = pair.indexOf('=')
    const [type, tag] = ATTRIBUTES[pair.slice(0, split)]
    return seq(oid(type), tlv(tag, pair.slice(split + 1)))
  })))
  return seq(...rdns)
}

function signatureAlgorithm(key) {
  return key.asymmetricKeyType === 'ec'
    ? seq(oid('1.2.840.10045.4.3.3'))
    : seq(oid('1.2.840.113549.1.1.12'), tlv(0x05))
}

/**
 * Creates a certificate valid for `localhost` and `127.0.0.1`.
 *
 * @param {object} params params object
 * @param {Array} params.keyType Arguments for `crypto.generateKeyPairSync`.
 * @param {string} params.subject See `name`.
 * @param {string} params.serial Serial number in hex.
 * @param {object} [params.issuer] A certificate from this function that signs
 * this one. Without it the certificate is a self-signed CA.
 * @returns {object} `key` and `cert` PEM, plus what an issuer needs.
 */
function createCertificate({ keyType, subject, serial, issuer }) {
  const { privateKey, publicKey } = generateKeyPairSync(...keyType)
  const signer = issuer ?? { subject, privateKey }
  const now = Date.now()
  const critical = tlv(0x01, [0xff])
  // RFC 5280 requires the subjectAltName to be critical when the subject is empty.
  const san = seq(oid('2.5.29.17'), ...(subject === '/' ? [critical] : []), tlv(0x04, seq(tlv(0x82, 'localhost'), tlv(0x87, [127, 0, 0, 1]))))
  const extensions = [san]
  if (!issuer) {
    extensions.push(seq(oid('2.5.29.19'), critical, tlv(0x04, seq(critical))))
  }
  const tbs = seq(
    tlv(0xa0, tlv(0x02, [2])),
    tlv(0x02, Buffer.from(serial, 'hex')),
    signatureAlgorithm(signer.privateKey),
    name(signer.subject),
    seq(utcTime(new Date(now - 3_600_000)), utcTime(new Date(now + 2 * 86_400_000))),
    name(subject),
    publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, seq(...extensions))
  )
  const signature = sign('sha384', tbs, signer.privateKey)
  const der = seq(tbs, signatureAlgorithm(signer.privateKey), tlv(0x03, [0], signature))
  const cert = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert, subject, privateKey }
}

/**
 * Creates a P-384 root and the leaves it signs. `rsa` is RSA-3072 with a
 * multi-RDN subject and serial `0abc`; `ec` is P-384; `multi` is P-256 with a
 * multi-valued RDN.
 *
 * @returns {object} The root certificate as `ca`, and `rsa`, `ec` and `multi`,
 * each with `key` and `chain` (leaf then root) PEM.
 */
function generateCerts() {
  const root = createCertificate({ keyType: ['ec', { namedCurve: 'P-384' }], subject: '/O=Test Root/CN=Test Root CA', serial: '01' })
  const issue = (keyType, subject, serial) => {
    const { key, cert } = createCertificate({ keyType, subject, serial, issuer: root })
    return { key, chain: cert + root.cert }
  }
  return {
    ca: root.cert,
    rsa: issue(['rsa', { modulusLength: 3072 }], '/C=US/O=Acme, Inc./OU=Platform/CN=localhost', '0abc'),
    ec: issue(['ec', { namedCurve: 'P-384' }], '/CN=localhost', '1234'),
    multi: issue(['ec', { namedCurve: 'P-256' }], '/C=US/OU=Dept+CN=localhost', '5678')
  }
}

/**
 * Starts an HTTPS server on an ephemeral port that answers every request with
 * `ok`.
 *
 * @param {object} cert One of the `rsa` or `ec` entries from `generateCerts`.
 * @returns {Promise<object>} Resolves to `{ server, port }`.
 */
async function startTlsServer(cert) {
  const server = https.createServer({ key: cert.key, cert: cert.chain }, (req, res) => res.end('ok'))
  server.unref()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

module.exports = { createCertificate, generateCerts, startTlsServer }
